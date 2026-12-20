package dev.candysweet.datalens.reader

import java.util.UUID
import java.nio.charset.StandardCharsets

data class Space(val id: String, val name: String, val label: String)
data class ThreadRef(val id: String, val space: String, val name: String)
data class Clip(val name: String, val bytes: Long)
data class Draft(val text: String = "", val clips: List<Clip> = emptyList(), val editing: String? = null)
internal data class DraftSlot(val ref:String,val generation:Long)
internal data class AttachmentPick(val request:Int,val slot:DraftSlot){
    fun accepts(resultRequest:Int,current:DraftSlot)=request==resultRequest && slot==current
}
data class Bubble(val id: String, val owner: String, val text: String, val clips: List<Clip> = emptyList())
data class Tool(val id: String, val name: String, val stage: String)
data class CardAction(val id: String, val label: String, val destructive: Boolean)
data class Option(val id:String,val title:String)
data class Question(val id:String,val prompt:String,val options:List<Option>,val multi:Boolean=false,val custom:Boolean=false)
data class Answer(val questionId:String,val picks:Set<String>,val customText:String)
data class PendingCard(val id: String, val version: Int, val turn: String, val title: String, val detail: String,
    val actions: List<CardAction>,val questions:List<Question> = emptyList()) {
    fun accepts(action:String,answers:List<Answer>):Boolean {
        if(actions.none{it.id==action})return false
        if(action!="answer")return answers.isEmpty()
        if(questions.isEmpty() || answers.size!=questions.size || answers.map{it.questionId}.toSet().size!=answers.size)return false
        return questions.all{ q -> answers.singleOrNull{it.questionId==q.id}?.let{ a->
            (a.picks.isNotEmpty() || a.customText.isNotBlank()) && (q.multi || a.picks.size+(if(a.customText.isBlank())0 else 1)<=1) &&
            a.picks.all{id->q.options.any{it.id==id}} && a.customText.length<=300 && (q.custom || a.customText.isBlank())
        }==true }
    }
}
enum class RunPhase { IDLE, STREAMING, WAITING, COMPLETE, STOPPED }
data class Transcript(
    val ref: String, val epoch: String, val revision: Long, val seq: Long,
    val bubbles: List<Bubble>, val tools: List<Tool> = emptyList(), val phase: RunPhase = RunPhase.IDLE,
    val turn: String? = null, val card: PendingCard? = null
)
data class Index(val spaces: List<Space>, val threads: List<ThreadRef>)
data class SearchHit(val thread: ThreadRef, val excerpt: String)
data class Target(val ref: String,val epoch: String,val turn: String?,val revision: Long,val card: PendingCard?)
sealed interface Update {
    data class Reply(val messageId: String, val text: String): Update
    data class ToolStep(val tool: Tool): Update
    data class Hold(val card: PendingCard): Update
    data class Settle(val phase: RunPhase): Update
    data object SnapshotRequired : Update
}
data class Frame(val ref: String, val epoch: String, val seq: Long, val turn: String, val update: Update)
data class Receipt(val status: State) {
    enum class State { STARTED, SETTLED, STALE, REJECTED, UNKNOWN }
}

/** Small remote surface consumed by UI. Fixture is not a production API or auth substitute. */
interface StudioGateway {
    fun index(): Index
    fun read(ref: String): Transcript?
    fun events(ref: String, epoch: String, after: Long): List<Frame>?
    fun pulse()
    fun start(target: Target, requestId: String, draft: Draft): Receipt
    fun stop(target: Target, requestId: String): Receipt
    fun respond(target: Target, requestId: String, actionId: String, answers:List<Answer>): Receipt
    fun search(query: String): List<SearchHit>
    fun newThread(space: String): ThreadRef?
    fun ownsRestartableLocalThread(thread:ThreadRef):Boolean=false
    fun admitsLocalResume():Boolean=false
}

