import './steward.css';
import {watchForm} from './watch.ts';
import {createButton, createCheckbox, createInput, createSelect, createTextarea} from '../../core/ui/public.ts';
import {browserPort} from './browser.ts';
import {createRunner} from './runner.ts';
import {running} from './context.ts';
import type {Ask, Command, Host, Model, Snapshot} from './context.ts';

function el(tag:string,cls='',value='') {
    const node=document.createElement(tag);
    node.className=cls;
    node.textContent=value;
    return node;
}
function row(...items:Node[]){
    const node=el('div','st-row');
    node.append(...items);
    return node;
}
const detail=(v:string)=>el('div','st-meta',v);
const when=(ms:number)=>new Date(ms).toLocaleString();
const label=(m:Model)=>m.label+' / '+m.model+' · '+m.host+' · '+m.provider+(m.reasoning?' · '+m.reasoning:'');
const status:Record<string,string>={queued:'排队中',thinking:'思考中',waiting:'待你决定',executing:'处理中',
    verify:'需核实结果',paused:'已停止',partial:'部分完成',done:'已回复',denied:'未授权',error:'失败',returned:'已返回',withheld:'未外发'};
const toggle=(label:string,checked:boolean,change:(value:boolean)=>void)=>{
    const c=createCheckbox({label,checked});
    c.control.addEventListener('change',()=>change(c.control.checked));
    return c.element;
};

