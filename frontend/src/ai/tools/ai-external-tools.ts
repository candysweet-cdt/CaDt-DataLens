// ai-external-tools.js：外部工具来源矩阵与结果格式化（纯函数）。
// 配置真源是 Go 侧 external-tools.json（每家 apiKey 只下发 apiKeySet 掩码）；
// 服务提供商可配置多家（providers[]，形态对齐模型多账号），能力选 provider 时
// 再按 capabilities[x].providerId 绑定具体哪一家。这里负责前端归一化、
// 「实际可用来源」的判定（绑定提供商未启用/缺 key、mcp 绑定失效都按 off）与结果整形。
import {AI_WRITE_SCOPES} from '../core/ai-constants.ts';
import {formatBytes} from '../../core/humanize.ts';

export const EXTERNAL_CAPABILITIES = [
    {key: 'search', label: '网页搜索', builtin: true},
    {key: 'fetch', label: '网页抓取', builtin: true},
    {key: 'ocr', label: 'OCR / 文件解析'},
    {key: 'tts', label: '语音合成'},
    {key: 'asr', label: '语音识别'},
];

export const EXTERNAL_MODE_LABELS = {
    builtin: '内置',
    provider: '服务提供商',
    mcp: '本地 MCP',
    off: '关闭',
};

export const OCR_TEXT_BUDGET = 40000;
export const TTS_MAX_CHARS = 5000;   // 单次朗读上限：text_to_speech 的执行体与工具描述都以此为准
export const DEFAULT_PROVIDER_BASE_URL = 'https://api.deepseek.com/v1/tools';
// 服务提供商条数上限（与 Go internal/webtools maxProviders 同口径）：前端提前拦下，
// 免得用户加到第 21 家保存后被 Go 静默截断却以为已保存。
export const MAX_EXTERNAL_PROVIDERS = 20;

export function defaultExternalToolsConfig() {
    const capabilities: Record<string, any> = {};
    const mcpBindings: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        capabilities[cap.key] = {mode: cap.builtin ? 'builtin' : 'off', providerId: ''};
        mcpBindings[cap.key] = '';
    }
    return {
        providers: [] as any[],
        searchCount: 10,
        capabilities,
        mcpBindings,
        bridgeMailboxEnabled: false,
    };
}

function clampInt(value?: any, min?: any, max?: any, fallback?: any) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

// 按 rune（码点）截断，与 Go 侧 truncateRunes 同口径：按 UTF-16 单元 slice 会把
// 代理对字符从中间切开，名称在 Go 侧按 rune 截断后与前端不一致时绑定下拉显示乱码。
function truncateRunes(value: string, max: number) {
    const runes = [...value];
    return runes.length > max ? runes.slice(0, max).join('') : value;
}

// normalizeProviderEntry：单家提供商归一（掩码视图：只有 apiKeySet 没有明文）。
// id 为空/重复时补确定性 id（p-auto-<序号>），与 Go normalizeProviders 同口径——
// 归一化必须是纯函数，否则同一文件每次读出的 id 不同，按 id 合并 Key 会对不上。
function normalizeProviderEntry(raw: any, index: number, seen: Set<string>) {
    const src = raw && typeof raw === 'object' ? raw : {};
    let id = typeof src.id === 'string' ? src.id.trim() : '';
    if (!id || seen.has(id)) {
        id = 'p-auto-' + (index + 1);
        while (seen.has(id)) id += 'x';
    }
    seen.add(id);
    return {
        id,
        name: typeof src.name === 'string' ? truncateRunes(src.name.trim(), 60) : '',
        enabled: src.enabled === true,
        baseUrl: typeof src.baseUrl === 'string' ? truncateRunes(src.baseUrl.trim(), 512) : '',
        // 掩码视图从不下发 apiKey 明文；乐观更新路径（回读失败时用本地 patch 拼配置）
        // 条目上带明文 apiKey，也算已配置——否则新建条目填了 Key 仍显示待配置。
        apiKeySet: src.apiKeySet === true || (typeof src.apiKey === 'string' && src.apiKey.trim() !== ''),
    };
}

