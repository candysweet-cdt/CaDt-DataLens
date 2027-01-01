import {createAIInlineEditController, type AIInlineEditDeps} from './ai-inline-edit-controller.ts';
import {lastAssistantIndex} from '../panel/pure-metrics.ts';
import {lastUserIndex} from '../panel/pure-imports.ts';
import {attachmentsFromImages, attachmentsFromVideos, autoGrowInline} from '../panel/pure-misc.ts';
import {normalizeMessageAttachments} from './ai-inline-edit.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';

type Session = NonNullable<ReturnType<AIInlineEditDeps['currentSession']>>;
type Replay = {
    truncateAt: number;
    app?: unknown;
    attachments: {images: unknown[]; videos: unknown[]; texts: unknown[]};
};

export type AIMessageResubmitDeps = {
    repaintHost?: (host: HTMLElement, id: string) => void;
    editor: Omit<AIInlineEditDeps, 'composer' | 'startSessionTurn' | 'isSessionBusy' | 'flashTurnStartFailure'>;
    attachments: Omit<AIInlineEditDeps['composer'], 'fromImages' | 'fromVideos' | 'autoGrow'>;
    busy: (id: string, opts?: {includeCompactStarting: boolean}) => boolean;
    start: (session: Session, text: string, opts: Replay | Parameters<AIInlineEditDeps['startSessionTurn']>[2]) => ReturnType<AIInlineEditDeps['startSessionTurn']>;
    submit: (text: string, index: number, extra: {app?: unknown; sessionHost?:Session; attachments: unknown[]}) => void;
    failure: (result: unknown, opts?: {context: string}) => void;
};

// 重新生成和内联编辑走同一起轮端口，但内联编辑才会记录编辑诊断；主区重试保留原 submit 路径。
export function createAIMessageResubmit(deps: AIMessageResubmitDeps) {
    const {busy: isSessionBusy, start: startSessionTurn, submit: submitText, failure: flashTurnStartFailure} = deps;
    const {currentSession} = deps.editor;
    // sessionOverride：支线标签页里的重试。两条路径都不经输入区附件条——附件随轮直传
    // （submitText 的 extra.attachments），否则重试时图片/文件会先在 composer 里闪一下、
    // 起轮成功后再被清掉（用户可见的「闪一下就不见」）。
    function regenerateLast(sessionOverride: any) {
        const session = sessionOverride || currentSession();
        if (!session || isSessionBusy(session.id, {includeCompactStarting: true})) return;
        const assistantIndex = lastAssistantIndex(session);
        if (assistantIndex < 0) return;
        const userIndex = lastUserIndex(session);
        if (userIndex < 0) return;
        const userMessage = session.messages[userIndex];
        // 重发的必须是用户正文：已落盘 content 的前缀是上一轮环境块（<system-reminder>），原样带上会叠成两层；与编辑重发 / 复制一致。
        const userText = splitTurnReminderPrefix(userMessage.content).body;
        if(userMessage.composerLayout && userMessage.images?.some((image:any)=>!image?.data)) {
            deps.editor.flash('原图尚未恢复，请先加载图片再重试',true);return;
        }
        const media = attachmentsFromImages(userMessage.images).concat(attachmentsFromVideos(userMessage.videos));
        // 重发保留「这条用户消息是不是应用注入」：定时任务 / Git 快捷操作 / 计划批准等卡片
        // 重试一次若只带正文，会退化成普通用户气泡（卡片身份丢失，页脚与指令折叠都没了）。
        // 与新起轮的 opts.app 同一口径，只在原消息确实有 app 元数据时透传。
        const app = userMessage.app && typeof userMessage.app === 'object' ? userMessage.app : undefined;
        // 文本类附件（文件 / 技能 / 引用 / 选区）快照随消息落盘：重发时要一并带回，
        // 否则剥掉旧环境块后 <attachments> 块按空清单重建，模型看不到用户当初附的内容。
        const texts = normalizeMessageAttachments(userMessage.attachments);
        // 截断必须发生在拿到回合租约、按 stat 重读之后（startSessionTurn 的 truncateAt）；
        // 这里不能先 slice + persist，否则会用旧前缀截掉另一窗口已提交的消息。
        submitText(userText, userIndex, {app, sessionHost:sessionOverride || undefined, attachments: media.concat(texts),
            ...(userMessage.composerLayout?{composerLayout:userMessage.composerLayout,replayMedia:true}:{})});
    }

    const makeEditor = (editor:typeof deps.editor, local?: Parameters<typeof createAIInlineEditController>[1]) => createAIInlineEditController({
        ...editor,
        isSessionBusy: id => isSessionBusy(id),
        startSessionTurn,
        flashTurnStartFailure,
        composer: {
            ...deps.attachments, autoGrow: autoGrowInline,
            fromImages: attachmentsFromImages, fromVideos: attachmentsFromVideos,
        },
    }, local);
    const panel = makeEditor(deps.editor);
    // 宿主独立持有编辑态，共用定位、附件恢复、确认及起轮逻辑。
    const editors = new WeakMap<HTMLElement, ReturnType<typeof makeEditor>>();
    function editorOf(host:HTMLElement,id:string) {
        let editor = editors.get(host);
        if (!editor) {
            editor = makeEditor({...deps.editor, msgHost:()=>host,
                currentSession:()=>deps.editor.sessionById(id),
                sessionById:key=>host.isConnected ? deps.editor.sessionById(key) : null,
                ui:{...deps.editor.ui,renderMessages:()=>deps.repaintHost?.(host,id)},
            }, {editing:null});
            editors.set(host, editor);
        }
        return editor;
    }
    function routeInlineEdit(...args: Parameters<typeof panel.beginInlineEdit>) {
        const [wrap,session]=args;
        const host=wrap?.closest?.<HTMLElement>('.sidechat-body');
        if (!host) return panel.beginInlineEdit(...args);
        editorOf(host,session.id).beginInlineEdit(...args);
    }
    function suspendEdit(host:HTMLElement) {
        const editor=editors.get(host);
        const state=editor?.stateOf();
        editors.delete(host);
        const snap=state && !state.busy ? editor?.snapshotInlineEdit(state) : null;
        state?.rich?.dispose();
        return snap;
    }
    function resumeEdit(host:HTMLElement,id:string,snap:any) {
        if (snap?.sessionId===id) editorOf(host,id).restoreInlineEdit(snap);
    }
    function preserveEdit(host:HTMLElement, draw:()=>boolean) {
        const editor = editors.get(host);
        const state = editor?.stateOf();
        const snap = state && editor?.snapshotInlineEdit(state);
        const ok = draw();
        if (ok && snap && !host.contains(state.wrap)) editor?.restoreInlineEdit(snap);
        return ok;
    }
    return {regenerateLast, ...panel, beginInlineEdit:routeInlineEdit, preserveEdit,suspendEdit,resumeEdit};
}
