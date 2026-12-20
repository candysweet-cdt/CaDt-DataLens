package dev.candysweet.datalens.reader

import java.io.File

fun main(args:Array<String>) {
    require(args.size==1)
    val path=File(args[0]);require(path.length() in 1..262144)
    val root=AndroidReadJson.shape(path.readText(Charsets.UTF_8).removePrefix("\uFEFF")) as Map<*,*>
    val catalog=RemoteWire.catalog(root["catalog"])
    check(catalog.index.threads.size==2)
    val initial=RemoteWire.snapshot(root["initialSnapshot"]);val finished=RemoteWire.snapshot(root["finishedSnapshot"])
    val quiet=RemoteWire.snapshot(root["quietSnapshot"])
    val list=(root["eventStream"] as List<*>).map(RemoteWire::frame)
    val out=RemoteProjection();val one=out.select(catalog.host,initial.ref)
    check(out.snapshot(one,initial)==Continuation.ACCEPT)
    check(out.receive(one,list[0])==Continuation.IGNORE);check(out.value==initial)
    check(out.receive(one,list[1])==Continuation.ACCEPT)
    check(out.receive(one,list[1])==Continuation.IGNORE);check(out.value?.messages==finished.messages)
    check(out.eof(one)==Continuation.RECONNECT);check(out.value?.active==initial.active)
    val renewed=out.renew(one)!!
    check(out.receive(one,list.last())==Continuation.IGNORE)
    check(out.receive(renewed,list.last())==Continuation.SNAPSHOT);check(out.value?.active==initial.active)
    val resnapshot=out.renew(renewed)!!
    check(out.receive(resnapshot,list[1])==Continuation.IGNORE) // relaunch cannot bypass a required snapshot.
    check(out.snapshot(resnapshot,initial)==Continuation.SNAPSHOT)
    check(out.snapshot(resnapshot,finished)==Continuation.ACCEPT);check(out.value?.active==null)
    val two=out.select(catalog.host,quiet.ref)
    check(out.snapshot(renewed,finished)==Continuation.IGNORE && out.value==null)
    check(out.snapshot(two,quiet)==Continuation.ACCEPT)
    check(out.receive(two,list[1])==Continuation.SNAPSHOT)
    for(e in root["errors"] as List<*>){
        val o=e as Map<*,*>;val status=(o["httpStatus"] as Long).toInt()
        val expected=when(status){401->Continuation.REAUTHENTICATE;410->Continuation.SNAPSHOT;429->Continuation.RECONNECT;else->Continuation.STOP}
        val scope=out.select(catalog.host,initial.ref)
        check(out.snapshot(scope,initial)==Continuation.ACCEPT)
        check(RemoteWire.error(o["body"]).isNotBlank())
        check(out.error(scope,status)==expected)
        if(status==401){check(out.value==null);check(out.renew(scope)==null)}
    }
    check(runCatching{RemoteWire.catalog(mapOf("protocolVersion" to 2L))}.isFailure)
    val wrong=(root["eventStream"] as List<*>).first() as Map<*,*>
    check(runCatching{RemoteWire.frame(wrong+("seq" to 1L))}.isFailure)
    for(bad in listOf("{\"ref\":1,\"ref\":2}","{ref:\"x\"}","[0x10]","[01]","[1.5]","[1e2]","[\"\\uD800\"]","[]\u0000","[[[[[[[[[[[[]]]]]]]]]]]]")){
        check(runCatching{AndroidReadJson.shape(bad)}.isFailure)
    }
    check(AndroidReadJson.shape("[\"\\uD83D\\uDE42\"]")==listOf("🙂"))
    println("PASS: shared Go v1 vector, epoch/seq/order, terminal floor, reconnect, wrong scope, status mapping; no sockets.")
}