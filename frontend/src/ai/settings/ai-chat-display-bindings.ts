// ai-chat-display-bindings.ts：聊天显示与输入控件的绑定生命周期。
// 不持有 settings 或会话对象。修改只经宿主保存，字体缩放始终取当前值。
import {aiClampInt} from '../core/ai-constants.ts';
import {mountKeyPairRecorder, type KeyPairRecorderPair} from '../../core/ui/public.ts';
import {CHAT_VISUAL_MODES, CHAT_VISUAL_MODE_LABELS, normalizeChatVisualMode} from '../../core/ai-settings/chat-visual-mode.ts';

type ChatDisplayValues = {
    aiSendKey: 'enter' | 'ctrl-enter';
    aiLongPaste: 'off' | 'attachment';
    aiToolChainStyle: 'quote' | 'card';
    /** 新聊天会话的默认配图档（较多 / 适中 / 较少 / 禁用）。 */
    aiChatVisualMode: string;
    aiChatFontEn: string;
    aiChatFontCjk: string;
    aiChatCodeFont: string;
};
type ToggleKey = 'aiShowThinking' | 'aiAlwaysCollapse' | 'aiShowUsage' | 'aiSessionRail' | 'aiShowQuotaPill'
    | 'aiShowEveryTurnMeta' | 'aiContextSlim' | 'aiCognition' | 'aiAssistantCard' | 'aiInlineWidgets'
    | 'aiWidgetModel' | 'aiWidgetChart' | 'aiWidgetHtml' | 'aiComposerHistory'
    | 'aiTodosDefaultExpanded' | 'aiAutoCollapseEditor' | 'editorExpandOnNewTab';
type Preferences = ChatDisplayValues & Record<ToggleKey, boolean>;
type ControlName = 'sendKey' | 'longPaste' | 'displayMode' | 'chatFontEn' | 'chatFontCjk' | 'chatFontCode' | 'toolChainStyle'
    | 'chatVisualMode';
type ToggleName = 'showThinking' | 'alwaysCollapse' | 'showUsage' | 'sessionRail' | 'showQuotaPill'
    | 'turnMetaAll' | 'contextSlim' | 'cognition' | 'assistantCard' | 'inlineWidgets' | 'todosExpanded'
    | 'widgetModel' | 'widgetChart' | 'widgetHtml' | 'historyRecall'
    | 'autoCollapseEditor' | 'expandEditorOnTab';
type ChatControls = Partial<Record<ControlName, HTMLSelectElement | null>>
    & Partial<Record<ToggleName | 'chatFont' | 'chatFontVal', HTMLInputElement | null>>
    & {historyRecallHost?: HTMLElement | null; historyKeysHost?: HTMLElement | null;
        historyKeys?: {read: () => KeyPairRecorderPair; write: (patch: Partial<KeyPairRecorderPair>) => void}};

export type ChatDisplayBindingsDeps = {
    controls: ChatControls;
    panel: HTMLElement | null;
    save: <K extends keyof Preferences>(key: K, value: Preferences[K]) => void;
    status: (message: string, style: 'ok') => void;
    chooseMode: (mode: string) => void;
    fontSize: () => number;
    changeFont: (value: number | string, options?: {deferSave: boolean}) => void;
    apply: () => void;
    redrawIfVisible: () => void;
    refreshContext: () => void;
    refreshSend: () => void;
    refreshTodos: () => void;
};

/** 「新聊天默认配图」下拉的选项（设置页建行时用；顺序即展示顺序，不含说明文字）。 */
export const CHAT_VISUAL_MODE_OPTIONS = CHAT_VISUAL_MODES.map((value) => ({value, label: CHAT_VISUAL_MODE_LABELS[value]}));

