// 子代理对话按页补齐磁盘历史。只读消息随会话投影渲染，不能重放审批、工具或活卡。
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import {createButton} from '../../core/ui/public.ts';
import type {Backend} from '../../types/backend.d.ts';
import {agentDisplayMessage} from './agent-transcript.ts';
import {isAgentPost} from '../chat/ai-agent-dialogue.ts';
import {renderAgentPost} from '../chat/ai-agent-dialogue-view.ts';
import {normalizeChange} from '../panel/pure-normalizers.ts';
import {AI_CHANGES_LIMIT} from '../core/ai-constants.ts';

function text(value:unknown) {
    return typeof value==='string' ? value : JSON.stringify(value,null,2);
}

function block(parent:HTMLElement, label:string, value:unknown) {
    if (value==null || value==='') return;
    const box=document.createElement('details'), title=document.createElement('summary');
    title.textContent=label;
    box.append(title);
    const show=()=>{
        if (!box.open || box.childElementCount>1) return;
        const pre=document.createElement('pre');
        pre.textContent=text(value);
        box.append(pre);
    };
    box.addEventListener('toggle',show);
    parent.append(box);
}

const savedEvents=new WeakMap<object,any>();
const markdown=new MarkdownIt({html:false}).disable(['image','link','autolink']);

// 只认可由本视图创建的对象，不接受磁盘数据指定渲染器或操作。
export function renderSavedAgentMessage(wrap:HTMLElement,message:any) {
    const event=savedEvents.get(message);
    if(!event) return false;
    const {role,name,content,arguments:args,reasoning,approval,toolCalls,ts,status,...rest}=event;
    wrap.classList.add('agent-saved-message');
    if(isAgentPost(message.app)) {
        wrap.classList.add('ai-app-msg');
        wrap.append(renderAgentPost(message.content,message.app,ts));
        return true;
    }
    const bubble=document.createElement('div');
    bubble.className=role==='user'?'ai-user-bubble':'ai-bubble';
    wrap.append(bubble);
    block(bubble,'思考记录',reasoning);
    block(bubble,'工具调用',toolCalls?.length?toolCalls:undefined);
    block(bubble,'调用参数',args);
    if(approval?.diff) block(bubble,'修改差异',approval.diff);
    if(approval){
        const {diff,...detail}=approval;
        block(bubble,'审批记录',detail);
    }
    if(role==='tool') block(bubble,(name || '工具结果')+(status==='error'?' · 失败':''),content || '无输出');
    else if(role==='compact') block(bubble,'上下文压缩',content);
    else if(role==='user') bubble.append(text(content));
    else {
        const md=document.createElement('div');
        md.className='ai-md';
        md.append(DOMPurify.sanitize(markdown.render(text(message.content || '')),{
            RETURN_DOM_FRAGMENT:true, USE_PROFILES:{html:true},
        }));
        bubble.append(md);
    }
    if(Object.keys(rest).length) block(bubble,role==='tool'?'工具详情':'消息详情',rest);
    return true;
}

function savedMessage(event:any) {
    const {role,ts,status,name}=event;
    if(role==='change' || (role==='finish' && !event.content)) return;
    const shown=agentDisplayMessage(event);
    const message={
        role:['user','assistant','tool'].includes(role)?role:'assistant',
        content:role==='retry'?'重试 · '+(event.content || ''):shown.content || '',
        ts,name,status:status==='error'?'error':'done',app:shown.app,
    };
    savedEvents.set(message,event);
    return message;
}

function sameMessage(a:any,b:any) {
    if(a.role!==b.role || (a.ts && b.ts && a.ts!==b.ts)) return false;
    if(a.toolCallId && b.toolCallId) return a.toolCallId===b.toolCallId;
    return a.name===b.name && (a.content===b.content || (typeof a.content==='object' && text(a.content)===text(b.content))) &&
        (!a.toolCalls?.length && !b.toolCalls?.length || JSON.stringify(a.toolCalls)===JSON.stringify(b.toolCalls));
}

