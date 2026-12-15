import {el} from '../../core/dom.ts';
import {createInput,createSelect} from '../../core/ui/public.ts';
import {running} from './context.ts';
import type {Snapshot,Limits,Note,Task} from './context.ts';

export type Action=(label:string,callback:()=>unknown,primary?:boolean)=>HTMLButtonElement;
type Change=(op:string,fields:Record<string,unknown>)=>Promise<void>;
const meta=(s:string)=>el('small','st-meta',s);
function row(...kids:Node[]){const d=el('div','st-dot-row');d.append(...kids);return d}
const statuses:Record<string,string>={queued:'排队中',thinking:'处理中',waiting:'待你决定',executing:'执行中',
    joining:'等待子任务',verify:'结果待核实',paused:'已暂停',partial:'部分完成',done:'已完成',
    denied:'已拒绝',error:'失败',returned:'已返回',withheld:'未外发'};
export function budgetForm(body:HTMLElement,s:Snapshot,act:Action,change:Change){
    const group=el('details','st-limit');
    group.append(el('summary','','调用与预算'));
    const fields=Object.entries({parallel:'并行任务',children:'每次交办的子任务数',rounds:'整棵任务树的请求数',tokens:'每次交办 token 预算',daily:'24 小时内请求数'}) as [keyof Limits,string][];
    const inputs=fields.map(([k,title])=>{
        const input=createInput({value:String(s.limits[k]),title,type:'number'}).control;
        group.append(row(meta(title),input));
        return [k,input] as const;
    });
    group.append(meta('请求前按输入字节和最大输出预留，服务未返回用量时保留预占。到点检查只在本机进行，不调用模型。'),
        act('保存预算',()=>change('limits',{limits:Object.fromEntries(inputs.map(([key,input])=>[key,Number(input.value)]))})));
    body.append(group);
}
export function memoryShelf(act:Action,change:Change){
    const text=createInput({placeholder:'记下偏好、事实或约定',tabFillPlaceholder:false}).control;
    const due=createInput({type:'datetime-local',title:'提醒时间'}).control;
    const kind=createSelect({title:'记忆类型',options:[{value:'preference',label:'偏好'},{value:'fact',label:'事实'},{value:'event',label:'事件与承诺'}]});
    kind.control.addEventListener('change',()=>{due.hidden=kind.control.value!=='event'});
    due.hidden=true;
    let editing='';
    function reset(){text.value='';editing='';kind.setValue('preference');due.hidden=true;due.value=''}
    function edit(n:Note){
        editing=n.id;text.value=n.text;kind.setValue(n.kind||'preference');
        due.hidden=n.kind!=='event';
        if(n.due)due.value=new Date(n.due-new Date(n.due).getTimezoneOffset()*60000).toISOString().slice(0,16);
        else due.value='';
        save.textContent='保存修正';cancel.hidden=false;text.focus();
    }
    const save=act('添加记忆',async()=>{
        const event=kind.control.value==='event';
        await change(editing?'correct':'note',{id:editing,scope:kind.control.value,value:text.value,at:event?new Date(due.value).valueOf():0});
        reset();save.textContent='添加记忆';cancel.hidden=true;
    },true);
    const cancel=act('取消修正',()=>{reset();save.textContent='添加记忆';cancel.hidden=true});
    cancel.hidden=true;
    const search=createInput({placeholder:'在本机查找记忆',tabFillPlaceholder:false}).control;
    const filter=()=>{
        const words=search.value.trim().toLocaleLowerCase().split(/\s+/);
        for(const card of search.closest('.st-content')?.querySelectorAll<HTMLElement>('.st-memory .st-entry')||[]){
            card.hidden=!words.every(w=>(card.dataset.keywords||'').includes(w));
        }
    };
    search.addEventListener('input',filter);
    return (body:HTMLElement,s:Snapshot)=>{
        body.append(meta('只保存在本机。要发给模型，请在输入框旁的「＋」里逐条勾选。'),kind.element,text,due,row(save,cancel),search);
        for(const [key,title] of [['preference','偏好'],['event','事件与承诺'],['fact','事实'],['archive','已归档']]){
            const items=s.notes.filter(n=>(n.deleted||n.archived?'archive':n.kind||'preference')===key);
            const section=el('details','st-memory');
            section.toggleAttribute('open',key!=='archive'&&items.length>0);
            section.append(el('summary','',title+' · '+items.length));
            for(const n of items.slice().reverse()){
                const card=el('article','st-entry');
                const id=n.id;
                card.dataset.keywords=(n.text+' '+title+' '+n.source).toLocaleLowerCase();
                card.append(el('span','',n.text),meta(n.source+(n.previous?' · 修正版':'')+' · '+new Date(n.at).toLocaleDateString()));
                if(n.due)card.append(meta((n.notified?'已提醒，待确认 · ':'')+new Date(n.due).toLocaleString()));
                const actions=row();
                if(key!=='archive'){
                    actions.append(act('修正',()=>edit(n)),act(key==='event'?'完成':'归档',()=>change('archive',{id})));
                }else{
                    if(!n.due||n.due>Date.now())actions.append(act('恢复',()=>change('restore',{id})));
                    if(n.deleted)actions.append(act('彻底删除',()=>{
                        actions.replaceChildren(meta('只清除记忆及关联提醒，已发送的对话不变。'),
                            act('确认删除',()=>change('purge',{id})));
                    }));
                }
                if(!n.deleted)actions.append(act('忘记',()=>change('forget',{id})));
                card.append(actions);section.append(card);
            }
            body.append(section);
        }
        filter();
    };
}
export function tasksSheet(body:HTMLElement,s:Snapshot,act:Action,change:Change,review:(id:string)=>void,focusPrompt:(question:string)=>void){
    const roots=s.tasks.filter(t=>!t.parent).reverse();
    const attempts=s.attempts||[];
    const known=attempts.filter(a=>a.known).reduce((sum,a)=>sum+a.charged,0);
    const unknown=attempts.filter(a=>!a.known).length;
    const stamp=new Intl.DateTimeFormat(undefined,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    body.append(meta('共 '+attempts.length+' 次请求 · 已报告 '+known.toLocaleString()+' tokens'+(unknown?' · 用量未知 '+unknown+' 次':'')));
    if(!roots.length)body.append(meta('这里会保留每次交办的进展与回执。'));
    function taskBody(t:Task,children:Task[]){
        const card=el('article',t.parent?'st-entry st-sub':'st-entry');
        const all=t.tokens+children.reduce((sum,c)=>sum+c.tokens,0);
        const state=el('small','st-task-state',statuses[t.status]||t.status);
        if(running(t))state.classList.add('st-live');
        card.append(row(el('strong','st-task-title',t.user),state));
        if(t.reason)card.append(meta(t.reason));
        if(t.parent&&t.answer)card.append(el('p','st-sub-answer',t.answer));
        if(t.prompt)card.append(meta(t.prompt.text));
        if(running(t)){
            const controls=row();
            const pending=t.prompt;
            if(pending&&(!pending.handoff||t.host===s.owner&&!s.browsers?.some(b=>b.questionId===pending.id))){
                controls.append(act(pending.handoff?'查看接管请求':'去回答',()=>focusPrompt(pending.id)));
            }
            if(t.status==='waiting'&&!t.prompt){
                if(t.host===s.owner)controls.append(act('核对操作',()=>review(t.id),true));
                else controls.append(meta('等待原窗口确认'));
            }
            controls.append(act('停止',()=>change('stop-tree',{id:t.id})));
            if(!t.prompt){
                controls.append(act('补充',()=>{
                    const input=createInput({placeholder:'仅发给这项任务',tabFillPlaceholder:false}).control;
                    controls.append(input,act('发送补充',()=>change('queue-message',{id:t.id,value:input.value})));input.focus();
                }),act('整理上下文',()=>change('compact-tree',{id:t.id})));
            }
            card.append(controls);
        }
        const details=el('details','st-trace');
        const n=t.evidence?.length||0;
        details.append(el('summary','',stamp.format(t.at)+' · 执行记录'+(n?' · '+n+' 次操作':'')),
            meta(t.route.label+' / '+t.route.model+' · '+t.rounds+' 轮 · '+t.tokens+' tokens'+
                (children.length?' · 含子任务 '+all:'')+' · '+new Date(t.at).toLocaleString()));
        for(const e of t.steps||[])details.append(meta(e.kind+' · '+e.ref));
        for(const e of t.evidence||[]){
            const target=t.targets.find(g=>g.id===e.target);
            details.append(meta(e.name+' · '+(target?(target.id==='global'?'全局':target.root):'专属网页')+' · '+(statuses[e.state]||e.state)));
        }
        for(const a of attempts.filter(a=>(a.agentId||a.rootTaskId)===t.id)){
            details.append(meta(new Date(a.ts).toLocaleTimeString()+' · '+a.callKind+' · '+a.model+' · '+a.requestState+' · '+(a.known?a.charged+' tokens':'预留 '+a.charged)));
        }
        if(t.summary)details.append(el('pre','st-dot-detail',t.summary));
        card.append(details);
        return card;
    }
    for(const t of roots.sort((a,b)=>Number(running(b))-Number(running(a)))){
        const children=s.tasks.filter(c=>c.parent===t.id);
        const card=taskBody(t,children);
        for(const child of children)card.append(taskBody(child,[]));
        body.append(card);
    }
}
