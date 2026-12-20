package dev.candysweet.datalens.reader

import java.io.ByteArrayInputStream
import java.io.BufferedInputStream
import java.io.IOException
import java.net.CookieHandler
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory

/** Windows conformance caller only. Stdout markers synchronize the synthetic Wails host. */
private fun mark(s:String){println(s);System.out.flush()}
private fun authTestFactory(ca:ByteArray?):SSLSocketFactory{
    val store=KeyStore.getInstance(KeyStore.getDefaultType())
    store.load(null,null)
    if(ca!=null)store.setCertificateEntry("fixture-public-anchor",
        CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(ca)))
    val tm=TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
    tm.init(store)
    return SSLContext.getInstance("TLS").apply {init(null,tm.trustManagers,null)}.socketFactory
}
private fun read(L:V1HttpsRead.Live):RemoteFrame {
    return when(val next=L.next()){
        is StreamLine.Frame->AndroidReadJson.frame(next.raw)
        else->error("wanted a full v1 frame")
    }
}
private fun interfaceAttempt(s:Map<*,*>){
    require(CookieHandler.getDefault()==null)
    val c=RemoteReadContract.forOrigin(s["origin"] as? String ?: error("origin missing")) ?: error("origin invalid")
    require(c.origin.host=="127.0.0.1" && c.origin.port>0)
    val ep=c.origin
    val ca=Base64.getDecoder().decode(s["caDerBase64"] as? String ?: error("test certificate missing"))
    require(ca.size in 1..16384)
    val token=s["token"] as? String ?: error("test token missing")
    val client=V1HttpsRead(c,authTestFactory(ca),3000,6000)
    val notTrusted=V1HttpsRead(c,authTestFactory(null),3000,3000)
    check(runCatching {notTrusted.catalog(null)}.exceptionOrNull() is SSLException){"empty trust must fail TLS"}
    check(client.catalog(null).let {it.status==401 && it.errorCode=="authentication_required"})
    check(client.catalog("negative_unrelated_bearer").let {it.status==401 && it.errorCode=="authentication_required"})
    // This runner permits one literal 127.0.0.1 host:port; no login, redirects, system proxies or credentials.
    check(ep.port in 1..65535)
    val catalog=client.catalog(token).let{check(it.status==200);checkNotNull(it.value)}
    check(catalog.index.threads.map{it.id}.toSet()==setOf("s_demo_story","s_demo_quiet"))
    val a="s_demo_story";val b="s_demo_quiet"
    val proj=RemoteProjection();val pa=proj.select(catalog.host,a)
    val initial=client.snapshot(a,token).let{check(it.status==200);checkNotNull(it.value)}
    check(initial.seq==1L && initial.active?.id=="t_demo_story")
    check(proj.snapshot(pa,initial)==Continuation.ACCEPT)
    check(client.snapshot("s_no_such_conversation",token).let{it.status==404 && it.value==null && it.errorCode=="not_found"})
    ReadLease().use{ lease ->
        check(client.events(a,"e_old",1,token,lease).let{it.status==410 && it.errorCode=="snapshot_required"})
    }
    ReadLease().use { lease ->
        val live=checkNotNull(client.events(a,initial.epoch,initial.seq,token,lease).value)
        live.use {
            check(read(live) is RemoteFrame.Heartbeat)
            check(proj.value==initial)
            mark("CADT_V1_CLIENT_READY")
            val delta=read(live)
            check(delta is RemoteFrame.Delta && delta.seq==2L && delta.turn==initial.active?.id)
            check(proj.receive(pa,delta)==Continuation.ACCEPT)
            check(proj.value?.seq==2L && proj.value?.messages?.last()?.text==initial.messages.last().text+delta.text)
        }
    }
    val aBeforeReconnect=checkNotNull(proj.value)
    val pb=proj.select(catalog.host,b)
    val quiet=client.snapshot(b,token).let{check(it.status==200);checkNotNull(it.value)}
    check(quiet.ref==b && quiet.seq==0L && quiet.active==null)
    check(proj.snapshot(pb,quiet)==Continuation.ACCEPT)
    check(proj.snapshot(pa,initial)==Continuation.IGNORE && proj.value==quiet)
    ReadLease().use{ lease->
        checkNotNull(client.events(b,quiet.epoch,0,token,lease).value).use { live->
            val hb=read(live);check(hb is RemoteFrame.Heartbeat && hb.epoch==quiet.epoch)
            check(proj.receive(pb,hb)==Continuation.IGNORE && proj.value==quiet)
            val begun=CountDownLatch(1)
            val pending=FutureTask{
                begun.countDown()
                try{live.next();false}catch(_:IOException){true}
            }
            Thread(pending,"fixture-cancel-reader").apply{isDaemon=true;start()}
            check(begun.await(1,TimeUnit.SECONDS))
            Thread.sleep(60)
            check(!pending.isDone){"quiet stream must be idle before testing in-flight cancellation"}
            lease.close()
            check(pending.get(1500,TimeUnit.MILLISECONDS)){"cancel must interrupt the idle read"}
        }
    }
    mark("CADT_V1_CLIENT_SWITCHED")
    // The selected conversation was B, but resume A from its last verified cursor and projection, not from zero.
    val ra=proj.select(catalog.host,a)
    check(proj.snapshot(ra,aBeforeReconnect)==Continuation.ACCEPT)
    ReadLease().use { lease->
        checkNotNull(client.events(a,aBeforeReconnect.epoch,aBeforeReconnect.seq,token,lease).value).use{live->
            val hb=read(live);check(hb is RemoteFrame.Heartbeat && proj.receive(ra,hb)==Continuation.IGNORE)
            val terminal=read(live)
            check(terminal is RemoteFrame.Finished && terminal.seq==3L && terminal.result=="completed")
            check(proj.receive(ra,terminal)==Continuation.SNAPSHOT)
            check(proj.value?.active!=null && proj.value?.seq==2L)
        }
    }
    val verified=client.snapshot(a,token).let {check(it.status==200);checkNotNull(it.value)}
    check(verified.seq==3L && verified.revision==2L && verified.active==null)
    check(proj.snapshot(ra,verified)==Continuation.ACCEPT)
    check(verified.messages==aBeforeReconnect.messages)
    mark("CADT_V1_CLIENT_DONE")
}
fun main(){
    try{
        val line=readStreamLine(BufferedInputStream(System.`in`),32768) as? StreamLine.Frame ?: error("test settings missing")
        val settings=AndroidReadJson.shape(line.raw) as? Map<*,*> ?: error("test settings invalid")
        interfaceAttempt(settings)
    }catch(e:Throwable){
        // No exception dump: settings, URI, certificates and test bearer never enter process output.
        System.err.println("CADT_V1_CLIENT_FAILED "+e.javaClass.simpleName+" at "+(e.stackTrace.firstOrNull{it.fileName=="LoopbackV1.kt"}?.lineNumber ?: -1))
        kotlin.system.exitProcess(2)
    }
}