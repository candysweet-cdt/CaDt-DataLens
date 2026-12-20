package dev.candysweet.datalens.reader

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.os.CancellationSignal
import android.os.Handler
import android.os.ParcelFileDescriptor
import android.os.Process
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.text.format.Formatter
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.io.Closeable
import java.lang.ref.WeakReference
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** One provider call at a time across activities, with no growing queue or per-pick thread. */
private object AttachmentReadPool {
    private val reader=ThreadPoolExecutor(0,1,15,TimeUnit.SECONDS,SynchronousQueue<Runnable>()){r->
        Thread(r,"DataLens-local-attachment").apply{isDaemon=true}
    }
    private val canceler=ThreadPoolExecutor(0,1,15,TimeUnit.SECONDS,ArrayBlockingQueue<Runnable>(1)){r->
        Thread(r,"DataLens-local-attachment-cancel").apply{isDaemon=true}
    }
    fun start(task:(AttachmentReadLease)->Unit):AttachmentReadLease?{
        val lease=AttachmentReadLease()
        return try{reader.execute{if(!lease.cancelled)task(lease)};lease}catch(_:RejectedExecutionException){null}
    }
    fun closeLater(task:()->Unit){
        try{canceler.execute{task()}}catch(_:RejectedExecutionException){/* no growing cleanup queue */}
    }
}

private class AttachmentReadLease {
    val signal=CancellationSignal()
    private val stopped=AtomicBoolean(false)
    private val active=AtomicReference<Closeable?>()
    val cancelled get()=stopped.get()
    fun track(source:Closeable):Boolean {
        if(cancelled)return false
        if(!active.compareAndSet(null,source))return false
        return !cancelled
    }
    fun untrack(source:Closeable){active.compareAndSet(source,null)}
    fun cancel(){
        if(!stopped.compareAndSet(false,true))return
        AttachmentReadPool.closeLater{
            runCatching { active.getAndSet(null)?.close() }
            runCatching { signal.cancel() }
        }
    }
}

private fun hasDocumentReadGrant(context:Context,uri:Uri,lease:AttachmentReadLease):Boolean =
    !lease.cancelled && DocumentsContract.isDocumentUri(context,uri) &&
        context.checkUriPermission(uri,Process.myPid(),Process.myUid(),Intent.FLAG_GRANT_READ_URI_PERMISSION)==PackageManager.PERMISSION_GRANTED

private fun metadata(context:Context,uri:Uri,lease:AttachmentReadLease):Clip? {
    if(!hasDocumentReadGrant(context,uri,lease))return null
    return context.contentResolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE),null,null,null,lease.signal)
        ?.use { row->
            if(lease.cancelled || !row.moveToFirst())return@use null
            val name=row.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val size=row.getColumnIndex(OpenableColumns.SIZE)
            val raw=if(name>=0)row.getString(name) else null
            val bytes=if(size>=0 && !row.isNull(size)) row.getLong(size).coerceAtLeast(-1) else -1
            Clip(localAttachmentLabel(raw),bytes)
        }
}

private fun preview(context:Context,uri:Uri,lease:AttachmentReadLease):LocalAttachmentPreview? {
    if(!hasDocumentReadGrant(context,uri,lease))return null
    val fd=context.contentResolver.openFileDescriptor(uri,"r",lease.signal) ?: return null
    return ParcelFileDescriptor.AutoCloseInputStream(fd).use{input->
        if(!lease.track(input))return@use null
        try{readLocalAttachmentPreview(input){lease.cancelled}}
        finally{lease.untrack(input)}
    }
}

