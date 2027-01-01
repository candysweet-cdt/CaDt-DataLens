// 面板显示设置。字体定时器只属于这一套控件，不共享模块级状态。
import {aiClampInt} from '../core/ai-constants.ts';
import {registerSettingsCloseCheck} from '../../core/settings/close-settlement.ts';

type FontFace = {id: string; family: string};
type DisplaySettings = {
    uiFont?: string; uiCjkFont?: string; editorFontFamily?: string;
    aiChatFont?: number; aiChatFontEn?: string; aiChatFontCjk?: string; aiChatCodeFont?: string;
    aiShowThinking?: boolean; aiShowUsage?: boolean; aiInlineWidgets?: boolean;
    aiAssistantCard?: boolean; aiToolChainStyle?: string;
};
export type AISettingsDisplayDeps = {
    panel: HTMLElement;
    settings: DisplaySettings;
    opt: {chatFont?: HTMLElement | null; chatFontVal?: HTMLElement | null};
    fonts: () => {latin?: FontFace[]; cjk?: FontFace[]; mono?: FontFace[]};
    saveSettings: () => void;
    view: {
        applyPanelSide: () => void;
        isOpen: () => boolean;
        renderMessages: (keepScroll: boolean) => void;
        updateSendState: () => void;
        positionOverlays: () => void;
        renderQuotaPill: () => void;
        refreshSessionRail: () => void;
        refreshSystemPromptEstimate: (force: boolean) => unknown;
    };
};

