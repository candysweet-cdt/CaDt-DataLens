// 工作侧聊与面板共用输入实例工厂、快捷键、附件菜单、斜杠命令和展开编辑桥。
// 每次挂载仅保留此页的 DOM 和目标 ID。卸载即撤销异步回写资格。
import {createAISuggestionOverlay} from './ai-suggestion-overlay.ts';
import type {createAINextSuggestion} from './ai-next-suggestion.ts';
import {createButton} from '../../core/ui/public.ts';
import {createAIInputBindings} from './ai-input-bindings.ts';
import {mountSessionVoice} from '../voice/voice-input.ts';
import type {createAIInputStack} from './ai-input-stack.ts';
import type {createAIModelPicker} from '../settings/ai-model-picker.ts';
import type {createAISlash} from './ai-slash.ts';
import {createComposerSubmission, type AIComposerDeps} from './ai-composer.ts';

type Services = {
    inputStack:ReturnType<typeof createAIInputStack>;
    showPermissionMenu:(side:{anchor:HTMLElement;session:any;option:Host['option']})=>void;
    cancelStartingTurn:(id:string)=>number;
    createWorktree:(session:any,label:string,opts?:{provider:'snapshot'})=>Promise<any>;
    exportSession:(session:any)=>unknown;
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
type Host = {
    input:HTMLTextAreaElement; send:HTMLButtonElement; stop:HTMLButtonElement; pick:HTMLButtonElement;
    expand:HTMLButtonElement; mic:HTMLButtonElement; chips:HTMLElement; slashPop:HTMLElement; queueList:HTMLElement;
    refreshStats:()=>void;scrollToBottom:()=>void; save:()=>void; submit:(intent:string,text?:string)=>Promise<boolean|undefined>;
    suggestion:HTMLElement; permission:HTMLButtonElement; model:HTMLButtonElement; option:(key:string,value:string)=>void; command:(name:string)=>Promise<string>;
};

type FailedDraft = {text:string;items:any[]};
export function createSideComposer(id:string, host:Host, services:Services, files:{
    initialQuote?:{source?:string;index:number;scope:string;content:string};
    load:()=>any[]; save:(items:any[])=>void;
    failed:()=>FailedDraft[]; retain:(entry:FailedDraft)=>void; pop:()=>void;
}) {
    const {inputStack,slashMod,composerExpand,sessionScopeRoot,runningBackgroundCountOf} = services;
    const {sessionPorts,queueMod} = inputStack;
    const {buildComposer,bindHost,streams,sessionById,stopGeneration,menu} = sessionPorts;
    const {input,send,stop,pick,expand,mic,queueList} = host;
    const lifetime = new AbortController();
    const {signal} = lifetime;
    const active = () => !signal.aborted && !input.disabled && input.isConnected;
    const currentSession = () => active() ? sessionById(id) : null;
    const live = () => streams.get(id);
    const stopHere:AIComposerDeps['stopGeneration'] = (_target,byUser,opts) => {
        const stream = live();
        if (!active()) return;
        if (stream) stopGeneration(stream,byUser,opts);
        else if (!services.cancelStartingTurn(id) && sessionPorts.compactOf(id)) services.cancelOneShot();
    };
    const el = {input,send,stop,attach:host.chips,attachBtn:pick,expandBtn:expand,slash:host.slashPop} as AIComposerDeps['el'];
    const slashState = {open:false,index:0,items:[]};
    const sync = () => {
        if (!active()) return;
        files.save(composer.getAttachments().slice());
        host.save();
    };
    const noop = () => {};
    const ui = {updateSendState:sync,updateContextCount:host.refreshStats,updateSlash:()=>slash.updateSlash(),
        renderMessageQueue:()=>{queueMod.renderMessageQueue(); repaint();}} as AIComposerDeps['ui'];
    function dispatch(intent:string, text?:string) {
        if (!active()) return Promise.resolve(false);
        return host.submit(intent,text).then(Boolean);
    }
    let preview:ReturnType<ReturnType<typeof createAINextSuggestion>['mountView']>|undefined;
    const composer = buildComposer({
        el,ui,currentSession,getScopeRoot:()=>currentSession() ? sessionScopeRoot(currentSession()) : '',
        syncStreamView:()=>live() || null, stopGeneration:stopHere,
        suggestion:{dismiss:()=>preview?.dismiss() || false,prepareSend:text=>preview?.prepareSend(text),
            adopt:()=>preview?.adopt() || null,invalidate:reason=>preview?.invalidate(reason)},
        slashState,hideSlash:()=>slash.hideSlash(), moveSlashSelection:n=>slash.moveSlashSelection(n),
        runSlashCommand:item=>slash.runSlashCommand(item as Record<string,unknown>),handleSlashText:text=>slash.handleSlashText(text),
        submitText:text=>dispatch('queue',text),
        enqueueComposerMessage:o=>dispatch('queue',o?.text),
        interjectComposerMessage:o=>dispatch('steer',o?.text),
        preemptComposerMessage:o=>dispatch('preempt',o?.text),
        dropComposerDraft:()=>host.save(),
        notifyComposerExpandPage:()=>{if (active()) composerExpand.notifyHosts(id);},
    });
    const compact = (opts?:{instruction?:string}) => host.command('/compact' + (opts?.instruction ? ' '+opts.instruction : ''));
    const model = services.modelActions.forSession(host.model,{
        current:currentSession,isOpen:active,persist:services.persist,
    },()=>{ if (active()) model.renderModelChip(); });
    const apply = (callback:()=>void) => {
        const session=currentSession();
        if (!session || live() || host.model.disabled) return;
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
    host.model.addEventListener('click',picker.showModelPicker,{signal});
    host.permission.addEventListener('click',()=>{
        const session=currentSession();
        if (session) services.showPermissionMenu({anchor:host.permission,session,option:host.option});
    },{signal});
    const slash = slashMod.forSession({
        sessionId:()=>currentSession()?.id || '', scopeRoot:()=>currentSession() ? sessionScopeRoot(currentSession()) : '',
        el,ui:{...ui,openSide:question=>!!currentSession() && !!menu.openSideChat(currentSession(),question)},slashState,positionOverlays:()=>{host.slashPop.style.bottom = (input.closest('.ai-composer')?.clientHeight || 100)+32+'px';},
        resizeInput:composer.resizeInput,contextSummaryText:()=>host.command('/context'),
        startCompact:compact,clearCurrentSession:()=>host.command('/clear'),showModelPicker:picker.showModelPicker,
        createWorktree:async(label,opts)=>currentSession() ? services.createWorktree(currentSession(),label,opts) : null,
        exportSession:()=>currentSession() && services.exportSession(currentSession()),
        runInitAgentsMd:async()=>{if(currentSession()) await menu.runInitAgentsMd(currentSession());},
        handlePlanCommand:arg=>{
            const target=currentSession();
            if (target) services.handlePlanCommand(arg,target,text=>{
                if (currentSession() !== target) return;
                input.value=text;
                sync();
                void composer.sendComposerMessage(text);
            });
        },addAttachment:item=>active() && composer.addAttachment(item),
        attachSkillByName:composer.attachSkillByName,sendComposerMessage:text=>composer.sendComposerMessage(text),
    });
    const consumption=createComposerSubmission({
        el,currentSession,...composer,hideSlash:slash.hideSlash,dropComposerDraft:host.save,
    });
    const restore=createButton({label:'取回失败稿',tip:'输入区为空时可取回上次未发送的内容'});
    restore.hidden=true;
    pick.after(restore);
    function recover() {
        if (signal.aborted) return;
        const entry=files.failed()[0];
        if (entry && active() && !input.value && !composer.getAttachments().length) {
            files.pop();
            consumption.restoreComposerAfterFailure(id,entry.text,entry.items);
            sync();
        }
        restore.hidden=!files.failed().length;
    }
    restore.addEventListener('click',recover,{signal});
    const bindings = createAIInputBindings({
        el,composer,layout:{positionOverlays:noop,scrollToBottom:host.scrollToBottom,updateSendState:sync,updateSlash:slash.updateSlash,
            hideSlash:slash.hideSlash,toggleMailbox:noop},
        invalidateSuggestion:reason=>preview?.invalidate(reason),stop:{stopGeneration:stopHere,currentSessionId:()=>id,
            hasLiveStream:()=>!!live(),runningBackgroundCountOf},
    });
    const {showAttachMenu:attach,expanded} = bindHost(el,composer,currentSession,
        {updateSendState:sync,updateContextCount:host.refreshStats},
        {menu:{...menu,requestCompact:compact},suggestion:{invalidate:reason=>preview?.invalidate(reason)}});
    pick.addEventListener('click',attach,{signal});
    expand.addEventListener('click',composer.openExpandEditor,{signal});
    input.addEventListener('contextmenu',event=>composer.showAIEditMenu(event,input,active),{signal});
    composer.setAttachments(files.load().slice());
    bindings.mount();
    preview=services.nextSuggestion?.mountView(id,{
        currentSession,isOpen:active,
        inputState:()=>({empty:!input.value.trim(),attachments:composer.getAttachments().length,composing:bindings.composing()}),
        ui:createAISuggestionOverlay({input,suggestion:host.suggestion}),
    });
    const releaseVoice = mountSessionVoice(input,mic,id,sessionById(id) || host);
    const releaseExpand = composerExpand.registerComposer(id,expanded);
    const queue=queueMod.mountSessionQueue(queueList,currentSession,composer.editQueuedMessage,()=>!!input.value.trim() || !!composer.getAttachments().length);
    const repaint=()=>{queue.refresh();if(active()) model.renderModelChip();};
    if (files.initialQuote && composer.addMessageQuote(files.initialQuote)) {
        // 首次挂载时输入框可能尚未连接，显式保留引用供切页恢复。
        files.save(composer.getAttachments().slice());
    }
    queueMicrotask(()=>{if (!signal.aborted) {composer.renderAttachments();recover();}});
    return {
        attach:(paths:string[])=>{
            if (!active()) throw Error('当前侧聊无法接收附件');
            return composer.attachPaths(paths);
        },
        resize:composer.resizeInput, send:composer.submitFromComposer, repaint,
        snapshot:()=>composer.getAttachments().slice(),
        id,recover,
        consume:(items:any[])=>{
            const text=input.value;
            consumption.clearComposerOnSubmit(id,items);
            return ()=>files.retain({text,items});
        },
        dispose:()=>{
            lifetime.abort();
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
