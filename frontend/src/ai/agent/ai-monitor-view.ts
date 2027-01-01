// 被动的会话/群聊镜像。历史只读，进行中的内容来自原窗口已认领的流，不订原始 ai-* 广播。
import {replaySessionLog} from '../session/ai-session-store.ts';
import {replayGroupLog} from '../group/ai-group-store.ts';
import {createMarkdownRenderer} from '../../core/render/markdown.ts';
import {createIconButton} from '../../core/ui/public.ts';
import {subscribeMonitor,collectMonitorRows,identity,matchingIndex,putRow,type MonitorRow,type HistoryRow,type DisplayRow} from './ai-monitor-wire.ts';

interface Deps {
    sessionId:string;kind?:string;workspace?:string;origin?:string;
    backend:{AISessionRead?:(sid:string)=>Promise<string>;AIGroupRead?:(sid:string)=>Promise<string>};
    onOpenHome?:()=>boolean|void|Promise<boolean|void>;
    onTitle?:(title:string)=>void;
    onClose?:()=>void;
}
export function createAIMonitorView(deps:Deps){
    const group=deps.kind==='group';
    let dead=false,follow=true,generation=0;
    let body:HTMLElement,heading:HTMLElement,status:HTMLElement,title:HTMLElement;
    let sourceAway=false,streamAway=false,diskError='',transportMissing=false,unconfirmedOverflow=false;
    let timer:ReturnType<typeof setTimeout>|undefined,followup:ReturnType<typeof setTimeout>|undefined;
    let unsubscribe:(()=>void)|null=null;
    let entries:HistoryRow[]=[];
    const frames=new Map<string,MonitorRow>();
    const nodes=new Map<string,HTMLElement>();
    const renderer=createMarkdownRenderer();
    function mount(container:HTMLElement){
        const root=document.createElement('main');
        root.className='monitor-root';
        heading=document.createElement('header');heading.className='aux-window-head';
        const name=document.createElement('span');name.className='aux-window-title';name.textContent=group?'群聊监控':'会话监控';
        title=document.createElement('span');title.className='aux-window-pill';title.textContent='只读';
        status=document.createElement('span');status.className='monitor-status';status.setAttribute('role','status');
        const space=document.createElement('div');space.className='aux-window-spacer';
        heading.append(name,title);
        if(deps.workspace){const ws=document.createElement('span');ws.className='aux-window-pill';ws.textContent=deps.workspace.split(/[\\/]/).filter(Boolean).at(-1)||'工作区';ws.title=deps.workspace;heading.append(ws);}
        heading.append(status,space);
        function button(icon:string,label:string,cb:()=>void){
            const b=createIconButton({icon,accessibleName:label,iconSize:12,appearance:'plain',className:'aux-window-btn',onClick:cb});
            heading.append(b);
        }
        if(deps.origin && deps.onOpenHome)button('new-window','回到会话窗口',()=>{void Promise.resolve().then(()=>deps.onOpenHome?.()).then(ok=>{
            sourceAway=ok===false;paintStatus();
        }).catch(()=>{sourceAway=true;paintStatus();});});
        button('refresh','刷新已保存记录',()=>{void reload();});
        button('close','关闭',()=>deps.onClose?.());
        body=document.createElement('section');body.className='monitor-body aux-window-body';
        body.addEventListener('scroll',()=>{follow=body.scrollTop+body.clientHeight>=body.scrollHeight-32;},{passive:true});
        root.append(heading,body);container.replaceChildren(root);
        unsubscribe=subscribeMonitor({kind:group?'group':'session',id:deps.sessionId},onFrame,undefined,(event,epoch)=>{
            if(event==='offer')streamAway=false;
            if(event==='owner-away'){
                streamAway=true;
                for(const [k,row] of frames)if(row.epoch===epoch&&!row.ended)frames.set(k,{...row,ended:true,note:''});
                render();
            }
            scheduleReload();
        });
        transportMissing=!unsubscribe;paintStatus();void reload();
    }
    function paintStatus(){
        if(dead||!status)return;
        const list=[...frames.values()],active=list.filter(r=>!r.ended),latest=list.at(-1);
        status.textContent=sourceAway?'原会话窗口已关闭，可查看已保存记录':diskError||active.at(-1)?.note
            ||(active.length?'运行中':latest?.note)|| (streamAway?'实时来源窗口已离开，可刷新已保存记录':unconfirmedOverflow?'较早的未确认片段已释放，可刷新已保存记录':transportMissing?'实时通道不可用，可刷新已保存记录':'空闲');
        status.classList.toggle('running',!!active.length&&!sourceAway);
    }
    function draw(node:HTMLElement,row:DisplayRow){
        node.className='monitor-row '+(row.role==='user'?'monitor-row-user':row.live?'monitor-row-live':'monitor-row-assistant');
        const meta=document.createElement('div');meta.className='monitor-row-meta';
        meta.textContent=(row.name||(row.role==='user'?'用户':group?'群聊':'助手'))+(row.live?'（实时）':'');
        node.replaceChildren(meta);
        const result=document.createElement('div');result.className='monitor-row-text';
        if(row.role==='user')result.textContent=row.text;
        else if(row.text){try{result.innerHTML=renderer.renderMarkdownHtml(row.text,{aiMath:true});}catch{result.textContent=row.text;}}
        node.append(result);
    }
    function render(){
        if(dead)return;
        const active=[...frames.values()];
        const fragment=document.createDocumentFragment();
        nodes.clear();
        // Keep empty source positions in the map: streaming assistants on disk may still contain no body.
        const visible=collectMonitorRows(entries,active,group);
        for(const r of visible){const el=document.createElement('article');draw(el,r);fragment.append(el);if(r.source)nodes.set(r.source,el);}
        if(!visible.length){const empty=document.createElement('p');empty.className='monitor-empty';empty.textContent='还没有已保存的消息。';fragment.append(empty);}
        body.replaceChildren(fragment);
        if(follow)body.scrollTop=body.scrollHeight;
        paintStatus();
    }
    function onFrame(row:MonitorRow){
        if(dead||!putRow(frames,row))return;
        // 只裁剪已结束、但尚未在日志里确认的投影。长期只读窗口不能无限保存落盘失败的正文。
        let bytes=0,count=0;
        for(const [k,v] of [...frames].reverse())if(v.ended){
            bytes+=2*v.text.length;count++;
            if(count>48||(count>1&&bytes>1024*1024)){frames.delete(k);nodes.delete(k);unconfirmedOverflow=true;}
        }
        // New stream/modal attach: read initial log once. Per-token updates touch only its own row.
        const n=nodes.get(identity(row));
        if(!row.ended&&n){
            draw(n,{role:'assistant',name:row.name,text:row.text||row.note,live:true});
            if(follow)body.scrollTop=body.scrollHeight;
            paintStatus();
        }else render();
        if(row.ended)scheduleReload();
    }
    async function reload(){
        if(dead)return;
        const gen=++generation;
        try{
            const text=String(await (group?deps.backend.AIGroupRead!(deps.sessionId):deps.backend.AISessionRead!(deps.sessionId))||'');
            if(dead||gen!==generation)return;
            const replay=group?replayGroupLog(text):replaySessionLog(text);
            entries=replay.messages||[];diskError='';
            const label=String(replay.header?.title||replay.header?.name||'');
            if(label&&title.textContent!==label){title.textContent=label;deps.onTitle?.(label+' · 会话监控 · CaDt-DataLens');}
            for(const [key,r] of frames){
                const i=matchingIndex(entries,r,group);
                if(r.ended && i>=0 && String(entries[i].content??'')===r.text)frames.delete(key);
            }
            render();
        }catch(error){if(dead||gen!==generation)return;diskError='读取失败：'+String(error instanceof Error?error.message:error);paintStatus();}
    }
    function scheduleReload(){
        if(dead)return;
        // Only on an actual lifecycle boundary, not while streaming or idle. Persistence may debounce its final flush.
        clearTimeout(timer);clearTimeout(followup);
        timer=setTimeout(()=>{void reload();},100);
        followup=setTimeout(()=>{void reload();},1600);
    }
    function dispose(){if(dead)return;dead=true;generation++;clearTimeout(timer);clearTimeout(followup);unsubscribe?.();frames.clear();nodes.clear();entries=[];}
    return {mount,dispose,reloadForTest:reload};
}
