package dev.candysweet.datalens.reader

/** Match positions in raw messages, using the same UTF-16 coordinates as native TextView spans. */
internal data class CurrentFindHit(
    val scope:ReadingScope, val messageId:String, val start:Int, val end:Int, val matched:String,
)
internal data class CurrentFindResult(
    val scope:ReadingScope, val query:String, val hits:List<CurrentFindHit>, val partial:Boolean,
)

internal const val CURRENT_FIND_MAX_QUERY=128
private const val MAX_FIND_MESSAGES=50
private const val MAX_FIND_SCAN=320_000
private const val MAX_FIND_HITS=200

private fun Bubble.isFindable()=owner=="user" || owner=="assistant"
private fun Char.findFold()=uppercaseChar().lowercaseChar()
private fun String.isFindBoundary(at:Int) =
    at==0 || at==length || !(this[at-1].isHighSurrogate() && this[at].isLowSurrogate())

/**
 * Literal, simple case-insensitive search of the text already loaded for one conversation.
 * Keep the newest bounded slice, publish in transcript/offset order, and never pick a result.
 * A cancelled computation returns null; UI callers must also discard any superseded request.
 */
internal fun findCurrentConversation(
    transcript:Transcript, query:String, cancelled:()->Boolean={Thread.currentThread().isInterrupted},
):CurrentFindResult? {
    if(cancelled())return null
    val scope=transcript.readingScope()
    if(query.length>CURRENT_FIND_MAX_QUERY)return CurrentFindResult(scope,query,emptyList(),true)
    if(query.isBlank())return CurrentFindResult(scope,query,emptyList(),false)

    val loaded=transcript.bubbles.takeLast(MAX_FIND_MESSAGES)
    val counts=loaded.groupingBy{it.id}.eachCount()
    val searchable=loaded.filter{it.id.isNotBlank() && counts[it.id]==1 && it.isFindable()}
    var remaining=MAX_FIND_SCAN
    var partial=loaded.size<transcript.bubbles.size
    val slices=ArrayList<Pair<Bubble,Int>>(searchable.size)
    for(message in searchable.asReversed()){
        if(cancelled())return null
        val text=message.text
        if(text.isEmpty())continue
        if(remaining==0){partial=true;break}
        var start=(text.length-remaining).coerceAtLeast(0)
        if(!text.isFindBoundary(start))start++
        if(start>0)partial=true
        remaining-=text.length-start
        if(start<text.length)slices.add(message to start)
    }
    val pattern=CharArray(query.length){query[it].findFold()}
    val fallback=IntArray(pattern.size)
    var shared=0
    for(i in 1 until pattern.size){
        while(shared>0 && pattern[shared]!=pattern[i])shared=fallback[shared-1]
        if(pattern[shared]==pattern[i])shared++
        fallback[i]=shared
    }
    val hits=ArrayList<CurrentFindHit>()
    for((message,from) in slices.asReversed()){
        if(cancelled())return null
        val text=message.text
        var length=0
        for(i in from until text.length){
            if(((i-from) and 511)==0 && cancelled())return null
            val symbol=text[i].findFold()
            while(length>0 && pattern[length]!=symbol)length=fallback[length-1]
            if(pattern[length]==symbol)length++
            if(length==pattern.size){
                val end=i+1
                val start=end-length
                if(text.isFindBoundary(start) && text.isFindBoundary(end)){
                    if(hits.size==MAX_FIND_HITS){
                        return if(cancelled())null else CurrentFindResult(scope,query,hits,true)
                    }
                    hits.add(CurrentFindHit(scope,message.id,start,end,text.substring(start,end)))
                    length=0 // Non-overlapping find-next occurrences, as in a text editor.
                }else length=fallback[length-1]
            }
        }
    }
    return if(cancelled())null else CurrentFindResult(scope,query,hits,partial)
}

/** Recheck before a deferred View action: do not highlight a reused ID or stale text range. */
internal fun validCurrentFindHit(transcript:Transcript,query:String,hit:CurrentFindHit):Boolean {
    if(hit.scope!=transcript.readingScope() || hit.messageId.isBlank() ||
        query.length>CURRENT_FIND_MAX_QUERY || query.isBlank())return false
    val message=transcript.bubbles.takeLast(MAX_FIND_MESSAGES).singleOrNull{it.id==hit.messageId}
        ?.takeIf{it.isFindable()} ?: return false
    val text=message.text
    if(hit.start<0 || hit.start>=hit.end || hit.end>text.length ||
        hit.end-hit.start!=query.length || hit.matched.length!=query.length ||
        !text.isFindBoundary(hit.start) || !text.isFindBoundary(hit.end))return false
    return text.regionMatches(hit.start,hit.matched,0,query.length) &&
        query.indices.all{query[it].findFold()==hit.matched[it].findFold()}
}