// normalizeExternalToolsConfig：把 Go 掩码配置或旧缓存归一成稳定形状。
// 旧形状（单份 enabled/baseUrl/apiKeySet）只作兼容读：Go 侧已迁移成 providers[0]，
// 这里若还看到旧字段（mock/缓存），合成一家并让 provider 能力默认绑它。
export function normalizeExternalToolsConfig(raw?: any) {
    const cfg = defaultExternalToolsConfig();
    const src = raw && typeof raw === 'object' ? raw : {};
    cfg.searchCount = clampInt(src.searchCount, 1, 50, 10);
    cfg.bridgeMailboxEnabled = src.bridgeMailboxEnabled === true;
    const seenIds = new Set<string>();
    const providers = (Array.isArray(src.providers) ? src.providers : [])
        .slice(0, MAX_EXTERNAL_PROVIDERS)
        .map((raw: any, index: number) => normalizeProviderEntry(raw, index, seenIds));
    const legacy = !providers.length && (src.enabled === true || src.apiKeySet === true ||
        (typeof src.baseUrl === 'string' && src.baseUrl.trim() !== ''));
    if (legacy) {
        providers.push({
            id: 'legacy',
            name: 'DeepSeek 默认',
            enabled: src.enabled === true,
            baseUrl: typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '',
            apiKeySet: src.apiKeySet === true,
        });
    }
    cfg.providers = providers;
    const knownIds = new Set(providers.map((p: any) => p.id));
    const caps = src.capabilities && typeof src.capabilities === 'object' ? src.capabilities : {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const entry = caps[cap.key];
        const mode = String((entry && entry.mode) || '').toLowerCase();
        const allowed = cap.builtin ? ['builtin', 'provider', 'mcp', 'off'] : ['provider', 'mcp', 'off'];
        if (!allowed.includes(mode)) continue;
        const bound = entry && typeof entry.providerId === 'string' ? entry.providerId.trim() : '';
        // 悬空绑定（providerId 不在已知条目里）与 Go NormalizeConfig 同口径清空，
        // 不保留原值——两边形状一致，后续按 providerId 非空判绑定才不会误判。
        const providerId = mode === 'provider'
            ? (knownIds.has(bound) ? bound : (legacy ? 'legacy' : ''))
            : '';
        cfg.capabilities[cap.key] = {mode, providerId};
    }
    const bindings = src.mcpBindings && typeof src.mcpBindings === 'object' ? src.mcpBindings : {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const binding = typeof bindings[cap.key] === 'string' ? bindings[cap.key] : '';
        cfg.mcpBindings[cap.key] = truncateRunes(binding.trim(), 200);
    }
    return cfg;
}

