// 每个输入视图持有自己的 DOM 和监听生命周期。面板提供的渲染器按会话调用，
// 输入区的估算、按钮和详情使用同一份草稿，不能回读另一个视图。
import {bindComposerControls} from '../panel/ai-panel-chip-bindings.ts';
import {createAIUsageUI,currentUsageReader,type sessionUsageTotals} from '../usage/ai-usage-ui.ts';
import {createAIPanelPopoverBindings,type AIPanelPopoverBindingsDeps} from '../panel/ai-panel-popover-bindings.ts';
import type {PrivacyBannerHost} from './ai-privacy-banner.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

type Estimate={tokens:number;windowSize:number;percent:number};
type Surface={session:any;refs:any;items:any[];estimate:Estimate;gate:{blocked?:boolean;compactBlocked?:boolean}};
// 只有显式提交时才允许发起压缩，主面板和标签页使用同一套提示与草稿保留策略。
export function composerContextWarning(gate:Surface['gate'],request:()=>boolean) {
    if (!gate.blocked) return;
    if (request()) return {message:'正在尝试压缩上下文，草稿已保留，压缩后请重新发送。',error:false};
    const message=gate.compactBlocked
        ? '上下文已超过模型上限：可压缩上下文（/compact，摘要略粗），或切换更大上下文的模型'
        : '上下文已超过发送上限，请先压缩上下文（/compact）或减少附件';
    return {message,error:true};
}

export type ComposerSurfaceServices = {
    turn:{
        syncSendStopButtons:(busy:boolean,refs:any,items:()=>any[])=>void;
        mountPrivacy:(host:Pick<PrivacyBannerHost,'before'|'signal'|'getInputEl'|'getAttachments'|'getCurrentSession'>)=>{scheduleRefresh:()=>void};
        syncComposerGate:(session:SessionLike,refs:any,items:()=>any[],gate:Surface['gate'],busy:boolean)=>boolean;
        requestCompactSmart:(options:{flashNotify:boolean},opts:{session:SessionLike})=>boolean;
        syncCtxCompactButton:(refs:any,session:SessionLike)=>void;
        autoCompactOnGateBlocked:(session:SessionLike,tokens:number)=>boolean;
    };
    estimate:(session:any,draft:{input:HTMLElement;items:any[]})=>Estimate;
    banner:(host:Surface)=>unknown;
    dismiss:(host:Surface)=>void;
    context:(refresh:boolean,host:Surface)=>Promise<void>;
    quota:AIPanelPopoverBindingsDeps['quota'];
    sessionModelRef:(session:any)=>any;
    renderQuota:(target:{el:any;session:any})=>void;
    worktree:{syncChip:(session:any,node?:HTMLElement,toggle?:HTMLElement)=>void;toggleForSession:(session:any)=>Promise<void>;openChipDialog:(session:any)=>unknown};
    restore:(session:any)=>unknown;
};

export function mountComposerUsage(el:any,signal:AbortSignal,currentSession:()=>any,options:{
    quota?:ComposerSurfaceServices['quota']; sessionModelRef?:ComposerSurfaceServices['sessionModelRef'];
    compact?:()=>void;render?:(refresh:boolean)=>void;
    usage?:ReturnType<typeof createAIUsageUI>;hideChanges?:()=>void;
    totals?:typeof sessionUsageTotals;
}){
    const noop=()=>{};
    const usage=options.usage || createAIUsageUI({el,currentTotals:currentUsageReader(currentSession,options.totals),
        ui:{renderCtxPopover:options.render || noop}});
    createAIPanelPopoverBindings({
        el,document,signal,currentSession,quota:options.quota || {peek:noop,query:noop,show:noop},
        sessionModelRef:options.sessionModelRef || noop,
        statsPop:{toggle:usage.toggleStatsPop,elementOf:usage.statsPopEl,hideAll:usage.hideStatsPops,openKind:usage.openStatsPopKind},
        ctxPop:{toggle:usage.toggleCtxPop,hide:usage.hideStatsPops},changesPop:{hide:options.hideChanges || noop},startCompact:options.compact || noop,
    }).bind();
    return usage;
}

