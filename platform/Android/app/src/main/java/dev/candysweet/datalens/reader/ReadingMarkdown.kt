package dev.candysweet.datalens.reader

/** Small offline Markdown reader, deliberately not a CommonMark engine or an HTML/URL renderer. */
internal sealed interface ReadingBlock {
    data class Text(val text:String):ReadingBlock
    data class Heading(val level:Int,val text:String):ReadingBlock
    data class Quote(val text:String):ReadingBlock
    data class Item(val marker:String,val text:String):ReadingBlock
    data class Code(val language:String,val exact:String):ReadingBlock
}
internal enum class ReadingStyle { PLAIN, STRONG, CODE }
internal data class ReadingRun(val text:String,val style:ReadingStyle)
internal data class ReadingDocument(val raw:String,val blocks:List<ReadingBlock>,val formatted:Boolean)
private data class ReadingLine(val offset:Int,val after:Int,val display:String)

private val headingPattern=Regex("""^ {0,3}(#{1,6})[ \t]+(.+)$""")
private val quotePattern=Regex("""^ {0,3}>[ \t]?(.*)$""")
private val itemPattern=Regex("""^ {0,3}([-+*]|\d{1,4}[.)])[ \t]+(.+)$""")
private val fencePattern=Regex("""^ {0,3}(`{3,32}|~{3,32})[ \t]*([A-Za-z0-9_+.-]{0,24})[ \t]*$""")
private val inlinePattern=Regex("""(?<!\\)\*\*([^*\r\n]{1,160})\*\*|(?<!\\)`([^`\r\n]{1,160})`""")

internal fun readingRuns(text:String):List<ReadingRun> {
    val out=mutableListOf<ReadingRun>()
    var at=0
    for(match in inlinePattern.findAll(text)) {
        if(out.size>=80)return listOf(ReadingRun(text,ReadingStyle.PLAIN))
        if(match.range.first>at)out+=ReadingRun(text.substring(at,match.range.first),ReadingStyle.PLAIN)
        val bold=match.groups[1]?.value
        out+=ReadingRun(bold ?: checkNotNull(match.groups[2]).value,if(bold!=null)ReadingStyle.STRONG else ReadingStyle.CODE)
        at=match.range.last+1
    }
    if(at<text.length)out+=ReadingRun(text.substring(at),ReadingStyle.PLAIN)
    return out
}

internal fun readingDocument(source:String):ReadingDocument {
    fun plain()=ReadingDocument(source,listOf(ReadingBlock.Text(source)),false)
    if(source.length>24_576)return plain()
    val lines=mutableListOf<ReadingLine>()
    var at=0
    while(at<source.length) {
        val newline=source.indexOf('\n',at)
        val end=if(newline<0)source.length else newline
        val after=if(newline<0)end else end+1
        lines+=ReadingLine(at,after,source.substring(at,end).removeSuffix("\r"))
        if(lines.size>768)return plain()
        at=after
    }
    val blocks=mutableListOf<ReadingBlock>()
    var formatted=false
    var i=0
    val paragraph=mutableListOf<String>()
    fun flushParagraph(){
        if(paragraph.isEmpty())return
        val words=paragraph.joinToString("\n")
        val candidate=words.trim('\n')
        if(candidate.isNotBlank()) {
            blocks+=ReadingBlock.Text(candidate)
            formatted=formatted || readingRuns(candidate).any{it.style!=ReadingStyle.PLAIN}
        }
        paragraph.clear()
    }
    while(i<lines.size) {
        if(blocks.size>95)return plain()
        val line=lines[i]
        val fence=fencePattern.matchEntire(line.display)
        val head=headingPattern.matchEntire(line.display)
        val quote=quotePattern.matchEntire(line.display)
        val item=itemPattern.matchEntire(line.display)
        when {
            fence!=null -> {
                val opening=fence.groupValues[1]
                val end=(i+1 until lines.size).firstOrNull { j ->
                    val text=lines[j].display
                    val noIndent=text.trimStart(' ')
                    val closing=noIndent.trimEnd(' ','\t')
                    text.length-noIndent.length<=3 && closing.length>=opening.length && closing.all{it==opening[0]}
                } ?: return plain() // a partial reply is not promoted to a code card
                flushParagraph()
                blocks+=ReadingBlock.Code(fence.groupValues[2],source.substring(line.after,lines[end].offset))
                formatted=true
                i=end+1
            }
            head!=null -> {
                flushParagraph()
                blocks+=ReadingBlock.Heading(head.groupValues[1].length,head.groupValues[2])
                formatted=true
                i++
            }
            quote!=null -> {
                flushParagraph()
                val quoted=mutableListOf<String>()
                while(i<lines.size) {
                    val q=quotePattern.matchEntire(lines[i].display) ?: break
                    quoted+=q.groupValues[1];i++
                }
                blocks+=ReadingBlock.Quote(quoted.joinToString("\n"))
                formatted=true
            }
            item!=null -> {
                flushParagraph()
                val marker=item.groupValues[1]
                blocks+=ReadingBlock.Item(if(marker.length==1)"\u2022" else marker,item.groupValues[2])
                formatted=true
                i++
            }
            else -> {
                paragraph+=line.display
                i++
            }
        }
    }
    flushParagraph()
    return if(formatted && blocks.size<=96)ReadingDocument(source,blocks,true) else plain()
}
