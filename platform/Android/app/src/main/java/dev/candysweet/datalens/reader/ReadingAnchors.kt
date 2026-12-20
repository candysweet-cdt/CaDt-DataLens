package dev.candysweet.datalens.reader

internal data class ReadingScope(val ref:String,val epoch:String)
internal fun Transcript.readingScope()=ReadingScope(ref,epoch)

internal data class TurnOutlineRow(val messageId:String,val number:Int,val title:String)
internal data class ReadingRow(val messageId:String,val top:Int)
internal data class ReadingSeek(val messageId:String,val scrollY:Int,val isFallback:Boolean)

internal data class ReadingAnchor(
    val scope:ReadingScope,
    val messageId:String,
    val offset:Int,
    internal val predecessors:List<String>,
    internal val successors:List<String>
)

private const val MAX_READING_ROWS=50
private const val TITLE_SCAN_LIMIT=512
private const val TITLE_CODE_POINTS=56
private val markdownHeadingPrefix=Regex("^#{1,6} +(?=\\S)")

/** The outline is deliberately local to the loaded history, not a claim about remote history. */
internal fun turnOutline(v:Transcript):List<TurnOutlineRow> {
    val loaded=v.bubbles.takeLast(MAX_READING_ROWS)
    val counts=loaded.groupingBy{it.id}.eachCount()
    return loaded.asSequence()
        .filter{it.owner=="user" && it.id.isNotBlank() && counts[it.id]==1}
        .mapIndexed{index,b->TurnOutlineRow(b.id,index+1,outlineTitle(b))}
        .toList()
}

private fun outlineTitle(b:Bubble):String {
    val clean=StringBuilder()
    var at=0
    var pendingSpace=false
    while(at<b.text.length && at<TITLE_SCAN_LIMIT){
        val symbol=b.text.codePointAt(at)
        at+=Character.charCount(symbol)
        if(symbol==10 || symbol==13){
            if(clean.isNotEmpty())break
            continue
        }
        if(Character.isWhitespace(symbol) || Character.isSpaceChar(symbol)){
            pendingSpace=clean.isNotEmpty()
            continue
        }
        if(Character.isISOControl(symbol) || symbol in 0x202a..0x202e || symbol in 0x2066..0x2069 ||
            symbol in 0x200e..0x200f || symbol==0x061c)continue
        if(pendingSpace)clean.append(' ')
        pendingSpace=false
        clean.appendCodePoint(symbol)
    }
    val title=clean.toString().replaceFirst(markdownHeadingPrefix,"").trim()
    if(title.isBlank())return if(b.clips.isNotEmpty())"附件" else "空白消息"
    if(title.codePointCount(0,title.length)<=TITLE_CODE_POINTS)return title
    return title.substring(0,title.offsetByCodePoints(0,TITLE_CODE_POINTS)).trimEnd()+"…"
}

private fun orderedReadingRows(rows:List<ReadingRow>):List<ReadingRow> {
    // Callers pass measured, attached message views, in transcript order.
    val limited=rows.takeLast(MAX_READING_ROWS).filter{it.top>=0 && it.messageId.isNotBlank()}
    val counts=limited.groupingBy{it.messageId}.eachCount()
    return limited.filter{counts[it.messageId]==1}.sortedBy{it.top}
}

/** Scroll offsets are content coordinates; do not subtract ScrollView.scrollY from row tops. */
internal fun captureReadingAnchor(scope:ReadingScope,scrollY:Int,rows:List<ReadingRow>):ReadingAnchor? {
    val ordered=orderedReadingRows(rows)
    if(ordered.isEmpty())return null
    val y=scrollY.coerceAtLeast(0)
    val i=ordered.indexOfLast{it.top<=y}.coerceAtLeast(0)
    val row=ordered[i]
    return ReadingAnchor(scope,row.messageId,y-row.top,
        ordered.subList(0,i).asReversed().map{it.messageId},
        ordered.subList(i+1,ordered.size).map{it.messageId})
}

/** No title / ordinal matching. On deletion, prefer the nearest earlier surviving old ID. */
internal fun resolveReadingAnchor(scope:ReadingScope,anchor:ReadingAnchor,rows:List<ReadingRow>):ReadingSeek? {
    if(scope!=anchor.scope)return null
    val ordered=orderedReadingRows(rows)
    val current=ordered.associateBy{it.messageId}
    current[anchor.messageId]?.let{row->
        // Raw/rendered content can shrink past the saved pixel offset. Keep the same
        // message before the next distinct measured top; the last row has no such bound.
        val next=ordered.firstOrNull{it.top>row.top}
        val bottom=next?.let{(it.top-1).toLong()} ?: Int.MAX_VALUE.toLong()
        val y=(row.top.toLong()+anchor.offset).coerceIn(0,bottom).toInt()
        return ReadingSeek(row.messageId,y,false)
    }
    fun survivor(before:List<String>)=before.asSequence().take(MAX_READING_ROWS).firstNotNullOfOrNull(current::get)
    val neighbor=survivor(anchor.predecessors) ?: survivor(anchor.successors) ?: return null
    return ReadingSeek(neighbor.messageId,neighbor.top,true)
}

/** A deferred outline click is inert if the visible transcript has changed. */
internal fun seekReadingTurn(scope:ReadingScope,expectedScope:ReadingScope,messageId:String,rows:List<ReadingRow>):ReadingSeek? {
    if(scope!=expectedScope)return null
    val row=orderedReadingRows(rows).firstOrNull{it.messageId==messageId} ?: return null
    return ReadingSeek(row.messageId,row.top,false)
}
