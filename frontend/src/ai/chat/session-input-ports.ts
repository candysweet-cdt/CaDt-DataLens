// 工作侧聊与面板共用输入实例工厂、快捷键、附件菜单、斜杠命令和展开编辑桥。
// 每次挂载仅保留此页的 DOM 和目标 ID。卸载即撤销异步回写资格。
import {createAISuggestionOverlay} from './ai-suggestion-overlay.ts';
import type {createAINextSuggestion} from './ai-next-suggestion.ts';
import {createAITodos} from './ai-todos.ts';
import {mountSessionVoice} from '../voice/voice-input.ts';
import type {createAIInputStack} from './ai-input-stack.ts';
import type {createAIModelPicker} from '../settings/ai-model-picker.ts';
import type {createAISlash} from './ai-slash.ts';
import type {AIComposerDeps} from './ai-composer.ts';

import {mountComposerSurface,type ComposerSurfaceServices} from './composer-surface.ts';
type Services = {
    surface:ComposerSurfaceServices;
    inputStack:ReturnType<typeof createAIInputStack>;
    showPermissionMenu:(side:{anchor:HTMLElement;session:any;option:Host['option']})=>void;
    cancelStartingTurn:(id:string)=>number;
    createWorktree:(session:any,label:string,opts?:{provider:'snapshot'})=>Promise<any>;
    handlePlanCommand:(arg:string,target:any,submit:(text:string)=>void)=>void;
    cancelOneShot:()=>void;
    nextSuggestion?:ReturnType<typeof createAINextSuggestion>;
    modelActions:ReturnType<typeof import('../settings/ai-model-actions.ts').createAIModelActions>;
    persist:()=>void;
    pickerMod:ReturnType<typeof createAIModelPicker>;
    slashMod:ReturnType<typeof createAISlash>;
    composerExpand:{
        registerComposer:(id:string,ports:ReturnType<typeof createAIInputStack>['expanded'])=>()=>void;
        notifyHosts:(id:string)=>void;
    };
    sessionScopeRoot:(s:any)=>string;
    runningBackgroundCountOf:(id:string)=>number;
};
import type {ComposerSessionSpan} from './composer-serialization.ts';
import {lookupTranscriptIndex} from '../session/ai-history-locator.ts';
import {renderSessionPermissionChip} from '../session/ai-session-permission-view.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
type Host = {
    textOnly?:boolean;
    refs:any;syncPrimary:()=>void;refresh:()=>void;refreshTakeover:()=>void;
    todos: HTMLDivElement;
    input:HTMLElement; initialText?:string; send:HTMLButtonElement; stop:HTMLButtonElement; pick:HTMLButtonElement;
    expand:HTMLButtonElement; mic:HTMLButtonElement; chips:HTMLElement; slashPop:HTMLElement; queueList:HTMLElement;
    refreshStats:()=>void;scrollToBottom:()=>void;following:()=>boolean;save:()=>void;
    canSubmit:()=>boolean;submit:(text:string,options:{items:any[];composerLayout?:unknown})=>Promise<boolean|undefined>;
    suggestion:HTMLElement; permission:HTMLButtonElement; model:HTMLButtonElement; option:(key:string,value:string)=>void; command:(name:string)=>Promise<string>;
};

