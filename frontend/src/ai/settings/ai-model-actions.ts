import type {AIAppConfig, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AISettingsModelEntry, AISettingsProfile} from './ai-settings-shapes.ts';
// ai-model-actions.ts：模型 chip 渲染、账号 / 模型切换、推理档与本次会话上下文上限（B29）。
//
// 两块都从 ai-panel.js 迁出：
//   · createAIModelSwitchNotes —— 「对话内切换模型」的留痕：切换只在下一条消息发出时生效，
//     分隔记录也在那一刻落进对话（不进模型上下文，重放后仍在）。pending 表归这里，
//     宿主只调 record / flush / discard，不再自己 delete。
//   · createAIModelActions —— 四个选择动作 + chip 渲染。写口刻意收成两个：
//     setWindowModel（窗口默认，新会话继承）与 rememberModel（账号记住的条目）；
//     整份 config 只经 getter 读，不进门——否则模型模块能改到密钥与代理配置。
//
// 选择器（列表 / 搜索 / 档位条）仍在 settings/ai-model-picker.ts，这里只做动作与写入。

import {
    effectiveContextWindow, formatTokenAmount, modelEntryOf, normalizeCtxLimit, reasoningLevelInfo,
} from '../core/ai-config-model.ts';
import {appendModelSwitchNote, pinSessionModel} from '../panel/pure-misc.ts';
import {resolveSessionModelRef} from '../session/ai-session-model-ref.ts';
import {iconSvg} from '../../core/icons.ts';

const CHEVRON_SVG = iconSvg('chevron-down');

/** 档位标签（数据层单一来源：档位表 / 中文标签 / 徽标 tone）。 */
function effortLabel(profile: any, entry: any): string {
    if (!profile) return '';
    return reasoningLevelInfo(profile, entry).label;
}

/** 留痕里显示的模型名：条目名优先，其次账号名。 */
function switchLabel(profile: any, entry: any): string {
    return (entry && entry.model) || (profile && profile.name) || '';
}

export type AIModelSwitchNotesDeps = {
    /** 当前会话（无会话时 null；归档 / 读取失败 / 还没消息的会话不记留痕）。 */
    current: () => SessionLike | null;
    /** 把分隔记录写进对话（在本次用户消息之前）：note 形状由本模块自己产出。 */
    appendNote: (session: SessionLike, note: {from: string; to: string; account: string; effort: string}) => void;
};

export function createAIModelSwitchNotes(deps: AIModelSwitchNotesDeps) {
    /** sessionId -> {from, to, account, effort}：连续切换合并成「起点 → 最终选择」。 */
    const pendingModelSwitches = new Map<string, any>();

    function record(fromProfile: AISettingsProfile | null, fromEntry: AISettingsModelEntry | null, toProfile: AISettingsProfile | null, toEntry: AISettingsModelEntry | null): void {
        const session = deps.current();
        // 归档 / 读取失败 / 还没消息的会话不记：那里没有「对话中途换模型」这回事。
        // _loadError 是宿主读盘失败时的临时标记，normalizeSession 不产出它（故按可选读）
        const loadError = (session as unknown as {_loadError?: boolean} | null)?._loadError;
        if (!session || session.archivedAt || loadError || !session.messages.length) return;
        const from = switchLabel(fromProfile, fromEntry);
        const to = switchLabel(toProfile, toEntry);
        if (!from || !to || from === to) return;
        const pending = pendingModelSwitches.get(String(session.id));
        const note = {
            from: pending ? pending.from : from,
            to,
            account: (toProfile && toProfile.name) || '',
            effort: toProfile ? effortLabel(toProfile, toEntry) : '',
        };
        // 切回起点则不留记录（起点 → 起点没有信息量）。
        if (note.from === note.to) pendingModelSwitches.delete(String(session.id));
        else pendingModelSwitches.set(String(session.id), note);
    }

    /** 发送下一条消息时把挂起的切换记录落进对话；返回是否真的落了。 */
    function flush(session: any): boolean {
        if (!session) return false;
        const key = String(session.id);
        const note = pendingModelSwitches.get(key);
        if (!note) return false;
        pendingModelSwitches.delete(key);
        deps.appendNote(session, note);
        return true;
    }

    /** 丢空会话 / 删除 / 清空：挂起的留痕随会话一起丢，避免同 id 复用时弹旧记录。 */
    function discard(sessionId: any): void {
        const key = String(sessionId || '');
        if (key) pendingModelSwitches.delete(key);
    }

    return {record, flush, discard, label: switchLabel, pendingOf: (sessionId: any) => pendingModelSwitches.get(String(sessionId || '')) || null};
}

