// 每个会话视图一个控制器。宿主负责选择目标、提供内容和布局，控制器负责
// 保存现场、激活顺序、异步结果归属和逆序释放。不同视图绝不互相切换选择。
import {observeConversationScroll,conversationScrollPosition} from './conversation-scroll.ts';
import {conversationScrollState} from './conversation-scroll-state.ts';

import {conversationPolicy,type ConversationKind} from '../conversation-policy.ts';

type FeatureContext={root:HTMLElement;body:HTMLElement;signal:AbortSignal;id:()=>string|undefined;kind:()=>ConversationKind};
type Feature=(view:FeatureContext)=>{refresh?:()=>void;dispose?:()=>void}|void;
const previews=new WeakMap<HTMLElement,()=>void>();

// 操作来源始终是工具条所在的 DOM，不依赖当前面板的选择，也不从 SVG 的 ShadowRoot 反查。
export function conversationOverlayHost(origin?:Element|null){
    return origin?.closest?.<HTMLElement>('.conversation-view, .agentview-pane, #ai-panel') || null;
}
export function ownConversationPreview(host:HTMLElement,close:()=>void){
    previews.get(host)?.();
    previews.set(host,close);
    return ()=>{if(previews.get(host)===close) previews.delete(host);};
}

// 普通视图功能只在这里登记。每个实例按自己的会话和类型刷新，随视图释放。
const conversationFeatures:Feature[]=[
    ({root,id})=>{
        let last:string|undefined;
        const close=()=>{previews.get(root)?.();previews.delete(root);};
        return {refresh(){if(last!==id()) close();last=id();},dispose:close};
    },
];

type Resource={dispose:()=>void}|(()=>void)|undefined|null;
type Activation={
    previousId?:string;
    save?:()=>void;
    select?:()=>void;
    restore?:()=>void;
    refresh:()=>void;
    enter?:()=>void;
    hydrate?:()=>Promise<unknown>;
    failed?:(error:unknown)=>void;
    position?:number;
    leave?:()=>void;
};
export function createConversationLifecycle(body?:HTMLElement|null,extensions:Feature[]=[]){
    const lifetime=new AbortController();
    const {signal}=lifetime;
    const positions=new Map<string,number>();
    const cleanup:Array<()=>void>=[];
    let current:{id:string;hooks:Activation}|undefined;
    let scheduled:ReturnType<typeof setTimeout>|undefined;
    let restoring:ResizeObserver|undefined;
    function mount(...resources:Resource[]){
        for(const resource of resources){
            if(!resource) continue;
            const dispose=typeof resource==='function'?resource:()=>resource.dispose();
            if(signal.aborted) dispose(); else cleanup.push(dispose);
        }
    }
    const features:Array<()=>void>=[];
    const root=conversationOverlayHost(body);
    if(root && body){
        const context:FeatureContext={root,body,signal,id:()=>current?.id,kind:()=>{
            const kind=root.dataset.conversation as ConversationKind;
            return conversationPolicy[kind]?kind:'main';
        }};
        for(const install of [...conversationFeatures,...extensions]){
            const feature=install(context);
            if(feature?.refresh) features.push(feature.refresh);
            mount(feature?.dispose);
        }
    }
    function savePosition(id:string){
        if(!id || !body?.clientHeight) return;
        const top=conversationScrollPosition(body);
        positions.delete(id);
        if(top!=null) positions.set(id,top);
        if(positions.size>80) positions.delete(positions.keys().next().value!);
    }
    function deactivate(remember=true){
        clearTimeout(scheduled);
        scheduled=undefined;
        restoring?.disconnect();
        restoring=undefined;
        const old=current;
        current=undefined;
        if(!old) return;
        if(remember) savePosition(old.id);
        try {old.hooks.leave?.();} catch(error){console.warn('会话现场保存失败',error);}
    }
    function refresh(paint?:()=>void){
        if(signal.aborted || !current) return;
        (typeof paint==='function'?paint:current.hooks.refresh)();
        for(const update of features) update();
    }
    function schedule(delay=0){
        if(signal.aborted || !current || scheduled!=null) return;
        scheduled=setTimeout(()=>{scheduled=undefined;refresh();},delay);
    }
    function switchSession(id:string,hooks:Activation){
        if(signal.aborted) return;
        const previous=hooks.previousId ?? current?.id;
        const changed=previous!==id;
        if(changed && previous){
            savePosition(previous);
            hooks.save?.();
        }
        deactivate(false);
        const ticket=current={id,hooks};
        const live=()=>current===ticket && !signal.aborted;
        hooks.select?.();
        if(!live()) return;
        if(changed) hooks.restore?.();
        if(!live()) return;
        const position=hooks.position ?? positions.get(id);
        const state=body && conversationScrollState(body);
        if(state) state.restoring=changed && position!=null;
        try {refresh();} finally {if(state) state.restoring=false;}
        const finish=()=>{
            if(!live() || !changed) return;
            if(position!=null && body){
                const apply=()=>{
                    if(!live() || !body.clientHeight) return;
                    restoring?.disconnect();
                    restoring=undefined;
                    const state=conversationScrollState(body);
                    state.noteSmoothScroll(0);
                    state.setStickBottom(false);
                    body.scrollTop=position;
                    state.restored?.(body.scrollTop);
                };
                if(!body.clientHeight && typeof ResizeObserver==='function'){
                    restoring=new ResizeObserver(apply);
                    restoring.observe(body);
                }else apply();
            }
            hooks.enter?.();
        };
        if(!hooks.hydrate || !live()) return finish();
        void Promise.resolve().then(()=>live() ? hooks.hydrate?.() : undefined).then(()=>{
            if(!live()) return;
            refresh();
            finish();
        },error=>{if(live()) hooks.failed?.(error);});
    }
    function dispose(){
        if(signal.aborted) return;
        deactivate();
        lifetime.abort();
        for(const release of cleanup.reverse()){
            try {release();} catch(error){console.warn('会话视图释放失败',error);}
        }
        cleanup.length=0;
        positions.clear();
    }
    return {signal,mount,refresh,schedule,switchSession,deactivate,dispose,activeId:()=>current?.id};
}

// 面板提供已有滚动按钮与底部留白。标签页及任务视图按相同顺序安装并回收。
export function mountConversationTab(body:HTMLElement){
    const lifecycle=createConversationLifecycle(body);
    const scroll=observeConversationScroll(body);
    lifecycle.mount(scroll);
    return {lifecycle,scroll};
}

export function bindConversationMessages(body:HTMLElement,signal:AbortSignal,actions:{
    handleMessageClick:(event:MouseEvent)=>void;
    openTargets?:(targets:Array<{path:string;line:number;column:number}>)=>void;
    showAIMessageContextMenu?:(event:MouseEvent)=>void;
}){
    body.addEventListener('click',actions.handleMessageClick,{signal});
    body.addEventListener('click',event=>{
        const chip=(event.target as Element)?.closest?.<HTMLElement>('.ai-file-ref[data-ai-ref-path]');
        if(!chip) return;
        actions.openTargets?.([{path:chip.dataset.aiRefPath!,line:Number(chip.dataset.aiRefLine)||0,column:Number(chip.dataset.aiRefCol)||0}]);
    },{signal});
    body.addEventListener('contextmenu',event=>{
        if(event.defaultPrevented || !actions.showAIMessageContextMenu) return;
        event.preventDefault();
        event.stopPropagation();
        actions.showAIMessageContextMenu(event);
    },{signal});
}