type Reader = Pick<Backend,'AISessionReadAgentHistory'>;
export function mountAgentHistory(view:any, backend:Reader, redraw:()=>void) {
    const bar=document.createElement('div'),hint=document.createElement('span');
    const older=createButton({label:'加载更早消息',appearance:'plain'});
    bar.className='agent-history-bar';
    hint.setAttribute('role','status');
    bar.append(hint,older);
    view.ui.body.before(bar);
    let version=0, cursor=0, loading=false, failed=false, partial=false;
    let source='',revision='',summary:unknown,hasMemory=false;
    let rows:{event:any;message:any}[]=[];
    let changes:NonNullable<ReturnType<typeof normalizeChange>>[]=[];
    let retryBefore=0;
    function update(){
        hint.textContent=loading?'正在读取历史消息…':failed?'历史消息读取失败':partial?'早期消息可能不完整':'';
        older.textContent=failed?'重试':'加载更早消息';
        older.hidden=loading || (!failed && !cursor);
        bar.hidden=!hint.textContent && older.hidden;
    }
    async function load(before=0){
        const id=++version;
        loading=true;
        update();
        try {
            const raw=await backend.AISessionReadAgentHistory(view.agentArtifactDir || view.sessionId,view.subId,before);
            if(id!==version) return;
            const page=raw?JSON.parse(raw):{before:0,batches:[]};
            const next:typeof rows=[],files:typeof changes=[];
            for(const batch of page.batches) for(const event of batch){
                const change=event.role==='change' && normalizeChange(event);
                if(change) files.push(change);
                const message=savedMessage(event);
                if(message) next.push({event,message});
            }
            const body=view.ui.body;
            const height=body.scrollHeight, top=body.scrollTop;
            rows=next.concat(before?rows:[]);
            changes=files.concat(before?changes:[]).slice(-AI_CHANGES_LIMIT);
            cursor=page.before;
            failed=false;
            loading=false;
            update();
            redraw();
            if(before) body.scrollTop=top+body.scrollHeight-height;
        } catch(error) {
            if(id!==version) return;
            failed=true;
            retryBefore=before;
            loading=false;
            update();
            hint.textContent+=' · '+String(error);
            redraw();
        }
    }
    older.addEventListener('click',()=>void load(failed?retryBefore:cursor));
    update();
    return {
        sync(info:any,session:any){
            const key=info && view.subId && typeof backend?.AISessionReadAgentHistory==='function'
                ? JSON.stringify([info.rootSessionId || view.sessionId,view.subId]):'';
            const next=key?String(info.updatedAt || ''):'';
            if(key===source && next===revision && summary===session?.summary && hasMemory===!!session) return;
            const reset=key!==source;
            source=key;
            revision=next;
            partial=!!info?.partial;
            if(reset){
                version++;
                cursor=0;
                rows=[];
                changes=[];
                failed=loading=false;
                update();
            }
            // 在飞消息由内存驱动，压缩或回收后才重新对齐磁盘。
            if(key && (reset || hasMemory!==!!session || !session || summary!==session.summary)) void load();
            summary=session?.summary;
            hasMemory=!!session;
        },
        project(session:any,messages:any[]){
            if(!rows.length && !changes.length) return {changes:session?.changes,partialHistory:!!cursor || partial,loading};
            // 以内存为准，只取首条重合消息之前的历史。保留同一轮里内容相同的多次发言。
            const current=(session?.messages || []).filter((m:any)=>m.status!=='streaming' && m.status!=='running');
            let end=rows.length;
            // 从尾部对齐，跳过重试、压缩等非消息事件；分页可能恰好切在内存窗口中间。
            let index=current.length-1;
            for(let i=rows.length-1;i>=0 && index>=0;i--){
                const event=rows[i].event;
                if(!['assistant','user','tool'].includes(event.role)) continue;
                let match=index;
                while(match>=0 && !sameMessage(event,current[match])) match--;
                if(match<0) break;
                end=i;
                index=match-1;
            }
            const prefix=rows.slice(0,end).map(row=>row.message);
            if(prefix.length) messages.unshift(...prefix);
            const liveChanges=session?.changes || [];
            const known=new Set(liveChanges.map((c:any)=>JSON.stringify([c.path,c.time,c.added,c.removed])));
            const files=changes.filter(c=>!known.has(JSON.stringify([c.path,c.time,c.added,c.removed])));
            return {changes:files.concat(liveChanges).slice(-AI_CHANGES_LIMIT),partialHistory:!!cursor || partial,loading};
        },
        dispose(){version++;bar.remove();},
    };
}
