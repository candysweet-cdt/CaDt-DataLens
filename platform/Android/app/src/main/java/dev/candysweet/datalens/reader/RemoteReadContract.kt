package dev.candysweet.datalens.reader

import java.io.InputStream
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

/** Read-only endpoint construction for plan §7. It neither connects nor holds device credentials. */
internal class RemoteReadContract private constructor(val origin:URI) {
    private val opaque=Regex("[A-Za-z0-9_-]{1,128}")
    fun catalog()=origin.resolve("/v1/catalog")
    fun snapshot(ref:String,before:String?=null):URI {
        require(opaque.matches(ref) && (before==null || opaque.matches(before)))
        return origin.resolve("/v1/sessions/"+ref+(before?.let{"?before="+it}.orEmpty()))
    }
    fun events(ref:String,epoch:String,after:Long):URI {
        require(opaque.matches(ref)&&opaque.matches(epoch)&&after>=0L)
        return origin.resolve("/v1/sessions/"+ref+"/events?epoch="+epoch+"&after="+after)
    }
    companion object {
        fun forOrigin(input:String):RemoteReadContract? = runCatching {
            val u=URI(input)
            require(u.scheme=="https" && !u.isOpaque && u.host?.isNotBlank()==true && u.port in -1..65535 && u.port!=0)
            require(u.rawUserInfo==null && u.rawPath in listOf("","/") && u.rawQuery==null && u.rawFragment==null)
            RemoteReadContract(URI("https",null,u.host,u.port,"/",null,null))
        }.getOrNull()
    }
}
internal sealed interface StreamLine {
    data class Frame(val raw:String):StreamLine
    data object Keepalive:StreamLine
    data object End:StreamLine
    data object Invalid:StreamLine
}
/** Caller owns cancellation/read deadlines. End is a transport signal only, never a turn terminal. */
internal fun readStreamLine(input:InputStream,max:Int=262144):StreamLine {
    require(max in 1..262144)
    // Common heartbeat/small delta should not allocate a full 256 KiB frame budget.
    var bytes=ByteArray(minOf(256,max))
    var n=0
    while(true){
        val char=input.read()
        if(char<0)return if(n==0)StreamLine.End else StreamLine.Invalid
        if(char==10)break
        if(n>=max)return StreamLine.Invalid
        if(n==bytes.size)bytes=bytes.copyOf(minOf(bytes.size*2,max))
        bytes[n++]=char.toByte()
    }
    if(n>0 && bytes[n-1]==13.toByte())n--
    if(n==0)return StreamLine.Keepalive
    val text=runCatching {Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes,0,n)).toString()}.getOrNull()
        ?:return StreamLine.Invalid
    if(text.startsWith('\uFEFF'))return StreamLine.Invalid
    return StreamLine.Frame(text)
}