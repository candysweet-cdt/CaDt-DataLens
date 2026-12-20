package dev.candysweet.datalens.reader

/** Typed v1 read model; identity changes cannot backfill into a newer screen. No networking here. */
internal data class RemoteCatalog(val host:String,val displayName:String,val index:Index)
internal data class RemoteMessage(val id:String,val role:String,val text:String)
internal data class RemoteTurn(val id:String,val messageId:String,val state:String)
internal data class RemoteSnapshot(val ref:String,val epoch:String,val revision:Long,val seq:Long,
                                   val messages:List<RemoteMessage>,val active:RemoteTurn?)
internal sealed interface RemoteFrame {
    val epoch:String
    data class Heartbeat(override val epoch:String):RemoteFrame
    data class Delta(override val epoch:String,val seq:Long,val revision:Long,val turn:String,val message:String,val text:String):RemoteFrame
    data class Finished(override val epoch:String,val seq:Long,val revision:Long,val turn:String,val result:String):RemoteFrame
}
internal data class Subscription(val host:String,val ref:String,val localGeneration:Long)
internal enum class Continuation { IGNORE, ACCEPT, SNAPSHOT, RECONNECT, REAUTHENTICATE, STOP }
internal class RemoteProjection {
    private var generation=0L
    private var owner:Subscription?=null
    private var terminalFloor:Triple<String,Long,Long>?=null
    var value:RemoteSnapshot?=null;private set
    var state=Continuation.STOP;private set
    fun select(host:String,ref:String):Subscription {
        value=null;terminalFloor=null
        return Subscription(host,ref,++generation).also {owner=it;state=Continuation.SNAPSHOT}
    }
    fun renew(from:Subscription):Subscription? {
        if(from!=owner || state !in setOf(Continuation.SNAPSHOT,Continuation.RECONNECT))return null
        val next=from.copy(localGeneration=++generation)
        owner=next
        state=if(state==Continuation.RECONNECT && value!=null)Continuation.ACCEPT else Continuation.SNAPSHOT
        return next
    }
    /** Snapshot callback identity is the originating subscription, not the currently displayed ref. */
    fun snapshot(from:Subscription,s:RemoteSnapshot):Continuation {
        if(from!=owner || s.ref!=from.ref || state!=Continuation.SNAPSHOT)return Continuation.IGNORE
        val current=value
        val floor=terminalFloor
        if(floor?.first==s.epoch && (s.seq<floor.second || s.revision<floor.third))return invalidate()
        if(s.seq<0 || s.revision<0 || (current?.epoch==s.epoch && (s.seq<current.seq || s.revision<current.revision)))
            return invalidate()
        value=s.copy(messages=s.messages.toList());terminalFloor=null;state=Continuation.ACCEPT
        return state
    }
    fun receive(from:Subscription,f:RemoteFrame):Continuation {
        if(from!=owner)return Continuation.IGNORE
        if(state!=Continuation.ACCEPT)return Continuation.IGNORE
        val old=value ?: return invalidate()
        if(old.epoch!=f.epoch)return invalidate()
        if(f is RemoteFrame.Heartbeat)return Continuation.IGNORE
        val seq=if(f is RemoteFrame.Delta)f.seq else (f as RemoteFrame.Finished).seq
        if(seq<=old.seq)return Continuation.IGNORE
        if(seq!=old.seq+1)return invalidate()
        if(f is RemoteFrame.Finished){
            if(old.active?.id==f.turn && f.revision>old.revision)terminalFloor=Triple(f.epoch,f.seq,f.revision)
            return invalidate()
        }
        f as RemoteFrame.Delta
        val active=old.active ?: return invalidate()
        if(f.revision!=old.revision || active.id!=f.turn || active.messageId!=f.message)return invalidate()
        val msg=old.messages.singleOrNull { it.id==active.messageId && it.role=="assistant" } ?: return invalidate()
        val full=msg.text+f.text
        if(full.encodeToByteArray().size>262144)return invalidate()
        value=old.copy(seq=seq,messages=old.messages.map{if(it.id==msg.id)it.copy(text=full)else it})
        return Continuation.ACCEPT
    }
    fun eof(from:Subscription):Continuation {
        if(from!=owner)return Continuation.IGNORE
        if(state!=Continuation.ACCEPT)return state
        state=Continuation.RECONNECT // preserve last projection, never assert success.
        return state
    }
    fun error(from:Subscription,status:Int):Continuation {
        if(from!=owner)return Continuation.IGNORE
        state=when(status){
            401->Continuation.REAUTHENTICATE
            410->Continuation.SNAPSHOT
            429,503->Continuation.RECONNECT
            else->Continuation.STOP
        }
        if(state==Continuation.STOP || state==Continuation.REAUTHENTICATE){owner=null;value=null;terminalFloor=null}
        return state
    }
    private fun invalidate():Continuation {state=Continuation.SNAPSHOT;return state}
}