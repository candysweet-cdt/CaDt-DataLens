package dev.candysweet.datalens.reader

internal const val DRAFT_UTF8_CEILING=32_768
internal const val LARGE_PASTE_THRESHOLD=1_000
internal const val PASTE_MAX_ITEMS=8
private const val PREVIEW_CHARS=1_200

internal data class PasteEdit(val text:String,val start:Int,val end:Int)
internal sealed interface PastePlan {
    data object Empty:PastePlan
    data class Inline(val edit:PasteEdit):PastePlan
    data class Preview(val edit:PasteEdit,val excerpt:String,val chars:Int):PastePlan
    data class Blocked(val excerpt:String,val reason:PasteIssue):PastePlan
}
internal enum class PasteIssue { TOO_LARGE, TOO_MANY_ITEMS, NON_TEXT }
internal data class PasteUndo(
    val slot:DraftSlot,val before:String,val start:Int,val end:Int,val expected:String,
) {
    fun accepts(currentSlot:DraftSlot,current:String)=slot==currentSlot && expected==current
}

private class Utf8DraftBudget {
    private var remaining=DRAFT_UTF8_CEILING
    private var high=false
    fun read(value:CharSequence,start:Int,end:Int):Boolean {
        for(i in start until end){
            val c=value[i]
            if(high){
                high=false
                if(c.isLowSurrogate()){remaining-=4;if(remaining<0)return false;continue}
                remaining-=3
            }
            when{
                c.isHighSurrogate()->high=true
                c.code<128->remaining--
                c.code<2048->remaining-=2
                else->remaining-=3
            }
            if(remaining<0)return false
        }
        return true
    }
    fun endsInBudget()=remaining>=if(high)3 else 0
}

/** Before accepting a native edit, avoid copying or UTF-8-encoding an unbounded IME payload. */
internal fun fitsDraftReplacement(
    dest:CharSequence,ds:Int,de:Int,insert:CharSequence,start:Int,end:Int,
):Boolean {
    if(ds !in 0..de || de>dest.length || start !in 0..end || end>insert.length)return false
    if(ds.toLong()+end-start+dest.length-de>DRAFT_UTF8_CEILING)return false
    val counter=Utf8DraftBudget()
    return counter.read(dest,0,ds) && counter.read(insert,start,end) &&
        counter.read(dest,de,dest.length) && counter.endsInBudget()
}

private fun cutsSurrogate(s:String,at:Int)=at in 1 until s.length && s[at-1].isHighSurrogate() && s[at].isLowSurrogate()
private fun safeRange(text:String,start:Int,end:Int):Pair<Int,Int> {
    var lo=minOf(start,end).coerceIn(0,text.length)
    var hi=maxOf(start,end).coerceIn(0,text.length)
    if(lo==hi && cutsSurrogate(text,lo))return Pair(lo+1,hi+1)
    if(cutsSurrogate(text,lo))lo--
    if(cutsSurrogate(text,hi))hi++
    return Pair(lo,hi)
}

private fun excerpt(parts:List<CharSequence>):String {
    val preview=StringBuilder(PREVIEW_CHARS)
    for((i,p) in parts.withIndex()){
        if(preview.length>=PREVIEW_CHARS)break
        if(i>0)preview.append('\n')
        var n=minOf(PREVIEW_CHARS-preview.length,p.length)
        if(n in 1 until p.length && p[n-1].isHighSurrogate() && p[n].isLowSurrogate())n--
        for(j in 0 until n)preview.append(p[j])
    }
    return preview.toString()
}

/** Local decision only: neither saves files nor creates an uploaded attachment. */
internal fun planLocalPaste(
    existing:String,start:Int,end:Int,parts:List<CharSequence>,
):PastePlan {
    if(parts.isEmpty() || (parts.size==1 && parts.first().isEmpty()))return PastePlan.Empty
    if(parts.size>PASTE_MAX_ITEMS)return PastePlan.Blocked(excerpt(parts.take(1)),PasteIssue.TOO_MANY_ITEMS)
    val total=parts.sumOf{it.length.toLong()}+(parts.size-1)
    if(total>DRAFT_UTF8_CEILING)return PastePlan.Blocked(excerpt(parts),PasteIssue.TOO_LARGE)
    val (lo,hi)=safeRange(existing,start,end)
    val inserted=buildString(total.toInt()){
        parts.forEachIndexed{i,text->if(i>0)append('\n');append(text)}
    }
    if(!fitsDraftReplacement(existing,lo,hi,inserted,0,inserted.length))
        return PastePlan.Blocked(excerpt(parts),PasteIssue.TOO_LARGE)
    val edit=PasteEdit(inserted,lo,hi)
    return if(total>LARGE_PASTE_THRESHOLD)PastePlan.Preview(edit,excerpt(parts),total.toInt()) else PastePlan.Inline(edit)
}
