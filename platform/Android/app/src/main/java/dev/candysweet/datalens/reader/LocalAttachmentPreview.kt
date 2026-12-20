package dev.candysweet.datalens.reader

import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.Locale

internal const val LOCAL_ATTACHMENT_PREVIEW_LIMIT = 32 * 1024
internal const val LOCAL_ATTACHMENT_DISPLAY_LIMIT = 6 * 1024
internal const val LOCAL_ATTACHMENT_DISPLAY_LINES = 96

internal sealed interface LocalAttachmentPreview {
    data class Text(val value:String,val truncated:Boolean=false):LocalAttachmentPreview
    data object TooLarge:LocalAttachmentPreview
    data object NotUtf8:LocalAttachmentPreview
    data object Unavailable:LocalAttachmentPreview
}

/** This flag never authorizes I/O by itself. It only decides whether to show the local preview control. */
internal fun canPreviewLocalAttachment(clip:Clip):Boolean {
    val suffix=clip.name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    return suffix in setOf("txt","md","markdown") &&
        (clip.bytes == -1L || clip.bytes in 0..LOCAL_ATTACHMENT_PREVIEW_LIMIT.toLong())
}

internal fun localAttachmentLabel(raw:String?):String {
    val label=raw.orEmpty().take(256).filterNot{
        it.isISOControl() || it in '\u202A'..'\u202E' || it in '\u2066'..'\u2069' ||
            it=='\u200E' || it=='\u200F' || it=='\u061C' || it=='\u2028' || it=='\u2029'
    }.trim()
    val safe=if(label.lastOrNull()?.let(Character::isHighSurrogate)==true)label.dropLast(1)else label
    return safe.ifBlank{"附件"}
}

/** Read bounded UTF-8 text or reject; never truncate, interpret, append to a prompt, or keep the input buffer. */
internal fun readLocalAttachmentPreview(input:InputStream,cancelled:()->Boolean={false}):LocalAttachmentPreview {
    val b=ByteArray(LOCAL_ATTACHMENT_PREVIEW_LIMIT+1)
    try{
        var n=0
        while(n<b.size){
            if(cancelled())return LocalAttachmentPreview.Unavailable
            val got=input.read(b,n,b.size-n)
            if(got<0)break
            if(got==0)return LocalAttachmentPreview.Unavailable
            n+=got
        }
        if(cancelled())return LocalAttachmentPreview.Unavailable
        if(n==b.size)return LocalAttachmentPreview.TooLarge
        val text=runCatching{
            Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(b,0,n)).toString()
        }.getOrNull() ?: return LocalAttachmentPreview.NotUtf8
        if(text.any{it.isISOControl() && it!='\t' && it!='\r' && it!='\n'})return LocalAttachmentPreview.NotUtf8
        val plain=text.removePrefix("\uFEFF")
        var end=minOf(plain.length,LOCAL_ATTACHMENT_DISPLAY_LIMIT)
        var lines=1
        for(i in 0 until end){
            val ch=plain[i]
            val lineBreak=ch=='\n' || (ch=='\r' && plain.getOrNull(i+1)!='\n')
            if(lineBreak && ++lines>LOCAL_ATTACHMENT_DISPLAY_LINES){end=i;break}
        }
        if(end in 1 until plain.length && Character.isHighSurrogate(plain[end-1]) && Character.isLowSurrogate(plain[end]))end--
        return LocalAttachmentPreview.Text(plain.substring(0,end),end!=plain.length)
    }finally{b.fill(0)}
}