export function createAISettingsDisplay(deps: AISettingsDisplayDeps) {
    const {panel, settings, opt, saveSettings} = deps;
    const {applyPanelSide, isOpen, renderMessages, updateSendState, positionOverlays, renderQuotaPill,
        refreshSessionRail, refreshSystemPromptEstimate} = deps.view;
    let fontSaveTimer: ReturnType<typeof setTimeout> | null = null;
    let lastApplied: {font: number; thinking: boolean | null; usage: boolean | null; widgets: boolean | null} =
        {font: 0, thinking: null, usage: null, widgets: null};

    function aiFontFace(id: any) {
        if (!id || id === 'follow') return '';
        const fonts = deps.fonts() || {};
        const pick = (list: any, key: any) => {
            const face = (list || []).find((item: any) => item.id === key);
            return face ? face.family : '';
        };
        if (id.startsWith('ui:')) return pick(fonts.latin, id.slice(3));
        if (id.startsWith('mono:')) return pick(fonts.mono, id.slice(5));
        if (id.startsWith('cjk:')) return pick(fonts.cjk, id.slice(4));
        return '';
    }

    function aiChatFontStacks() {
        const fonts = deps.fonts() || {};
        const faces = (list: any) => list || [];
        const uiEn = (faces(fonts.latin).find((face: any) => face.id === settings.uiFont) || {}).family || '"Segoe UI"';
        const editorEn = (faces(fonts.mono).find((face: any) => face.id === settings.editorFontFamily) || {}).family || uiEn;
        const uiCjk = (faces(fonts.cjk).find((face: any) => face.id === settings.uiCjkFont) || {}).family || '"Microsoft YaHei UI", "微软雅黑"';
        const en = aiFontFace(settings.aiChatFontEn) || uiEn;
        const cjk = aiFontFace(settings.aiChatFontCjk) || uiCjk;
        const code = aiFontFace(settings.aiChatCodeFont) || editorEn;
        return {
            chat: en + ', ' + cjk + ', sans-serif',
            code: code + ', ' + cjk + ', monospace',
        };
    }

    function syncChatFontControls() {
        const value = aiClampInt(settings.aiChatFont, 10, 32, 14);
        if (opt.chatFont) (opt.chatFont as HTMLInputElement).value = String(value);
        if (opt.chatFontVal) (opt.chatFontVal as HTMLInputElement).value = String(value);
    }

    function scheduleFontSave() {
        if (fontSaveTimer) clearTimeout(fontSaveTimer);
        fontSaveTimer = setTimeout(() => {
            fontSaveTimer = null;
            saveSettings();
        }, 300);
    }

    function setAIChatFont(value: string | number, options?: {deferSave?: boolean}) {
        const next = aiClampInt(value, 10, 32, 14);
        const current = aiClampInt(settings.aiChatFont, 10, 32, 14);
        if (next !== current) {
            settings.aiChatFont = next;
            applyPanelSettings();
            syncChatFontControls();
        }
        if (options && options.deferSave) scheduleFontSave();
        else {
            cancelScheduledSave();
            saveSettings();
        }
    }

    function applyPanelSettings() {
        if (!panel) return;
        applyPanelSide();
        const font = aiClampInt(settings.aiChatFont, 10, 32, 14);
        // 侧聊位于编辑区，挂到同一窗口根节点才能同步已打开和后续创建的输入框。
        const fontStyle = panel.ownerDocument?.documentElement?.style ?? panel.style;
        fontStyle.setProperty('--ai-chat-font', font + 'px');
        const stacks = aiChatFontStacks();
        fontStyle.setProperty('--ai-chat-font-family', stacks.chat);
        fontStyle.setProperty('--ai-chat-code-font', stacks.code);
        const thinking = settings.aiShowThinking !== false;
        const usage = settings.aiShowUsage !== false;
        const widgets = settings.aiInlineWidgets !== false;
        panel.classList.toggle('ai-assistant-card', settings.aiAssistantCard === true);
        // 过程步骤样式：只切面板级 class（分组容器 .ai-chain 两种样式共用，样式本身全在 CSS 里），
        // 不触发重绘——重绘会重启正在跑的 spinner 相位。
        panel.classList.toggle('ai-tool-chain-quote', settings.aiToolChainStyle === 'quote');
        // 支线对话、子代理详情都是面板外的独立宿主，不能只依赖 #ai-panel。
        const quote = settings.aiToolChainStyle === 'quote';
        const doc = panel.ownerDocument;
        if (doc?.documentElement) doc.documentElement.classList.toggle('ai-step-hide-thinking', !thinking);
        if (doc?.documentElement && quote !== doc.documentElement.classList.contains('ai-tool-chain-quote')) {
            doc.documentElement.classList.toggle('ai-tool-chain-quote', quote);
            for (const card of doc.querySelectorAll('.ai-agent-dialogue')) {
                card.dispatchEvent(new CustomEvent('ai-dialogue-style', {detail: quote}));
            }
            // 切换已渲染的历史记录，仅同步没被手动点过的思考项，不重建会话或打断流式动画。
            for (const step of doc.querySelectorAll<HTMLElement>('.ai-think[data-step-default]')) {
                const closed = quote || step.dataset.stepDefault === 'closed';
                step.classList.toggle('collapsed', closed);
                step.querySelector('.ai-think-head')?.setAttribute('aria-expanded', String(!closed));
            }
        }
        const changed = lastApplied.thinking !== thinking || lastApplied.usage !== usage ||
            lastApplied.widgets !== widgets;
        lastApplied = {font, thinking, usage, widgets};
        if (changed && isOpen()) renderMessages(true);
        updateSendState();
        positionOverlays();
        // 额度胶囊是全局外显开关：设置变化后立即按新开关显示 / 隐藏
        renderQuotaPill();
        // 导航滑轨开关 / 面板宽度变化后重绘显隐与刻度（设置变更统一入口）
        refreshSessionRail();
        // 注入开关 / 输出语言等设置变化会影响系统提示词：面板可见时按节流重建估算。
        refreshSystemPromptEstimate(false);
    }

    function cancelScheduledSave() {
        if (fontSaveTimer !== null) clearTimeout(fontSaveTimer);
        fontSaveTimer = null;
    }
    // 退出预检：挂起的字体防抖立即落盘，不等 300ms 定时器；没有待落盘编辑时不写也不等待。
    function flushFontSaveForClose(): boolean {
        if (fontSaveTimer === null) return true;
        cancelScheduledSave();
        try { saveSettings(); return true; }
        catch (error) { console.warn('保存聊天字体失败', error); return false; }
    }
    const unregisterClose = registerSettingsCloseCheck('ai-chat-font', flushFontSaveForClose);
    function dispose() {
        unregisterClose();
        if (fontSaveTimer === null) return;
        flushFontSaveForClose();
    }
    return {applyPanelSettings, setAIChatFont, dispose};
}