export function createSteward(host:Host) {
    const root=el('section','steward-pane');
    const title=el('strong','st-title','全局管家');
    const tabs=el('div','st-tabs');
    const body=el('div','st-scroll');
    const error=el('div','st-error');
    const review=el('section','st-review');
    const composer=el('footer','st-compose');
    const scope=el('div','st-scope');
    const input=createTextarea({rows:3,placeholder:'交代一件事…  Ctrl + Enter 发送',tabFillPlaceholder:false}).control;
    const draft=createInput({placeholder:'只有本次勾选的记忆才会发给模型',tabFillPlaceholder:false}).control;
    const name=createInput({placeholder:'管家称呼',tabFillPlaceholder:false}).control;
    const selected=new Set<string>();
    const notes=new Set<string>();
    let useBrowser=false;
    let section='对话';
    let snapshot:Snapshot;
    let models:Model[]=[];
    let visible=false;
    let isSending=false;
    let watch:ReturnType<typeof setInterval>|undefined;
    let tick:ReturnType<typeof setInterval>|undefined;
    let lastSignature='';
    let dismiss=()=>{};
    let sentSeq=0,seenSeq=0;
    function report(e:unknown) {
        error.textContent=e instanceof Error?e.message:String(e);
        error.hidden=false;
    }
    const rpc:Command=async(op,args={})=>{
        const serial=++sentSeq;
        const state:Snapshot=JSON.parse(await host.backend.StewardCommand(JSON.stringify({op,...args})));
        if(!snapshot || state.revision>snapshot.revision || (state.revision===snapshot.revision&&serial>=seenSeq)){
            seenSeq=serial;
            if(op==='snapshot'||op==='bind')models=state.models||[];
            snapshot=state;
            if(runner.taskId() && !state.tasks.some(t=>t.id===runner.taskId()&&running(t)))runner.cancelLocal();
            const signature=JSON.stringify([snapshot.revision,models,snapshot.browsers]);
            if(lastSignature!==signature){
                lastSignature=signature;
                if(visible)render();
                if(snapshot.browsers?.some(b=>b.owner===snapshot.owner)) {
                    tick??=setInterval(()=>{void browser.reap().catch(report)},30000);
                }else{clearInterval(tick);tick=undefined}
            }
        }
        return state;
    };
    const browser=browserPort(host,rpc,()=>snapshot);
    const btn=(label:string,callback:()=>unknown,primary=false)=>{
        const b=createButton({label,size:'sm',variant:primary?'primary':'default'});
        b.addEventListener('click',()=>{
            error.hidden=true;
            void Promise.resolve().then(callback).catch(report);
        });
        return b;
    };
    const ask:Ask=(info)=>new Promise(resolve=>{
        const settle=(yes:boolean)=>{
            review.hidden=true;
            review.replaceChildren();
            dismiss=()=>{};
            resolve({yes,target:choice?.control.value});
        };
        dismiss=()=>settle(false);
        const choice=info.targets?createSelect({title:'此操作的目标',options:info.targets.map(g=>({
            label:(g.root||'专属网页')+' · '+(g.scope==='edit'?'编辑需审批':'只读'),value:g.id,
        }))}):undefined;
        const allow=btn(info.label,()=>settle(true),true);
        if(choice && info.targets!.length>1){
            choice.setValue('');
            allow.disabled=true;
            choice.control.addEventListener('change',()=>{allow.disabled=!choice.control.value});
        }
        review.replaceChildren(el('strong','',info.title),el('pre','st-detail',info.detail));
        if(choice)review.append(choice.element);
        review.append(row(btn(info.deny,()=>settle(false)),allow));
        review.hidden=false;
    });
    const runner=createRunner(host,rpc,()=>snapshot,ask,browser,()=>dismiss());
    async function change(op:string,fields:Record<string,unknown>) {
        await rpc(op,{revision:snapshot.revision,...fields});
    }
    const watches=watchForm(change,report);
    function addGrant(scope:string){
        return async()=>{
            const path=await host.backend.OpenFolderDialog('');
            if(path)await change('grant',{value:path,scope});
        };
    }
    function options() {
        name.value=snapshot.identity.name;
        const picker=createSelect({title:'指定账号和模型',searchable:true,
            options:[{value:'',label:'未绑定模型'},...models.map(m=>({label:label(m),value:m.key}))]});
        picker.setValue(snapshot.binding?.key||'');
        const mode=createSelect({title:'专属浏览器',options:[
            {value:'',label:'未绑定'},{value:'persistent',label:'保留独立登录资料'},
            {value:'temporary',label:'每次新建独立资料'},
        ]});
        mode.setValue(snapshot.browser);
        body.append(el('h3','','账号和模型'),detail('每次只使用你选定的账号，不跟随当前项目或分组轮换。'),
            picker.element,row(btn('保存绑定',()=>change('bind',{value:picker.control.value}),true)));
        if(!models.length)body.append(detail('请先在 AI 设置中添加账号及模型，再回到这里选择。'));
        if(snapshot.binding && !models.some(m=>m.key===snapshot.binding!.key))
            body.append(detail('原绑定已失效。请在上方重新选择。'));
        body.append(el('h3','','工作区授权'),detail('不默认使用当前目录。选择文件夹登记后，每次发送还需勾选目标。'),
            row(btn('添加只读项目',addGrant('read')),btn('添加可编辑项目',addGrant('edit'))));
        for(const g of snapshot.grants)body.append(row(detail((g.scope==='edit'?'审批编辑 · ':'只读 · ')+g.root),
            btn('撤权',()=>change('revoke',{id:g.id}))));
        body.append(el('h3','','专属浏览器'),detail('仅在需要网页时启动。不借用个人标签页。切换资料模式会新建独立分区，不会删除旧资料。'),
            mode.element,row(btn('保存模式',()=>change('browser',{value:mode.control.value})),
                btn('打开专属网页',()=>browser.open('browser'))));
        for(const l of snapshot.browsers||[]){
            const project=snapshot.grants.find(g=>g.id===l.target)?.root||'专属网页';
            body.append(detail(project+' · '+(l.state==='user_control'?'由你操作':l.state==='ready'?'已打开':'正在打开')));
            if(l.owner===snapshot.owner && l.tab)body.append(row(
                btn('查看',()=>browser.change(l,'view')),
                l.state==='user_control'?btn('归还',()=>browser.change(l,'return')):btn('接管',()=>browser.change(l,'take')),
                btn('关闭',()=>browser.change(l,'close'))));
        }
        body.append(el('h3','','管家称呼'),name,row(btn('保存称呼',()=>change('name',{value:name.value}))));
    }
    function memories() {
        body.append(detail('记忆保存在本机。勾选后，只在下一次交办中附上。'),draft,
            row(btn('添加记忆',async()=>{await change('note',{value:draft.value});draft.value=''})));
        for(const n of snapshot.notes)body.append(
            toggle(n.text,notes.has(n.id),on=>on?notes.add(n.id):notes.delete(n.id)),
            row(detail(n.source+' · '+when(n.at)),btn('忘记',async()=>{await change('forget',{id:n.id});notes.delete(n.id)})));
    }
    function chat() {
        if(!snapshot.tasks.length)body.append(el('h3','','有什么要我跟进？'),detail('不选项目也能聊天。要查看或修改文件，先在设置里授权，再勾选本次目标。'),
            row(btn('管理账号和授权',()=>go('设置'))));
        for(const t of snapshot.tasks) {
            const entry=el('article','st-entry');
            entry.append(el('div','st-user',t.user),detail(when(t.at)+' · '+t.route.model+' · '+(status[t.status]||t.status)));
            if(t.answer)entry.append(el('div','st-answer',t.answer));
            if(t.reason)entry.append(detail(t.reason));
            if(section==='任务'||t.evidence.length) {
                const more=el('details');
                more.append(el('summary','',t.rounds+' 轮 · '+t.tokens+' tokens · '+t.evidence.length+' 次工具调用'),
                    detail(label(t.route)));
                for(const e of t.evidence)more.append(detail(e.name+' · '+
                    (t.targets.find(g=>g.id===e.target)?.root||'专属网页')+' · '+(status[e.state]||e.state)));
                entry.append(more);
            }
            if(running(t))entry.append(btn('停止本次任务',()=>rpc('cancel',{id:t.id})));
            body.append(entry);
        }
        body.scrollTop=body.scrollHeight;
    }
    async function send(){
        if(isSending||!input.value.trim())return;
        const user=input.value;
        const before=snapshot.tasks.length;
        isSending=true;
        sendButton.disabled=true;
        input.value='';
        try{
            await runner.start(user,[...selected],[...notes],useBrowser);
        } catch(e){
            if(snapshot.tasks.length===before&&!input.value)input.value=user;
            throw e;
        } finally{
            selected.clear();notes.clear();useBrowser=false;
            isSending=false;
            if(visible)render();
        }
    }
    const sendButton=btn('发送',send,true);
    input.addEventListener('keydown',e=>{
        if(e.key==='Enter' && (e.ctrlKey||e.metaKey) && !e.isComposing){
            e.preventDefault();
            if(!sendButton.disabled)void send().catch(report);
        }
    });
    function go(to:string){section=to;render()}
    function render(){
        if(!snapshot)return;
        title.textContent=snapshot.identity.name+' · 全局';
        tabs.replaceChildren();
        for(const key of ['对话','任务','跟进','记忆','设置']) {
            const tab=btn(key==='跟进'&&snapshot.watches?.some(w=>w.unread)?'跟进 •':key,()=>go(key),key===section);
            tab.setAttribute('aria-pressed',String(section===key));
            tabs.append(tab);
        }
        composer.hidden=section!=='对话';
        body.replaceChildren();
        if(section==='设置')return options();
        if(section==='记忆')return memories();
        if(section==='跟进')return watches(body,snapshot);
        scope.replaceChildren();
        for(const id of selected)if(!snapshot.grants.some(g=>g.id===id))selected.delete(id);
        if(!snapshot.browser)useBrowser=false;
        const valid=models.some(m=>m.key===snapshot.binding?.key);
        const summary=el('summary');
        const update=()=>{summary.textContent='本次范围 · '+(selected.size?selected.size+' 个项目':'无项目')+
            (useBrowser?' · 专属网页':'')+(notes.size?' · '+notes.size+' 条记忆':'')};
        update();
        const choices=el('details');
        choices.append(summary);
        for(const g of snapshot.grants)choices.append(toggle((g.scope==='edit'?'审批编辑 · ':'只读 · ')+g.root,
            selected.has(g.id),on=>{if(on)selected.add(g.id);else selected.delete(g.id);update()}));
        if(snapshot.browser)choices.append(toggle('按需使用专属网页',useBrowser,on=>{useBrowser=on;update()}));
        choices.append(btn('管理授权',()=>go('设置')));
        scope.append(choices);
        sendButton.disabled=isSending||!valid;
        route.textContent=valid?label(snapshot.binding!):'请先在设置中绑定账号和模型';
        chat();
    }
    const route=detail('');
    async function refresh(){
        if(visible && !document.hidden && !host.panel.classList.contains('hidden'))await rpc('snapshot');
    }
    function leave(){
        visible=false;
        root.hidden=true;
        host.panel.classList.remove('steward-active');
        clearInterval(watch);
        watch=undefined;
    }
    async function show(){
        visible=true;
        root.hidden=false;
        host.panel.classList.add('steward-active');
        try {
            await rpc('snapshot');
            if(!snapshot.binding && !snapshot.tasks.length)section='设置';
            render();
        }catch(e){report(e)}
        if(visible&&!watch)watch=setInterval(()=>{void refresh().catch(report)},2500);
    }
    function mount() {
        const head=host.panel.querySelector('#ai-session-title');
        if(!head||root.isConnected)return;
        const entry=btn('管家',show);
        entry.setAttribute('aria-label','打开全局 AI 管家');
        entry.classList.add('st-entry-button');
        head.after(entry);
        root.hidden=true;
        root.setAttribute('aria-label','全局 AI 管家');
        review.hidden=true;
        review.setAttribute('aria-live','polite');
        error.hidden=true;
        error.setAttribute('role','alert');
        composer.append(scope,input,row(route,sendButton));
        root.append(row(title,btn('返回会话',leave)),tabs,error,body,review,composer);
        host.panel.append(root);
    }
    return {mount,byId:runner.byId};
}
