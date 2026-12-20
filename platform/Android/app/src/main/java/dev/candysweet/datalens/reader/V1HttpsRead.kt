package dev.candysweet.datalens.reader

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.Proxy
import java.net.Socket
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocketFactory

/** Read-only HTTPS layer; caller establishes trusted origin and authorization. Not wired to launcher. */
internal class V1HttpsRead(
    private val contract:RemoteReadContract,
    private val tls:SSLSocketFactory,
    private val connectMs:Int=1500,
    private val readMs:Int=2500,
    private val openTransport:(URI)->java.net.URLConnection={it.toURL().openConnection(Proxy.NO_PROXY)}
) {
    internal data class Reply<T>(val status:Int,val value:T?,val errorCode:String?)
    private val headerToken=Regex("[A-Za-z0-9._~+=/-]{16,512}")
    private fun open(uri:URI, token:String?, stream:Boolean, lifetime:ReadLease):HttpsURLConnection {
        val base=contract.origin
        require(uri.scheme=="https" && uri.host==base.host && uri.port==base.port && uri.rawUserInfo==null && uri.rawFragment==null)
        if(token!=null)require(headerToken.matches(token))
        return (openTransport(uri) as HttpsURLConnection).apply{
            requestMethod="GET"
            instanceFollowRedirects=false
            setUseCaches(false)
            setConnectTimeout(connectMs);setReadTimeout(readMs)
            sslSocketFactory=LeaseSockets(tls,lifetime)
            // Do not replace the platform's HTTPS hostname verifier.
            setRequestProperty("Accept",if(stream)"application/x-ndjson" else "application/json")
            setRequestProperty("Accept-Encoding","identity")
            if(token!=null)setRequestProperty("Authorization","Bearer "+token)
        }
    }
    private fun body(c:HttpsURLConnection,max:Int,ok:Boolean):String {
        val raw=if(ok)c.inputStream else c.errorStream ?: return ""
        return raw.use {boundedUtf8(it,max)}
    }
    private fun <T> document(uri:URI,token:String?,operation:ReadLease,decode:(String)->T):Reply<T> = operation.use { lease ->
        val c=open(uri,token,false,lease)
        try{
            val status=c.responseCode
            if(status==200){
                require(c.contentType?.substringBefore(';')?.trim()?.lowercase()=="application/json")
                require(c.contentEncoding in setOf(null,"","identity"))
                Reply(status,decode(body(c,262144,true)),null)
            }else {
                // Never follow Location, or interpret error HTML as a valid response.
                val code=if(c.contentType?.substringBefore(';')?.trim()?.lowercase()=="application/json" &&
                    c.contentEncoding in setOf(null,"","identity"))
                    runCatching{AndroidReadJson.error(body(c,8192,false))}.getOrNull() else null
                Reply(status,null,code)
            }
        }finally {c.disconnect()}
    }
    fun catalog(token:String?,operation:ReadLease=ReadLease())=document(contract.catalog(),token,operation,AndroidReadJson::catalog)
    fun snapshot(ref:String,token:String?,operation:ReadLease=ReadLease())=document(contract.snapshot(ref),token,operation,AndroidReadJson::snapshot)
    /**
     * Owns a single subscription. The caller applies its generation separately.
     * Closing [lease] directly closes tracked sockets, including while a reader waits.
     */
    fun events(ref:String,epoch:String,seq:Long,token:String?,lease:ReadLease):Reply<Live> {
        val c=open(contract.events(ref,epoch,seq),token,true,lease)
        var returned=false
        try{
            val status=c.responseCode
            if(status!=200){
                val code=if(c.contentType?.substringBefore(';')?.trim()?.lowercase()=="application/json" &&
                    c.contentEncoding in setOf(null,"","identity"))
                    runCatching{AndroidReadJson.error(body(c,8192,false))}.getOrNull() else null
                return Reply(status,null,code)
            }
            require(c.contentType?.substringBefore(';')?.trim()?.lowercase()=="application/x-ndjson")
            require(c.contentEncoding in setOf(null,"","identity"))
            val live=Live(c,BufferedInputStream(c.inputStream,8192),lease)
            returned=true
            return Reply(status,live,null)
        } finally {
            if(!returned){lease.close();c.disconnect()}
        }
    }
    internal class Live(private val connection:HttpsURLConnection,private val input:InputStream,private val lease:ReadLease):Closeable {
        fun next():StreamLine {
            if(lease.cancelled)throw InterruptedIOException("subscription cancelled")
            return readStreamLine(input).also {if(lease.cancelled)throw InterruptedIOException("subscription cancelled")}
        }
        override fun close(){lease.close();runCatching{input.close()};connection.disconnect()}
    }
}

private fun boundedUtf8(input:InputStream,max:Int):String {
    val out=ByteArrayOutputStream(minOf(4096,max))
    val b=ByteArray(4096)
    while(true){
        val n=input.read(b)
        if(n<0)break
        require(n<=max-out.size())
        out.write(b,0,n)
    }
    return Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(out.toByteArray())).toString()
}
/** Keeps cancellation separate from the UI and from TLS validation. */
internal class ReadLease:Closeable {
    private val lock=Any()
    private val sockets=mutableSetOf<Socket>()
    @Volatile var cancelled=false;private set
    fun checkOpen(){if(cancelled)throw InterruptedIOException("subscription cancelled")}
    fun track(s:Socket):Socket {
        synchronized(lock){
            if(!cancelled){sockets+=s;return s}
        }
        runCatching{s.close()}
        throw InterruptedIOException("subscription cancelled")
    }
    override fun close(){
        val toClose=synchronized(lock){
            cancelled=true
            sockets.toList().also{sockets.clear()}
        }
        for(s in toClose)runCatching{s.close()}
    }
}
/** Delegates all actual TLS setup and validation to the chosen standard factory. */
private class LeaseSockets(private val base:SSLSocketFactory,private val lease:ReadLease):SSLSocketFactory() {
    private fun socket(open:()->Socket):Socket {lease.checkOpen();return lease.track(open())}
    override fun getDefaultCipherSuites()=base.defaultCipherSuites
    override fun getSupportedCipherSuites()=base.supportedCipherSuites
    override fun createSocket()=socket{base.createSocket()}
    override fun createSocket(s:Socket,host:String,port:Int,autoClose:Boolean):Socket {
        lease.track(s)
        return socket{base.createSocket(s,host,port,autoClose)}
    }
    override fun createSocket(host:String,port:Int)=socket{base.createSocket(host,port)}
    override fun createSocket(host:String,port:Int,localHost:InetAddress,localPort:Int)=socket{base.createSocket(host,port,localHost,localPort)}
    override fun createSocket(host:InetAddress,port:Int)=socket{base.createSocket(host,port)}
    override fun createSocket(host:InetAddress,port:Int,localHost:InetAddress,localPort:Int)=socket{base.createSocket(host,port,localHost,localPort)}
}