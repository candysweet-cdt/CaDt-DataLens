package dev.candysweet.datalens.reader

import android.app.Activity
import android.app.AlertDialog
import android.content.res.Configuration
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.io.Closeable
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.*
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLException

/** Separate, explicitly operated test APK. Its only endpoint is one operator-entered synthetic host. */
class FixtureLanActivity:Activity() {
    private lateinit var u:StudioViews
    private lateinit var page:LinearLayout
    private val gen=AtomicLong()
    private data class ActiveLease(val lease:ReadLease,val route:ApprovedWifiNetwork?)
    private val active=ConcurrentHashMap.newKeySet<ActiveLease>()
    private val io=ThreadPoolExecutor(1,2,10,TimeUnit.SECONDS,ArrayBlockingQueue(1),ThreadPoolExecutor.DiscardOldestPolicy())
    private val ui=Handler(Looper.getMainLooper())
    @Volatile private var foreground=false
    private var source:FixtureLanConfig?=null
    @Volatile private var wifi:ApprovedWifiNetwork?=null
    private var wifiWatch:Closeable?=null
    private var wifiExpiry:Runnable?=null
    private var catalog:RemoteCatalog?=null
    private var selected:ThreadRef?=null
    private var snap:RemoteSnapshot?=null
    private var ticketMode="未连接"
    private var text:TextView?=null
    private var chip:TextView?=null
    private var scroller:ScrollView?=null
    private var narrowList=false
    private var running=false
    private var resetUiOnResume=false
    private var listBack:Any?=null
    private data class Retained(val source:FixtureLanConfig?,val catalog:RemoteCatalog?,val thread:ThreadRef?,val snap:RemoteSnapshot?,val wifi:ApprovedWifiNetwork?)
    override fun onCreate(savedInstanceState:Bundle?) {
        super.onCreate(savedInstanceState)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        u=StudioViews(this,false)
        @Suppress("DEPRECATION") val remembered=lastNonConfigurationInstance as? Retained
        if(remembered!=null){
            source=remembered.source;catalog=remembered.catalog;selected=remembered.thread;snap=remembered.snap;wifi=remembered.wifi
            ticketMode=if(source==null)"未连接" else "已暂停 · 手动续接"
        }
        render()
    }
    override fun onResume(){
        super.onResume();foreground=true
        if(resetUiOnResume){resetUiOnResume=false;render()}
        watchWifi();refresh()
    }
    override fun onPause(){
        foreground=false;cancel();dropWifiWatch()
        if(wifi!=null){
            wifi=null;source=null;catalog=null;selected=null;snap=null
            ticketMode="同段试验已结束 · 需重新授权";resetUiOnResume=true
        }else ticketMode="已暂停 · 手动续接"
        super.onPause()
    }
    override fun onDestroy(){registerListBack(false);cancel();dropWifiWatch();source=null;io.shutdownNow();super.onDestroy()}
    @Suppress("DEPRECATION")
    override fun onRetainNonConfigurationInstance():Any = if(wifi!=null)Retained(null,null,null,null,null) else Retained(source,catalog,selected,snap,null)
    private fun registerListBack(enabled:Boolean){
        if(android.os.Build.VERSION.SDK_INT<33)return
        val old=listBack as? android.window.OnBackInvokedCallback
        if(enabled && old==null){
            val created=android.window.OnBackInvokedCallback{narrowList=false;render()}
            onBackInvokedDispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,created)
            listBack=created
        }else if(!enabled && old!=null){
            onBackInvokedDispatcher.unregisterOnBackInvokedCallback(old)
            listBack=null
        }
    }
    @Suppress("DEPRECATION")
    override fun onBackPressed(){if(narrowList){narrowList=false;render()}else super.onBackPressed()}
    private fun dropWifiWatch(){
        wifiWatch?.close();wifiWatch=null
        wifiExpiry?.let{ui.removeCallbacks(it)};wifiExpiry=null
    }
    private fun revokeWifi(route:ApprovedWifiNetwork){
        // Network callbacks close this route's in-flight sockets before queuing UI cleanup.
        if(wifi===route)for(r in active){if(r.route===route)r.lease.close()}
        ui.post {
            if(wifi===route && !isDestroyed && !isFinishing){
                forget();ticketMode="同段授权到期或 Wi-Fi 已变化";refresh()
            }
        }
    }
    private fun watchWifi():Boolean {
        dropWifiWatch()
        val route=wifi ?: return true
        val remaining=route.remainingMs()
        if(!foreground || remaining<=0 || !runCatching{route.matchesLink()}.getOrDefault(false)){
            revokeWifi(route);return false
        }
        wifiWatch=runCatching{route.watch{revokeWifi(route)}}.getOrElse{revokeWifi(route);return false}
        wifiExpiry=Runnable{revokeWifi(route)}.also {ui.postDelayed(it,remaining)}
        return true
    }
    private fun valid(n:Long)=gen.get()==n && foreground && !Thread.currentThread().isInterrupted && wifi?.isUsable()!=false
    private fun present(n:Long,body:()->Unit){ui.post{if(valid(n) && !isFinishing && !isDestroyed)body()}}
    private fun cancel():Long {
        val n=gen.incrementAndGet()
        running=false
        for(r in active)r.lease.close()
        active.clear()
        return n
    }
    private fun <T> withLease(g:Long,budget:Long=10000,f:(ReadLease)->T):T {
        check(valid(g))
        val lease=ReadLease();val record=ActiveLease(lease,wifi);active.add(record)
        val expiry=Runnable{lease.close()}
        val horizon=minOf(budget,record.route?.remainingMs() ?: budget)
        if(horizon<=0){active.remove(record);lease.close();throw java.io.InterruptedIOException("fixture permit expired")}
        ui.postDelayed(expiry,horizon)
        try{check(valid(g));return f(lease)}finally{ui.removeCallbacks(expiry);active.remove(record);lease.close()}
    }
    private fun stamped(g:Long,state:String,s:RemoteSnapshot?){
        present(g){ticketMode=state;snap=s;refresh()}
    }
    private fun refresh(){
        val label=chip
        if(label?.text!=ticketMode)label?.text=ticketMode
        val new=snap?.messages?.joinToString("\n\n"){(if(it.role=="user")"你" else "DataLens")+"\n"+it.text}.orEmpty()
        val last=text?.text?.toString().orEmpty()
        val v=scroller
        if(new!=last && text?.hasSelection()!=true){
            val follow=v?.canScrollVertically(1)==false
            val y=v?.scrollY ?: 0
            if(new.startsWith(last) && last.isNotEmpty())text?.append(new.substring(last.length))else text?.text=new
            if(follow && v!=null)v.post{if(v===scroller && v.scrollY==y && text?.hasSelection()!=true)v.scrollTo(0,((v.getChildAt(0)?.bottom ?: 0)-v.height).coerceAtLeast(0))}
        }
    }
    private fun render(){
        registerListBack(catalog!=null && narrowList && resources.configuration.orientation==Configuration.ORIENTATION_LANDSCAPE && resources.configuration.screenWidthDp<640)
        text=null;chip=null;scroller=null
        page=u.column().apply{setBackgroundColor(u.surface);u.pad(this,12,10)}
        setContentView(page)
        page.setOnApplyWindowInsetsListener { v,i ->
            @Suppress("DEPRECATION")
            v.setPadding(u.d(12)+i.systemWindowInsetLeft,u.d(10)+i.systemWindowInsetTop,u.d(12)+i.systemWindowInsetRight,u.d(10)+i.systemWindowInsetBottom)
            i
        }
        page.requestApplyInsets()
        if(resources.configuration.orientation!=Configuration.ORIENTATION_LANDSCAPE){
            page.gravity=Gravity.CENTER;page.addView(u.inkLabel("请切换到横屏",24,u.accent,true));return
        }
        if(catalog==null){setup();return}
        window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val cat=catalog ?: return
        val wide=resources.configuration.screenWidthDp>=640
        val shell=u.row()
        shell.gravity=Gravity.TOP
        page.addView(shell,-1,-1)
        if(wide || narrowList){
            shell.addView(ScrollView(this).apply{setBackgroundColor(u.rail)
                addView(u.column().apply {
                    u.pad(this,10,12)
                    if(!wide)addView(u.touch("返回"){narrowList=false;render()})
                    addView(u.inkLabel(cat.displayName,19,u.accent,true))
                    for(space in cat.index.spaces){
                        addView(u.inkLabel(space.name,14,u.faint))
                        for(thread in cat.index.threads.filter{it.space==space.id})
                            addView(u.touch(thread.name,selection=thread==selected){
                                if(selected!=thread)snap=null
                                selected=thread;narrowList=false;render();take(false)
                            },-1,-2)
                    }
                },-1,-2)
            },if(wide)u.d(224)else -1,-1)
            if(!wide)return
        }
        val main=u.column().apply{u.pad(this,12,0)}
        shell.addView(main,LinearLayout.LayoutParams(0,-1,1f))
        val top=u.row()
        if(!wide)top.addView(u.touch("会话"){narrowList=true;render()})
        val block=u.column()
        block.addView(u.inkLabel(selected?.name?:"暂无授权会话",21,u.ink,true))
        chip=u.inkLabel("",14,u.faint).also{block.addView(it,-1,-2)}
        top.addView(block,LinearLayout.LayoutParams(0,-2,1f))
        top.addView(u.touch("续接"){take(true)})
        top.addView(u.touch("暂停"){cancel();ticketMode="已暂停";refresh()})
        top.addView(u.touch("退出"){forget()})
        main.addView(top,-1,-2)
        main.addView(u.rule(),-1,u.d(1))
        val v=ScrollView(this).also { main.addView(it,-1,-1);scroller=it }
        text=object:TextView(this){
            override fun onSelectionChanged(start:Int,end:Int){
                super.onSelectionChanged(start,end)
                if(start==end && this@FixtureLanActivity.foreground)post{if(this===this@FixtureLanActivity.text)refresh()}
            }
        }.apply{textSize=17f;setTextColor(u.ink);setTextIsSelectable(true);u.pad(this,8,12)}.also{v.addView(it,-1,-2)}
        refresh()
    }
    private fun forget(){
        cancel();dropWifiWatch();wifi=null;source=null;catalog=null;selected=null;snap=null;ticketMode="未连接";render()
    }
    private fun setup(){
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val s=ScrollView(this);page.addView(s,-1,-1)
        val base=u.column();u.pad(base,14,8);s.addView(base,-1,-2)
        base.addView(u.inkLabel("DataLens 私网验收",25,u.accent,true))
        chip=u.inkLabel(ticketMode,15,u.faint).also{base.addView(it)}
        val origin=EditText(this).apply{
            hint="已授权 HTTPS 测试地址";inputType=InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI;isSingleLine=true
            importantForAutofill=View.IMPORTANT_FOR_AUTOFILL_NO;isSaveEnabled=false
            imeOptions=android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        }
        val cert=EditText(this).apply{
            hint="合成主机公开 CA（DER Base64）";isSingleLine=true
            importantForAutofill=View.IMPORTANT_FOR_AUTOFILL_NO;isSaveEnabled=false
        }
        val token=EditText(this).apply {
            hint="临时只读令牌"; inputType=InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            importantForAutofill=View.IMPORTANT_FOR_AUTOFILL_NO;isSaveEnabled=false
        }
        for(f in listOf(origin,cert,token))base.addView(f,-1,-2)
        val choice=CheckBox(this).apply{text="额外试验：现有 Wi-Fi 同段预演";setTextColor(u.accent);isSaveEnabled=false}
        val options=u.column().apply{visibility=View.GONE}
        fun field(title:String)=EditText(this).apply{
            hint=title;isSingleLine=true; isSaveEnabled=false
            importantForAutofill=View.IMPORTANT_FOR_AUTOFILL_NO
            imeOptions=android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        }
        val cidr=field("批准网段（192.168.x.0/24）")
        val device=field("批准的本平板 IPv4")
        val fingerprint=field("另外核实的 CA SHA-256")
        val expiry=field("授权截止（UTC，最长 5 分钟）")
        for(f in listOf(cidr,device,fingerprint,expiry))options.addView(f,-1,-2)
        choice.setOnCheckedChangeListener{_,selected->options.visibility=if(selected)View.VISIBLE else View.GONE}
        base.addView(choice,-1,-2);base.addView(options,-1,-2)
        base.addView(u.touch("连接",solid=true){
            if(running)return@touch
            val addr=origin.text.toString().trim()
            val ca=cert.text.toString().trim()
            val key=token.text.toString().trim()
            val permit=if(choice.isChecked)ExistingWifiPermit.parse(addr,cidr.text.toString().trim(),device.text.toString().trim(),
                fingerprint.text.toString().trim(),expiry.text.toString().trim(),System.currentTimeMillis(),SystemClock.elapsedRealtime())else null
            if(choice.isChecked && permit==null){ticketMode="同段参数不匹配、已到期或超过 5 分钟";refresh();return@touch}
            if(!choice.isChecked && FixtureLanConfig.forPrivateOrigin(addr)==null){ticketMode="仅支持批准的非 192.168 测试网";refresh();return@touch}
            AlertDialog.Builder(this).setTitle(if(permit==null)"连接合成测试主机？" else "开始同段预演？")
                .setMessage(if(permit==null)"只读访问。请确认这不是你的正式服务。" else "仅这台平板、这台主机与已确认的 CA；不改系统网络。")
                .setNegativeButton("取消",null).setPositiveButton("连接"){_,_->
                    token.text.clear();cert.text.clear()
                    authorize(addr,ca,key,permit)
                }.show()
        },-1,-2)
    }
    private fun authorize(addr:String,ca:String,key:String,permit:ExistingWifiPermit?){
        if(!foreground)return
        val generation=cancel();dropWifiWatch();wifi=null
        val route=if(permit!=null)runCatching{ApprovedWifiNetwork.acquire(applicationContext,permit)}.getOrElse{
            ticketMode="当前 Wi-Fi 或本机地址不符合授权";refresh();return
        }else null
        wifi=route
        if(!watchWifi())return
        running=true;ticketMode="正在核对证书与目录";refresh()
        io.execute{
            try{
                if(!valid(generation))return@execute
                val cfg=if(route==null)FixtureLanConfig.create(addr,ca,key)
                    else FixtureLanConfig.createExistingWifi(route.permit,ca,key,route::connect)
                val reply=withLease(generation){cfg.transport.catalog(cfg.token,it)}
                val c=reply.value
                present(generation){
                    running=false
                    if(c==null){dropWifiWatch();wifi=null;ticketMode=if(reply.status==401)"令牌无效或已撤销" else "无法读取只读目录";refresh();return@present}
                    source=cfg;catalog=c;selected=c.index.threads.firstOrNull()
                    ticketMode=if(selected==null)"这台主机没有授权会话" else "已连接"
                    render()
                    if(selected!=null)take(false)
                }
            }catch(e:Exception){present(generation){running=false;dropWifiWatch();wifi=null;ticketMode=if(e is SSLException)"证书无法验证" else "未能连接测试主机";refresh()}}
        }
    }
    private fun take(resume:Boolean){
        val cfg=source ?: return;val cat=catalog ?: return;val ref=selected ?: return
        if(!watchWifi())return
        val previous=snap?.takeIf{it.ref==ref.id && resume}
        val generation=cancel()
        running=true;ticketMode=if(previous==null)"读取会话…" else "正在续接…";refresh()
        io.execute {
            val projection=RemoteProjection();var sub=projection.select(cat.host,ref.id)
            try{
                if(!valid(generation))return@execute
                var next=previous ?: load(generation,cfg,ref.id)
                check(projection.snapshot(sub,next)==Continuation.ACCEPT)
                if(previous!=null && previous.active==null){
                    // A cached idle state is only a preview. Check access and current activity again.
                    projection.error(sub,410)
                    sub=checkNotNull(projection.renew(sub))
                    next=load(generation,cfg,ref.id)
                    check(projection.snapshot(sub,next)==Continuation.ACCEPT)
                }
                for(attempt in 0..1){
                    var sawFinish=false
                    stamped(generation,if(next.active==null)"只读 · 无在途回合" else "只读 · 接收中",next)
                    if(next.active==null)break
                    val accepted=withLease(generation,95000){lease->
                        val reply=cfg.transport.events(ref.id,next.epoch,next.seq,cfg.token,lease)
                        if(reply.status==401)throw Revoked()
                        if(reply.status==410)return@withLease projection.error(sub,410)
                        checkNotNull(reply.value).use { stream->
                            while(valid(generation)){
                                val line=stream.next()
                                if(!valid(generation))return@withLease Continuation.STOP
                                when(line){
                                    StreamLine.End->return@withLease projection.eof(sub)
                                    StreamLine.Invalid->return@withLease projection.error(sub,410)
                                    StreamLine.Keepalive->Unit
                                    is StreamLine.Frame->{
                                        val event=AndroidReadJson.frame(line.raw)
                                        val step=projection.receive(sub,event)
                                        if(step==Continuation.SNAPSHOT){
                                            sawFinish=event is RemoteFrame.Finished && event.result=="completed" && projection.value?.epoch==event.epoch &&
                                                projection.value?.active?.id==event.turn && projection.value?.seq?.plus(1)==event.seq
                                            return@withLease step
                                        }
                                        if(step==Continuation.ACCEPT)stamped(generation,"只读 · 接收中",projection.value)
                                    }
                                }
                            }
                        }
                        Continuation.STOP
                    }
                    if(accepted==Continuation.SNAPSHOT){
                        // The old subscriber cannot apply events while the authoritative snapshot is requested.
                        val after=load(generation,cfg,ref.id)
                        sub=checkNotNull(projection.renew(sub))
                        check(projection.snapshot(sub,after)==Continuation.ACCEPT)
                        next=after
                        if(after.active==null){
                            stamped(generation,if(sawFinish)"只读 · 已完成" else "只读 · 无在途回合",after)
                            break
                        }
                        stamped(generation,"只读 · 重新同步",after)
                    }else if(accepted==Continuation.RECONNECT){
                        stamped(generation,"连接结束 · 可手动续接",projection.value);break
                    }else break
                }
            }catch(_:Revoked){
                present(generation){forget();ticketMode="令牌无效或已撤销";refresh()}
            }catch(e:Exception){
                present(generation){ticketMode=if(e is SSLException)"证书无法验证" else "连接暂不可用 · 可手动续接";refresh()}
            }finally{present(generation){running=false}}
        }
    }
    private fun load(g:Long,cfg:FixtureLanConfig,ref:String):RemoteSnapshot{
        val reply=withLease(g){cfg.transport.snapshot(ref,cfg.token,it)}
        if(reply.status==401)throw Revoked()
        return checkNotNull(reply.value)
    }
    private class Revoked:IllegalStateException()
}