export function mountComposerSurface(services:ComposerSurfaceServices,host:{
    activity:(id:string)=>{busy:boolean;hint:string};
    refs:any;input:HTMLElement;todos:HTMLElement;signal:AbortSignal;
    actions:Pick<Parameters<typeof bindComposerControls>[0],'showAttachMenu'|'openExpandEditor'|'showPermissionMenu'|'togglePlanMode'|'showModelPicker'>;
    panel?:{usage:ReturnType<typeof createAIUsageUI>;hideChanges:()=>void;dismiss:()=>void;gate:{blocked:boolean};};
    currentSession:()=>any;getAttachments:()=>any[];refresh:()=>void;
}) {
    const {refs:el,signal,currentSession,getAttachments,input}=host;
    const privacy=services.turn.mountPrivacy({getInputEl:()=>input,getAttachments,getCurrentSession:currentSession,...(host.panel?{}:{before:host.todos,signal})});
    let state:Surface|undefined;
    const update=()=>{
        const session=currentSession();
        if(!session) return;
        const items=getAttachments();
        const estimate=services.estimate(session,{input,items});
        state={session,refs:el,items,estimate,gate:{}};
        services.banner(state);
        services.turn.syncCtxCompactButton(el,session);
        return state;
    };
    const compact=()=>{
        const session=currentSession();
        if(!session || session.archivedAt) return;
        services.turn.requestCompactSmart({flashNotify:true},{session});
        host.refresh();
    };
    const usage=mountComposerUsage(el,signal,currentSession,{
        quota:services.quota,sessionModelRef:services.sessionModelRef,compact,usage:host.panel?.usage,hideChanges:host.panel?.hideChanges,
        render:(refresh:boolean)=>{
            const view=update();
            if(view) void services.context(refresh,view);
        },
    });
    bindComposerControls({
        el,currentSession,startCompact:compact,archiveSession:services.restore,
        dismissCtxBanner:()=>{if(host.panel) host.panel.dismiss(); else if(state) services.dismiss(state);},
        ...host.actions,
    },signal);
    function bindIsolation(button:HTMLButtonElement|undefined,action:(session:any)=>unknown){
        button?.addEventListener('click',async()=>{
            const session=currentSession();
            if(!session || session._stub || session._loadError || session.archivedAt) return;
            await action(session);
            if(!signal.aborted && currentSession()===session) host.refresh();
        },{signal});
    }
    bindIsolation(el.chipWorktree,services.worktree.openChipDialog);
    bindIsolation(el.worktreeToggle,services.worktree.toggleForSession);
    // 流、压缩、出入队独立于正文和计量刷新。事件到达时按当前绑定读取，不缓存宿主快照。
    let lastHint='';
    function paintHint(text:string,busy:boolean) {
        if (el.hint && (busy || text || (lastHint && el.hint.textContent===lastHint))) el.hint.textContent=text;
        lastHint=text;
    }
    function syncActivity(id?:string) {
        const sessionId=currentSession()?.id;
        if (!sessionId || (id && id!==sessionId) || signal.aborted) return;
        const state=host.activity(sessionId);
        services.turn.syncSendStopButtons(state.busy,{...el,input},getAttachments);
        paintHint(state.hint,state.busy);
    }
    function refresh(locked:boolean,sticky:boolean){
        const panel=host.panel;
        if(panel) privacy.scheduleRefresh();
        const view=panel ? undefined : update();
        if(!panel && !view) return;
        const session=panel ? currentSession() : view!.session;
        const {busy,hint}=session ? host.activity(session.id) : {busy:false,hint:''};
        const refs=panel ? el : {...el,input,composer:input.closest('.ai-composer'),hint:sticky && !busy?null:el.hint};
        const archived=services.turn.syncComposerGate(session,refs,getAttachments,panel?.gate || view!.gate,busy);
        if(!archived) paintHint(hint,busy);
        if(locked) el.send.disabled=true;
        if(!view) return archived;
        if(el.chipWorktree || el.worktreeToggle) services.worktree.syncChip(session,el.chipWorktree,el.worktreeToggle);
        if(el.worktreeToggle) el.worktreeToggle.disabled=busy || locked || archived;
        services.renderQuota({el,session});
        const kind=usage.openStatsPopKind();
        if(kind==='ctx') void services.context(false,view);
        if(kind==='token') usage.renderTokenPopover();
        if(kind==='session') usage.renderSessionPopover();
        return view.estimate;
    }
    // 只在明确提交时尝试压缩，键入和刷新计量条均不触发模型调用。
    function blocked() {
        const view = update();
        return view && composerContextWarning(view.gate, () =>
            services.turn.autoCompactOnGateBlocked(view.session, view.estimate.tokens))?.message;
    }
    return {refresh,syncActivity,changed:privacy.scheduleRefresh,blocked};
}