export type AIModelActionsDeps = {
    /** 面板 DOM 引用表（本模块只用 el.modelChip）。 */
    el: AIDomRefs;
    /** 全量 AI 配置（读 profiles / activeProfileId / activeModelId）。 */
    config: () => AIAppConfig;
    /** 会话口径：当前会话 / 落盘 / 面板是否打开。 */
    session: {current: () => SessionLike | null; persist: () => void; isOpen: () => boolean};
    /** 窗口默认（新会话继承）与当前会话一起写。 */
    applyWindowModel: (profileId: string, modelId: string) => void;
    /** 账号记住的条目（下次切回该账号时恢复）。 */
    rememberModel: (accountId: string, entryId: string) => void;
    saveConfig: () => void;
    /** 切换留痕（模型 / 账号切换时记「起点 → 最终选择」）。 */
    notes: {record: (fromProfile: AISettingsProfile | null, fromEntry: AISettingsModelEntry | null, toProfile: AISettingsProfile | null, toEntry: AISettingsModelEntry | null) => void};
    /** 思考预算与输出窗口的互校（editedField 是触发字段名）。 */
    clampThinkingBudget: (profile: AISettingsProfile, entry: AISettingsModelEntry, editedField: string) => void;
    /** 换模型后按阈值决定是否自动压缩上下文。 */
    maybeAutoCompact: (session: SessionLike) => void;
    ui: {
        profileSelect: () => void;
        settingsPane: () => void;
        composer: () => void;
        modelList: () => void;
        messages: (keepScroll: boolean) => void;
        stats: () => void;
        ctxBanner: () => void;
        closePicker: () => void;
        flash: (message: string, isError?: boolean) => void;
    };
};

