import './steward.css';
import {watchForm} from './watch.ts';
import {el} from '../../core/dom.ts';
import {createButton, createIconButton, createCheckbox, createInput, createSelect, createTextarea, createModal} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {localCommand,localPrefix} from './local-command.ts';
import {browserPort} from './browser.ts';
import {createRunner,offeredTools} from './runner.ts';
import {budgetForm,memoryShelf,tasksSheet} from './sheets.ts';
import {stewardTabs} from './entry.ts';
import {running} from './context.ts';
import type {Ask, Command, Host, Model, Snapshot, Task, Ticket, Work} from './context.ts';
import {createMarkdownRenderer} from '../../core/render/markdown.ts';

// 管家回复与主 AI 对话共用同一条 markdown-it → DOMPurify → hljs 链（模块级惰性单例，
// 避免每次打开管家都新建渲染器）。AI 回复是不可信内容：renderMarkdownHtml 已过 DOMPurify，
// 原始 HTML 不执行；不传 aiWidgets，可视化围栏保持源码文本。
let stewardMd: ReturnType<typeof createMarkdownRenderer> | null = null;
function mdHtml(text: string): string {
    if (!stewardMd) stewardMd = createMarkdownRenderer();
    return stewardMd.renderMarkdownHtml(text, {});
}

function row(...items:Node[]){
    const node=el('div','st-dot-row');
    node.append(...items);
    return node;
}
const detail=(v:string)=>el('div','st-meta',v);
const when=(ms:number)=>new Date(ms).toLocaleString();
const label=(m:Model)=>m.label+' / '+m.model+' · '+m.host+' · '+m.provider+(m.reasoning?' · '+m.reasoning:'');
const toggle=(label:string,checked:boolean,change:(value:boolean)=>void)=>{
    const c=createCheckbox({label,checked});
    c.control.addEventListener('change',()=>change(c.control.checked));
    return c.element;
};