class Studio(private val gateway: StudioGateway) {
    var index = gateway.index(); private set
    var current = index.threads.first();private set
    var value = gateway.read(current.id); private set
    var online = true; private set
    var issue: String? = null; private set
    private val drafts=mutableMapOf<String,Draft>()
    private val beforeEdit=mutableMapOf<String,Draft>()
    private val editSeed=mutableMapOf<String,String>()
    private val resumeRecent=ArrayDeque<String>()
    private val draftShelf=mutableListOf<SavedDraft>()
    private var draftGeneration=0L
    internal fun draftSlot()=DraftSlot(current.id,draftGeneration)
    private val offline=linkedMapOf<String,Transcript>()
    val draft: Draft get()=drafts[current.id] ?: Draft()
    private fun canStore(d:Draft)=d.text.toByteArray(StandardCharsets.UTF_8).size<=32768 && d.clips.size<=8
    fun draft(v: Draft) {
        if(!canStore(v))return
        resumeRecent.remove(current.id)
        if(v.text.isBlank() && v.clips.isEmpty() && v.editing==null)drafts.remove(current.id)
        else {
            drafts[current.id]=v
            resumeRecent.addLast(current.id)
            while(resumeRecent.size>LOCAL_RESUME_MAX_DRAFTS*2+1)resumeRecent.removeFirst()
        }
    }
    private fun ThreadRef.saved()=SavedThread(id,space,name)
    internal fun localResumeEnabled()=gateway.admitsLocalResume()
    internal fun knownLocalThread(ref:String)=if(!localResumeEnabled())null else index.threads.firstOrNull{it.id==ref && gateway.ownsRestartableLocalThread(it)}
    internal fun localResumeSnapshot(reading:List<SavedReading>):LocalResumeState {
        if(!localResumeEnabled())return LocalResumeState(null,emptyList(),emptyList())
        val byId=index.threads.associateBy{it.id}
        val keep=mutableListOf<SavedDraft>()
        for(id in resumeRecent.asReversed()){
            val currentDraft=drafts[id] ?: continue
            val owner=byId[id] ?: continue
            val ordinary=if(currentDraft.editing==null)currentDraft else beforeEdit[id]
            if(ordinary!=null && ordinary.text.isNotBlank()){
                keep+=SavedDraft(owner.saved(),ordinary.text,recovery=!gateway.ownsRestartableLocalThread(owner))
            }
            if(currentDraft.editing!=null && currentDraft.text.isNotBlank() && currentDraft.text!=editSeed[id]){
                keep+=SavedDraft(owner.saved(),currentDraft.text,recovery=true)
            }
        }
        // Preserve two distinct texts for one owner (e.g. orphan compose and interrupted edit)
        // by requiring explicit recovery rather than choosing silently between them.
        val shelf=(keep+draftShelf).distinctBy{Triple(it.thread.space,it.thread.ref,it.text)}
        return LocalResumeState(knownLocalThread(current.id)?.saved(),shelf,reading,drafts.size>resumeRecent.size)
    }
    internal fun restoreLocalResume(state:LocalResumeState){
        if(!localResumeEnabled())return
        check(drafts.isEmpty() && draftShelf.isEmpty())
        for(saved in state.drafts){
            val owner=knownLocalThread(saved.thread.ref)?.takeIf{it.space==saved.thread.space}
            if(saved.recovery || owner==null)draftShelf+=saved.copy(recovery=true)
            else if(!drafts.containsKey(owner.id)){
                drafts[owner.id]=Draft(saved.text)
                resumeRecent.addFirst(owner.id)
            }else draftShelf+=saved.copy(recovery=true)
        }
        state.active?.let{saved->knownLocalThread(saved.ref)?.takeIf{it.space==saved.space}?.let{select(it.id)}}
    }
    internal fun localRecoveries()=draftShelf.filter{it.thread.space==current.space}
    internal fun takeLocalRecovery(candidate:SavedDraft):Boolean{
        if(candidate.thread.space!=current.space || draft.text.isNotBlank() ||
            draft.clips.isNotEmpty() || draft.editing!=null || !canStore(Draft(candidate.text)) ||
            !draftShelf.remove(candidate))return false
        draftGeneration++
        draft(Draft(candidate.text))
        return true
    }
    fun peekForMonitor(ref:String):Transcript? =
        if(online && index.threads.any{it.id==ref})gateway.read(ref)else null
    fun target()=value?.let {Target(it.ref,it.epoch,it.turn,it.revision,it.card)}
    fun select(ref: String): Boolean {
        val picked=index.threads.find { it.id==ref } ?: return false
        if(picked == current) return true
        remember();current=picked;draftGeneration++;value=if(online) gateway.read(ref) else offline[ref];issue=null;return true
    }
    fun create(): Boolean {
        if(!online) return false
        val t=gateway.newThread(current.space) ?: return false
        index=gateway.index()
        return select(t.id)
    }
    fun disconnect(){remember();online=false;issue=null}
    fun reconnect(){online=true;index=gateway.index();value=gateway.read(current.id);remember();issue=null}
    fun remember(){
        val v=value ?: return
        offline.remove(v.ref);offline[v.ref]=v
        if(offline.size>8) offline.remove(offline.keys.first())
    }
    fun pulse(){pulseWithToolStepReceipt()}
    internal fun pulseWithToolStepReceipt():AppliedToolStep? {
        gateway.pulse()
        if(!online)return null
        val v=value ?: run {value=gateway.read(current.id);return null}
        val frames=gateway.events(v.ref,v.epoch,v.seq)
        if(frames==null){value=gateway.read(current.id);return null}
        var next=v
        var singleToolStep:Frame?=null
        for(f in frames) {
            if(f.ref!=next.ref || f.epoch!=next.epoch){value=gateway.read(current.id);return null}
            if(f.seq<=next.seq) continue
            if(f.seq!=next.seq+1 || f.turn!=next.turn){value=gateway.read(current.id);return null}
            singleToolStep=f.takeIf{next===v && it.update is Update.ToolStep}
            next = project(next,f) ?: run {value=gateway.read(current.id);return null}
        }
        value=next
        return singleToolStep?.let{AppliedToolStep(v,next,it)}
    }
    private fun project(v:Transcript,f:Frame): Transcript? {
        val n = when(val e=f.update){
            is Update.Reply -> {
                val i=v.bubbles.indexOfFirst{it.id==e.messageId && it.owner=="assistant"}
                if(i<0 || e.text.length>4096 || v.bubbles[i].text.length+e.text.length>65_536) return null
                val b=v.bubbles.toMutableList();b[i]=b[i].copy(text=b[i].text+e.text)
                v.copy(bubbles=b)
            }
            is Update.ToolStep -> v.copy(tools=v.tools.filterNot{it.id==e.tool.id}+e.tool)
            is Update.Hold -> v.copy(card=e.card,phase=RunPhase.WAITING)
            is Update.Settle, Update.SnapshotRequired -> return null // Fetch authoritative terminal/revision.
        }
        return n.copy(seq=f.seq)
    }
    fun canEdit(b: Bubble):Boolean=b.owner=="user" && value?.bubbles?.lastOrNull{it.owner=="user"}?.id==b.id &&
        value?.phase in setOf(RunPhase.COMPLETE,RunPhase.STOPPED,RunPhase.IDLE)
    fun edit(b:Bubble):Boolean {
        val old=draft
        val replacement=Draft(b.text,b.clips.toList(),b.id)
        if(old.editing!=null || !canEdit(b) || !canStore(replacement))return false
        beforeEdit[current.id]=old.copy(clips=old.clips.toList())
        editSeed[current.id]=b.text
        draftGeneration++
        draft(replacement)
        return true
    }
    fun cancelEdit():Boolean {
        if(draft.editing==null)return false
        val previous=beforeEdit.remove(current.id) ?: return false
        editSeed.remove(current.id)
        draftGeneration++
        draft(previous)
        return true
    }
    fun search(q:String)=if(q.isBlank() || !online) emptyList() else gateway.search(q.take(96))
    fun send():Boolean {
        val t=target() ?: return false
        val d=draft
        if(!online || d.text.isBlank() || value?.phase in setOf(RunPhase.STREAMING,RunPhase.WAITING)) return false
        val r=gateway.start(t,UUID.randomUUID().toString(),d)
        if(r.status==Receipt.State.STARTED && !cancelEdit()){draftGeneration++;draft(Draft())}
        return handle(r,t)
    }
    fun stop(t:Target):Boolean {
        if(!online || t!=target()) return false
        return handle(gateway.stop(t,UUID.randomUUID().toString()),t)
    }
    fun respond(t:Target,action:String,answers:List<Answer> = emptyList()):Boolean {
        if(!online || t!=target() || t.card?.accepts(action,answers)!=true) return false
        return handle(gateway.respond(t,UUID.randomUUID().toString(),action,answers),t)
    }
    private fun handle(r: Receipt,t:Target):Boolean {
        if(t.ref==current.id) value=gateway.read(t.ref)
        issue=when(r.status){
            Receipt.State.STALE->"状态已更新，请重新确认"
            Receipt.State.REJECTED->"未受理"
            Receipt.State.UNKNOWN->"结果待核对，未自动重试"
            else->null
        }
        return r.status in setOf(Receipt.State.STARTED,Receipt.State.SETTLED)
    }
}
internal data class MonitorText(val title:String,val text:String,val phase:RunPhase)
internal data class MonitorTarget(val ref:String,val turn:String?)
internal fun monitorText(target:MonitorTarget,t:ThreadRef?,v:Transcript?):MonitorText? {
    if(t?.id!=target.ref || v?.ref!=target.ref || v.turn!=target.turn)return null
    return MonitorText(t.name,v.bubbles.lastOrNull{it.owner=="assistant"}?.text.orEmpty().takeLast(12_000),v.phase)
}