export function createAIModelActions(deps: AIModelActionsDeps) {
    /** 单行模型 chip：图标 + 模型名 + 推理等级 + 展开箭头（不显示文字标签）。 */
    function renderModelChip(): void {
        const chip = deps.el && deps.el.modelChip;
        if (!chip) return;
        // chip 是「这个会话」的模型，不是窗口默认。
        const session = deps.session.current();
        const ref = resolveSessionModelRef(session, deps.config());
        const profile = ref.profile;
        if (!profile) {
            chip.textContent = '选择模型';
            return;
        }
        const entry = ref.entry;
        const model = (entry && entry.model) || profile.name || '未命名模型';
        const effort = effortLabel(profile, entry);
        // 本次会话上下文上限生效中（低于模型窗口）时在等级旁挂一枚档位徽标。
        const baseWindow = (entry && entry.contextWindow) || 128000;
        const capActive = session && session.ctxLimit > 0 && session.ctxLimit < baseWindow ? session.ctxLimit : 0;
        chip.innerHTML = '';
        const icon = document.createElement('span');
        icon.className = 'ai-model-ico';
        icon.innerHTML = iconSvg('sparkles', 12);
        const name = document.createElement('b');
        name.className = 'ai-model-name';
        name.textContent = model;
        const level = document.createElement('span');
        level.className = 'ai-model-effort';
        level.textContent = effort;
        const chev = document.createElement('span');
        chev.className = 'ai-chip-chev';
        chev.innerHTML = CHEVRON_SVG;
        chip.append(icon, name, level);
        if (capActive) {
            const cap = document.createElement('span');
            cap.className = 'ai-model-cap';
            cap.textContent = formatTokenAmount(capActive);
            chip.append(cap);
        }
        chip.append(chev);
        // 窄档只显示单图标（容器查询隐藏 name/effort/cap）——模型名放进 tooltip / aria-label，
        // 否则图标形态下当前模型不可发现。
        const tipText = '模型：' + model + (effort ? ' · ' + effort : '');
        chip.dataset.tip = tipText;
        chip.setAttribute('aria-label', tipText);
    }

    /** 切换账号：恢复该账号记住的模型条目（lastModelId）。 */
    function switchProfile(id: string): void {
        const config = deps.config();
        // 契约里 profiles 是 unknown[]（normalizeProfile 返回 any），按本域账号投影断言
        const profile = (config.profiles as AISettingsProfile[] || []).find((item: any) => item.id === id);
        if (!profile) return;
        const session = deps.session.current();
        const prev = resolveSessionModelRef(session, config);
        const entry = modelEntryOf(profile, profile.lastModelId);
        // 窗口默认（新会话继承）与当前会话的选择一起写。
        deps.applyWindowModel(id, entry ? entry.id : '');
        pinSessionModel(session, profile, entry);
        deps.saveConfig();
        if (session) deps.session.persist();
        deps.ui.profileSelect();
        deps.ui.settingsPane();
        deps.ui.composer();
        renderModelChip();
        deps.ui.closePicker();
        deps.notes.record(prev.profile, prev.entry, profile, entry);
        if (deps.session.isOpen()) deps.ui.messages(true);
    }

    /** 切换当前账号下的具体模型条目（模型菜单 / 设置页）。 */
    function switchModel(accountId: string, entryId: string): void {
        const config = deps.config();
        const profile = (config.profiles as AISettingsProfile[] || []).find((item: any) => item.id === accountId);
        if (!profile) return;
        const entry = (profile.models || []).find((item: any) => item.id === entryId);
        if (!entry) return;
        const session = deps.session.current();
        const prev = resolveSessionModelRef(session, config);
        // 只改当前会话 + 记成窗口默认；其他会话各自保留自己的模型。
        deps.applyWindowModel(accountId, entry.id);
        deps.rememberModel(accountId, entry.id);
        pinSessionModel(session, profile, entry);
        deps.saveConfig();
        if (session) deps.session.persist();
        deps.ui.profileSelect();
        deps.ui.settingsPane();
        deps.ui.composer();
        renderModelChip();
        deps.ui.modelList();
        deps.ui.closePicker();
        deps.notes.record(prev.profile, prev.entry, profile, entry);
        if (deps.session.isOpen()) deps.ui.messages(true);
        deps.ui.flash('已切换模型：' + (entry.model || profile.name || '未命名'));
    }

    /**
     * 写入指定模型条目的思考等级（选择器行内档位条）：非 Anthropic 写 reasoningEffort；
     * Anthropic 把档位换算成思考预算。弹层内改档不关闭选择器，提示由调用方带模型名给出。
     */
    function setReasoningLevelFor(profile: any, entry: any, level: string): void {
        if (!profile || !entry) return;
        if (profile.provider !== 'anthropic') {
            entry.reasoningEffort = ['low', 'medium', 'high'].includes(level) ? level : '';
        } else if (level === 'off') {
            entry.thinking = false;
        } else {
            entry.thinking = true;
            entry.thinkingBudget = level === 'low' ? 1024 : (level === 'high' ? 16000 : 8000);
            deps.clampThinkingBudget(profile, entry, 'thinking');
        }
        deps.saveConfig();
        deps.ui.settingsPane();
        renderModelChip();
    }

    /**
     * 本次会话上下文上限（模型选择器档位）：只写当前会话并随会话持久化，不动模型条目配置；
     * 生效值 = min(上限, 模型窗口)（contextWindowOf 单点消费）。value = 0 恢复默认。
     */
    function applyCtxLimit(value: any): void {
        const session = deps.session.current();
        if (!session) return;
        const ref = resolveSessionModelRef(session, deps.config());
        const base = (ref.entry && ref.entry.contextWindow) || 128000;
        session.ctxLimit = normalizeCtxLimit(value);
        deps.session.persist();
        renderModelChip();
        deps.ui.stats();
        deps.ui.ctxBanner();
        const applied = effectiveContextWindow(base, session.ctxLimit);
        if (applied < base) {
            deps.ui.flash('本次会话上下文上限：' + formatTokenAmount(applied));
            // 调低上限当场生效：占用已过阈值就不用等下一轮，直接尝试压缩（内部有流式 / 连压守卫）。
            deps.maybeAutoCompact(session);
        } else {
            deps.ui.flash('本次会话上下文上限：默认（' + formatTokenAmount(base) + '）');
        }
    }

    return {renderModelChip, switchProfile, switchModel, setReasoningLevelFor, applyCtxLimit};
}
