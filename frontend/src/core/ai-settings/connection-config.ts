// connection-config.ts：独立设置窗在「测试连接 / 拉取模型列表」时组装请求配置（仅 store 内部使用）。
// 只读取底层配置里的账号与模型条目，并叠加当前表单的未保存值；返回给后端的 cfg 含密钥与请求头，
// 不返回给页面。字段口径与主窗口 configForProfile 对齐（Go 侧 aitransport.Config）。
import {
    normalizeReasoningEffortForMode, normalizeReasoningMode, parseReasoningCustom,
} from '../reasoning/levels.ts';
import type {AIAccountSaveInput} from './page-fields.ts';

function parseHeaderLines(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        const eq = line.indexOf('=');
        const colon = line.indexOf(':');
        const index = eq >= 0 ? eq : colon;
        if (index <= 0) continue;
        const name = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();
        if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) out[name] = value;
    }
    return out;
}

function parseBodyObject(text: string): Record<string, unknown> {
    const raw = String(text || '').trim();
    if (!raw) return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

/** 用底层配置里的现有账号 + 表单值组装一份可供后端测试连接 / 列模型的请求配置。 */
export function connectionConfigForAccount(
    raw: Record<string, unknown>,
    input: AIAccountSaveInput,
): Record<string, unknown> | null {
    const profiles: any[] = Array.isArray(raw?.profiles) ? raw.profiles as any[] : [];
    const existing = input.id ? profiles.find((p: any) => p && String(p.id || '') === String(input.id)) : null;
    const profile = existing || {};
    const providerRaw = String(input.provider || profile.provider || 'openai');
    const provider = providerRaw === 'anthropic' || providerRaw === 'responses' ? providerRaw : 'openai';
    const apiKey = input.clearKey === true
        ? (typeof input.apiKey === 'string' ? input.apiKey.trim() : '')
        : (typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : String(profile.apiKey || ''));
    const baseURL = String(input.baseURL != null ? input.baseURL : (profile.baseURL || '')).trim();

    const previousModels: any[] = Array.isArray(profile.models) ? profile.models : [];
    const formModels = Array.isArray(input.models) ? input.models : null;
    const activeId = typeof input.activeModelId === 'string' ? input.activeModelId : '';
    let entry: any = null;
    if (formModels) {
        entry = (activeId ? formModels.find(m => m && (m.id === activeId)) : null) || formModels[0] || null;
    } else {
        entry = (activeId ? previousModels.find(m => m && m.id === activeId) : null)
            || previousModels.find(m => m && m.id === profile.lastModelId)
            || previousModels[0] || null;
    }
    const model = String(entry?.model || (formModels ? '' : (profile.model || ''))).trim();
    const reasoningMode = normalizeReasoningMode(entry?.reasoningMode);
    const reasoningCustom = String(entry?.reasoningCustom || '');
    const reasoningEffort = normalizeReasoningEffortForMode(
        reasoningMode, entry?.reasoningEffort, reasoningCustom);
    let reasoningBody: Record<string, unknown> = {};
    if (provider !== 'anthropic' && reasoningMode === 'custom') {
        const parsed = parseReasoningCustom(reasoningCustom);
        if (!parsed.error) {
            const hit = parsed.levels.find(level => level.id === reasoningEffort);
            if (hit && hit.body) reasoningBody = {...hit.body};
        }
    }
    const headers = input.clearHeaders === true
        ? parseHeaderLines(String(input.headersText || ''))
        : (input.headersText !== undefined && String(input.headersText).trim()
            ? parseHeaderLines(String(input.headersText))
            : (profile.extraHeaders && typeof profile.extraHeaders === 'object' ? profile.extraHeaders : {}));
    const extraBody = input.extraBodyText !== undefined
        ? parseBodyObject(String(input.extraBodyText))
        : (profile.extraBody && typeof profile.extraBody === 'object' && !Array.isArray(profile.extraBody)
            ? profile.extraBody : {});
    const systemPromptInject = input.systemPromptInject !== undefined
        ? String(input.systemPromptInject || '').trim()
        : (typeof profile.systemPromptInject === 'string' ? profile.systemPromptInject : '');
    const proxy = input.proxy !== undefined ? String(input.proxy || '').trim() : String(profile.proxy || '');
    const temperature = Number.isFinite(Number(input.temperature)) && input.temperature !== undefined
        ? Number(input.temperature)
        : (Number.isFinite(Number(profile.temperature)) ? Number(profile.temperature) : 0);
    return {
        provider,
        baseURL,
        apiKey,
        model,
        temperature,
        maxTokens: Number(entry?.outputWindow) || 4096,
        proxy,
        extraHeaders: headers,
        fullUrl: input.fullUrl !== undefined ? input.fullUrl === true : profile.fullUrl === true,
        accountId: profile.groupId ? String(profile.id || '') : '',
        extraBody,
        systemPromptInject,
        thinking: provider === 'anthropic' ? entry?.thinking === true : entry?.thinking === true,
        thinkingBudget: Number(entry?.thinkingBudget) || 8000,
        reasoningEffort: provider === 'anthropic' ? '' : reasoningEffort,
        reasoningBody,
        rpmLimit: Number(entry?.rpm) || 0,
        idleTimeoutSec: 300,
    };
}
