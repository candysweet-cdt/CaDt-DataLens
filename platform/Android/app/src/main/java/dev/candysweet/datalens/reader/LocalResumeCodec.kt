package dev.candysweet.datalens.reader

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

/** In-memory resume schema. It has no gateway, transcript, executable edit, or authentication fields. */
internal data class SavedThread(val ref:String,val space:String,val title:String)
internal data class SavedDraft(val thread:SavedThread,val text:String,val recovery:Boolean=false)
internal data class SavedReading(val anchor:ReadingAnchor,val held:Boolean)
internal data class LocalResumeState(
    val active:SavedThread?,val drafts:List<SavedDraft>,val reading:List<SavedReading>,val partial:Boolean=false,
)

internal const val LOCAL_RESUME_MAX_BYTES=640*1024
internal const val LOCAL_RESUME_MAX_DRAFTS=16
internal const val LOCAL_RESUME_MAX_READING=8
private const val MAX_DRAFT_BYTES=32*1024
private const val MAX_LABEL_CHARS=256
private const val MAX_LABEL_BYTES=MAX_LABEL_CHARS*3
private const val MAX_ID_BYTES=128
private const val MAX_NEIGHBORS=49
private const val MAX_INPUT_RECORDS=64
private const val MAGIC=0x444C5231
private const val VERSION=1
private const val HEADER_BYTES=10 // magic, version, two booleans, two record counts

/** Strict UTF-8 length without copying the input or accepting unmatched surrogates. */
private fun utf8Size(value:String,limit:Int):Int? {
    if(value.length>limit)return null
    var at=0
    var used=0
    while(at<value.length){
        val c=value[at++]
        used+=when{
            c.isHighSurrogate()->{
                if(at>=value.length || !value[at++].isLowSurrogate())return null
                4
            }
            c.isLowSurrogate()->return null
            c.code<0x80->1
            c.code<0x800->2
            else->3
        }
        if(used>limit)return null
    }
    return used
}
private fun idSize(value:String):Int? {
    if(value.length>MAX_ID_BYTES || value.isBlank() || value.any{it.isISOControl()})return null
    return utf8Size(value,MAX_ID_BYTES)?.plus(4)
}
private fun labelSize(value:String):Int? {
    if(value.length>MAX_LABEL_CHARS || value.isBlank() || value.any{it.isISOControl()})return null
    return utf8Size(value,MAX_LABEL_BYTES)?.plus(4)
}
private fun threadSize(t:SavedThread):Int? {
    val ref=idSize(t.ref) ?: return null
    val space=idSize(t.space) ?: return null
    return (labelSize(t.title) ?: return null)+ref+space
}
private fun draftSize(d:SavedDraft):Int? {
    val who=threadSize(d.thread) ?: return null
    val size=utf8Size(d.text,MAX_DRAFT_BYTES) ?: return null
    if(size==0)return null
    return who+size+5 // sized draft body and recovery boolean
}
private fun readingSize(r:SavedReading):Int? {
    val a=r.anchor
    val ref=idSize(a.scope.ref) ?: return null
    val epoch=idSize(a.scope.epoch) ?: return null
    val id=idSize(a.messageId) ?: return null
    if(a.predecessors.size>MAX_NEIGHBORS || a.successors.size>MAX_NEIGHBORS ||
        a.predecessors.size+a.successors.size>MAX_NEIGHBORS)return null
    val seen=mutableSetOf(a.messageId)
    var n=ref+epoch+id+7 // offset, held flag and two neighbor counts
    for(adjacent in listOf(a.predecessors,a.successors))for(near in adjacent){
        if(!seen.add(near))return null
        n+=idSize(near) ?: return null
    }
    return n
}

/** Most recent first. A capped/invalid record is omitted whole, never silently rewritten. */
internal fun normalizeLocalResume(state:LocalResumeState):LocalResumeState {
    var partial=state.partial
    var used=HEADER_BYTES
    val active=state.active?.let{
        val n=threadSize(it)
        if(n==null){partial=true;null}else{used+=n;it}
    }
    // Reserve small reading records before filling the remaining budget with draft text.
    val read=ArrayList<SavedReading>()
    val scopes=mutableSetOf<ReadingScope>()
    for(i in 0 until minOf(state.reading.size,MAX_INPUT_RECORDS)){
        val row=state.reading[i]
        val n=readingSize(row)
        if(n==null || read.size==LOCAL_RESUME_MAX_READING || row.anchor.scope in scopes || used+n>LOCAL_RESUME_MAX_BYTES){
            partial=true;continue
        }
        scopes+=row.anchor.scope
        used+=n
        read+=row.copy(anchor=row.anchor.copy(predecessors=row.anchor.predecessors.toList(),successors=row.anchor.successors.toList()))
    }
    val saved=ArrayList<SavedDraft>()
    // One ordinary draft per thread; independent recovery text is never merged into it.
    // Keep distinct recoveries from the same origin, deduplicating only identical content.
    val keys=mutableSetOf<Triple<String,String,String?>>()
    for(i in 0 until minOf(state.drafts.size,MAX_INPUT_RECORDS)){
        val draft=state.drafts[i]
        val n=draftSize(draft)
        if(n==null || saved.size==LOCAL_RESUME_MAX_DRAFTS || used+n>LOCAL_RESUME_MAX_BYTES){
            partial=true;continue
        }
        val key=Triple(draft.thread.space,draft.thread.ref,draft.text.takeIf{draft.recovery})
        if(key in keys){partial=true;continue}
        keys+=key
        used+=n
        saved+=draft
    }
    if(state.drafts.size>MAX_INPUT_RECORDS || state.reading.size>MAX_INPUT_RECORDS)partial=true
    return LocalResumeState(active,saved,read,partial)
}

