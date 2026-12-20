package dev.candysweet.datalens.reader

/** Deterministic design and behavioral fixtures. No arbitrary files, executable tools, sockets, or real provider calls. */
class FixtureStudio: StudioGateway {
    private data class State(var snapshot: Transcript, val ring: ArrayDeque<Frame> = ArrayDeque(), var pc: Int = 0, var next: Long = 0)
    private val spaces=listOf(Space("atlas","沿岸手记","写作工作区"),Space("code","微光工坊","工程工作区"))
    private val refs=mutableListOf(
        ThreadRef("harbor","atlas","旧码头阅读室"),ThreadRef("trail","atlas","山径手记目录"),
        ThreadRef("notebook","atlas","口袋书轮次索引"),
        ThreadRef("component","code","侧栏组件梳理"),ThreadRef("review","code","发布前检查")
    )
    private val restartable=refs.associate{it.id to it.space}
    override fun admitsLocalResume()=true
    override fun ownsRestartableLocalThread(thread:ThreadRef)=restartable[thread.id]==thread.space
    private val db=refs.associate { t ->
        val prompt=when(t.id) {
            "harbor" -> "给海边的旧码头设计一个小型阅读室。"
            "trail" -> "怎么把零散的步行记录编成一本手记？"
            "component" -> "梳理导航栏组件的职责，只读检查。"
            else -> "整理发布前需要人工确认的检查项。"
        }
        val reply=when(t.id) {
            "harbor" -> "靠港池的长桌留给晨光，低书架在门后错开半步。\n\n保留旧指示牌，沿它原来的朝向铺一条木地板，让人自然走到窗下。"
            "trail" -> "不要按日期排，先按步行节奏分章。\n\n上坡收进短句，山脊留给视野，下山才写遇见的人。"
            "component" -> "## 侧栏的职责\n\n导航栏管理展示、选择和折叠，不持有检索结果或权限。\n\n- 选中会话时，只向上层传递会话标识。\n- 展开、折叠和悬停是本地视觉状态。\n\n> 同一个会话只高亮一次。\n\n~~~kotlin\ndata class SidebarSelection(val workspaceId: String, val workspaceFolderId: String, val conversationId: String, val collapsedGroups: Set<String>, val keepConversationFocused: Boolean)\n~~~\n\n用 **显式会话标识** 连接侧栏和当前阅读区。"
            else -> "从可回退的操作开始：核对变更范围、验证测试报告、确认尚未检查的设备与环境。"
        }
        val history=if(t.id=="notebook")(1..24).flatMap { n->
            val title=if(n==4 || n==15)"灯火怎么收进随身手记？" else "手记第 "+n+" 页在写什么？"
            listOf(
                Bubble("notebook-user-"+n,"user",title),
                Bubble("notebook-reply-"+n,"assistant","取样第 "+n+" 页。\n\n码头的灯放到远处之后，先记下当天的风和水位。\n\n下一页再把位置和边上看到的事写进同一行。")
            )
        }else listOf(Bubble(t.id+"-u","user",prompt),Bubble(t.id+"-a","assistant",reply))
        t.id to State(Transcript(t.id,"fixture-2",1,0,history,phase=RunPhase.COMPLETE))
    }.toMutableMap()
    private val receipts=linkedMapOf<String,Pair<Any,Receipt>>()
    private var tick=0L
    override fun index()=Index(spaces,refs.toList())
    override fun read(ref:String)=db[ref]?.snapshot
    override fun events(ref:String,epoch:String,after:Long): List<Frame>? {
        val s=db[ref] ?: return null
        if(epoch!=s.snapshot.epoch || after>s.snapshot.seq || after<s.snapshot.seq-s.ring.size) return null
        return s.ring.filter{it.seq>after}
    }
    override fun pulse() {
        tick++
        db.values.forEach { s ->
            val v=s.snapshot
            if(v.phase!=RunPhase.STREAMING || tick<s.next)return@forEach
            s.next=tick+3
            when (s.pc++) {
                0 -> tool(s,"正在检查")
                1 -> reply(s,"先把要确认的范围定下来。")
                2 -> reply(s,if(v.ref=="harbor")"这一步只读，不会触发外部操作。\n\n~~~text\n读书室 / 临窗长桌\n" else "这一步只读检查，不写入，也不会触发外部操作。\n\n")
                3 -> {
                    if(v.ref=="component" || v.ref=="review") {
                        val c=if(v.ref=="review")PendingCard("ask-"+v.turn,1,v.turn!!,"确定检查范围","回答后继续",
                            listOf(CardAction("skip","跳过",false),CardAction("answer","提交",false)),listOf(
                                Question("format","输出格式",listOf(Option("table","对照表"),Option("list","清单")),custom=true),
                                Question("coverage","关注内容",listOf(Option("ui","界面"),Option("state","状态与异常")),multi=true)
                            ))
                        else PendingCard("confirm-"+v.turn,1,v.turn!!,"查看合成检查明细","范围：示例工作区 · 组件文件清单",
                            listOf(CardAction("deny","不查看",false),CardAction("allow_once","查看本次明细",false)))
                        frame(s,Update.Hold(c)) {it.copy(phase=RunPhase.WAITING,card=c)}
                    } else reply(s,if(v.ref=="harbor")"~~~\n\n我会把建议和仍需要确认的地方分开。" else "我会把建议和仍需要确认的地方分开。")
                }
                4 -> { tool(s,"已结束");reply(s,"下一步可以逐项核对，也可以先保存为草稿。") }
                else -> settle(s,RunPhase.COMPLETE)
            }
        }
    }
    private fun tool(s:State,stage:String) {
        val tool=Tool("read-"+s.snapshot.turn,"只读检查",stage)
        frame(s,Update.ToolStep(tool)){v->v.copy(tools=v.tools.filterNot{it.id==tool.id}+tool)}
    }
    private fun reply(s:State,text:String) {
        val id="a-"+s.snapshot.turn
        frame(s,Update.Reply(id,text)) {v->v.copy(bubbles=v.bubbles.map{if(it.id==id)it.copy(text=it.text+text)else it})}
    }
    private fun frame(s:State,event:Update,f:(Transcript)->Transcript) {
        val v=s.snapshot
        val next=v.seq+1
        s.ring.addLast(Frame(v.ref,v.epoch,next,v.turn ?: "none",event))
        if(s.ring.size>128)s.ring.removeFirst()
        s.snapshot=f(v).copy(seq=next)
    }
    private fun settle(s:State,phase:RunPhase) {
        frame(s,Update.Settle(phase)) {it.copy(phase=phase,revision=it.revision+1,card=null,tools=it.tools.map { tool -> tool.copy(stage=if(phase==RunPhase.STOPPED)"已停止" else "已结束") })}
    }
    private fun once(id:String,payload:Any,attempt:()->Receipt):Receipt {
        val known=receipts[id]
        if(known!=null)return if(known.first==payload)known.second else Receipt(Receipt.State.REJECTED)
        if(receipts.size>=256)return Receipt(Receipt.State.REJECTED)
        return attempt().also{receipts[id]=payload to it}
    }
    private fun validate(s:State?,t:Target)=s!=null && s.snapshot.let{ it.ref==t.ref && it.epoch==t.epoch && it.turn==t.turn && it.revision==t.revision && it.card==t.card }
    override fun start(target:Target,requestId:String,draft:Draft)=once(requestId,listOf("send",target,draft)){
        val s=db[target.ref]
        if(!validate(s,target)) return@once Receipt(Receipt.State.STALE)
        val v=s!!.snapshot
        if(v.phase in setOf(RunPhase.STREAMING,RunPhase.WAITING) || draft.text.isBlank() || draft.text.encodeToByteArray().size>32768 ||
            draft.clips.size>8 || draft.clips.any{it.bytes < -1L || it.name.length>256})return@once Receipt(Receipt.State.REJECTED)
        val key=requestId
        val last=v.bubbles.indexOfLast { it.owner=="user" }
        if(draft.editing!=null && v.bubbles.getOrNull(last)?.id!=draft.editing)return@once Receipt(Receipt.State.STALE)
        val before=if(draft.editing!=null)v.bubbles.take(last)else v.bubbles
        frame(s,Update.SnapshotRequired){
            it.copy(revision=it.revision+1,turn=key,phase=RunPhase.STREAMING,tools=emptyList(),card=null,
                bubbles=(before+Bubble("u-"+key,"user",draft.text,draft.clips)+Bubble("a-"+key,"assistant","")).takeLast(50))
        }
        s.pc=0;s.next=tick+3
        Receipt(Receipt.State.STARTED)
    }
    override fun stop(target:Target,requestId:String)=once(requestId,listOf("stop",target)){
        val s=db[target.ref]
        if(!validate(s,target)) return@once Receipt(Receipt.State.STALE)
        val v=s!!.snapshot
        if(v.phase !in setOf(RunPhase.STREAMING,RunPhase.WAITING))return@once Receipt(Receipt.State.REJECTED)
        settle(s,RunPhase.STOPPED)
        Receipt(Receipt.State.SETTLED)
    }
    override fun respond(target:Target, requestId:String,actionId:String,answers:List<Answer>)=once(requestId,listOf("respond",target,actionId,answers)){
        val s=db[target.ref]
        if(!validate(s,target))return@once Receipt(Receipt.State.STALE)
        val card=target.card ?: return@once Receipt(Receipt.State.REJECTED)
        if(!card.accepts(actionId,answers))return@once Receipt(Receipt.State.REJECTED)
        frame(s!!,Update.SnapshotRequired){it.copy(phase=RunPhase.STREAMING,revision=it.revision+1,card=null)}
        s.next=tick+4L
        val decision=Tool("decision-"+target.turn,"检查范围",when(actionId){"deny","skip"->"已跳过";"answer"->"已记录选择";else->"已确认"})
        frame(s,Update.ToolStep(decision)){ it.copy(tools=it.tools+decision) }
        Receipt(Receipt.State.SETTLED)
    }
    override fun search(query:String):List<SearchHit>{
        val q=query.trim()
        if(q.isEmpty())return emptyList()
        return refs.mapNotNull {ref->
            val first=db[ref.id]?.snapshot?.bubbles?.asReversed()?.firstOrNull{it.text.contains(q,true)}
            if(first==null && !ref.name.contains(q,true))null
            else {
                val txt=first?.text ?: ref.name
                val i=txt.indexOf(q,ignoreCase=true).coerceAtLeast(0)
                SearchHit(ref,txt.drop((i-14).coerceAtLeast(0)).take(98))
            }
        }.take(30)
    }
    override fun newThread(space:String):ThreadRef? {
        if(refs.size>=32 || spaces.none{it.id==space})return null
        val t=ThreadRef("new-"+(refs.size+1),space,"新会话 "+(refs.count{it.space==space}+1))
        refs+=t
        db[t.id]=State(Transcript(t.id,"fixture-2",0,0,emptyList()))
        return t
    }
}