package dev.candysweet.datalens.reader

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.ClipboardManager
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.*
import kotlin.math.roundToInt

class ReaderActivity : Activity() {
    private lateinit var ui:StudioViews
    private lateinit var root:LinearLayout
    private lateinit var studio:Studio
    private var mode:WindowMode? = null
    private var nav=false
    private var large=false
    private var follow=true
    private var savedY=0
    private var stale=false
    private var compactActions=false
    private var scroll:ScrollView?=null
    private var feed:LinearLayout?=null
    private var toolFooter:LinearLayout?=null
    private var composer:EditText?=null
    private var composerBar:LinearLayout?=null
    private var composerBox:LinearLayout?=null
    private var composerActions:LinearLayout?=null
    private var composerToggle:Button?=null
    private var readingFrame:FrameLayout?=null
    private var composerExpanded=false
    private var boundComposerSlot:DraftSlot?=null
    private var pasteDialog:AlertDialog?=null
    private var lastPasteUndo:PasteUndo?=null
    private var savedSelection:ComposerSelection?=null
    private var clips:LinearLayout?=null
    private var connection:TextView?=null
    private lateinit var monitor:ExternalMonitor
    private var jump:Button?=null
    private var rendered:Transcript?=null
    private var externalControl:Button?=null
    private var send:Button?=null
    private var stop:Button?=null
    private val pinnedByUser=mutableSetOf<String>()
    private val archivedByUser=mutableSetOf<String>()
    private val lastRun=mutableListOf<String>()
    private val body=mutableMapOf<String,NativeReadingBody>()
    private var picker:AttachmentPick?=null
    private var pickerSequence=PICK_REQUEST_FIRST-1
    private val attachmentReview by lazy {
        AttachmentReview(this,handler,{ui},{studio.draftSlot()},{studio.draft.clips.size<8}) { clip->
            studio.draft(studio.draft.copy(clips=studio.draft.clips+clip))
            refreshClips()
        }
    }
    private var sideParent:LinearLayout?=null
    private var sideView:View?=null
    private val foldedRail=mutableSetOf<RailGroup>()
    private var sessionNavButton:Button?=null
    private var compactRailReturn:RailFocusKey?=null
    private var enterRailFocus:RailFocusKey?=null
    private val rows=linkedMapOf<String,View>()
    private val positions=linkedMapOf<ReadingScope,ReadingAnchor>()
    private val heldReading=linkedSetOf<ReadingScope>()
    private var programmaticScroll=false
    private var scrollGestureUntil=0L
    private var readingGestureCount=0L
    private var explicitReadingPending=false
    private var queuedReadingView:ScrollView?=null
    private var queuedReading:android.view.ViewTreeObserver.OnPreDrawListener?=null
    private var outlineDialog:AlertDialog?=null
    private var findScope:ReadingScope?=null
    private var findQuery=""
    private var findResult:CurrentFindResult?=null
    private var findActive:CurrentFindHit?=null
    private var clearFindAfterSelection=false
    private var findRow:LinearLayout?=null
    private var findField:EditText?=null
    private var findStatus:TextView?=null
    private var findPrev:Button?=null
    private var findNext:Button?=null
    private var findPending:Runnable?=null
    private var findFuture:java.util.concurrent.Future<*>?=null
    private var findWorker:java.util.concurrent.ExecutorService?=null
    private var findTicket=0L
    private lateinit var resumeStorage:LocalResumeStorage
    private var resumeOwner=0L
    private var resumeReady=false
    private var resumeCanWrite=false
    private var resumeDirty=false
    private var resumeNotice:String?=null
    private var resumeReceipt=0L
    private var lastLocalWrite:ResumeWrite?=null
    private var savedResumeReceipt=0L
    private var recoveryDialog:AlertDialog?=null
    private var navBack:Any?=null
    private val handler=Handler(Looper.getMainLooper())
    private val pull=object:Runnable {
        override fun run() {
            val toolStep=studio.pulseWithToolStepReceipt()
            if(mode!=WindowMode.ROTATE) refreshProjection(toolStep)
            monitor.update(::externalContent)
            handler.postDelayed(this,210)
        }
    }
    private val resumeSave=Runnable{flushResume()}
    private val resumeLoadTimeout=Runnable{
        if(!resumeReady && !isFinishing && !isDestroyed){
            resumeReady=true;resumeCanWrite=false;resumeNotice="本地恢复读取较慢；本次不会覆盖旧草稿。"
            build()
        }
    }
    private data class FindMemory(val scope:ReadingScope,val query:String,val active:CurrentFindHit?)
    private data class Memory(
        val studio:Studio,val pinned:Set<String>,val archived:Set<String>,val recent:List<String>,val folded:Set<RailGroup>,
        val selection:ComposerSelection?,val anchors:Map<ReadingScope,ReadingAnchor>,val held:Set<ReadingScope>,val pasteUndo:PasteUndo?,val find:FindMemory?,
        val resumeReady:Boolean,val resumeCanWrite:Boolean,val resumeNotice:String?,val resumeWrite:ResumeWrite?,
    )
    @Suppress("DEPRECATION")
    override fun onCreate(state:Bundle?) {
        super.onCreate(state)
        val prior=lastNonConfigurationInstance as? Memory
        studio=prior?.studio ?: Studio(FixtureStudio())
        if(studio.localResumeEnabled()){
            resumeStorage=LocalResumeStorage.obtain(applicationContext)
            resumeOwner=resumeStorage.claim()
        }else resumeReady=true
        if(prior!=null && studio.localResumeEnabled()){
            resumeReady=prior.resumeReady;resumeCanWrite=prior.resumeCanWrite
            resumeNotice=prior.resumeNotice;lastLocalWrite=prior.resumeWrite
        }
        if(prior!=null){pinnedByUser.addAll(prior.pinned);archivedByUser.addAll(prior.archived);lastRun.addAll(prior.recent);foldedRail.addAll(prior.folded)}
        val p=getPreferences(MODE_PRIVATE)
        large=p.getBoolean("large",false);follow=p.getBoolean("follow",true)
        ui=StudioViews(this,p.getBoolean("dark",false))
        monitor=ExternalMonitor(this)
        nav=state?.getBoolean("nav",false) ?: false
        savedY=if(prior==null)0 else state?.getInt("scroll",0) ?: 0
        if(prior!=null){positions.putAll(prior.anchors);heldReading.addAll(prior.held)}
        composerExpanded=prior!=null && state?.getBoolean("composer-expanded")==true
        savedSelection=prior?.selection
        lastPasteUndo=prior?.pasteUndo
        prior?.find?.takeIf{it.scope==readingScope()}?.let{memo->
            findScope=memo.scope;findQuery=memo.query;findActive=memo.active
        }
        pickerSequence=(state?.getInt("attach-seq",PICK_REQUEST_FIRST-1) ?: PICK_REQUEST_FIRST-1)
            .coerceIn(PICK_REQUEST_FIRST-1,PICK_REQUEST_LAST)
        picker=if(prior==null || state==null)null else state.getString("attach-ref")?.let{
            val code=state.getInt("attach-request",-1)
            val slot=DraftSlot(it,state.getLong("attach-gen",-1))
            AttachmentPick(code,slot).takeIf{code in PICK_REQUEST_FIRST..pickerSequence && slot==studio.draftSlot()}
        }
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        root=ui.column()
        if(!resumeReady)root.addView(ui.inkLabel("正在恢复本地草稿…",16,ui.faint).apply{ui.pad(this,16,12)},-1,-2)
        setContentView(root)
        root.setOnApplyWindowInsetsListener { v,i ->
            if(Build.VERSION.SDK_INT>=30) {
                val safe=i.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                val ime=i.getInsets(WindowInsets.Type.ime())
                v.setPadding(safe.left,safe.top,safe.right,maxOf(safe.bottom,ime.bottom))
            } else v.setPadding(i.systemWindowInsetLeft,i.systemWindowInsetTop,i.systemWindowInsetRight,i.systemWindowInsetBottom)
            i
        }
        root.requestApplyInsets()
        root.addOnLayoutChangeListener {v,_,_,_,_,_,_,_,_ ->
            val w=((v.width-v.paddingLeft-v.paddingRight)/resources.displayMetrics.density).roundToInt()
            if(w>0){
                // Screen/window orientation comes from configuration, never the IME-reduced view height.
                val landscape=resources.configuration.orientation==Configuration.ORIENTATION_LANDSCAPE
                val next=if(landscape)windowMode(w,0)else WindowMode.ROTATE
                val slim=w<430
                if(next!=mode || slim!=compactActions){saveScroll();mode=next;compactActions=slim;root.post{build()}}
            }
        }
        if(studio.localResumeEnabled() && !resumeReady){
            handler.postDelayed(resumeLoadTimeout,2100)
            resumeStorage.load(resumeOwner){receipt->
                if(!resumeReady && !isDestroyed && !isFinishing){
                    handler.removeCallbacks(resumeLoadTimeout)
                    applyLocalResume(receipt)
                }
            }
        }
    }
    private fun applyLocalResume(receipt:ResumeRead){
        resumeReady=true
        resumeCanWrite=receipt!=ResumeRead.Unavailable
        when(receipt){
            ResumeRead.Empty -> Unit
            ResumeRead.Unavailable -> resumeNotice="本地恢复无法读取；旧草稿文件不会被覆盖。"
            is ResumeRead.Found -> {
                studio.restoreLocalResume(receipt.state)
                for(item in receipt.state.reading){
                    val scope=item.anchor.scope
                    if(studio.knownLocalThread(scope.ref)==null)continue
                    setReadingPosition(item.anchor)
                    if(item.held){heldReading.remove(scope);heldReading.add(scope)}
                }
                if(receipt.state.partial)resumeNotice="仅恢复了容量上限内的最近草稿。"
            }
        }
        build()
    }
    private fun requestResumeSave(){
        if(!resumeReady || !resumeCanWrite || !resumeStorage.owns(resumeOwner))return
        resumeDirty=true
        handler.removeCallbacks(resumeSave)
        handler.postDelayed(resumeSave,420)
    }
    private fun flushResume(){
        handler.removeCallbacks(resumeSave)
        if(!resumeReady || !resumeCanWrite || !resumeDirty || !resumeStorage.owns(resumeOwner))return
        resumeDirty=false
        saveScroll()
        val savedReading=positions.values.toList().asReversed().mapNotNull{anchor->
            if(studio.knownLocalThread(anchor.scope.ref)==null)null
            else SavedReading(anchor,anchor.scope in heldReading)
        }
        val version=++resumeReceipt
        resumeStorage.save(resumeOwner,studio.localResumeSnapshot(savedReading)){receipt->
            if(version!=resumeReceipt || isDestroyed || isFinishing)return@save
            lastLocalWrite=receipt
            savedResumeReceipt=version
            resumeNotice=when(receipt){
                ResumeWrite.SAVED -> null
                ResumeWrite.PARTIAL -> "本地仅保存容量内最近的草稿和阅读位置。"
                ResumeWrite.UNAVAILABLE -> "本次草稿未保存到设备；之前的恢复点不会被主动清除。"
            }
            if(receipt==ResumeWrite.UNAVAILABLE)resumeCanWrite=false
            refreshStatus()
        }
    }
    @Suppress("DEPRECATION")
    override fun onRetainNonConfigurationInstance():Any {
        rememberComposerSelection()
        saveScroll()
        return Memory(studio,pinnedByUser.toSet(),archivedByUser.toSet(),lastRun.toList(),foldedRail.toSet(),savedSelection,
            positions.toMap(),heldReading.toSet(),lastPasteUndo,findScope?.let{FindMemory(it,findQuery,findActive)},
            resumeReady,resumeCanWrite,resumeNotice,lastLocalWrite)
    }
    override fun onSaveInstanceState(out:Bundle) {
        saveScroll();rememberComposerSelection()
        out.putBoolean("nav",nav);out.putInt("scroll",savedY);out.putBoolean("composer-expanded",composerExpanded)
        out.putInt("attach-seq",pickerSequence)
        picker?.let{out.putInt("attach-request",it.request);out.putString("attach-ref",it.slot.ref);out.putLong("attach-gen",it.slot.generation)}
        super.onSaveInstanceState(out)
    }
    override fun onResume(){super.onResume();monitor.foreground=true;handler.removeCallbacks(pull);handler.post(pull);requestFind()}
    override fun onPause(){handler.removeCallbacks(pull);flushResume();cancelFindWork();pasteDialog?.dismiss();attachmentReview.clear();monitor.foreground=false;monitor.close();super.onPause()}
    override fun onStop(){flushResume();super.onStop()}
    override fun onDestroy(){handler.removeCallbacks(resumeLoadTimeout);handler.removeCallbacks(resumeSave);recoveryDialog?.dismiss();cancelFindWork();findWorker?.shutdownNow();findWorker=null;pasteDialog?.dismiss();outlineDialog?.dismiss();cancelReadingLayout();installBack(false);invalidatePicker();super.onDestroy()}
    private fun installBack(wanted:Boolean){
        if(Build.VERSION.SDK_INT<33)return
        val old=navBack as? android.window.OnBackInvokedCallback
        if(wanted && old==null){
            val cb=android.window.OnBackInvokedCallback{consumeLocalBack()}
            onBackInvokedDispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,cb)
            navBack=cb
        }else if(!wanted && old!=null){
            onBackInvokedDispatcher.unregisterOnBackInvokedCallback(old)
            navBack=null
        }
    }
    private fun externalContent(target:MonitorTarget):MonitorText? =
        monitorText(target,studio.index.threads.find{it.id==target.ref},studio.peekForMonitor(target.ref))
    private fun toggleMonitor(){
        if(monitor.isOpen){monitor.close();refreshStatus();return}
        val v=studio.value ?: return
        monitor.toggle(studio.current,MonitorTarget(v.ref,v.turn),::externalContent)
    }
    @Suppress("DEPRECATION")
    override fun onBackPressed(){if(!consumeLocalBack())super.onBackPressed()}
    private fun consumeLocalBack():Boolean {
        if(nav && mode==WindowMode.COMPACT){nav=false;build();return true}
        if(composerExpanded && composer!=null){
            if(Build.VERSION.SDK_INT>=30 && root.rootWindowInsets?.isVisible(WindowInsets.Type.ime())==true)
                (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(root.windowToken,0)
            else setComposerExpanded(false)
            return true
        }
        if(findScope!=null && findRow?.isShown==true){
            if(Build.VERSION.SDK_INT>=30 && root.rootWindowInsets?.isVisible(WindowInsets.Type.ime())==true)
                (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(root.windowToken,0)
            else closeCurrentFind()
            return true
        }
        return false
    }
    private fun systemBars(){
        if(Build.VERSION.SDK_INT>=30)window.insetsController?.setSystemBarsAppearance(
            if(ui.dark) 0 else WindowInsetsControllerMasks, WindowInsetsControllerMasks)
        else @Suppress("DEPRECATION") run {
            window.decorView.systemUiVisibility=if(ui.dark)0 else View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }
    }
    private fun readingScope()=studio.value?.readingScope()
    private fun readingHeld()=readingScope()?.let{it in heldReading}==true
    private fun holdReading(scope:ReadingScope){
        heldReading.remove(scope);heldReading.add(scope)
        while(heldReading.size>16)heldReading.remove(heldReading.first())
    }
    private fun setReadingPosition(anchor:ReadingAnchor){
        positions.remove(anchor.scope);positions[anchor.scope]=anchor
        while(positions.size>16)positions.remove(positions.keys.first())
    }
    private fun measuredRows():List<ReadingRow> =
        rows.mapNotNull{(id,row)->if(row.parent===feed && row.height>0)ReadingRow(id,row.top)else null}
    private fun saveScroll(){
        val v=scroll ?: return
        if(composerExpanded)return
        savedY=v.scrollY
        val scope=rendered?.readingScope() ?: return
        if(scope!=readingScope())return
        captureReadingAnchor(scope,savedY,measuredRows())?.let(::setReadingPosition)
    }
    private fun cancelReadingLayout(){
        val v=queuedReadingView
        val listener=queuedReading
        if(v!=null && listener!=null && v.viewTreeObserver.isAlive)v.viewTreeObserver.removeOnPreDrawListener(listener)
        queuedReadingView=null;queuedReading=null;explicitReadingPending=false
    }
    private fun onReadingLayout(scope:ReadingScope,explicit:Boolean=false,apply:(ScrollView)->Unit) {
        val v=scroll ?: return
        if(composerExpanded || (explicitReadingPending && !explicit))return
        cancelReadingLayout()
        explicitReadingPending=explicit
        val gesture=readingGestureCount
        val listener=object:android.view.ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw():Boolean{
                if(queuedReading!==this)return true
                cancelReadingLayout()
                if(v===scroll && scope==readingScope() && !composerExpanded && (explicit || gesture==readingGestureCount)){
                    if(!isInTouchSelection())apply(v)
                    else if(explicit)Toast.makeText(this@ReaderActivity,"先结束文字选择，再定位",Toast.LENGTH_SHORT).show()
                }
                return true
            }
        }
        queuedReadingView=v;queuedReading=listener
        v.viewTreeObserver.addOnPreDrawListener(listener)
        v.invalidate()
    }
    private fun scrollReading(v:ScrollView,y:Int){
        programmaticScroll=true
        try{v.scrollTo(0,y)}finally{programmaticScroll=false}
        refreshStatus()
    }
    private fun restoreReading(scope:ReadingScope,point:ReadingAnchor?,pixelFallback:Int?) {
        onReadingLayout(scope){v->
            val seek=point?.let{resolveReadingAnchor(scope,it,measuredRows())}
            if(seek!=null)scrollReading(v,seek.scrollY)
            else if(point==null && pixelFallback!=null)scrollReading(v,pixelFallback)
        }
    }
    private fun build(){
        if(isFinishing || isDestroyed || mode==null || !resumeReady)return
        val priorRail=railKeyboardFocus()
        val priorRailY=(sideView as? ScrollView)?.scrollY
        val returnFocus=enterRailFocus ?: priorRail
        enterRailFocus=null
        rememberComposerSelection();cancelReadingLayout();scrollGestureUntil=0
        installBack((mode==WindowMode.COMPACT && nav) || ((composerExpanded || findScope!=null) && mode!=WindowMode.ROTATE))
        root.removeAllViews();root.setBackgroundColor(ui.surface);systemBars()
        scroll=null;feed=null;toolFooter=null;composer=null;composerBar=null;clips=null;connection=null;jump=null;rendered=null
        composerBox=null;composerActions=null;composerToggle=null;readingFrame=null;boundComposerSlot=null
        findRow=null;findField=null;findStatus=null;findPrev=null;findNext=null
        send=null;stop=null;externalControl=null;sideParent=null;sideView=null;sessionNavButton=null;body.clear();rows.clear()
        if(mode==WindowMode.ROTATE){
            root.addView(ui.column().apply{
                gravity=Gravity.CENTER;ui.pad(this,22,14)
                addView(ui.inkLabel("请横屏使用",24,ui.accent,true))
                addView(ui.inkLabel("旋转屏幕，或将窗口拉宽。",16,ui.faint))
            },-1,-1)
            return
        }
        val wide=mode==WindowMode.SPREAD
        val page=ui.row().apply{gravity=Gravity.TOP}
        root.addView(page,-1,-1)
        if(wide || nav){ sideParent=page; addSidebar(wide,priorRailY,returnFocus);if(!wide)return }
        val main=ui.column();page.addView(main,LinearLayout.LayoutParams(0,-1,1f))
        toolbar(main,wide)
        if(!wide && priorRail!=null){
            compactRailReturn=priorRail
            sessionNavButton?.takeUnless{it.isInTouchMode}?.requestFocus()
        }
        addCurrentFindBar(main)
        val frame=FrameLayout(this);readingFrame=frame;main.addView(frame,LinearLayout.LayoutParams(-1,0,1f))
        val view=ScrollView(this).apply{isFillViewport=true;clipToPadding=false};scroll=view
        feed=ui.column().apply{ui.pad(this,if(wide)24 else 15,12)}.also {view.addView(it,-1,-2)}
        frame.addView(view,-1,-1)
        jump=ui.touch("回到最新",solid=true){tail(force=true)}.apply {
            visibility=View.GONE;elevation=ui.d(3).toFloat()
            frame.addView(this,FrameLayout.LayoutParams(-2,ui.d(48),Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply{bottomMargin=ui.d(7)})
        }
        view.setOnTouchListener{_,event->
            if(event.actionMasked==MotionEvent.ACTION_MOVE)scrollGestureUntil=SystemClock.elapsedRealtime()+1800
            false
        }
        view.setOnGenericMotionListener{_,event->
            if(event.actionMasked==MotionEvent.ACTION_SCROLL)scrollGestureUntil=SystemClock.elapsedRealtime()+600
            false
        }
        view.setOnKeyListener{_,key,event->
            if(event.action==KeyEvent.ACTION_DOWN && key in scrollKeys)scrollGestureUntil=SystemClock.elapsedRealtime()+600
            false
        }
        view.setOnScrollChangeListener { _,_,y,_,oldY ->
            if(!programmaticScroll && !composerExpanded && y!=oldY && SystemClock.elapsedRealtime()<scrollGestureUntil){
                readingGestureCount++
                if(y<oldY && view.canScrollVertically(1))readingScope()?.let(::holdReading)
                requestResumeSave()
            }
            if(!view.canScrollVertically(1) && !readingHeld())stale=false
            refreshStatus()
        }
        addComposer(main)
        refresh()
        readingScope()?.let{scope->
            val anchor=positions[scope]
            if(anchor!=null || readingHeld() || !follow)restoreReading(scope,anchor,savedY)
            else if(savedY>0)tail()
        }
    }
    private fun railKeyboardFocus():RailFocusKey? {
        val focused=sideView?.findFocus() ?: return null
        return (focused.tag as? RailFocusKey)?.takeIf{!focused.isInTouchMode && hasWindowFocus()}
    }
    private fun addSidebar(wide:Boolean,restoreY:Int?=null,restoreKey:RailFocusKey?=null) {
        val parent=sideParent ?: return
        val wanted=restoreKey ?: railKeyboardFocus()
        sideView?.let {parent.removeView(it)}
        val next=sidebar(wide)
        sideView=next
        parent.addView(next,0,LinearLayout.LayoutParams(if(wide)ui.d(244) else -1,-1))
        val target=railFocusCandidates(wanted).firstNotNullOfOrNull{ next.findViewWithTag<Button>(it) }
        if(target!=null && !target.isInTouchMode)target.requestFocus()
        if(restoreY!=null)next.post {
            if(sideView!==next)return@post
            next.scrollTo(0,restoreY)
            if(target?.isFocused==true)target.requestRectangleOnScreen(android.graphics.Rect(0,0,target.width,target.height),true)
        }
    }
    private fun installRailMenuKey(v:Button) {
        var armed=KeyEvent.KEYCODE_UNKNOWN
        v.setOnFocusChangeListener { _,focused->if(!focused)armed=KeyEvent.KEYCODE_UNKNOWN }
        v.setOnKeyListener{button,key,event->
            val combo=when(key){
                KeyEvent.KEYCODE_MENU->event.hasNoModifiers()
                KeyEvent.KEYCODE_F10->event.hasModifiers(KeyEvent.META_SHIFT_ON)
                else->false
            }
            when{
                event.action==KeyEvent.ACTION_UP && armed!=KeyEvent.KEYCODE_UNKNOWN && armed==key->{
                    armed=KeyEvent.KEYCODE_UNKNOWN
                    if(combo && button.isFocused && !event.isCanceled)button.performLongClick()
                    true
                }
                combo && event.action==KeyEvent.ACTION_DOWN && button.isFocused->{
                    if(event.repeatCount==0 && !event.isCanceled)armed=key
                    true
                }
                else->false
            }
        }
    }
    private fun sidebar(wide:Boolean):View=ScrollView(this).apply {
        setBackgroundColor(ui.rail)
        addView(ui.column().apply {
            ui.pad(this,12,8)
            val logo=ui.row()
            val icon=ImageView(this@ReaderActivity).apply{setImageResource(applicationInfo.icon);importantForAccessibility=View.IMPORTANT_FOR_ACCESSIBILITY_NO}
            logo.addView(icon,ui.d(32),ui.d(32))
            logo.addView(ui.inkLabel("DataLens",23,ui.accent,true).apply{setPadding(ui.d(9),0,0,0)},LinearLayout.LayoutParams(0,-2,1f))
            if(!wide)logo.addView(ui.touch("返回"){nav=false;build()})
            addView(logo,-1,-2)
            val actions=ui.row()
            actions.addView(ui.touch("新会话"){saveScroll();if(studio.create()){closeCurrentFind(false);invalidatePicker();composerExpanded=false;savedY=0;nav=false;build();requestResumeSave()}},LinearLayout.LayoutParams(0,-2,1f))
            actions.addView(ui.touch("搜索"){searchDialog(ui,studio,::select)},LinearLayout.LayoutParams(0,-2,1f))
            addView(actions,-1,-2)
            val primary=studio.index.threads.filter { it.id !in archivedByUser }
            val pinned=primary.filter{it.id in pinnedByUser}
            val unpinned=primary.filter{it.id !in pinnedByUser}
            val activeById=primary.associateBy { it.id }
            val recent=recentRailRefs(lastRun,activeById.keys).mapNotNull(activeById::get)
            val archived=studio.index.threads.filter{it.id in archivedByUser}
            val currentId=studio.current.id
            val rail=SessionRail(foldedRail)
            val selection=rail.placement(currentId in pinnedByUser,currentId in archivedByUser,recent.any{it.id==currentId}).highlighted

            fun items(section:RailGroup, rows:List<ThreadRef>,indent:Int){
                for(t in rows){
                    val active=section==selection && t.id==currentId
                    addView(ui.touch(t.name,active){select(t.id)}.apply{
                        gravity=Gravity.START or Gravity.CENTER_VERTICAL
                        val titleInset=indent
                        setPadding(ui.d(titleInset),paddingTop,paddingRight,paddingBottom)
                        contentDescription=t.name+if(active)"，当前会话" else ""
                        tag=RailFocusKey(section,t.id)
                        ui.railKeyboardRing(this,active)
                        setOnLongClickListener{threadMenu(t);true}
                        installRailMenuKey(this)
                    },-1,-2)
                }
            }
            fun section(id:RailGroup,title:String,count:Int,body:()->Unit){
                val folded=id in foldedRail
                val heading=ui.touch(title+"  "+if(folded)"▸" else "▾") {
                    if(folded)foldedRail.remove(id) else foldedRail.add(id)
                    addSidebar(wide,(sideView as? ScrollView)?.scrollY ?: 0)
                }.apply{
                    gravity=Gravity.START or Gravity.CENTER_VERTICAL
                    contentDescription=title+"，"+count+" 个会话"+if(folded)"，已折叠" else "，已展开"
                    tag=RailFocusKey(id)
                    ui.railKeyboardRing(this,false)
                    if(android.os.Build.VERSION.SDK_INT>=28)isAccessibilityHeading=true
                }
                addView(heading,-1,-2)
                if(!folded)body()
            }
            if(pinned.isNotEmpty())section(RailGroup.PINNED,"置顶",pinned.size){items(RailGroup.PINNED,pinned,20)}
            section(RailGroup.WORKSPACE,"工作区",unpinned.size){
                studio.index.spaces.forEach{space->
                    val list=unpinned.filter{it.space==space.id}
                    if(list.isNotEmpty()){
                        addView(ui.inkLabel(space.name,14,ui.faint,true).apply{ui.pad(this,18,5)},-1,-2)
                        items(RailGroup.WORKSPACE,list,30)
                    }
                }
            }
            section(RailGroup.RECENT,"最近",recent.size){
                if(recent.isEmpty())addView(ui.inkLabel("暂无近期会话",12,ui.faint).apply{ui.pad(this,20,5)},-1,-2)
                else items(RailGroup.RECENT,recent,20)
            }
            if(archived.isNotEmpty())section(RailGroup.ARCHIVE,"已归档",archived.size){items(RailGroup.ARCHIVE,archived,20)}
            addView(ui.rule(),-1,ui.d(1))
            if(studio.localRecoveries().isNotEmpty())addView(ui.touch("找回草稿"){showLocalRecoveries()},-1,-2)
            addView(ui.touch("阅读设置"){showSettings()},-1,-2)
        },-1,-2)
    }
    private fun showLocalRecoveries(){
        if(recoveryDialog?.isShowing==true)return
        val items=studio.localRecoveries()
        if(items.isEmpty())return
        val pick=AlertDialog.Builder(this).setTitle("本地未发草稿").setNegativeButton("关闭",null)
            .setItems(items.map{it.thread.title}.toTypedArray()){_,i->
                val chosen=items.getOrNull(i) ?: return@setItems
                if(studio.draft.text.isNotBlank() || studio.draft.clips.isNotEmpty() || studio.draft.editing!=null){
                    Toast.makeText(this,"先切到本工作区一个空草稿，不会覆盖当前内容。",Toast.LENGTH_SHORT).show()
                    return@setItems
                }
                val slot=studio.draftSlot()
                var n=minOf(1_200,chosen.text.length)
                if(n in 1 until chosen.text.length && chosen.text[n-1].isHighSurrogate() && chosen.text[n].isLowSurrogate())n--
                val preview=pastePreview(chosen.text.take(n),"只放到当前输入框，不会发送或修改旧消息。",n<chosen.text.length)
                val confirm=AlertDialog.Builder(this).setTitle("找回草稿").setView(preview)
                    .setNegativeButton("取消",null)
                    .setPositiveButton("放到当前草稿"){_,_->
                        if(studio.draftSlot()==slot && studio.takeLocalRecovery(chosen)){
                            invalidatePicker()
                            if(nav && mode==WindowMode.COMPACT){nav=false;build()}
                            else {restoreComposer();if(mode==WindowMode.SPREAD)addSidebar(true)}
                            requestResumeSave()
                        }else Toast.makeText(this,"当前草稿已变，没有覆盖。",Toast.LENGTH_SHORT).show()
                    }.create()
                showRecoveryDialog(confirm)
            }.create()
        showRecoveryDialog(pick)
    }
    private fun showRecoveryDialog(dialog:AlertDialog){
        recoveryDialog=dialog
        dialog.setOnDismissListener{if(recoveryDialog===dialog)recoveryDialog=null}
        dialog.show()
    }
    private fun threadMenu(t:ThreadRef){
        val pinned=t.id in pinnedByUser;val archived=t.id in archivedByUser
        val sourceSide=sideView
        val sourceFocus=railKeyboardFocus()?.takeIf{it.ref==t.id}
        var changed=false
        val dialog=AlertDialog.Builder(this).setTitle(t.name).setItems(arrayOf(if(pinned)"取消置顶" else "置顶",if(archived)"移出归档" else "归档")){_,i->
            if(i==0){if(pinned)pinnedByUser.remove(t.id)else pinnedByUser.add(t.id)}
            else {if(archived)archivedByUser.remove(t.id)else archivedByUser.add(t.id)}
            changed=true
        }.create()
        dialog.setOnDismissListener{
            if(!changed || isFinishing || isDestroyed)return@setOnDismissListener
            if(sourceFocus!=null && sourceSide===sideView && sourceSide?.isInTouchMode==false){
                val nowArchived=t.id in archivedByUser
                val primary=SessionRail(foldedRail).placement(t.id in pinnedByUser,nowArchived,false).primary
                val group=if(sourceFocus.group==RailGroup.RECENT && !nowArchived)RailGroup.RECENT else primary
                enterRailFocus=RailFocusKey(group,t.id)
            }
            saveScroll();build()
        }
        dialog.show()
    }
    private fun toolbar(main:LinearLayout,wide:Boolean){
        val r=ui.row();ui.pad(r,8,0)
        if(!wide)r.addView(ui.touch("会话"){
            if(sessionNavButton?.let{it.isFocused && !it.isInTouchMode}==true)
                enterRailFocus=compactRailReturn ?: RailFocusKey(RailGroup.WORKSPACE)
            saveScroll();rememberComposerSelection();hideIme();nav=true;build()
        }.also{sessionNavButton=it;ui.railKeyboardRing(it,false)})
        val caption=ui.column()
        caption.addView(ui.inkLabel(studio.current.name,if(wide)20 else 17,ui.ink,true).apply{maxLines=1;ellipsize=android.text.TextUtils.TruncateAt.END})
        caption.contentDescription=studio.current.name+"，本地演示"
        connection=ui.inkLabel("",13,ui.faint).also{caption.addView(it,-1,-2)}
        r.addView(caption,LinearLayout.LayoutParams(0,-2,1f))
        val netAction={saveScroll();if(studio.online){monitor.close();studio.disconnect()}else studio.reconnect();build()}
        if(compactActions)r.addView(ui.touch("更多"){
            AlertDialog.Builder(this).setItems(arrayOf("查找本会话","轮次",if(studio.online)"模拟断线" else "重新连接","阅读设置",if(monitor.isOpen)"停止副屏" else "副屏监看")){_,i->when(i){
                0->openCurrentFind()
                1->showOutline()
                2->netAction()
                3->showSettings()
                else->toggleMonitor()
            }}.show()
        })else {
            r.addView(ui.touch("查找"){openCurrentFind()}.apply{contentDescription="查找当前会话正文"})
            r.addView(ui.touch("轮次"){showOutline()}.apply{contentDescription="打开本会话轮次目录"})
            r.addView(ui.touch(if(studio.online)"模拟断线" else "重新连接",selection=!studio.online, onClick=netAction))
            externalControl=ui.touch("副屏"){toggleMonitor()}.also {r.addView(it)}
            if(!wide)r.addView(ui.touch("设置"){showSettings()})
        }
        main.addView(r,-1,-2);main.addView(ui.rule(),-1,ui.d(1))
    }
    private fun addCurrentFindBar(main:LinearLayout){
        val row=ui.row().apply{
            background=ui.round(ui.rail,6)
            ui.pad(this,4,0)
            visibility=if(findScope==readingScope() && findScope!=null && !composerExpanded)View.VISIBLE else View.GONE
        }
        findRow=row
        val input=ComposerText(this,::onFindPaste).apply{
            isSingleLine=true
            filters=arrayOf(InputFilter.LengthFilter(CURRENT_FIND_MAX_QUERY))
            hint="查找本会话";contentDescription="要查找的正文"
            setTextColor(ui.ink);setHintTextColor(ui.faint);setBackgroundColor(ui.surface)
            ui.pad(this,7,4);minHeight=ui.d(44)
            imeOptions=android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH or android.view.inputmethod.EditorInfo.IME_FLAG_NO_EXTRACT_UI
            setText(findQuery)
            setSelection(length())
            changed{query->
                if(query!=findQuery){
                    clearFindMark(true);findQuery=query;findResult=null;requestFind()
                }
            }
            setOnEditorActionListener{_,id,_->
                if(id==android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH){moveCurrentFind(1);true}else false
            }
        }
        findField=input
        row.addView(input,LinearLayout.LayoutParams(0,-2,1f))
        findStatus=ui.inkLabel("",13,ui.faint).also{row.addView(it,-2,-2)}
        findPrev=ui.touch("↑"){moveCurrentFind(-1)}.apply{contentDescription="上一个命中"}.also{row.addView(it,ui.d(48),-2)}
        findNext=ui.touch("↓"){moveCurrentFind(1)}.apply{contentDescription="下一个命中"}.also{row.addView(it,ui.d(48),-2)}
        row.addView(ui.touch("×"){closeCurrentFind()}.apply{contentDescription="关闭会话查找"},ui.d(48),-2)
        main.addView(row,-1,-2)
        updateFindStatus()
    }
    private fun onFindPaste(field:ComposerText):Boolean {
        if(field!==findField || !field.hasWindowFocus() || !field.hasFocus())return true
        if(field.hasComposition())return true
        val clip=runCatching{getSystemService(ClipboardManager::class.java)?.primaryClip}.getOrNull() ?: return true
        val direct=if(clip.itemCount==1)clip.getItemAt(0).text else null
        val lo=minOf(field.selectionStart,field.selectionEnd).takeIf{it>=0} ?: field.text.length
        val hi=maxOf(field.selectionStart,field.selectionEnd).takeIf{it>=lo} ?: lo
        if(direct==null || direct.length>CURRENT_FIND_MAX_QUERY ||
            field.text.length-hi+lo+direct.length>CURRENT_FIND_MAX_QUERY || direct.any{it=='\r' || it=='\n'}){
            Toast.makeText(this,"查找只接受一行、最多 128 字的直接文本",Toast.LENGTH_SHORT).show()
            return true
        }
        field.text.replace(lo,hi,direct.toString())
        return true
    }
    private fun openCurrentFind(){
        val scope=readingScope() ?: return
        if(composerExpanded)setComposerExpanded(false)
        if(findScope!=scope){closeCurrentFind(false);findScope=scope}
        findRow?.visibility=View.VISIBLE
        installBack(true)
        findField?.let{field->
            field.requestFocus()
            (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(field,InputMethodManager.SHOW_IMPLICIT)
        }
        requestFind()
    }
    private fun closeCurrentFind(restore:Boolean=true){
        if(findScope==null)return
        if(restore && isInTouchSelection()){
            Toast.makeText(this,"先结束文字选择，再关闭查找",Toast.LENGTH_SHORT).show();return
        }
        clearFindMark(restore)
        val search=findField
        if(search?.hasFocus()==true){
            (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(search.windowToken,0)
            search.clearFocus()
        }
        cancelFindWork()
        findScope=null;findQuery="";findResult=null;findField?.setText("");findRow?.visibility=View.GONE
        installBack((mode==WindowMode.COMPACT && nav) || (composerExpanded && mode!=WindowMode.ROTATE))
    }
    private fun clearFindMark(preserve:Boolean){
        val marked=findActive ?: return
        if(preserve && isInTouchSelection()){clearFindAfterSelection=true;return}
        clearFindAfterSelection=false
        findActive=null
        val target=body[marked.messageId] ?: return
        if(preserve)preserveReadingChange{target.clearFind()}else target.clearFind()
    }
    private fun cancelFindWork(){
        findTicket++
        findPending?.let{handler.removeCallbacks(it)}
        findPending=null;findFuture?.cancel(true);findFuture=null
    }
    private fun requestFind(){
        cancelFindWork()
        val v=studio.value
        val scope=findScope
        val query=findQuery
        if(v==null || scope==null || v.readingScope()!=scope || query.isBlank() || !hasWindowFocus()){
            updateFindStatus();return
        }
        val ticket=findTicket
        val job=Runnable{
            val worker=findWorker ?: java.util.concurrent.Executors.newSingleThreadExecutor{
                r->Thread(r,"DataLens-CurrentFind").apply{isDaemon=true}
            }.also{findWorker=it}
            findPending=null
            findFuture=worker.submit{
                val computed=findCurrentConversation(v,query) ?: return@submit
                handler.post{
                    if(ticket==findTicket && scope==findScope && scope==readingScope() && query==findQuery && !isFinishing && !isDestroyed){
                        findFuture=null;findResult=computed;updateFindStatus()
                    }
                }
            }
        }
        findPending=job
        handler.postDelayed(job,110)
        updateFindStatus()
    }
    override fun onWindowFocusChanged(hasFocus:Boolean){
        super.onWindowFocusChanged(hasFocus)
        if(hasFocus && findScope!=null)requestFind()
        else if(!hasFocus && findScope!=null)cancelFindWork()
    }
    private fun updateFindStatus(){
        val current=findResult?.takeIf{it.scope==findScope && it.query==findQuery}
        val hits=current?.hits.orEmpty()
        val active=hits.indexOf(findActive).let{if(it==-1)"—" else (it+1).toString()}
        val note=when{
            findQuery.isBlank()->""
            current==null->"…"
            hits.isEmpty()->if(current.partial)"0+" else "0"
            else->"$active/${hits.size}"+if(current.partial)"+" else ""
        }
        findStatus?.let{
            if(it.text!=note)it.text=note
            it.contentDescription=if(current?.partial==true)"仅检索部分已加载正文，"+note else note
        }
        val enabled=hits.isNotEmpty()
        findPrev?.isEnabled=enabled
        findNext?.isEnabled=enabled
    }
    private fun moveCurrentFind(step:Int){
        if(isInTouchSelection()){
            Toast.makeText(this,"先结束文字选择，再定位",Toast.LENGTH_SHORT).show();return
        }
        val transcript=studio.value ?: return
        val scope=transcript.readingScope()
        val list=findResult?.takeIf{it.scope==scope && it.scope==findScope && it.query==findQuery}?.hits
            ?.takeIf{it.isNotEmpty()} ?: return
        val existing=list.indexOf(findActive)
        val index=if(existing<0){if(step<0)list.lastIndex else 0}else Math.floorMod(existing+step,list.size)
        val hit=list[index]
        val visible=rendered ?: return
        if(!validCurrentFindHit(visible,findQuery,hit) || !validCurrentFindHit(transcript,findQuery,hit)){
            findChangedFeedback();return
        }
        val bodyView=body[hit.messageId] ?: return
        if(findActive?.messageId!=hit.messageId)clearFindMark(false)
        if(!bodyView.focusFind(hit))return
        findActive=hit
        holdReading(scope)
        updateFindStatus()
        onReadingLayout(scope,explicit=true){v->
            val latest=studio.value ?: return@onReadingLayout
            if(findActive!=hit)return@onReadingLayout
            if(!validCurrentFindHit(latest,findQuery,hit)){findChangedFeedback();return@onReadingLayout}
            val placed=rows[hit.messageId] ?: return@onReadingLayout
            val renderer=body[hit.messageId] ?: return@onReadingLayout
            val line=renderer.focusedLine(hit) ?: return@onReadingLayout
            scrollReading(v,(placed.top+renderer.view.top+line-ui.d(18)).coerceAtLeast(0))
            saveScroll();requestResumeSave()
        }
    }
    private fun findChangedFeedback(){
        findResult=null
        requestFind()
        Toast.makeText(this,"正文已更新，正在查找",Toast.LENGTH_SHORT).show()
    }
    private fun showOutline(){
        if(outlineDialog?.isShowing==true)return
        val transcript=studio.value ?: return
        val source=transcript.readingScope()
        val items=turnOutline(transcript)
        val dialog=AlertDialog.Builder(this).setTitle("本会话轮次").setNegativeButton("关闭",null)
        if(items.isEmpty())dialog.setMessage("还没有可定位的轮次。")
        else dialog.setItems(items.map{"${it.number} · ${it.title}"}.toTypedArray()){_,i->
            val row=items.getOrNull(i) ?: return@setItems
            if(readingScope()!=source)return@setItems
            if(composerExpanded)setComposerExpanded(false)
            onReadingLayout(source,explicit=true){v->
                val current=readingScope() ?: return@onReadingLayout
                val seek=seekReadingTurn(current,source,row.messageId,measuredRows())
                if(seek==null){
                    Toast.makeText(this,"该轮次已不在当前载入范围",Toast.LENGTH_SHORT).show()
                }else{
                    holdReading(source);scrollReading(v,seek.scrollY);saveScroll();requestResumeSave()
                }
            }
        }
        val active=dialog.create()
        outlineDialog=active
        active.setOnDismissListener{if(outlineDialog===active)outlineDialog=null}
        active.show()
    }
    private fun preserveReadingChange(change:()->Unit){
        val scope=readingScope()
        val v=scroll
        if(scope==null || v==null || composerExpanded){change();return}
        val at=v.scrollY
        val stick=!v.canScrollVertically(1) && follow && !readingHeld()
        val position=if(stick)null else captureReadingAnchor(scope,at,measuredRows())
        change()
        if(stick)tail()else restoreReading(scope,position,at)
    }
    private fun showSettings(){
        settingsDialog(ui,large,follow){ d,b,f ->
            saveScroll();large=b;follow=f
            getPreferences(MODE_PRIVATE).edit().putBoolean("dark",d).putBoolean("large",b).putBoolean("follow",f).apply()
            ui=StudioViews(this,d);build()
        }
    }
    private fun select(ref:String){
        saveScroll()
        val oldScope=readingScope()
        if(!studio.select(ref))return
        if(oldScope!=readingScope())closeCurrentFind(false)
        invalidatePicker();composerExpanded=false
        hideIme();savedY=0;nav=false;stale=false;build();requestResumeSave()
    }
    private fun hideIme(){
        val ime=getSystemService(INPUT_METHOD_SERVICE)as InputMethodManager
        ime.hideSoftInputFromWindow(root.windowToken,0);composer?.clearFocus()
    }
    private fun tail(force:Boolean=false){
        val scope=readingScope() ?: return
        onReadingLayout(scope,explicit=force){v->
            if(force || !readingHeld()){
                val content=v.getChildAt(0) ?: return@onReadingLayout
                if(force){heldReading.remove(scope);positions.remove(scope);stale=false;requestResumeSave()}
                scrollReading(v,(content.bottom-v.height+v.paddingBottom).coerceAtLeast(0))
            }
        }
    }
    private companion object {
        const val PICK_REQUEST_FIRST=401
        const val PICK_REQUEST_LAST=65_535
        const val WindowInsetsControllerMasks=24
        val scrollKeys=setOf(KeyEvent.KEYCODE_DPAD_UP,KeyEvent.KEYCODE_DPAD_DOWN,KeyEvent.KEYCODE_PAGE_UP,KeyEvent.KEYCODE_PAGE_DOWN,KeyEvent.KEYCODE_MOVE_HOME,KeyEvent.KEYCODE_MOVE_END)
    }

    private fun addComposer(main:LinearLayout){
        main.addView(ui.rule(),-1,ui.d(1))
        val box=ui.column().apply{ui.pad(this,8,2)};composerBox=box
        val files=LinearLayout(this);clips=files
        box.addView(HorizontalScrollView(this).apply{isHorizontalScrollBarEnabled=false;addView(files)},-1,-2)
        val bar=ui.row();composerBar=bar
        val controls=ui.row().apply{gravity=Gravity.END or Gravity.CENTER_VERTICAL};composerActions=controls
        val field=ComposerText(this,::onComposerPaste).apply{
            hint="输入消息";setHintTextColor(ui.faint);setTextColor(ui.ink);setBackgroundColor(ui.surface)
            gravity=Gravity.START or Gravity.TOP
            inputType=InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            imeOptions=android.view.inputmethod.EditorInfo.IME_FLAG_NO_ENTER_ACTION or android.view.inputmethod.EditorInfo.IME_FLAG_NO_EXTRACT_UI
            setSingleLine(false);maxLines=3;minHeight=ui.d(48);ui.pad(this,8,6)
            filters=arrayOf(InputFilter { s,start,end,dest,ds,de ->
                if(!fitsDraftReplacement(dest,ds,de,s,start,end))dest.subSequence(ds,de) else null
            })
            setText(studio.draft.text)
            val restored=savedSelection?.takeIf{it.slot==studio.draftSlot()}
            setSelection((restored?.start ?: text.length).coerceIn(0,text.length),
                (restored?.end ?: text.length).coerceIn(0,text.length))
            setOnKeyListener { _,key,event ->
                when(composerKeyAction(
                    key==KeyEvent.KEYCODE_ENTER || key==KeyEvent.KEYCODE_NUMPAD_ENTER,
                    event.device?.isVirtual==false && (event.flags and KeyEvent.FLAG_SOFT_KEYBOARD)==0,
                    event.isCtrlPressed || event.isMetaPressed,
                    event.isShiftPressed || event.isAltPressed,
                    event.action==KeyEvent.ACTION_DOWN,event.repeatCount>0,hasComposition()
                )){
                    ComposerKeyAction.EDIT -> false
                    ComposerKeyAction.CONSUME -> true
                    ComposerKeyAction.SEND -> {sendCurrent();true}
                }
            }
            changed{ s->
                studio.draft(studio.draft.copy(text=s))
                if(lastPasteUndo?.accepts(studio.draftSlot(),s)==false){lastPasteUndo=null;refreshClips()}
                requestResumeSave();refreshStatus()
            }
        }
        composer=field;boundComposerSlot=studio.draftSlot()
        bar.addView(field,LinearLayout.LayoutParams(0,-2,1f))
        controls.addView(ui.touch("＋"){pick()}.apply{contentDescription="添加附件"},ui.d(48),-2)
        composerToggle=ui.touch("展开"){setComposerExpanded(!composerExpanded)}
            .also{controls.addView(it,-2,-2)}
        stop=ui.touch("停止"){
            val t=studio.target() ?: return@touch
            studio.stop(t);refresh()
        }.also{controls.addView(it,-2,-2)}
        send=ui.touch("发送",solid=true, onClick=::sendCurrent).also{controls.addView(it,-2,-2)}
        bar.addView(controls,-2,-2)
        box.addView(bar,-1,-2)
        main.addView(box,-1,-2)
        applyComposerLayout()
        refreshClips()
    }
    private fun EditText.hasComposition() =
        android.view.inputmethod.BaseInputConnection.getComposingSpanStart(text)>=0 ||
            android.view.inputmethod.BaseInputConnection.getComposingSpanEnd(text)>=0
    private fun sendCurrent(){
        if(composer?.hasComposition()==true)return
        if(studio.send()){
            invalidatePicker();restoreComposer();lastRun.remove(studio.current.id);lastRun.add(0,studio.current.id)
            if(lastRun.size>12)lastRun.removeAt(lastRun.lastIndex)
            if(mode==WindowMode.SPREAD)addSidebar(true)
            if(composerExpanded)setComposerExpanded(false)
            if(readingHeld())stale=true else {stale=false;tail(force=true)}
        }
        refresh()
    }
    private fun rememberComposerSelection(){
        val field=composer ?: return
        val slot=boundComposerSlot ?: return
        if(slot==studio.draftSlot() && field.selectionStart>=0 && field.selectionEnd>=0)
            savedSelection=ComposerSelection(slot,field.selectionStart,field.selectionEnd)
    }
    private fun setComposerExpanded(open:Boolean){
        if(composerExpanded==open || composer==null)return
        if(open && findScope!=null && isInTouchSelection()){
            Toast.makeText(this,"先结束文字选择，再展开",Toast.LENGTH_SHORT).show();return
        }
        if(open){saveScroll();closeCurrentFind();cancelReadingLayout()}
        composerExpanded=open;applyComposerLayout()
        installBack((mode==WindowMode.COMPACT && nav) || open)
        if(!open)readingScope()?.let{scope->
            if(readingHeld() || !follow)restoreReading(scope,positions[scope],savedY)else tail()
        }
    }
    private fun applyComposerLayout(){
        val bar=composerBar ?: return
        val field=composer ?: return
        val controls=composerActions ?: return
        val box=composerBox ?: return
        val expanded=composerExpanded
        readingFrame?.visibility=if(expanded)View.GONE else View.VISIBLE
        bar.orientation=if(expanded)LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        bar.gravity=if(expanded)Gravity.TOP else Gravity.CENTER_VERTICAL
        box.layoutParams=LinearLayout.LayoutParams(-1,if(expanded)0 else -2,if(expanded)1f else 0f)
        bar.layoutParams=LinearLayout.LayoutParams(-1,if(expanded)0 else -2,if(expanded)1f else 0f)
        field.maxLines=if(expanded)Int.MAX_VALUE else 3
        field.layoutParams=if(expanded)LinearLayout.LayoutParams(-1,0,1f) else LinearLayout.LayoutParams(0,-2,1f)
        controls.layoutParams=LinearLayout.LayoutParams(if(expanded)-1 else -2,-2)
        composerToggle?.let{
            it.text=if(expanded)"收起" else "展开"
            it.contentDescription=if(expanded)"收起写作面板" else "展开写作面板"
        }
    }
    private fun restoreComposer(){
        val text=studio.draft.text
        boundComposerSlot=studio.draftSlot()
        if(lastPasteUndo?.accepts(studio.draftSlot(),text)==false)lastPasteUndo=null
        composer?.let{field->
            if(field.text.toString()!=text)field.setText(text)
            field.setSelection(field.text.length)
        }
        refreshClips()
        requestResumeSave();refreshStatus()
    }
    private fun refreshClips(){
        val row=clips ?: return
        row.removeAllViews()
        if(lastPasteUndo?.accepts(studio.draftSlot(),studio.draft.text)==true)
            row.addView(ui.touch("撤销粘贴"){undoLongPaste()})
        if(studio.draft.editing!=null)row.addView(ui.touch("取消修改"){if(studio.cancelEdit()){invalidatePicker();restoreComposer()}})
        studio.draft.clips.forEachIndexed { i,item->
            row.addView(ui.touch(item.name.take(24)+" ×"){
                studio.draft(studio.draft.copy(clips=studio.draft.clips.filterIndexed{ idx,_->idx!=i }));refreshClips()
            }.apply{contentDescription="移除附件 "+item.name})
        }
    }
    private fun onComposerPaste(field:ComposerText):Boolean {
        if(field!==composer || !field.hasWindowFocus() || !field.hasFocus())return true
        if(field.hasComposition()){
            Toast.makeText(this,"先结束当前组字，再粘贴",Toast.LENGTH_SHORT).show()
            return true
        }
        // Read once, only in this explicit action. Never coerce clipboard URIs/Intents.
        val clip=runCatching{getSystemService(ClipboardManager::class.java)?.primaryClip}.getOrNull()
            ?: return true
        if(clip.itemCount>PASTE_MAX_ITEMS){
            showBlockedPaste(PastePlan.Blocked("",PasteIssue.TOO_MANY_ITEMS));return true
        }
        val parts=ArrayList<CharSequence>(clip.itemCount)
        for(i in 0 until clip.itemCount){
            val direct=clip.getItemAt(i).text
            if(direct==null){showBlockedPaste(PastePlan.Blocked("",PasteIssue.NON_TEXT));return true}
            parts+=direct
        }
        acceptLocalPaste(field,parts)
        return true
    }
    private fun acceptLocalPaste(field:EditText,parts:List<CharSequence>){
        if(field!==composer || pasteDialog?.isShowing==true)return
        val slot=studio.draftSlot()
        val before=field.text.toString()
        val lo=field.selectionStart.takeIf{it>=0} ?: before.length
        val hi=field.selectionEnd.takeIf{it>=0} ?: lo
        fun apply(edit:PasteEdit,long:Boolean){
            // A modal may temporarily expose no selection; only the previously captured, unchanged draft may use it.
            val selectedStart=field.selectionStart
            val selectedEnd=field.selectionEnd
            if(field!==composer || slot!=studio.draftSlot() || before!=field.text.toString() || field.hasComposition() ||
                (selectedStart>=0 && selectedEnd>=0 && (selectedStart!=lo || selectedEnd!=hi))){
                Toast.makeText(this,"当前草稿或选区已变，请重新粘贴",Toast.LENGTH_SHORT).show()
                return
            }
            val after=before.replaceRange(edit.start,edit.end,edit.text)
            if(long)lastPasteUndo=PasteUndo(slot,before,lo,hi,after)
            field.beginBatchEdit()
            try{
                field.text.replace(edit.start,edit.end,edit.text)
                field.setSelection((edit.start+edit.text.length).coerceAtMost(field.text.length))
            }finally{field.endBatchEdit()}
            if(field.text.toString()!=after)lastPasteUndo=null
            refreshClips()
        }
        when(val planned=planLocalPaste(before,lo,hi,parts)){
            PastePlan.Empty -> Unit
            is PastePlan.Inline -> apply(planned.edit,false)
            is PastePlan.Preview -> {
                val box=pastePreview(planned.excerpt,
                    "${planned.chars} 字符 · 确认后插入当前选区，未上传。",planned.edit.text.length>planned.excerpt.length)
                installPasteDialog(AlertDialog.Builder(this).setTitle("预览长文本").setView(box)
                    .setNegativeButton("取消",null).setPositiveButton("作为正文粘贴"){_,_->apply(planned.edit,true)}.create())
            }
            is PastePlan.Blocked -> showBlockedPaste(planned)
        }
    }
    private fun undoLongPaste(){
        val u=lastPasteUndo ?: return
        val field=composer ?: return
        if(field.hasComposition()){
            Toast.makeText(this,"先结束当前组字，再撤销",Toast.LENGTH_SHORT).show();return
        }
        if(!u.accepts(studio.draftSlot(),field.text.toString())){lastPasteUndo=null;refreshClips();return}
        lastPasteUndo=null
        field.beginBatchEdit()
        try{
            field.text.replace(0,field.text.length,u.before)
            field.setSelection(u.start.coerceIn(0,field.text.length),u.end.coerceIn(0,field.text.length))
        }finally{field.endBatchEdit()}
        refreshClips()
    }
    private fun pastePreview(excerpt:String,caption:String,partial:Boolean):View = ui.column().apply{
        ui.pad(this,18,6)
        addView(ui.inkLabel(caption,14,ui.faint),-1,-2)
        if(excerpt.isNotEmpty()){
            val scroll=ScrollView(this@ReaderActivity).apply{
                addView(ui.inkLabel(excerpt,16).apply{ui.pad(this,8,6)},-1,-2)
                background=ui.round(ui.rail,8,true)
            }
            addView(scroll,-1,ui.d(146))
        }
        if(partial && excerpt.isNotEmpty())addView(ui.inkLabel("这里只显示开头",13,ui.faint),-1,-2)
    }
    private fun showBlockedPaste(block:PastePlan.Blocked){
        val caption=when(block.reason){
            PasteIssue.TOO_LARGE->"超过本机正文上限（32 KiB）。请分段粘贴；原草稿和剪贴板未改。"
            PasteIssue.TOO_MANY_ITEMS->"一次只读取最多 8 段文本。原草稿和剪贴板未改。"
            PasteIssue.NON_TEXT->"这里只接收直接文本。不读取剪贴板中的文件或链接目标。"
        }
        installPasteDialog(AlertDialog.Builder(this).setTitle("没有粘贴")
            .setView(pastePreview(block.excerpt,caption,true)).setPositiveButton("知道了",null).create())
    }
    private fun installPasteDialog(dialog:AlertDialog){
        if(pasteDialog?.isShowing==true)return
        pasteDialog=dialog
        dialog.setOnDismissListener{if(pasteDialog===dialog)pasteDialog=null}
        dialog.show()
    }
    @Suppress("DEPRECATION")
    private fun pick(){
        if(studio.draft.clips.size>=8 || picker!=null || attachmentReview.busy || pickerSequence>=PICK_REQUEST_LAST)return
        val i=Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val code=++pickerSequence
        picker=AttachmentPick(code,studio.draftSlot())
        try{startActivityForResult(i,code)}catch(_:android.content.ActivityNotFoundException){
            picker=null;Toast.makeText(this,"没有可用的文件选择器",Toast.LENGTH_SHORT).show()
        }
    }
    @Deprecated("Uses the Android framework picker without adding AndroidX")
    override fun onActivityResult(requestCode:Int,resultCode:Int,data:Intent?){
        super.onActivityResult(requestCode,resultCode,data)
        val pending=picker?.takeIf{it.request==requestCode} ?: return
        picker=null
        if(resultCode!=RESULT_OK || !pending.accepts(requestCode,studio.draftSlot()))return
        val result=data ?: return
        val uri=result.data ?: return
        if(uri.scheme!="content" || !uri.isHierarchical || uri.authority.isNullOrEmpty() ||
            result.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION==0)return
        result.clipData?.let{ offered ->
            if(offered.itemCount!=1 || offered.getItemAt(0).uri!=uri)return
        }
        attachmentReview.begin(pending,uri)
    }
    private fun invalidatePicker(){picker=null;attachmentReview.clear()}

    private fun refreshStatus(){
        val v=studio.value
        val state=if(!studio.online)"离线 · 本地副本" else when(v?.phase) {
            RunPhase.STREAMING->"正在输出";RunPhase.WAITING->"等待确认";RunPhase.STOPPED->"已停止"
            else->"离线样例"
        }
        val sessionState=if(state=="离线样例")state else "演示 · "+state
        if(connection?.text!=sessionState)connection?.text=sessionState
        val issue=studio.issue
        if(issue!=null)connection?.text=issue else resumeNotice?.let{connection?.text=it}
        val busy=v?.phase in setOf(RunPhase.STREAMING,RunPhase.WAITING)
        val enabled=studio.online && !busy && studio.draft.text.isNotBlank()
        send?.isEnabled=enabled;send?.alpha=if(enabled)1f else 0.47f
        stop?.visibility=if(busy)View.VISIBLE else View.GONE
        stop?.isEnabled=studio.online
        val externalName=if(monitor.isOpen)"停止副屏" else "副屏"
        if(externalControl?.text!=externalName)externalControl?.text=externalName
        val above=scroll?.canScrollVertically(1)==true
        val held=readingHeld()
        jump?.visibility=if(!composerExpanded && (above || held))View.VISIBLE else View.GONE
        jump?.text=if(stale)"有新消息 · 回到最新" else if(held && !above)"恢复跟随" else "回到最新"
    }
    private fun childrenList(v:Transcript)=Triple(v.bubbles.map{it.id},(v.tools to v.card),v.phase in setOf(RunPhase.COMPLETE,RunPhase.IDLE,RunPhase.STOPPED))
    private fun refresh(){refreshProjection(null)}
    private fun refreshProjection(toolStep:AppliedToolStep?){
        val wrap=feed ?: return
        val v=studio.value
        val before=rendered
        if(clearFindAfterSelection && !isInTouchSelection())clearFindMark(true)
        if(v==before && wrap.childCount!=0){refreshStatus();return}
        val scope=v?.readingScope()
        val was=before?.readingScope()
        if(isInTouchSelection()){stale=true;refreshStatus();return}
        val existingFooter=toolFooter?.takeIf{
            it.parent===wrap && it.isAttachedToWindow && wrap.indexOfChild(it)==wrap.childCount-1 && !it.hasFocus()
        }
        val footerOnly=existingFooter?.takeIf{canReplaceOnlyToolFooter(before,v,toolStep)}
        val structure = footerOnly!=null || before==null || v==null || scope!=was || childrenList(v)!=childrenList(before)
        val pinned=scroll?.canScrollVertically(1)==false && !readingHeld()
        val keep=scroll?.scrollY ?: 0
        val anchor=if(!composerExpanded && scope!=null && scope==was && !(pinned && follow))
            captureReadingAnchor(scope,keep,measuredRows()) else null
        if(scope!=was && was!=null){
            positions.remove(was);heldReading.remove(was);savedY=0
        }
        rendered=v
        if(findScope!=null && findScope!=scope)closeCurrentFind(false)
        val active=findActive
        if(active!=null && (v==null || !validCurrentFindHit(v,findQuery,active)))clearFindMark(false)
        val liveAssistant=when(v?.phase){
            RunPhase.STREAMING,RunPhase.WAITING -> v.bubbles.lastOrNull{it.owner=="assistant"}?.id
            else -> null
        }
        if(v==null || v.bubbles.isEmpty()){
            toolFooter=null;wrap.removeAllViews();body.clear();rows.clear()
            wrap.addView(ui.inkLabel(if(studio.online)"从一条消息开始" else "暂无离线内容",21,ui.accent,true).apply{ui.pad(this,0,16)})
        } else if(footerOnly!=null){
            drawTools(footerOnly,v.tools)
        } else if(structure){
            toolFooter=null;wrap.removeAllViews();rows.clear()
            if(scope!=was)body.clear() else body.keys.retainAll(v.bubbles.mapTo(hashSetOf()){it.id})
            for(b in v.bubbles)drawBubble(wrap,b,b.id==liveAssistant)
            toolFooter=ui.column().also { footer->
                wrap.addView(footer,-1,-2)
                drawTools(footer,v.tools)
            }
            v.card?.let{drawApproval(wrap,v,it)}
        } else {
            v.bubbles.forEach{b->body[b.id]?.show(b.text,b.id==liveAssistant)}
        }
        if(before!=null && v!=before && scope!=null){
            if(scope!=was){stale=false;restoreReading(scope,null,0)}
            else if(pinned && follow && !composerExpanded){tail()}
            else {
                if(v.seq!=before.seq)stale=true
                if(anchor!=null || structure)restoreReading(scope,anchor,keep)
            }
        }
        if(findScope!=null && v!=before)requestFind()
        refreshStatus()
    }
    private fun drawTools(footer:LinearLayout,tools:List<Tool>){
        footer.removeAllViews()
        footer.visibility=if(tools.isEmpty())View.GONE else View.VISIBLE
        for(t in tools)footer.addView(ui.inkLabel(t.name+" · "+t.stage,14,ui.faint).apply{
               ui.pad(this,9,6);background=ui.round(ui.rail,10)
               setOnClickListener { AlertDialog.Builder(this@ReaderActivity).setTitle(t.name).setMessage(t.stage+" · 合成记录").setPositiveButton("完成",null).show() }
            },-1,-2)
    }
    private fun isInTouchSelection()=readingFrame?.isShown==true && body.values.any{it.hasSelection()}
    private fun drawBubble(wrap:LinearLayout,b:Bubble,live:Boolean) {
        val mine=b.owner=="user"
        val unit=ui.column().apply{
            ui.pad(this,12,8);if(mine)background=ui.round(ui.rail,13)
        }
        val head=ui.row()
        head.addView(ui.inkLabel(if(mine)"你" else "DataLens",14,ui.accent,true),LinearLayout.LayoutParams(0,-2,1f))
        if(mine && studio.canEdit(b)) head.addView(ui.touch("修改"){
            if(studio.edit(b)){
                invalidatePicker();restoreComposer()
                composer?.requestFocus()
                (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(composer,InputMethodManager.SHOW_IMPLICIT)
            }
        })
        unit.addView(head,-1,-2)
        // Tool/card updates may rebuild the surrounding row, but must not rebuild older message bodies or reset raw mode.
        val read=body.getOrPut(b.id){NativeReadingBody(ui,if(large)21 else 17,!mine,::preserveReadingChange)}
        (read.view.parent as? android.view.ViewGroup)?.removeView(read.view)
        read.show(b.text,live)
        val focused=findActive
        val transcript=rendered
        if(focused!=null && transcript!=null && focused.messageId==b.id && validCurrentFindHit(transcript,findQuery,focused))
            read.focusFind(focused)
        unit.addView(read.view,-1,-2)
        for(a in b.clips)unit.addView(ui.inkLabel(a.name+" · 本地预览",13,ui.faint))
        rows[b.id]=unit
        wrap.addView(unit,LinearLayout.LayoutParams(-1,-2).apply{bottomMargin=ui.d(8)})
    }
    private fun drawApproval(wrap:LinearLayout,v:Transcript,c:PendingCard){
        val t=Target(v.ref,v.epoch,v.turn,v.revision,c)
        val card=ui.column().apply{
            ui.pad(this,12,8);background=ui.round(ui.selected,13,true)
            addView(ui.inkLabel(c.title,17,ui.accent,true));addView(ui.inkLabel(c.detail,14,ui.faint))
            for(a in c.actions) addView(ui.touch(a.label,solid=a.id!="deny" && a.id!="skip"){
                if(a.id=="answer") questionsDialog(ui,c){ answers->studio.respond(t,a.id,answers);refresh() }
                else approvalDialog(ui,c,a){studio.respond(t,a.id);refresh()}
            }.apply{isEnabled=studio.online},-1,-2)
        }
        wrap.addView(card,-1,-2)
    }
}