// buildExternalToolsPatch：由「旧配置 → 新配置」算出增量补丁（纯函数）。
// providers 按 id diff（新增/改动进 providers、消失进 deletedProviderIds），
// capabilities/mcpBindings 按能力键 diff，searchCount 变化才带。
// 每家 apiKey 只在 newProviders 里显式带了非空 apiKey 时才发（编辑弹窗输入的新 Key），
// 其余一律发空串 = Go 侧按 id 保持原值。补丁结构与 Go ConfigPatch 对齐。
// 「更新已有条目」的补丁条目带 tombstone:true（Go 侧据此拒绝复活已被另一窗口
// 删除的条目）；纯新建条目不带。双窗口同条目/同能力键并发仍是后写胜，补丁只
// 保证不相交改动互不覆盖——同键冲突不检测，属已知限制。
export function buildExternalToolsPatch(oldCfg?: any, newCfg?: any) {
    const oldProviders: any[] = Array.isArray(oldCfg && oldCfg.providers) ? oldCfg.providers : [];
    const newProviders: any[] = Array.isArray(newCfg && newCfg.providers) ? newCfg.providers : [];
    const oldById = new Map(oldProviders.map((p: any) => [p.id, p]));
    const newIds = new Set(newProviders.map((p: any) => p.id));
    const providers: any[] = [];
    for (const p of newProviders) {
        const prev = oldById.get(p.id);
        const typedKey = typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey : '';
        const changed = !prev
            || prev.name !== p.name
            || prev.enabled !== (p.enabled === true)
            || (prev.baseUrl || '') !== (p.baseUrl || '')
            || !!typedKey;
        if (!changed) continue;
        providers.push({
            id: p.id,
            name: p.name || '',
            enabled: p.enabled === true,
            baseUrl: p.baseUrl || '',
            apiKey: typedKey,
            ...(prev ? {tombstone: true} : {}),
        });
    }
    const deletedProviderIds = oldProviders
        .map((p: any) => p.id)
        .filter((id: string) => !newIds.has(id));
    const capabilities: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const next = newCfg && newCfg.capabilities && newCfg.capabilities[cap.key];
        if (!next) continue;
        const prev = oldCfg && oldCfg.capabilities && oldCfg.capabilities[cap.key];
        const nextProviderId = next.mode === 'provider' ? (next.providerId || '') : '';
        const prevProviderId = prev && prev.mode === 'provider' ? (prev.providerId || '') : '';
        if (!prev || prev.mode !== next.mode || prevProviderId !== nextProviderId) {
            capabilities[cap.key] = next.mode === 'provider'
                ? {mode: 'provider', providerId: nextProviderId}
                : {mode: next.mode};
        }
    }
    const mcpBindings: Record<string, string> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const nextVal = String((newCfg && newCfg.mcpBindings && newCfg.mcpBindings[cap.key]) || '');
        const prevVal = String((oldCfg && oldCfg.mcpBindings && oldCfg.mcpBindings[cap.key]) || '');
        if (nextVal !== prevVal) mcpBindings[cap.key] = nextVal;
    }
    const patch: Record<string, any> = {};
    if (providers.length) patch.providers = providers;
    if (deletedProviderIds.length) patch.deletedProviderIds = deletedProviderIds;
    if (Object.keys(capabilities).length) patch.capabilities = capabilities;
    if (Object.keys(mcpBindings).length) patch.mcpBindings = mcpBindings;
    const nextCount = newCfg && newCfg.searchCount;
    if (typeof nextCount === 'number' && nextCount !== (oldCfg && oldCfg.searchCount)) {
        patch.searchCount = nextCount;
    }
    return patch;
}

// externalProviderById：按 id 取一家提供商（归一化配置内查）。
export function externalProviderById(cfg?: any, providerId?: any) {
    const id = String(providerId || '');
    if (!id || !cfg || !Array.isArray(cfg.providers)) return null;
    return cfg.providers.find((p: any) => p && p.id === id) || null;
}

// externalBoundProvider：解析某能力绑定的服务提供商条目（未绑/已删返回 null）。
export function externalBoundProvider(cfg?: any, capability?: any) {
    const entry = cfg && cfg.capabilities && cfg.capabilities[capability];
    if (!entry || entry.mode !== 'provider') return null;
    return externalProviderById(cfg, entry.providerId);
}

// externalProviderReady：某家提供商是否可直接发请求（已启用且配了 Key）。
// 兼容旧签名：直接传提供商条目时按条目判。
export function externalProviderReady(provider?: any) {
    return !!(provider && provider.enabled === true && provider.apiKeySet === true);
}

// externalCapabilityProviderReady：某能力绑定的提供商是否就绪。
export function externalCapabilityProviderReady(cfg?: any, capability?: any) {
    return externalProviderReady(externalBoundProvider(cfg, capability));
}

// effectiveExternalMode：配置声明 + 运行条件后的真实来源（工具可见性与执行路由共用）。
// provider 看该能力绑定的那一家（未启用/缺 Key/绑定已删 → off）；
// mcp 无绑定或绑定的工具不在快照里 → 一律按 off。
export function effectiveExternalMode(cfg?: any, capability?: any, mcpToolNames?: any) {
    const mode = String((cfg && cfg.capabilities && cfg.capabilities[capability] && cfg.capabilities[capability].mode) || 'off');
    if (mode === 'builtin') {
        return capability === 'search' || capability === 'fetch' ? 'builtin' : 'off';
    }
    if (mode === 'provider') return externalCapabilityProviderReady(cfg, capability) ? 'provider' : 'off';
    if (mode === 'mcp') {
        const binding = String((cfg && cfg.mcpBindings && cfg.mcpBindings[capability]) || '');
        return binding && (mcpToolNames || []).includes(binding) ? 'mcp' : 'off';
    }
    return 'off';
}

