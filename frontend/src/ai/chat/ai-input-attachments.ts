import {canCreateSideChat} from '../../core/conversation-policy.ts';
// 输入栏、展开编辑器和已发送消息的附件使用同一个只读预览入口。
import {aiTextOf} from '../core/ai-constants.ts';
import {isChatSession, isNoWorkspaceSession} from '../session/ai-session-scope.ts';
import type {AIComposerDeps, createAIComposer} from './ai-composer.ts';

export function createAttachmentPreview({openVirtualDoc, readTextFile, flash}: Pick<AIComposerDeps,
    'openVirtualDoc' | 'flash'> & {readTextFile: (path: string, limit: null) => ReturnType<AIComposerDeps['readTextFile']>}) {
    const openAttachmentDoc = async (item: any) => {
        if (typeof openVirtualDoc !== 'function' || !item) return;
        const name = item.label || (String(item.path || '').split(/[\\/]/).pop()) || '附件';
        const pastedPath = String(item.path || '').replace(/\\/g, '/');
        // 新消息带 source='paste'；旧消息没有该字段，但粘贴落盘路径都在 .cadt/tmp/paste/ 下，
        // 按路径特征也能认出来——否则旧消息只会展示给模型的说明文本，看不到真正正文。
        const isPastedFile = item.source === 'paste' || /\.cadt\/tmp\/paste\//.test(pastedPath);
        const needPath = !!item.path && (isPastedFile || !item.content);
        if (!needPath) {
            // 元素附件优先展示用户口径摘要（preview）；content 是给模型的上下文，
            // 带「这是外部站点：只能解释…」这类指令与整段 HTML，直接开给用户看是噪声。
            const content = aiTextOf(item.preview) || aiTextOf(item.content);
            if (!content) {
                flash('这条附件没有可预览的正文', true);
                return;
            }
            openVirtualDoc(name, content, {readOnlyFixed: true, viewKind: 'document'});
            return;
        }
        let read: any;
        try {
            read = await readTextFile(item.path, null);
        } catch (e) {
            // >10MB 是预览闸（文件还在），不能误导用户去清缓存；其余才是文件缺失/损坏。
            const coded = e as {code?: string};
            if (coded && coded.code === 'large') {
                flash('附件超过 10MB，无法在预览中打开：' + item.path +
                    '\n（可用 read_file 按行查看，或用外部编辑器打开）', true);
            } else {
                // .cadt/tmp/paste/ 会被一键清缓存回收，落盘附件可能已不存在——必须说清楚， 不能静默失败让用户以为「点了没反应」。
                flash('附件文件已不存在或无法读取：' + item.path +
                    '\n（临时粘贴目录 .cadt/tmp/paste 可能已被清理）', true);
            }
            return;
        }
        openVirtualDoc(name, aiTextOf(read && read.text), {readOnlyFixed: true, viewKind: 'document'});
    };
    return openAttachmentDoc;
}

type Actions = {
    chatControls?: {
        workspace: (anchor: HTMLElement, session:any) => void;
        canRebind: (session: any) => boolean;
    };
    canExpand: () => boolean;
    createTimer: (target:any) => unknown;
    createReminder: (target:any) => unknown;
    openDeliverComposer: (target:any) => unknown;
    openSideChat: (session:any,question?:string) => unknown;
    requestCompact: () => unknown;
    runInitAgentsMd: (target:any) => unknown;
    showPromptDialog: (session:any,items:any[]) => unknown;
    showMemoryDialog: () => unknown;
    showSkillsDialog: () => unknown;
};

export function createAttachmentMenu(el: AIComposerDeps['el'],
        showContextMenu: (items: unknown[], x: number | null, y: number | null, options: {anchor: HTMLElement; anchorAbove: boolean}) => void,
        composerMod: Pick<ReturnType<typeof createAIComposer>, 'attachCurrentFile' | 'attachSelection' |
            'attachFilesDialog' | 'showSkillPicker' | 'openExpandEditor' | 'getAttachments'>, actions: Actions, currentSession: AIComposerDeps['currentSession']) {
    const {attachCurrentFile, attachSelection, attachFilesDialog, showSkillPicker} = composerMod;
    const {canExpand, createTimer, createReminder, openDeliverComposer, openSideChat,
        requestCompact, runInitAgentsMd, showPromptDialog, showMemoryDialog, showSkillsDialog} = actions;
    function showAttachMenu() {
        const target = currentSession();
        const chat = isChatSession(target);
        const valid = () => !!target && target === currentSession();
        if (!el.attachBtn || !showContextMenu) return;
        const anchor = el.attachBtn;
        const controls = chat && !target?.sideOf && actions.chatControls;
        showContextMenu([
            {label: '附加…', icon: 'file', submenu: [
                {label: '当前文件', icon: 'doc', action: () => valid() && attachCurrentFile()},
                {label: '选中内容', icon: 'select-all', action: () => valid() && attachSelection()},
                {label: '附加文件…', icon: 'file', action: () => valid() && attachFilesDialog()},
            ]},
            {label: '技能…', icon: 'sparkles', action: () => valid() && showSkillPicker()},
            // 展开编辑：长文在大标签页里写，与输入区双向同步（浮窗无内容区，不显示）
            (canExpand() ? {label: '展开编辑', icon: 'expand-diagonal', action: () => valid() && composerMod.openExpandEditor()} : null),
            // 手动创建计时器：统一弹层（顶部分段切换倒计时/正计时），与 start_timer 同一条 Go 侧链路
            {label: '计时器…', icon: 'clock', action: () => valid() && createTimer(target)},
            {label: '任务提醒…', icon: 'bell', action: () => valid() && createReminder(target)},
            {sep: true},
            // 主聊天收纳环境入口，工作会话保留投递和支线入口。
            ...(controls ? [
                {label: isNoWorkspaceSession(target) ? '会话沙盒' : '工作区 · ' + (target?.workspace || '未选择'),
                    icon: 'folder', disabled: !controls.canRebind(target),
                    action: () => valid() && controls.canRebind(target) && controls.workspace(anchor,target)},
                {sep: true},
            ] : chat ? [] : [
                {label: '投递到会话…', icon: 'forward', action: () => valid() && openDeliverComposer(target)},
                ...(canCreateSideChat(target) ?
                    [{label: '新建侧边会话', icon: 'bookmark', action: () => valid() && openSideChat(target)}] : []),
                {sep: true},
            ]),
            {label: '指令', icon: 'terminal', submenu: [
                {label: '压缩上下文', action: () => valid() && requestCompact()},
                ...(chat ? [] : [{label: '初始化 AGENTS.md', action: () => valid() && runInitAgentsMd(target)}]),
                {label: '提示词…', action: () => valid() && showPromptDialog(target,composerMod.getAttachments().slice())},
                {label: '记忆管理…', action: () => showMemoryDialog()},
                {label: '技能管理…', action: () => showSkillsDialog()},
            ]},
        ], null, null, {anchor: el.attachBtn, anchorAbove: true});
    }
    return showAttachMenu;
}