export function mountSessionInput(id:string, host:Host, services:Services, files:{
    initialQuote?:{source?:string;index:number;scope:string;content:string};
    links?:ComposerSessionSpan[];load:()=>any[]; save:(items:any[],links?:ComposerSessionSpan[])=>void;
}) {
    const {inputStack,slashMod,composerExpand,sessionScopeRoot,runningBackgroundCountOf} = services;
    const {sessionPorts,queueMod} = inputStack;
    const {buildComposer,streams,sessionById,stopGeneration,menu} = sessionPorts;
    const {input,send,stop,pick,expand,mic,queueList} = host;
    const lifetime = new AbortController();
    const {signal} = lifetime;
    const active = () => !signal.aborted && !composerControl(input).disabled && input.isConnected;
    const currentSession = () => active() ? sessionById(id) : null;
    const live = () => streams.get(id);
    const stopHere:AIComposerDeps['stopGeneration'] = (_target,byUser,opts) => {
        const stream = live();
        if (!active()) return;
        if (stream) stopGeneration(stream,byUser,opts);
        else if (!services.cancelStartingTurn(id) && sessionPorts.compactOf(id)) services.cancelOneShot();
    };
    const el = {input,send,stop,suggestion:host.suggestion,attach:host.chips,attachBtn:pick,expandBtn:expand,slash:host.slashPop} as AIComposerDeps['el'];
    const slashState = {open:false,index:0,items:[]};
    let surface:ReturnType<typeof mountComposerSurface>|undefined;
    const {drafts}=sessionPorts;
    let publishDraft:(()=>void)|undefined;
    const sync = () => {
        if (!active() || drafts.applying(input) || bindings?.composing()) return;
        publishDraft?.();
        files.save(composer.getAttachments().slice(),composer.rich?.sessionSpans());
        host.save();
        surface?.changed();
    };
    const noop = () => {};
    const ui = {updateSendState:sync,updateContextCount:host.refreshStats,updateSlash:()=>slash.updateSlash(),
        renderMessageQueue:()=>{queueMod.renderMessageQueue(); repaint();}} as AIComposerDeps['ui'];
    let preview:ReturnType<ReturnType<typeof createAINextSuggestion>['mountView']>|undefined;
    const composer = buildComposer({
        el,ui,currentSession,textOnly:host.textOnly,getScopeRoot:()=>currentSession() ? sessionScopeRoot(currentSession()) : '',
        syncStreamView:()=>live() || null, stopGeneration:stopHere,
        navigation:{...sessionPorts.navigation,jumpQuote:index=>{
            const root=input.closest('.sidechat-root');
            const row=root && lookupTranscriptIndex(root,index);
            if(!row) return false;
            row.scrollIntoView({block:'center'});
            return true;
        }},
        suggestion:{review:()=>preview?.review(),dismiss:()=>preview?.dismiss() || false,prepareSend:text=>preview?.prepareSend(text),
            adopt:()=>preview?.adopt() || null,invalidate:reason=>preview?.invalidate(reason)},
        slashState,hideSlash:()=>slash.hideSlash(), moveSlashSelection:n=>slash.moveSlashSelection(n),
        runSlashCommand:item=>slash.runSlashCommand(item as Record<string,unknown>),handleSlashText:text=>slash.handleSlashText(text),
        submitText:async(text,_index,extra:any)=>!!await host.submit(text,{items:extra.attachments,composerLayout:extra.composerLayout}),
        dropComposerDraft:()=>{if(host.textOnly) sync();},
        notifyComposerExpandPage:()=>{if (active()) composerExpand.notifyHosts(id);},
    },()=>active() && host.canSubmit(),{...menu,requestCompact:()=>{
        const session=currentSession();
        if(session) services.surface.turn.requestCompactSmart({flashNotify:true},{session});
    }});
    const compact = (opts?:{instruction?:string}) => host.command('/compact' + (opts?.instruction ? ' '+opts.instruction : ''));
    const slash = slashMod.forSession({
        target:currentSession,
        sessionId:()=>currentSession()?.id || '', scopeRoot:()=>currentSession() ? sessionScopeRoot(currentSession()) : '',
        el,ui:{...ui,openSide:async question=>!!currentSession() && !!await menu.openSideChat(currentSession(),question)},slashState,positionOverlays:()=>{host.slashPop.style.bottom = (input.closest('.ai-composer')?.clientHeight || 100)+32+'px';},
        resizeInput:composer.resizeInput, startCompact:compact,
        createWorktree:async(label,opts)=>currentSession() ? services.createWorktree(currentSession(),label,opts) : null,
        runInitAgentsMd:async()=>{if(currentSession()) await menu.runInitAgentsMd(currentSession());},
        handlePlanCommand:arg=>{
            const target=currentSession();
            if (target) services.handlePlanCommand(arg,target,text=>{
                if (currentSession() !== target) return;
                composerControl(input).value=text;
                sync();
                void composer.sendComposerMessage(text);
            });
        },addAttachment:item=>active() && composer.addAttachment(item),
    });
    const bindings = composer.connectView({
        active,sessionId:()=>id,refs:{...host.refs,todos:host.todos},surface:services.surface,
        actions:{
            showPermissionMenu:()=>{
                const session=currentSession();
                if(session) services.showPermissionMenu({anchor:host.permission,session,option:host.option});
            },
            togglePlanMode:()=>host.option('plan',String(!currentSession()?.planMode)),
            showModelPicker:()=>picker.showModelPicker(),
        },
        scrollToBottom:host.scrollToBottom,following:host.following,runningBackgroundCountOf,
    });
    if(host.textOnly){
        composerControl(input).value=host.initialText || '';
        bindings.mount();
        publishDraft=sessionPorts.bindDraft(id,input,composer,signal,()=>{if(active()){host.syncPrimary();surface?.changed();}});
        return {id,applyDisplay:composer.applyDisplay,resize:composer.resizeInput,send:composer.submitFromComposer,
            repaint:composer.refreshRecovery,dispose(){lifetime.abort();slash.hideSlash();bindings.dispose();}};
    }
    const model = services.modelActions.forSession(host.model,{
        current:currentSession,isOpen:active,persist:services.persist,
    },()=>{ if (active()) model.renderModelChip(); });
    const apply = (callback:()=>void) => {
        const session=currentSession();
        if (!session || host.model.disabled) return;
        callback();
        model.renderModelChip();
    };
    const picker = services.pickerMod.forSession(host.model,{
        currentSession,
        switchModel:(profile,entry)=>apply(()=>model.switchModel(profile,entry)),
        switchGroupMember:(group,member)=>apply(()=>model.switchGroupMember(group,member)),
        applyCtxLimit:limit=>apply(()=>model.applyCtxLimit(limit)),
        setReasoningLevelFor:(profile,entry,level)=>apply(()=>model.setReasoningLevelFor(profile,entry,level)),
    });
    const {expanded}=composer;
    composer.setAttachments(files.load().slice());
    composer.rich?.reset(host.initialText || '',files.links);
    surface=bindings.surface;
    surface?.changed();
    bindings.mount();
    publishDraft=sessionPorts.bindDraft(id,input,composer,signal,()=>{if(active()){host.syncPrimary();surface?.changed();}});
    preview=services.nextSuggestion?.mountView(id,{
        currentSession,isOpen:active,
        inputState:()=>({empty:!composerControl(input).value.trim(),attachments:composer.getAttachments().length,composing:bindings.composing()}),
        ui:createAISuggestionOverlay({input,suggestion:host.suggestion}),
    });
    const releaseVoice = mountSessionVoice(input,mic,id,sessionById(id) || host);
    const releaseExpand = composerExpand.registerComposer(id,expanded);
    const queue=queueMod.mountSessionQueue(queueList,currentSession,composer.editQueuedMessage,{
        hasDraft:()=>!!composerControl(input).value.trim() || !!composer.getAttachments().length,
        reopen:host.refreshTakeover,
    });
    const todos = createAITodos({
        el: {todos: host.todos}, currentSession: () => sessionById(id),
        settings: sessionPorts.todoSettings, positionOverlays: noop,
    });
    const repaint=()=>bindings.repaint({
        model:()=>{if(active()) model.renderModelChip();},
        scope:()=>renderSessionPermissionChip(host.permission,sessionById(id)),
        send:host.syncPrimary,queue:queue.refresh,tasks:todos.refresh,takeover:host.refreshTakeover,contextUpdated:true,
    });
    if (files.initialQuote && composer.addMessageQuote(files.initialQuote)) {
        // 首次挂载时输入框可能尚未连接，显式保留引用供切页恢复。
        files.save(composer.getAttachments().slice(),composer.rich?.sessionSpans());
    }
    queueMicrotask(()=>{if (!signal.aborted) {composer.renderAttachments();composer.recover(true);}});
    return {
        attach:(paths:string[],dropPoint?:{x:number;y:number})=>{
            if (!active()) throw Error('当前侧聊无法接收附件');
            return composer.attachPaths(paths,{dropPoint});
        },
        addMessageQuote:(quote:Parameters<typeof composer.addMessageQuote>[0])=>{
            if (active() && composer.addMessageQuote(quote)) sync();
        },
        applyDisplay:composer.applyDisplay,
        resize:composer.resizeInput, send:composer.submitFromComposer, repaint,
        surface,id,
        dispose:()=>{
            lifetime.abort();
            todos.dispose();
            slash.hideSlash();
            bindings.dispose();
            preview?.dispose();
            queue.dispose();
            picker.closeModelPicker();
            releaseVoice?.();
            releaseExpand();
        },
    };
}
