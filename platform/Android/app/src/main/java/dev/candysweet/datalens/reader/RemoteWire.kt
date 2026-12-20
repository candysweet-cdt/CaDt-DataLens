package dev.candysweet.datalens.reader

/** v1 shape so the app and conformance tests validate the same payload fields. */
internal object RemoteWire {
    private const val BODY_CAP=262144
    private val ids=Regex("[A-Za-z0-9_-]{1,128}")
    private fun fail():Nothing = throw IllegalArgumentException("Invalid v1 payload")
    private fun obj(x:Any?):Map<*,*> = x as? Map<*,*> ?: fail()
    private fun array(x:Any?, limit:Int):List<*> = (x as? List<*>)?.takeIf {it.size<=limit} ?: fail()
    private fun str(o:Map<*,*>,key:String,max:Int):String =
        (o[key] as? String)?.takeIf {it.length<=max && it.encodeToByteArray().size<=BODY_CAP} ?: fail()
    private fun id(o:Map<*,*>,key:String)=str(o,key,128).takeIf{ids.matches(it)} ?: fail()
    private fun num(o:Map<*,*>,key:String)=when(val n=o[key]){
        is Int->n.toLong()
        is Long->n
        else->fail()
    }.takeIf{it>=0} ?: fail()
    fun catalog(raw:Any?):RemoteCatalog{
        val o=obj(raw)
        if(num(o,"protocolVersion")!=1L)fail()
        val host=id(o,"hostId")
        val spaces=mutableListOf<Space>();val refs=mutableListOf<ThreadRef>();val seen=mutableSetOf<String>()
        for(item in array(o["workspaces"],64)){
            val w=obj(item);val wr=id(w,"ref")
            if(spaces.any{it.id==wr})fail()
            spaces+=Space(wr,str(w,"displayName",256),"")
            for(entry in array(w["sessions"],512)){
                val s=obj(entry);val r=id(s,"ref")
                if(seen.size>=1024 || !seen.add(r))fail()
                val capabilities=array(s["capabilities"],16)
                if(capabilities.any{it !is String || it.length>64})fail()
                if("session.read" in capabilities)refs+=ThreadRef(r,wr,str(s,"title",512))
            }
        }
        return RemoteCatalog(host,str(o,"displayName",256),Index(spaces,refs))
    }
    fun snapshot(raw:Any?):RemoteSnapshot{
        val o=obj(raw)
        val msgs=array(o["messages"],50).map{
            val m=obj(it)
            val role=str(m,"role",24)
            if(role !in setOf("user","assistant"))fail()
            RemoteMessage(id(m,"id"),role,str(m,"text",BODY_CAP))
        }
        if(msgs.map { it.id }.toSet().size!=msgs.size || msgs.sumOf{it.text.encodeToByteArray().size}>BODY_CAP)fail()
        if(!o.containsKey("activeTurn"))fail()
        val turn=o["activeTurn"]?.let{
            val t=obj(it)
            val state=str(t,"state",24)
            if(state!="running")fail()
            RemoteTurn(id(t,"id"),id(t,"messageId"),state).also{
                if(msgs.none{m->m.id==it.messageId && m.role=="assistant"})fail()
            }
        }
        return RemoteSnapshot(id(o,"ref"),id(o,"epoch"),num(o,"revision"),num(o,"seq"),msgs,turn)
    }
    fun frame(raw:Any?):RemoteFrame{
        val o=obj(raw);val epoch=id(o,"epoch")
        return when(str(o,"type",32)){
            "heartbeat" -> {
                if(o.containsKey("seq") || o.containsKey("revision"))fail()
                RemoteFrame.Heartbeat(epoch)
            }
            "answer.delta"->RemoteFrame.Delta(epoch,num(o,"seq"),num(o,"revision"),id(o,"turnId"),id(o,"messageId"),str(o,"text",BODY_CAP))
            "turn.finished"->RemoteFrame.Finished(epoch,num(o,"seq"),num(o,"revision"),id(o,"turnId"),str(o,"result",32))
            else->fail()
        }
    }
    fun error(raw:Any?):String=str(obj(raw),"code",64).takeIf{Regex("[a-z_]+").matches(it)} ?: fail()
}