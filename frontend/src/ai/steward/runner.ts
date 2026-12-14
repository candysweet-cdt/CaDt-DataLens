import {aiNowId} from '../core/ai-constants.ts';
import {catalog, checkAction, execution, running, stewardTarget} from './context.ts';
import type {Ask, Call, Command, Grant, Host, Snapshot, Task, Tool} from './context.ts';
import type {browserPort} from './browser.ts';

const webTarget:Grant={id:'browser',root:'',scope:'read',version:''};
const safeText=(v:unknown)=>String(v ?? '')
    .replace(/((?:api[-_]?key|authorization|set-cookie|cookie|password|secret|access[-_]?token)["']?\s*[:=]\s*)[^\n]+/gi,'$1[已隐藏]')
    .replace(/\b(?:Bearer\s+|sk-|ghp_|github_pat_)[\w._~+/-]+/gi,'[已隐藏]');
export function preview(value:unknown) {
    const text=safeText(typeof value==='string'?value:JSON.stringify(value,null,2));
    return text.length>4800 ? text.slice(0,4700)+'\n（其余内容未发送）' : text;
}

// Per-tool host challenge, not an alternative command or plugin implementation.
// The same tool can legitimately ask a second question (e.g. a write diff):
// only the ordinary registry is allowed to settle that second decision.
export function createRunner(host:Host,rpc:Command,snapshot:()=>Snapshot,ask:Ask,
    browser:ReturnType<typeof browserPort>,dismiss:()=>void) {
    const sessions=new Map<string,any>();
    let working='';
    function cancelLocal() {
        dismiss();
        for(const s of sessions.values()) {
            host.cancelPendingApprovals('管家已停止',s.id);
            for(const msg of s.messages) if(msg.status==='running'||msg.status==='pending') msg.status='cancelled';
        }
    }
    function current(task:Task) {
        const t=snapshot().tasks.find(x=>x.id===task.id);
        if(!t||!running(t)||working!==task.id)throw new Error('本次任务已结束');
    }

    async function invoke(task:Task,call:Call,session:any,args:any,guard:()=>Promise<void>) {
        // Prefix untrusted call IDs: pendingRegistry keys are shared by all chats.
        const message:any={role:'tool',name:call.name,arguments:call.arguments,content:'',status:'running',
            toolCallId:aiNowId(session.id+'-'),ts:Date.now()};
        session.messages.push(message);
        const stream={id:message.toolCallId,sessionId:session.id,scope:session.scope,plan:!!session.planMode,
            tools:host.toolsForScope(session.scope,!!session.planMode,session)};
        let seen:any=null;
        let finished=false;
        let rejected=false;
        async function monitor() {
            if(finished || message.status!=='pending' || !message.approval || seen===message.approval)return;
            seen=message.approval;
            try {
                const decision=await ask({title:'原工具审批 · '+call.name,detail:session.title+'\n'+
                    safeText(JSON.stringify(seen,null,2)),label:'仅允许这一次',deny:'拒绝'});
                if(finished)return;
                if(decision.yes)await guard();
                rejected ||= !decision.yes;
                host.decideApproval(message,decision.yes,'',{});
            }catch{
                rejected=true;
                host.cancelPendingApprovals('目标、授权或窗口已变化',session.id);
            }
        }
        const watcher=setInterval(()=>{void monitor()},100);
        try{
            await guard();
            const data=await host.executeTool(call.name,args,{session,toolMessage:message,stream});
            current(task);
            if(rejected || message.approval?.state==='denied' || message.status==='cancelled')
                return {scope:'denied',value:'用户拒绝，禁止换路径重试'};
            const text=preview(data);
            const decision=await ask({title:'工具结果 · 发送给 '+task.route.model+'？',
                detail:session.title+' → '+task.route.label+' · '+task.route.host+'\n'+text,
                label:'发送以上片段',deny:'只留在本机'});
            return decision.yes ? {scope:message.status==='error'?'error':'returned',value:text}
                : {scope:'withheld',value:'结果未授权发送，请停止，不要重试'};
        }finally{
            finished=true;
            clearInterval(watcher);
            if(message.status==='running')message.status='done';
        }
    }

    async function apply(task:Task,call:Call,defs:Tool[]) {
        const advertised=defs.find(d=>d.name===call.name);
        if(!advertised)throw new Error('未下发此工具');
        const isWeb=call.name.startsWith('browser_');
        const eligible=(isWeb && !task.targets.length?[webTarget]:task.targets).filter(g=>{
            const s=sessions.get(g.id);
            return !!s && host.toolsForScope(s.scope,!!s.planMode,s).some(d=>d.name===call.name &&
                JSON.stringify(d.parameters)===JSON.stringify(advertised.parameters));
        });
        if(!eligible.length)throw new Error('可用的工具或目标已经变更');
        const args=JSON.parse(call.arguments);
        const decision=await ask({title:'确认目标 · '+call.name,detail:
            (task.answer ? task.answer+'\n' : '')+safeText(JSON.stringify(args,null,2)),
            targets:eligible,label:'核对并继续',deny:'拒绝此操作'});
        current(task);
        const selected=eligible.find(g=>g.id===decision.target) || (eligible.length===1?eligible[0]:null);
        if(!selected)throw new Error('未选择目标，已停止');
        const session=sessions.get(selected.id);
        const r={id:task.id,toolId:call.id,target:selected.id};
        const pre=await rpc('permit',r);
        session[stewardTarget].rules=pre.rules||{};
        if(!decision.yes){
            await rpc('result',{...r,scope:'denied',value:'用户拒绝，禁止换路径重试'});
            return;
        }
        let checkPage:(()=>Promise<any>)|undefined;
        const guard=async()=>{
            current(task);
            checkAction(host,session,call.name,args);
            if(!host.toolsForScope(session.scope,!!session.planMode,session).some(x=>x.name===call.name &&
                JSON.stringify(x.parameters)===JSON.stringify(advertised.parameters)))
                throw new Error('工具的权限或参数已经改变');
            await rpc('check',r);
            if(checkPage)await checkPage();
        };
        try{
            await guard();
            if(isWeb)checkPage=await browser.attach(session,selected.id);
            const result=await invoke(task,call,session,args,guard);
            await rpc('result',{...r,...result});
        }finally{
            if(isWeb)browser.finish(selected.id);
        }
    }

    async function start(user:string,targets:string[],memory:string[],useBrowser:boolean) {
        if(working)throw new Error('此窗口已有管家任务');
        const state=snapshot();
        const begun=await rpc('begin',{revision:state.revision,id:state.binding?.key,value:user,targets,memory,useBrowser});
        const id=begun.taskId!;
        const task=begun.tasks.find(t=>t.id===id)!;
        working=id;
        const pulse=setInterval(()=>{
            void rpc('heartbeat',{id}).catch(cancelLocal);
        },20000);
        try{
            for(const grant of task.targets)sessions.set(grant.id,execution(task,grant));
            if(task.browser && !task.targets.length)sessions.set('browser',execution(task,webTarget));
            for(;;) {
                current(task);
                const tools=catalog(host,task,sessions);
                const state=await rpc('round',{id,tools});
                const t=state.tasks.find(item=>item.id===id)!;
                if(!running(t))return;
                if(!state.calls?.length)throw new Error('本轮没有可处理的工具请求');
                for(const call of state.calls)await apply(t,call,tools);
            }
        } catch(error) {
            await rpc('cancel',{id}).catch(()=>{ /* 已撤权或取消，保留第一次失败的具体原因。 */ });
            throw error;
        } finally {
            clearInterval(pulse);
            cancelLocal();
            sessions.clear();
            working='';
        }
    }
    return {start,cancelLocal,byId:(id:string)=>Array.from(sessions.values()).find(s=>s.id===id),
        taskId:()=>working};
}