export function createSteward(host:Host){
    const root=el('section','steward-pane');
    root.setAttribute('aria-label','全局 AI 管家');
    const chat=el('div','st-scroll st-chat');
    // A splitter or window resize reflows messages without an incoming event.
    // Keep the last reply in view only if the reader was already at the bottom.
    // 非活动标签页里 chat 的 clientHeight 为 0：此时不能按 0 宽高推算位置，否则会把
    // 滚动条重置到顶部；记下意图与上次位置，等重新可见时由 ResizeObserver 恢复。
    let followEnd=true;
    let lastTop=0;
    let pendingScroll:number|null=null;
    let pendingFollow=false;
    let freshAttach=true;
    chat.addEventListener('scroll',()=>{
        // 隐藏期间浏览器钳位触发的滚动事件不是用户意图，恢复完成前不更新贴底状态。
        if(!chat.clientHeight||pendingScroll!==null)return;
        lastTop=chat.scrollTop;
        followEnd=chat.scrollHeight-chat.clientHeight-chat.scrollTop<32;
    });
    const resize=typeof ResizeObserver==='undefined'?null:new ResizeObserver(()=>{
        if(!chat.clientHeight)return;
        if(pendingScroll!==null){
            chat.scrollTop=pendingFollow?chat.scrollHeight:pendingScroll;
            pendingScroll=null;pendingFollow=false;
        }else if(followEnd){
            chat.scrollTop=chat.scrollHeight;
        }
        lastTop=chat.scrollTop;
    });
    const composer=el('footer','st-compose');
    const feedback=el('div','st-error');
    feedback.setAttribute('role','alert');feedback.hidden=true;
    const input=createTextarea({rows:1,placeholder:'发送消息',tabFillPlaceholder:false}).control;
    input.setAttribute('aria-label','给管家发消息');
    const shade=el('div','st-shade');
    const sheet=el('section','st-sheet');
    sheet.setAttribute('aria-label','管家中心');
    const head=el('header','st-head');
    const body=el('div','st-scroll st-content');
    const title=el('strong','st-title');
    const name=createInput({placeholder:'管家称呼',tabFillPlaceholder:false}).control;
    const selected=new Set<string>(),notes=new Set<string>();
    const drafts=new Map<string,string>();
    const reviews=new Map<string,HTMLElement>();
    const runners=new Map<string,ReturnType<typeof createRunner>>();
    const waiting=new Set<string>();
    let snapshot:Snapshot,models:Model[]=[],candidates:Model[]=[],work:Work[]=[];
    let homeRoot='';
    let section='',agentRoute='',signature='';
    async function ensureHome(){
        if(homeRoot)return;
        try{
            homeRoot=String(await (host.backend?.AIHomeDir ? host.backend.AIHomeDir() : '')||'');
        }catch{
            // 主目录只是全局范围下相对路径的基准；读取失败不阻断发送，模型仍可用绝对路径。
        }
    }
    let webActions=false,useBrowser=false,visible=false,sending=false,refreshing=false;
    let sentSeq=0,seenSeq=0;
    let previousFocus:HTMLElement|null=null;
    function report(e:unknown){
        feedback.textContent=e instanceof Error?e.message:String(e);
        feedback.hidden=false;
    }
    const btn=(label:string,callback:()=>unknown,primary=false)=>{
        const b=createButton({label,size:'sm',variant:primary?'primary':'default'});
        b.addEventListener('click',()=>{
            feedback.hidden=true;
            void Promise.resolve().then(callback).catch(report);
        });
        return b;
    };
    const entry=btn('管家',()=>stewardTabs().open(view));
    entry.setAttribute('aria-label','打开全局 AI 管家');
    entry.classList.add('st-sidebar-entry');
    const subtitle=el('small','st-entry-caption','全局');
    // Same compact portrait as the ordinary AI panel. The wardrobe's larger
    // empty-state illustration has a separate action; don't bind it here.
    const mascot=()=>{
        const m=el('span','st-mascot');
        m.setAttribute('aria-hidden','true');
        const portrait=el('img','st-mascot-image') as HTMLImageElement;
        portrait.alt='';
        portrait.draggable=false;
        portrait.addEventListener('error',()=>{
            m.classList.add('st-mascot-fallback');
            m.replaceChildren(el('i'),el('i'));
        },{once:true});
        portrait.src='/brand/mascot.png';
        m.append(portrait);
        return m;
    };
    entry.prepend(mascot());entry.append(subtitle);
    const capsule=btn('管家中心',()=>go('中心'));
    capsule.classList.add('st-capsule');capsule.setAttribute('aria-label','管家中心');
    const nav=el('header','st-nav');
    const caption=el('span','st-dot-current');
    const identity=el('span','st-dot-name');
    const menuIcon=el('span','st-dot-more');
    menuIcon.innerHTML=iconSvg('chevron-down',12);
    const status=el('div','st-dot-status');
    capsule.replaceChildren(mascot(),identity,menuIcon,caption);
    capsule.title='管家中心';
    nav.append(capsule,status);
    const action=btn('待确认',()=>go('任务'));
    action.classList.add('st-pending');
    const plus=createIconButton({icon:'plus',iconSize:20,accessibleName:'本次范围',tip:'本次范围',onClick:()=>go('范围')});
    const sendButton=createIconButton({icon:'forward',iconSize:19,accessibleName:'发送',className:'st-send',onClick:()=>{
        feedback.hidden=true;
        void send().catch(report);
    }});
    sendButton.querySelector('svg')?.setAttribute('transform','rotate(-90)');
    sendButton.title='发送 · Enter';
    const scopeText=el('span','st-dot-count');
    const scope=el('div','st-composer-row');
    scope.append(plus,input,sendButton);
    composer.append(scopeText,scope);
    const back=btn('‹',()=>go('中心'));
    back.setAttribute('aria-label','返回管家中心');
    const close=btn('×',leave);close.setAttribute('aria-label','关闭弹层');
    head.append(back,title,close);sheet.append(head,body);shade.append(sheet);shade.hidden=true;
    root.append(nav,chat,composer,shade,feedback);
    const modal=createModal({id:'steward-center',mask:'auto',closeOnMaskClick:true,
        reuseEl:{root:shade,card:sheet,body,head,title},keepContent:true,onClose:resetSheet});
    feedback.addEventListener('click',()=>{feedback.hidden=true});

    const rpc:Command=async(op,args={})=>{
        const serial=++sentSeq;
        const next:Snapshot=JSON.parse(await host.backend.StewardCommand(JSON.stringify({op,...args})));
        if(!snapshot||next.revision>snapshot.revision||(next.revision===snapshot.revision&&serial>=seenSeq)){
            seenSeq=serial;
            if(op==='snapshot'||op==='bind'){
                models=next.models||[];candidates=next.candidates||[];work=next.work||[];
            }
            snapshot=next;
            for(const [id,runner]of runners)if(!next.tasks.some(t=>t.id===id&&running(t)))runner.cancelLocal();
            const key=JSON.stringify([snapshot.revision,snapshot.browsers,models,candidates,work.map(w=>w.ticket)]);
            if(key!==signature){signature=key;render()}
        }
        return next;
    };
    const browser=browserPort(host,rpc,()=>snapshot);
    async function change(op:string,fields:Record<string,unknown>){
        await rpc(op,{revision:snapshot.revision,...fields});
        // Refresh the ephemeral tickets and models without putting them in the ledger.
        await rpc('snapshot').catch(report);
    }
    const watches=watchForm(change,report);
    const memories=memoryShelf(btn,change);
    async function giveBack(l:Ticket){
        await browser.change(l,'return');
        stewardTabs().release();
        if(section==='设置')showBody();
    }
    async function closeWeb(l:Ticket){
        await browser.change(l,'close');
        if(snapshot.browsers?.some(b=>b.id===l.id))await browser.change(l,'close');
        stewardTabs().release();
    }
    async function take(l:Ticket,t?:Task){
        await browser.change(l,'take',t?.prompt?{toolId:t.id,ticketId:t.prompt.id}:undefined);
        if(section)leave();
        if(!stewardTabs().present(l.tab,()=>{void giveBack(l).catch(report)}))report('请从管家页面归还专属网页');
    }
    function askAt(id:string):Ask{
        return info=>new Promise(resolve=>{
            const review=el('section','st-review');
            review.setAttribute('aria-live','polite');
            const choice=info.targets?createSelect({title:'此操作的目标',options:info.targets.map(g=>({
                label:(g.id==='global'?'全局':(g.root||'专属网页'))+' · '+(g.scope==='edit'?'编辑需审批':'只读'),value:g.id,
            }))}):undefined;
            let done=false;
            const settle=(yes:boolean)=>{
                if(done)return;
                done=true;reviews.delete(id);dismiss.delete(id);review.remove();
                resolve({yes,target:choice?.control.value});
            };
            dismiss.set(id,()=>settle(false));
            const allow=btn(info.label,()=>settle(true),true);
            if(choice&&info.targets!.length>1){
                choice.setValue('');allow.disabled=true;
                choice.control.addEventListener('change',()=>{allow.disabled=!choice.control.value});
            }
            const task=snapshot.tasks.find(t=>t.id===id);
            review.append(detail(task?.user||''),el('strong','',info.title),el('pre','st-dot-detail',info.detail));
            if(choice)review.append(choice.element);
            review.append(row(btn(info.deny,()=>settle(false)),allow));
            reviews.set(id,review);
            if(section==='任务'){showBody();body.scrollTop=0}
        });
    }
    const dismiss=new Map<string,()=>void>();
    let webReview='';
    async function serve(id:string){
        if(runners.has(id)){reviews.get(id)?.scrollIntoView({block:'nearest'});return}
        const state=await rpc('snapshot');
        const task=state.tasks.find(t=>t.id===id);
        const item=state.work?.find(w=>w.id===id);
        if(!task||!item||runners.has(id))throw new Error('操作已变化，请核对最新任务');
        const web=item.call.name.startsWith('browser_');
        if(web&&(webReview||browser.busy(task.targets[0]?.id||'browser')||state.browsers?.some(l=>l.state!=='ready'||l.owner!==state.owner||l.target!==(task.targets[0]?.id||'browser')))){
            throw new Error('专属网页已占用，当前操作仍在等待。请先归还并关闭原网页。');
        }
        const runner=createRunner(host,rpc,()=>snapshot,askAt(id),browser,()=>dismiss.get(id)?.());
        runners.set(id,runner);
        if(web)webReview=id;
        try{await runner.serve(task,item)}
        finally{if(webReview===id)webReview='';runners.delete(id);reviews.delete(id);dismiss.delete(id);await rpc('snapshot')}
    }
    function byId(id:string){for(const r of runners.values()){const v=r.byId(id);if(v)return v}}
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
        body.append(el('h3','','工作区授权'),detail('不勾选项目时默认全局范围（整台电脑；系统与受保护目录除外）。登记文件夹后可收窄为只读或审批编辑。'),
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
                l.state==='user_control'?btn('归还',()=>giveBack(l)):btn('接管',()=>take(l)),
                btn('关闭',()=>closeWeb(l))));
        }
        budgetForm(body,snapshot,btn,change);
        body.append(el('h3','','管家称呼'),name,row(btn('保存称呼',()=>change('name',{value:name.value}))));
        const rollback=el('details','st-limit');
        const destination=detail('');
        const confirm=btn('确认生成旧版副本',async()=>{
            await change('export-legacy',{});
            destination.textContent='已写入管家数据目录的 state-v1.json.v1-safe-export，当前账本未改变。';
        });
        rollback.append(el('summary','','迁回旧版'),detail('只导出副本，保留主对话和生效中的偏好、事实。不会导出承诺、子任务和网页资料，旧版需重新授权并设置跟进。再次导出会更新该副本。'),confirm,destination);
        body.append(rollback);
    }
    function scopeItems(){
        body.append(detail('仅用于下一次交办。未勾选项目时默认全局范围（整台电脑；系统与受保护目录除外）。'));
        body.append(detail('本机指令：/记住 内容、/提醒 YYYY-MM-DD HH:mm 内容、/称呼 名字。不会发送给模型。'));
        for(const g of snapshot.grants)body.append(toggle((g.scope==='edit'?'审批编辑 · ':'只读 · ')+g.root,
            selected.has(g.id),on=>{if(on)selected.add(g.id);else selected.delete(g.id);summary()}));
        if(snapshot.browser){
            const interact=toggle('允许申请点击和输入（仍需逐次确认）',webActions,on=>{webActions=on;summary()});
            interact.hidden=!useBrowser;
            body.append(toggle('按需使用专属网页',useBrowser,on=>{
                useBrowser=on;
                if(!on){webActions=false;const box=interact.querySelector('input');if(box)box.checked=false}
                interact.hidden=!on;summary();
            }),interact);
        }
        body.append(btn('管理工作区与浏览器',()=>go('设置')));
        const available=snapshot.notes.filter(n=>!n.deleted&&!n.archived);
        if(available.length){
            body.append(el('h3','','发给本次模型的记忆'));
            for(const n of available)body.append(toggle(n.text,notes.has(n.id),on=>{
                if(on)notes.add(n.id);else notes.delete(n.id);summary();
            }));
        }
        body.append(btn('管理记忆',()=>go('记忆')));
        if(candidates.length){
            body.append(el('h3','','本次子任务模型'),detail('仅在你点名时改变。子任务说明与选定目标会发给该账号。'));
            const picker=createSelect({title:'本次子任务模型',searchable:true,options:[
                {value:'',label:'跟随管家'},...candidates.map(c=>({label:label(c),value:c.key})),
            ]});
            picker.setValue(agentRoute);
            picker.control.addEventListener('change',()=>{agentRoute=picker.control.value;summary()});
            body.append(picker.element);
        }
        body.append(btn('完成',leave,true));
    }
    function summary(){
        for(const id of selected)if(!snapshot.grants.some(g=>g.id===id))selected.delete(id);
        for(const id of notes)if(!snapshot.notes.some(n=>n.id===id&&!n.deleted&&!n.archived))notes.delete(id);
        if(!snapshot.browser){useBrowser=false;webActions=false}
        const bits=[];
        if(selected.size)bits.push(selected.size+' 个项目');else bits.push('全局');
        if(useBrowser)bits.push(webActions?'网页交互 · 逐项确认':'查看网页');
        if(notes.size)bits.push(notes.size+' 条记忆');
        if(agentRoute)bits.push('子任务：'+(candidates.find(c=>c.key===agentRoute)?.model||'请重新选择模型'));
        scopeText.textContent=bits.join(' · ');scopeText.hidden=!bits.length;
        sendButton.disabled=sending||!input.value.trim()||!localPrefix(input.value.trim())&&!models.some(m=>m.key===snapshot.binding?.key);
    }
    function asks(t:Task,parent:HTMLElement){
        const q=t.prompt;
        if(!q)return;
        const node=el('section','st-ask');
        node.setAttribute('aria-label','待答：'+t.user);
        node.dataset.question=q.id;
        if(t.parent&&snapshot.tasks.filter(c=>c.parent===t.parent&&c.prompt).length>1){
            const target=t.targets[0];
            node.append(detail(target?(target.id==='global'?'全局':target.root):t.user));
        }
        node.append(el('strong','',q.text));
        if(q.handoff){
            if(t.host!==snapshot.owner)node.append(detail('请在原窗口接管。'));
            else if(snapshot.browsers?.some(l=>l.questionId===q.id))return;
            else node.append(detail('只在专属网页内操作，不要把账号或验证码发到聊天。'),
                btn('接管网页',async()=>take(await browser.open(q.handoff!),t),true));
            parent.append(node);return;
        }
        const submit=async(value:string)=>{
            if(waiting.has(q.id))return;
            waiting.add(q.id);
            try{await change('answer',{id:t.id,ticketId:q.id,value});drafts.delete(q.id)}
            finally{waiting.delete(q.id)}
        };
        const choices=el('div','st-options');
        node.append(choices);
        for(const opt of q.options||[])choices.append(btn(opt,()=>submit(opt)));
        if(!q.reportId){
            const custom=createInput({value:drafts.get(q.id)||'',placeholder:'写下你的回答',tabFillPlaceholder:false}).control;
            custom.setAttribute('aria-label','回答：'+q.text);
            custom.setAttribute('data-ask',q.id);
            const answer=btn('回答',()=>submit(custom.value));
            const entry=row(custom,answer);
            const more=btn('其他回答…',()=>{
                entry.hidden=false;more.hidden=true;
                drafts.set(q.id,custom.value);custom.focus();
            });
            more.classList.add('st-other');
            entry.hidden=!!q.options?.length&&!drafts.has(q.id);
            more.hidden=!entry.hidden;
            if(q.options?.length)choices.append(more);
            answer.disabled=!custom.value.trim();
            custom.addEventListener('input',()=>{drafts.set(q.id,custom.value);answer.disabled=!custom.value.trim()});
            custom.addEventListener('keydown',e=>{
                if(e.isComposing)return;
                if(e.key==='Enter'&&custom.value.trim()){e.preventDefault();void submit(custom.value).catch(report)}
                if(e.key==='Escape'&&q.options?.length){
                    e.preventDefault();e.stopPropagation();entry.hidden=true;more.hidden=false;
                    drafts.delete(q.id);custom.value='';answer.disabled=true;more.focus();
                }
            });
            node.append(entry);
        }else{
            const child=snapshot.tasks.find(c=>c.id===q.reportId&&c.parent===t.id&&c.route.key!==t.route.key&&c.status==='done');
            if(child)node.insertBefore(el('pre','st-dot-detail',child.answer),choices);
        }
        // 待答不是硬性阻断：跳过即停止本次任务并撤回问题，避免「x 项待答」无限挂起。
        const skip=btn('跳过并停止',()=>change('stop-tree',{id:t.id}));
        skip.classList.add('st-other');skip.title='不回答这个问题，停止本次任务';
        node.append(skip);
        parent.append(node);
    }
    function transcript(){
        // 隐藏（非活动标签页）时 clientHeight/scrollHeight 为 0，不能据此判定贴底。
        const measurable=chat.clientHeight>0;
        const follow=measurable?(freshAttach||chat.scrollHeight-chat.clientHeight-chat.scrollTop<52):followEnd;
        const prior=measurable?chat.scrollTop:lastTop;
        const focus=document.activeElement instanceof HTMLInputElement?document.activeElement:null;
        const fid=focus?.dataset.ask;
        const blocks:{at:number;node:HTMLElement}[]=[];
        for(const t of snapshot.tasks.filter(t=>!t.parent)){
            const group=el('article','st-turn');
            group.append(el('div','st-user-bubble',t.user));
            if(t.answer){
                const ans=el('div','st-answer');
                const md=el('div','ai-md');
                const fragment=document.createElement('template');
                fragment.innerHTML=mdHtml(t.answer);
                // Remote markup must not initiate network requests on render.
                fragment.content.querySelectorAll('img,source,video,audio,iframe,object,embed,svg image,svg use').forEach(n=>n.remove());
                md.append(fragment.content);ans.append(md);group.append(ans);
            }
            if(t.reason)group.append(detail(t.reason));
            if(t.summary){
                const details=el('details','st-trace');details.append(el('summary','','上下文已整理 · 查看摘录'),el('pre','st-dot-detail',t.summary));group.append(details);
            }
            for(const child of [t,...snapshot.tasks.filter(c=>c.parent===t.id)])asks(child,group);
            blocks.push({at:t.at,node:group});
        }
        const notices=new Map<number,string[]>();
        for(const m of snapshot.notices||[]){
            const lines=notices.get(m.at)||[];lines.push(m.text);notices.set(m.at,lines);
        }
        for(const [at,lines]of notices){
            const block=el('article','st-turn st-proactive');
            block.append(el('div','st-answer',lines.join('\n')));
            blocks.push({at,node:block});
        }
        chat.replaceChildren();
        if(!blocks.length){
            const empty=el('div','st-empty');
            empty.append(detail(snapshot.binding?'有什么想交给我？':'先选定一个账号和模型。'));
            if(!snapshot.binding)empty.append(btn('选择模型',()=>go('设置'),true));
            chat.append(empty);
        }
        const sorted=blocks.sort((a,b)=>a.at-b.at);
        sorted.forEach(({node},i)=>{
            if(i>0&&i===sorted.length-1)chat.append(el('div','st-divider','新消息'));
            chat.append(node);
        });
        const held=snapshot.browsers?.find(l=>l.owner===snapshot.owner&&l.state==='user_control');
        if(held){
            const info=el('section','st-ask st-handoff');
            info.append(el('strong','','专属网页由你操作'),detail('完成操作后再归还。管家不会替你提交，也不会自动重试。'),
                row(btn('查看网页',()=>browser.change(held,'view')),btn('归还网页',()=>giveBack(held),true)));
            chat.append(info);
        }
        if(fid){
            const field=chat.querySelector<HTMLInputElement>('[data-ask="'+CSS.escape(fid)+'"]');
            field?.focus({preventScroll:true});
            if(focus)field?.setSelectionRange(focus.selectionStart,focus.selectionEnd);
        }
        if(measurable){
            chat.scrollTop=follow?chat.scrollHeight:prior;
            freshAttach=false;
            pendingScroll=null;pendingFollow=false;
            followEnd=follow;
            lastTop=chat.scrollTop;
        }else{
            pendingScroll=prior;pendingFollow=follow;
        }
    }
    function focusPrompt(question?:string){
        if(section)leave();
        const card=Array.from(chat.querySelectorAll<HTMLElement>('.st-ask[data-question]'))
            .find(n=>!question||n.dataset.question===question);
        if(!card)return;
        card.scrollIntoView({block:'center'});
        card.querySelector<HTMLElement>('button:not([hidden]):not([disabled]),input')?.focus({preventScroll:true});
    }
    function showBody(){
        if(!snapshot||!section)return;
        title.textContent=section==='中心'?'管家中心':section==='范围'?'本次范围':section;
        back.hidden=section==='中心'||section==='范围';
        const scroll=body.scrollTop;body.replaceChildren();
        switch(section){
        case '设置':options();break;
        case '记忆':memories(body,snapshot);break;
        case '范围':scopeItems();break;
        case '任务':
            for(const node of reviews.values())body.append(node);
            tasksSheet(body,snapshot,btn,change,serve,focusPrompt);break;
        case '跟进':
            if(snapshot.notices?.some(m=>m.unread))body.append(btn('标记提醒已读',()=>change('notice-read',{id:'all'})));
            watches(body,snapshot);break;
        default:{
            const links=el('div','st-links');
            const active=snapshot.tasks.filter(t=>!t.parent&&running(t)).length;
            const info=[['任务',active?active+' 项进行中':'查看记录'],['跟进',(snapshot.watches||[]).filter(w=>!w.stopped).length+' 项跟进'],
                ['记忆',snapshot.notes.filter(n=>!n.archived&&!n.deleted).length+' 条在用'],['设置',snapshot.binding?.model||'尚未绑定']];
            for(const [key,sub]of info){
                const link=btn(key,()=>go(key));
                link.append(el('small','',sub));
                links.append(link);
            }
            body.append(links);
            const recent=(snapshot.notices||[]).slice(-3).reverse();
            if(recent.length)body.append(el('h3','','最近提醒'));
            for(const m of recent)body.append(detail((m.unread?'● ':'')+m.text));
            for(const t of snapshot.tasks.filter(t=>!t.parent).slice(-3).reverse()){
                body.append(row(el('span','st-task-title',t.user),btn('查看',()=>go('任务'))));
            }
        }}
        body.scrollTop=scroll;
    }
    function go(to:string){
        if(shade.hidden){previousFocus=document.activeElement as HTMLElement|null;modal.open({showClose:false,body:[]})}
        section=to;shade.dataset.section=to;shade.hidden=false;chat.inert=true;composer.inert=true;nav.inert=true;
        body.scrollTop=0;showBody();close.focus({preventScroll:true});
    }
    function leave(){modal.close();resetSheet()}
    function resetSheet(){
        section='';shade.hidden=true;chat.inert=false;composer.inert=false;nav.inert=false;
        if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});else input.focus();
        previousFocus=null;
    }
    root.addEventListener('keydown',e=>{
        if(!section||e.isComposing)return;
        if(e.key==='Tab'){
            const focusable=Array.from(sheet.querySelectorAll<HTMLElement>('button:not([disabled]),input,textarea,select,summary,[tabindex="0"]')).filter(n=>n.getClientRects().length>0);
            const next=e.shiftKey?focusable.at(-1):focusable[0];
            if(document.activeElement===(e.shiftKey?focusable[0]:focusable.at(-1))){e.preventDefault();next?.focus()}
        }
    });
    async function send(){
        if(!snapshot||sending)return;
        const user=input.value.trim();
        if(!user)return;
        const local=localCommand(user);
        if(local){
            sending=true;
            try{
                if(local.op)await change(local.op,local.fields||{});
                if(input.value.trim()===user)input.value='';
                input.style.height='';go(local.section);
            }finally{sending=false;summary()}
            return;
        }
        if(!models.some(m=>m.key===snapshot.binding?.key)){go('设置');return}
        const targets=[...selected],memory=[...notes],web=useBrowser,route=agentRoute;
        const requestId=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        await ensureHome();
        const tools=offeredTools(host,{...snapshot,candidates},targets,web,route,webActions,homeRoot);
        const payload={requestId,value:user,targets,memory,useBrowser:web,webActions,tools,agentRoute:route,id:snapshot.binding?.key};
        sending=true;summary();
        try{
            await change('dispatch',payload);
            if(input.value.trim()===user)input.value='';
            selected.clear();notes.clear();useBrowser=false;webActions=false;agentRoute='';
            input.style.height='';chat.scrollTop=chat.scrollHeight;input.focus();
        }finally{sending=false;summary()}
    }
    input.addEventListener('input',()=>{
        input.style.height='auto';input.style.height=Math.min(132,input.scrollHeight)+'px';
        if(snapshot)summary();
    });
    input.addEventListener('keydown',e=>{
        if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){
            e.preventDefault();e.stopPropagation();void send().catch(report);
        }
    });
    function render(){
        if(!snapshot)return;
        const live=snapshot.tasks.filter(t=>!t.parent&&running(t));
        const asks=snapshot.tasks.filter(t=>!!t.prompt);
        const decisions=snapshot.tasks.filter(t=>t.status==='waiting'&&!t.prompt);
        const unread=snapshot.notices?.some(m=>m.unread)||snapshot.watches?.some(w=>w.unread);
        const held=snapshot.browsers?.find(l=>l.state==='user_control'&&l.owner===snapshot.owner);
        const attention=!!(asks.length||decisions.length||unread||held);
        entry.classList.toggle('st-unread',attention);
        subtitle.textContent=attention?'待查看':live.length?live.length+' 项':'全局';
        stewardTabs().badge(attention);
        if(!held)stewardTabs().release();
        if(!visible)return;
        identity.textContent=snapshot.identity.name;
        const outstanding=asks.filter(t=>!held||t.prompt?.id!==held.questionId);
        const pending=decisions.length||reviews.size;
        caption.textContent=live.length&&!outstanding.length&&!pending&&!held?'处理中 · '+live.length:'';
        capsule.classList.toggle('st-running',!!live.length);
        capsule.classList.toggle('st-unread',!!unread);
        status.replaceChildren();
        if(outstanding.length){
            const jump=btn(outstanding.length+' 项待答',()=>focusPrompt());
            jump.classList.add('st-jump');status.append(jump);
        }
        if(pending){action.textContent=Math.max(decisions.length,reviews.size)+' 项待确认';status.append(action)}
        if(held){const b=btn('归还并继续',()=>giveBack(held));b.classList.add('st-return');status.append(b)}
        if(snapshot.binding&&!models.some(m=>m.key===snapshot.binding?.key))status.append(btn('重新绑定模型',()=>go('设置')));
        summary();transcript();
        if(section&&!(body.contains(document.activeElement)&&document.activeElement?.matches('input,textarea,select')))showBody();
    }
    async function refresh(force=false){
        if(!force&&(refreshing||document.hidden))return;
        refreshing=true;
        try{await rpc('snapshot');await browser.reap()}catch(e){report(e)}finally{refreshing=false}
    }
    const view={element:root,attach(){
        visible=true;section='';shade.hidden=true;chat.inert=false;composer.inert=false;nav.inert=false;
        freshAttach=true;pendingScroll=null;pendingFollow=false;followEnd=true;
        resize?.observe(chat);
        void ensureHome();
        void refresh(true).then(()=>{if(!visible)return;render();if(snapshot&&!snapshot.binding)go('设置')});
    },detach(){resize?.disconnect();visible=false;modal.close();section='';shade.hidden=true}};
    function mount(){
        const panel=document.querySelector('#ai-sessions-panel');
        if(!panel||entry.isConnected)return;
        // 入口放进会话列表滚动区顶部，随列表一起滚动；整树重建时由 ai-session-list.ts
        // 按 data-ai-list-head 标记保留并放回队首。
        const list=panel.querySelector('#ai-session-list');
        const actions=panel.querySelector('#ai-session-actions');
        if(list){
            entry.dataset.aiListHead='1';
            list.prepend(entry);
        }else if(actions)actions.after(entry);
        else panel.querySelector('.sb-head')?.after(entry);
        void ensureHome();
        void refresh();
        const interval=setInterval(()=>{void refresh()},2000);
        window.addEventListener('pagehide',()=>{
            clearInterval(interval);
            for(const runner of runners.values())runner.cancelLocal();
        },{once:true});
        document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh()});
    }
    return {mount,byId};
}