export function externalToolsAvailability(cfg?: any, mcpToolNames?: any) {
    const out: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        out[cap.key] = effectiveExternalMode(cfg, cap.key, mcpToolNames);
    }
    return out;
}

// externalCapabilityUsable：某来源在某权限档 / 计划模式下能否向模型下发。
// - 搜索/抓取：内置与 provider 全档可用（含计划模式）；MCP 沿用 MCP 边界（写档、非计划）
// - OCR / ASR：provider 全档（读文件，不写工作区）；MCP 同上
// - TTS：必须写工作区产物目录，写档且非计划模式
export function externalCapabilityUsable(capability?: any, mode?: any, scope?: any, planMode?: any) {
    if (!mode || mode === 'off') return false;
    if (capability === 'tts') return AI_WRITE_SCOPES.includes(scope) && !planMode;
    if (mode === 'mcp') return AI_WRITE_SCOPES.includes(scope) && !planMode;
    return true;
}

// defaultSearchCount：设置里的条数受工具单次上限 10 约束。
export function defaultSearchCount(cfg?: any) {
    const raw = cfg && cfg.searchCount != null ? cfg.searchCount : undefined;
    return clampInt(raw, 1, 10, 10);
}

export function formatExternalMoney(amount?: any) {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return '约 ¥0';
    const text = value >= 0.01 ? value.toFixed(3) : value.toFixed(4);
    return '约 ¥' + text.replace(/0+$/, '').replace(/\.$/, '');
}

export function formatAudioClock(ms?: any) {
    const total = Math.max(0, Math.round(Number(ms) / 1000) || 0);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m + ':' + String(s).padStart(2, '0');
}

export function formatOcrOutput(result?: any) {
    const pages = Array.isArray(result && result.pages) ? result.pages : [];
    const pageCount = Math.max(0, Math.round(Number(result && result.pageCount) || pages.length));
    const lines = ['DeepSeek OCR（' + pageCount + ' 页，' + formatExternalMoney(pageCount * 0.0015) + '）'];
    if (!pages.length) {
        lines.push('', '（没有识别到文字）');
        return lines.join('\n');
    }
    let budget = OCR_TEXT_BUDGET;
    let omittedFrom = 0;
    let omittedTo = 0;
    for (let i = 0; i < pages.length; i++) {
        const page = pages[i] || {};
        const heading = '--- 第 ' + (Number(page.index) + 1 || i + 1) + ' 页 ---';
        const note = page.finishReason === 'length' ? '\n（该页输出达到上限，文本可能不完整）' : '';
        const block = heading + '\n' + String(page.text || '') + note;
        if (budget - block.length <= 0) {
            omittedFrom = (Number(page.index) + 1) || (i + 1);
            omittedTo = (Number(pages[pages.length - 1].index) + 1) || pages.length;
            break;
        }
        budget -= block.length;
        lines.push('', block);
    }
    if (omittedFrom) {
        lines.push('', '…（正文超过 ' + OCR_TEXT_BUDGET + ' 字符，已省略第 ' + omittedFrom + '–' + omittedTo +
            ' 页；不自动重试，避免重复计费）');
    }
    return lines.join('\n');
}

export function formatTtsOutput(result?: any) {
    const chars = Math.max(0, Math.round(Number(result && result.chars) || 0));
    const voice = String((result && result.voice) || 'stella');
    const shownPath = String((result && (result.relPath || result.path)) || '');
    return [
        'DeepSeek TTS（' + chars + ' 字符，voice=' + voice + '）',
        '已保存：' + shownPath + '（' + formatBytes(result && result.bytes) + '）',
    ].join('\n');
}

export function formatAsrOutput(result?: any) {
    const durationMs = Math.max(0, Number(result && result.durationMs) || 0);
    const cost = durationMs / 3600000 * 0.78;
    const text = String((result && result.text) || '').trim();
    return [
        'DeepSeek ASR（' + formatAudioClock(durationMs) + '，' + formatExternalMoney(cost) + '）',
        '',
        text || '（没有识别到文字）',
    ].join('\n');
}

// formatMcpSourceLine：来源=本地 MCP 时统一的结果首行。
export function formatMcpSourceLine(binding?: any) {
    return '来源：本地 MCP（' + String(binding || '') + '）';
}
