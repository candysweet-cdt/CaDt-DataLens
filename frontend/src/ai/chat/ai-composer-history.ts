// ai-composer-history.ts：composer 历史输入召回（纯逻辑单一来源）。
//
// 需求拍板（2026-12-25）：
//   ① 只召回文本到输入框，**不删除 / 不截断任何会话消息**（真删消息走 ai-session-rewind）；
//   ② 裸 ↑↓ 默认只在「输入框为空或已在浏览历史中」触发；带修饰键的组合（如 Alt+↑）
//      可在非空输入时直接召回，首次召回前会把当前草稿文本暂存，按 ↓ 越过最新一条即恢复；
//   ③ 历史范围 = 当前会话已发消息（直接读 session.messages，零新增存储）。
//
// 弹层与输入法边界由 ai-composer.ts 的 handleComposerHistoryKey 统一收口（slash 补全、
// overlayStack 打开的非 bar 弹层、组字态、defaultPrevented 都在进入本模块前放行）。

import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {splitQuotePrefix} from './ai-quote.ts';
import {comboSpecFromText} from '../../core/keymap.ts';

export const DEFAULT_HISTORY_PREV_KEY = 'ArrowUp';
export const DEFAULT_HISTORY_NEXT_KEY = 'ArrowDown';

type MessageLike = Record<string, any>;
type SessionLike = {id?: unknown; messages?: MessageLike[]} | null | undefined;

/** 裸组合（无 Ctrl / Alt / Shift / Meta 修饰前缀，如 'ArrowUp'）。 */
export function isBareCombo(combo: string): boolean {
    return !!combo && !combo.includes('+');
}

/**
 * 历史召回消息口径：与 ai-inline-edit-controller 的 canInlineEdit 对齐——
 * 只认用户亲手键入的一轮，排除系统注记 / 信箱通知 / 插话 / 静默块 / 应用消息。
 */
export function isHistoryUserMessage(m: MessageLike | null | undefined): boolean {
    if (!m || m.role !== 'user') return false;
    return !m.systemNote && !m.notice && !m.steer && !m.silent && !m.app;
}

/**
 * 从已发消息还原用户正文：依次剥掉 <system-reminder> 注入前缀与 <quote> 引用前缀，
 * 绝不能直接把 message.content 填回输入框（会把每轮环境注入块带进去重发）。
 */
export function promptTextOfMessage(m: MessageLike | null | undefined): string {
    if (!isHistoryUserMessage(m)) return '';
    const body = splitTurnReminderPrefix(m!.content || '').body;
    return splitQuotePrefix(body).body.trim();
}

/** 当前会话的输入历史（按时间从旧到新，相邻重复正文去重，跳过剥壳后无正文的条目）。 */
export function collectPromptHistory(session: SessionLike): string[] {
    const messages = session && Array.isArray(session.messages) ? session.messages : [];
    const out: string[] = [];
    for (const m of messages) {
        const text = promptTextOfMessage(m);
        if (!text) continue;
        if (out.length && out[out.length - 1] === text) continue;
        out.push(text);
    }
    return out;
}

/** 归一单个绑定串：空串 = 用户显式解绑（合法），非串值回退 fallback。 */
export function normalizeHistoryCombo(raw: unknown, fallback: string): string {
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw !== 'string') return fallback;
    const combo = raw.trim();
    return combo === '' || isValidHistoryCombo(combo) ? combo : fallback;
}

/** 录制/存储允许的键位组合：可解析为真实按键，且不能抢占 Enter / Escape / Tab 三个内建交互。 */
export function isValidHistoryCombo(combo: string): boolean {
    if (!combo || typeof combo !== 'string') return false;
    const spec = comboSpecFromText(combo);
    if (!spec.ok || !spec.key) return false;
    return spec.key !== 'Enter' && spec.key !== 'Escape' && spec.key !== 'Tab';
}

/** 把历史召回的三个设置键原地归一（供 settings-normalize 调用，保证 prev 与 next 永不撞车）。 */
export function normalizeComposerHistorySettings(s: Record<string, any>): void {
    s.aiComposerHistory = s.aiComposerHistory !== false;
    const prev = normalizeHistoryCombo(s.aiComposerHistoryPrevKey, DEFAULT_HISTORY_PREV_KEY);
    let next = normalizeHistoryCombo(s.aiComposerHistoryNextKey, DEFAULT_HISTORY_NEXT_KEY);
    if (next && next === prev) {
        next = DEFAULT_HISTORY_NEXT_KEY;
        if (next === prev) next = '';
    }
    s.aiComposerHistoryPrevKey = prev;
    s.aiComposerHistoryNextKey = next;
}

/** 给定归一后的组合串，判断命中「上一条」还是「下一条」（未配置或相等时不命中）。 */
export function matchComposerHistoryCombo(combo: string, prevKey: string, nextKey: string): 'prev' | 'next' | null {
    if (!combo) return null;
    if (prevKey && combo === prevKey) return 'prev';
    if (nextKey && combo === nextKey) return 'next';
    return null;
}

/**
 * 历史浏览状态机（实例跟随 composer 生命周期，切会话 / 手动输入 / 文本被外部改动自动退出浏览态）。
 * 不直接碰 DOM：返回应填入输入框的文本，null 表示本次不处理（交还原生光标移动）。
 */
export function createComposerHistoryNavigator() {
    let active = false;
    let sessionId = '';
    let items: string[] = [];
    let pos = -1;
    let draft = '';
    let lastApplied = '';

    function reset(): void {
        active = false;
        sessionId = '';
        items = [];
        pos = -1;
        draft = '';
        lastApplied = '';
    }

    function isBrowsing(currentText?: string): boolean {
        return active && (currentText === undefined || currentText === lastApplied);
    }

    function prev(session: SessionLike, currentText: string, allowNonEmpty: boolean): string | null {
        if (!session) return null;
        const sid = String(session.id || '');
        // 浏览中手动改过文本或切了会话：旧浏览态作废，按全新一次进入处理。
        if (active && (sessionId !== sid || currentText !== lastApplied)) reset();
        if (!active) {
            if (!allowNonEmpty && currentText.trim() !== '') return null;
            const list = collectPromptHistory(session);
            if (!list.length) return null;
            active = true;
            sessionId = sid;
            items = list;
            pos = list.length - 1;
            draft = currentText;
        } else {
            pos = Math.max(0, pos - 1);
        }
        lastApplied = items[pos];
        return lastApplied;
    }

    function next(currentText: string): string | null {
        if (!active) return null;
        if (currentText !== lastApplied) {
            reset();
            return null;
        }
        if (pos + 1 >= items.length) {
            const restore = draft;
            reset();
            return restore;
        }
        pos += 1;
        lastApplied = items[pos];
        return lastApplied;
    }

    return {prev, next, reset, isBrowsing};
}
