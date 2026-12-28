// 单次取消脱敏（原文放行）的内存状态：绝不挂在队列 item 字段上、绝不写 localStorage。
// 三个真源之一：① composer Switch 开关（按会话，切会话复位）；② queueItemId → 敏感原值集合 R；
// ③ 当前回合流对象上的 privacyExemptValues（在 turn-start 由 privacyRawValues 挂上）。

import {redactPrivacyText} from '../../core/ai-settings/privacy-redact.ts';
import {resolvePrivacyScanDefaults} from '../security/ai-privacy-gateway.ts';

export type RawPassTable = Map<string, Set<string>>;

export function createRawPassTable() {
    const map: RawPassTable = new Map();
    return {
        set(id: string, values: Iterable<string>): void {
            if (!id) return;
            const clean = new Set(Array.from(values || []).filter(v => typeof v === 'string' && v));
            if (clean.size) map.set(id, clean);
            else map.delete(id);
        },
        get(id: string): Set<string> | undefined {
            return id ? map.get(id) : undefined;
        },
        consume(id: string): Set<string> | undefined {
            if (!id) return undefined;
            const found = map.get(id);
            map.delete(id);
            return found;
        },
        delete(id: string): void {
            if (id) map.delete(id);
        },
        has(id: string): boolean {
            return !!id && map.has(id);
        },
        clear(): void {
            map.clear();
        },
        size(): number {
            return map.size;
        },
    };
}

// 运行期共享的内存侧表（重启即空 → 队列恢复项自动回落脱敏，fail-safe）。
export const sharedRawPassTable = createRawPassTable();

const switchCheckedBySession = new Map<string, boolean>();
const switchListeners = new Set<(sessionId: string, checked: boolean) => void>();

export function getComposerSwitchChecked(sessionId: string | null | undefined): boolean {
    if (!sessionId) return true;
    return switchCheckedBySession.get(sessionId) !== false;
}

export function setComposerSwitchChecked(sessionId: string | null | undefined, checked: boolean): void {
    if (!sessionId) return;
    const next = !!checked;
    if (next) switchCheckedBySession.delete(sessionId);
    else switchCheckedBySession.set(sessionId, false);
    for (const fn of switchListeners) {
        try { fn(sessionId, next); } catch { /* 监听器异常不影响主流程 */ }
    }
}

export function onComposerSwitchChange(fn: (sessionId: string, checked: boolean) => void): () => void {
    switchListeners.add(fn);
    return () => switchListeners.delete(fn);
}

// 当前回合工具/历史出站已脱敏的累计进度（提醒条运行中被动状态用，纯内存、新回合清零）
const roundProgressBySession = new Map<string, {count: number; byKind: Record<string, number>; running: boolean}>();
const roundProgressListeners = new Set<(sessionId: string) => void>();

export function recordPrivacyRoundProgress(sessionId: string, byKind: Record<string, number>): void {
    if (!sessionId) return;
    const prev = roundProgressBySession.get(sessionId);
    const mergedByKind: Record<string, number> = {...(prev?.byKind || {})};
    let deltaCount = 0;
    for (const [k, v] of Object.entries(byKind || {})) {
        mergedByKind[k] = (mergedByKind[k] || 0) + (v || 0);
        deltaCount += (v || 0);
    }
    roundProgressBySession.set(sessionId, {count: (prev?.count || 0) + deltaCount, byKind: mergedByKind, running: true});
    for (const fn of roundProgressListeners) {
        try { fn(sessionId); } catch { /* 忽略 */ }
    }
}

export function getPrivacyRoundProgress(sessionId: string | null | undefined): {count: number; byKind: Record<string, number>; running: boolean} | undefined {
    return sessionId ? roundProgressBySession.get(sessionId) : undefined;
}

export function resetPrivacyRoundProgress(sessionId: string): void {
    if (!sessionId) return;
    if (!roundProgressBySession.has(sessionId)) return;
    roundProgressBySession.set(sessionId, {count: 0, byKind: {}, running: false});
    for (const fn of roundProgressListeners) {
        try { fn(sessionId); } catch { /* 忽略 */ }
    }
}

export function markPrivacyRoundIdle(sessionId: string): void {
    const cur = roundProgressBySession.get(sessionId);
    if (!cur || !cur.running) return;
    cur.running = false;
    for (const fn of roundProgressListeners) {
        try { fn(sessionId); } catch { /* 忽略 */ }
    }
}

export function onPrivacyRoundProgress(fn: (sessionId: string) => void): () => void {
    roundProgressListeners.add(fn);
    return () => roundProgressListeners.delete(fn);
}

export function textFromAttachmentsForPrivacy(attachments: unknown): string {
    if (!Array.isArray(attachments)) return '';
    const parts: string[] = [];
    for (const att of attachments as any[]) {
        if (!att || att.kind === 'image' || att.kind === 'video') continue;
        if (typeof att.text === 'string') parts.push(att.text);
        else if (typeof att.content === 'string') parts.push(att.content);
        else if (typeof att.quote === 'string') parts.push(att.quote);
    }
    return parts.join('\n');
}

/** 预扫描文本（含文本附件块）得到命中的敏感原值集合 R。 */
export function computeRawValuesForText(text: string, attachments?: unknown, scanOpts?: {
    customWords?: readonly string[]; style?: 'smart' | 'placeholder'; privacyKinds?: any;
}): Set<string> {
    const combined = (text || '') + (attachments ? '\n' + textFromAttachmentsForPrivacy(attachments) : '');
    if (!combined.trim()) return new Set();
    const defaults = resolvePrivacyScanDefaults({
        customWords: scanOpts?.customWords,
        style: scanOpts?.style,
        privacyKinds: scanOpts?.privacyKinds,
    });
    const r = redactPrivacyText(combined, {
        customWords: defaults.customWords,
        style: defaults.style,
        disabledKinds: defaults.disabledKinds,
        // 用独立临时 tokenMap 扫描：提醒条预览绝不能消耗正式出站的编号序号
        tokenMap: new Map<string, string>(),
    });
    return new Set(r.pairs.map(p => p.raw));
}