private fun DataOutputStream.sized(value:String){
    val payload=value.toByteArray(Charsets.UTF_8)
    writeInt(payload.size);write(payload)
}
private fun DataOutputStream.thread(t:SavedThread){
    sized(t.ref);sized(t.space);sized(t.title)
}
internal fun encodeLocalResume(state:LocalResumeState):ByteArray? {
    return try{
        val safe=normalizeLocalResume(state)
        val stream=ByteArrayOutputStream()
        DataOutputStream(stream).use{out->
            out.writeInt(MAGIC);out.writeShort(VERSION);out.writeBoolean(safe.partial)
            out.writeBoolean(safe.active!=null);safe.active?.let{out.thread(it)}
            out.writeByte(safe.drafts.size)
            for(d in safe.drafts){
                out.thread(d.thread);out.writeBoolean(d.recovery);out.sized(d.text)
            }
            out.writeByte(safe.reading.size)
            for(r in safe.reading){
                val a=r.anchor
                out.sized(a.scope.ref);out.sized(a.scope.epoch);out.sized(a.messageId)
                out.writeInt(a.offset);out.writeBoolean(r.held)
                out.writeByte(a.predecessors.size);a.predecessors.forEach{out.sized(it)}
                out.writeByte(a.successors.size);a.successors.forEach{out.sized(it)}
            }
        }
        if(stream.size()>LOCAL_RESUME_MAX_BYTES)null else stream.toByteArray()
    }catch(_:Exception){null}
}

private fun DataInputStream.flag():Boolean {
    val n=readUnsignedByte()
    require(n<=1)
    return n==1
}
private fun DataInputStream.count(max:Int):Int=readUnsignedByte().also{require(it<=max)}
private fun DataInputStream.sized(max:Int):String {
    val n=readInt()
    require(n in 0..max && n<=available())
    val bytes=ByteArray(n)
    readFully(bytes)
    return Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
}
private fun DataInputStream.thread()=SavedThread(sized(MAX_ID_BYTES),sized(MAX_ID_BYTES),sized(MAX_LABEL_BYTES))

/** Reject bad UTF-8, negative/oversized lengths, invalid records, extra bytes and unknown versions. */
internal fun decodeLocalResume(bytes:ByteArray):LocalResumeState? {
    if(bytes.size !in HEADER_BYTES..LOCAL_RESUME_MAX_BYTES)return null
    return try{
        DataInputStream(ByteArrayInputStream(bytes)).use{input->
            if(input.readInt()!=MAGIC || input.readUnsignedShort()!=VERSION)return null
            val partial=input.flag()
            val active=if(input.flag())input.thread()else null
            val drafts=List(input.count(LOCAL_RESUME_MAX_DRAFTS)){
                val thread=input.thread()
                val recovery=input.flag()
                val draft=input.sized(MAX_DRAFT_BYTES)
                SavedDraft(thread,draft,recovery)
            }
            val reading=List(input.count(LOCAL_RESUME_MAX_READING)){
                val scope=ReadingScope(input.sized(MAX_ID_BYTES),input.sized(MAX_ID_BYTES))
                val id=input.sized(MAX_ID_BYTES)
                val offset=input.readInt()
                val held=input.flag()
                val prior=List(input.count(MAX_NEIGHBORS)){input.sized(MAX_ID_BYTES)}
                val next=List(input.count(MAX_NEIGHBORS-prior.size)){input.sized(MAX_ID_BYTES)}
                SavedReading(ReadingAnchor(scope,id,offset,prior,next),held)
            }
            require(input.read()==-1)
            val state=LocalResumeState(active,drafts,reading,partial)
            state.takeIf{normalizeLocalResume(it)==it}
        }
    }catch(_:Exception){null}
}