/** Owns only an explicit, temporary single-URI selection. A draft receives Clip metadata, never this URI or its text. */
internal class AttachmentReview(
    private val host:Activity,
    private val handler:Handler,
    private val ui:()->StudioViews,
    private val slot:()->DraftSlot,
    private val canAdd:()->Boolean,
    private val add:(Clip)->Unit,
) {
    private class Selection(val pick:AttachmentPick,val uri:Uri){
        var clip:Clip?=null
        var dialog:AlertDialog?=null
        var previewText:TextView?=null
        var lease:AttachmentReadLease?=null
        var timeout:Runnable?=null
    }
    private var state:Selection?=null
    val busy get()=state!=null
    private val app=host.applicationContext

    fun begin(pick:AttachmentPick,uri:Uri){
        if(state!=null || !canAdd() || pick.slot!=slot() || host.isFinishing || host.isDestroyed)return
        val owner=Selection(pick,uri)
        state=owner
        dispatch(owner,::metadata){ current,clip->
            if(clip==null){dismiss(current);Toast.makeText(host,"暂时无法读取文件名和大小",Toast.LENGTH_SHORT).show()}
            else show(current,clip)
        }
    }

    fun clear(){state?.let{dismiss(it)}}
    private fun isCurrent(s:Selection)=s===state && s.pick.slot==slot() && !host.isDestroyed && !host.isFinishing

    private fun dismiss(s:Selection,hide:Boolean=true){
        if(state!==s)return
        state=null
        s.timeout?.let(handler::removeCallbacks);s.timeout=null
        s.lease?.cancel();s.lease=null
        s.previewText?.text=null;s.previewText=null
        val popup=s.dialog;s.dialog=null
        if(hide)popup?.dismiss()
        s.clip=null
    }

    private fun show(s:Selection,clip:Clip){
        if(!isCurrent(s))return
        s.clip=clip
        val design=ui()
        val contents=design.column().apply{design.pad(this,16,8)}
        contents.addView(design.inkLabel(clip.name,16,design.ink,true).apply{maxLines=2},-1,-2)
        val size=if(clip.bytes>=0)Formatter.formatShortFileSize(host,clip.bytes) else "大小未知"
        contents.addView(design.inkLabel(size+" · 只登记文件名和大小，不上传正文",13,design.faint).apply{design.pad(this,0,7)},-1,-2)
        val previewText=design.inkLabel("",14).apply{
            typeface=Typeface.MONOSPACE
            // No WebView, auto-links, external fetches, copying, or text entry for provider content.
            autoLinkMask=0;linksClickable=false;setTextIsSelectable(false)
        }
        val previewArea=ScrollView(host).apply{
            visibility=android.view.View.GONE
            addView(previewText,-1,-2)
        }
        contents.addView(previewArea,-1,design.d(156))
        s.previewText=previewText
        val builder=AlertDialog.Builder(host).setTitle("确认附件").setView(contents).setNegativeButton("取消",null)
            .setPositiveButton("添加引用"){_,_->
                if(isCurrent(s)&&canAdd())s.clip?.let(add)
            }
        val enabled=canPreviewLocalAttachment(clip)
        if(enabled)builder.setNeutralButton("查看原文",null)
        val popup=builder.create()
        s.dialog=popup
        popup.setOnDismissListener { dismiss(s,hide=false) }
        popup.show()
        if(enabled){
            val button=popup.getButton(AlertDialog.BUTTON_NEUTRAL)
            button.setOnClickListener {
                if(!isCurrent(s) || s.dialog?.isShowing!=true || s.lease!=null)return@setOnClickListener
                previewArea.visibility=android.view.View.VISIBLE
                previewText.text="读取中…"
                button.isEnabled=false
                dispatch(s,::preview){ current,outcome->
                    val isText=outcome is LocalAttachmentPreview.Text
                    current.previewText?.text=when(outcome){
                        is LocalAttachmentPreview.Text -> if(outcome.truncated)outcome.value+"\n\n（预览已截短）"
                            else outcome.value.ifEmpty{"（空文件）"}
                        LocalAttachmentPreview.TooLarge -> "文件超过 32 KiB，未显示正文。"
                        LocalAttachmentPreview.NotUtf8 -> "不是可安全显示的 UTF-8 文本。"
                        else -> "暂时无法查看原文。"
                    }
                    if(isText)current.dialog?.getButton(AlertDialog.BUTTON_NEUTRAL)?.visibility=android.view.View.GONE
                    else current.dialog?.getButton(AlertDialog.BUTTON_NEUTRAL)?.isEnabled=true
                }
            }
        }
    }

    /** Worker captures only the selected URI and process resolver; an invalidated Activity is not kept alive by I/O. */
    private fun <T> dispatch(s:Selection,work:(Context,Uri,AttachmentReadLease)->T?,
                              deliver:AttachmentReview.(Selection,T?)->Unit){
        if(!isCurrent(s) || s.lease!=null)return
        val weak=WeakReference(this)
        val uiHandler=handler
        val content=app
        val token=s.pick
        val uri=s.uri
        val lease=AttachmentReadPool.start{ job->
            val value=try{work(content,uri,job)}catch(_:Exception){null}
            if(!job.cancelled)uiHandler.post{weak.get()?.finish(token,job,value,deliver)}
        }
        if(lease==null){deliver(s,null);return}
        s.lease=lease
        val expire=Runnable {
            val active=state
            if(active===s && active.lease===lease){
                active.lease=null;active.timeout=null;lease.cancel()
                if(isCurrent(active))deliver(active,null)
            }
        }
        s.timeout=expire
        handler.postDelayed(expire,4200)
    }

    private fun <T> finish(token:AttachmentPick,job:AttachmentReadLease,result:T?,
                            deliver:AttachmentReview.(Selection,T?)->Unit){
        val s=state ?: return
        if(s.pick!==token || s.lease!==job || job.cancelled || !isCurrent(s))return
        s.timeout?.let(handler::removeCallbacks);s.timeout=null
        s.lease=null
        deliver(s,result)
    }
}