// 每个设置面板持有自己的清理句柄；重装先释放旧监听，不污染其他窗口。
export function installChatDisplayBindings(deps: ChatDisplayBindingsDeps) {
    const opt = deps.controls;
    const lifecycle = new AbortController();
    const {signal} = lifecycle;
    function select(node: HTMLSelectElement | null | undefined, choose: (value: string) => void) {
        node?.addEventListener('change', () => choose(node.value), {signal});
    }
    function toggle(node: HTMLInputElement | null | undefined, key: ToggleKey, after: (on: boolean) => void = () => deps.apply()) {
        node?.addEventListener('change', () => {
            const on = !!node.checked;
            deps.save(key, on);
            after(on);
        }, {signal});
    }
    select(opt.sendKey, (value) => {
        deps.save('aiSendKey', value === 'ctrl-enter' ? 'ctrl-enter' : 'enter');
        deps.refreshSend();
    });
    select(opt.longPaste, (value) => {
        deps.save('aiLongPaste', value === 'off' ? 'off' : 'attachment');
        deps.status('长文本粘贴方式已更新（下次粘贴生效）', 'ok');
    });
    select(opt.displayMode, deps.chooseMode);
    const {chatFont, chatFontVal} = opt;
    chatFont?.addEventListener('input', () => deps.changeFont(chatFont.value), {signal});
    chatFontVal?.addEventListener('change', () => deps.changeFont(chatFontVal.value), {signal});
    chatFontVal?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        deps.changeFont(chatFontVal.value);
    }, {signal});
    function font(node: HTMLSelectElement | null | undefined, key: 'aiChatFontEn' | 'aiChatFontCjk' | 'aiChatCodeFont') {
        select(node, (value) => {
            deps.save(key, value || 'follow');
            deps.apply();
        });
    }
    font(opt.chatFontEn, 'aiChatFontEn');
    font(opt.chatFontCjk, 'aiChatFontCjk');
    font(opt.chatFontCode, 'aiChatCodeFont');
    deps.panel?.addEventListener('wheel', (e) => {
        if (!e.ctrlKey || e.altKey || e.metaKey || !e.deltaY) return;
        e.preventDefault();
        const step = e.deltaY < 0 ? 1 : -1;
        deps.changeFont(aiClampInt(deps.fontSize(), 10, 32, 14) + step, {deferSave: true});
    }, {passive: false, signal});

    toggle(opt.showThinking, 'aiShowThinking');
    toggle(opt.alwaysCollapse, 'aiAlwaysCollapse', (on) => {
        deps.redrawIfVisible();
        deps.status('过程区始终折叠：' + (on ? '开' : '关'), 'ok');
    });
    select(opt.toolChainStyle, (value) => {
        // 两种呈现都只切 class，不重启运行中 spinner。
        const style = value === 'quote' ? 'quote' : 'card';
        deps.save('aiToolChainStyle', style);
        deps.apply();
        deps.status('过程步骤样式：' + (style === 'quote' ? '引用块' : '胶囊卡片'), 'ok');
    });
    toggle(opt.showUsage, 'aiShowUsage');
    toggle(opt.sessionRail, 'aiSessionRail');
    toggle(opt.historyRecall, 'aiComposerHistory');
    if (opt.historyKeysHost && opt.historyKeys) {
        mountKeyPairRecorder({
            host: opt.historyKeysHost,
            labels: {prev: '上一条', next: '下一条'},
            defaults: {prev: 'ArrowUp', next: 'ArrowDown'},
            resetAllLabel: '恢复默认 ↑↓',
            read: opt.historyKeys.read,
            write: opt.historyKeys.write,
            signal,
            notify: (message) => deps.status(message, 'ok'),
        });
    }
    toggle(opt.showQuotaPill, 'aiShowQuotaPill');
    toggle(opt.turnMetaAll, 'aiShowEveryTurnMeta', () => {
        deps.apply();
        deps.redrawIfVisible();
    });
    toggle(opt.contextSlim, 'aiContextSlim', deps.refreshContext);
    toggle(opt.cognition, 'aiCognition', (on) => {
        deps.status('认知索引：' + (on ? '已启用（AI 会在编码会话里维护 .cadt/cognition/）' : '已关闭'), 'ok');
    });
    toggle(opt.assistantCard, 'aiAssistantCard');
    toggle(opt.inlineWidgets, 'aiInlineWidgets');
    toggle(opt.widgetModel, 'aiWidgetModel', deps.redrawIfVisible);
    toggle(opt.widgetChart, 'aiWidgetChart', deps.redrawIfVisible);
    toggle(opt.widgetHtml, 'aiWidgetHtml', deps.redrawIfVisible);
    // 新聊天默认配图：只影响之后新建的聊天会话，已有会话在各自的权限菜单里改
    select(opt.chatVisualMode, (value) => {
        const mode = normalizeChatVisualMode(value);
        deps.save('aiChatVisualMode', mode);
        deps.status('新聊天默认配图：' + CHAT_VISUAL_MODE_LABELS[mode] + '（对之后新建的聊天生效）', 'ok');
    });
    toggle(opt.todosExpanded, 'aiTodosDefaultExpanded', (on) => {
        deps.refreshTodos();
        deps.status('任务清单：默认' + (on ? '展开' : '收起'), 'ok');
    });
    toggle(opt.autoCollapseEditor, 'aiAutoCollapseEditor', (on) => {
        deps.status('AI 工作时收起编辑区：' + (on ? '开' : '关'), 'ok');
    });
    toggle(opt.expandEditorOnTab, 'editorExpandOnNewTab', (on) => {
        deps.status('新标签页展开编辑区：' + (on ? '开' : '关'), 'ok');
    });
    return () => lifecycle.abort();
}
