// ai-external-tools.ts：外部工具来源（v2：tools.json）的归一化、增量补丁与可用性判定（纯函数）。
//
// v2 模型（与 Go internal/toolconfig 一一对应）——单一来源表 + 能力绑定：
//   Source（工具来源）  一个 MCP 端点：transport=stdio|http（http 仅 P2 起可用）
//   BuiltinProvider     内置实现的一份账号：目前只有 DeepSeek 工具 API（多账号 / 多中转）
//   CapabilityBinding   五个能力槽各自绑「内置 / 某来源的某工具 / 关闭」
//
// 本文件把 Go 下发的 v2 配置归一成稳定形状，并**派生两个只读兼容视图**给存量消费方：
//   providers[]    ：builtinProviders 的数组化视图（下拉 / 卡片 / 语音转写沿用数组语义）
//   mcpBindings{}  ：能力 → 公开工具名（mode=source 时把 {sourceId,tool} 拼回 mcp__<src>__<tool>）
// 派生视图只用于读；写盘只认 v2 的 sources / capabilities / builtinProviders。
//
// 运行态判定 effectiveExternalMode 仍输出 builtin | provider | mcp | off —— 这是执行侧
// （external-service-bundle 的三分支 dispatch、externalCapabilityUsable 的档位判断）沿用的
// 词汇，v1→v2 只改「怎么从配置算出这个值」，不改执行侧的词汇。
//
// Key 真源：v2 配置里只有 dpapi:<id> 引用（builtinProviders[id].keyRef），明文永不进配置；
// 掩码视图用 keyRef 是否非空表达「已配置」，前端拿不到、也不该拿到明文。
import {AI_WRITE_SCOPES} from '../core/ai-constants.ts';
import {formatBytes} from '../../core/humanize.ts';

export const EXTERNAL_CAPABILITIES = [
    {key: 'search', label: '网页搜索', builtin: true},
    {key: 'fetch', label: '网页抓取', builtin: true},
    {key: 'ocr', label: 'OCR / 文件解析'},
    {key: 'tts', label: '语音合成'},
    {key: 'asr', label: '语音识别'},
];

// 运行态来源（effectiveExternalMode 的返回值）中文名。mcp / provider 是执行词汇，
// builtin 是应用内置；三者都在设置页矩阵里以「内置 / 工具来源」呈现。
export const EXTERNAL_MODE_LABELS = {
    builtin: '内置',
    provider: '内置 DeepSeek',
    mcp: '工具来源（MCP）',
    source: '工具来源（MCP）',
    off: '关闭',
};

export const OCR_TEXT_BUDGET = 40000;
export const TTS_MAX_CHARS = 5000;   // 单次朗读上限：text_to_speech 的执行体与工具描述都以此为准
export const DEFAULT_PROVIDER_BASE_URL = 'https://api.deepseek.com/v1/tools';
// 来源条数上限（与 Go internal/toolconfig MaxSources 同口径）：前端提前拦下，
// 免得用户加到第 33 个保存后被 Go 静默截断却以为已保存。
export const MAX_SOURCES = 32;
// 内置提供方（DeepSeek 账号）条数上限：Go Normalize 对 builtinProviders 也按 MaxSources 截断。
export const MAX_BUILTIN_PROVIDERS = 32;
// 兼容导出：旧代码按 MAX_EXTERNAL_PROVIDERS 引用「可配多家」上限，语义等同内置提供方上限。
export const MAX_EXTERNAL_PROVIDERS = MAX_BUILTIN_PROVIDERS;

// 传输类型（与 Go 的 TransportStdio / TransportHTTP 一致）。
export const TRANSPORT_STDIO = 'stdio';
export const TRANSPORT_HTTP = 'http';

export function defaultExternalToolsConfig() {
    const capabilities: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        // 搜索/抓取默认走内置；OCR/TTS/ASR 默认关闭（与 Go Default() 一致）。
        if (cap.key === 'search') capabilities[cap.key] = {mode: 'builtin', builtin: 'bing'};
        else if (cap.key === 'fetch') capabilities[cap.key] = {mode: 'builtin', builtin: 'fetcher'};
        else capabilities[cap.key] = {mode: 'off'};
    }
    return {
        version: 2,
        enabled: true,
        sources: {} as Record<string, any>,
        capabilities,
        builtinProviders: {} as Record<string, any>,
        searchCount: 10,
        bridgeMailboxEnabled: false,
        // ---- 派生只读视图（normalize 时填充；此处给空，保证形状稳定）----
        providers: [] as any[],
        mcpBindings: {} as Record<string, string>,
    };
}

function clampInt(value?: any, min?: any, max?: any, fallback?: any) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

// 按 rune（码点）截断，与 Go 侧 trimRunes 同口径：按 UTF-16 单元 slice 会把代理对
// 从中间切开，名称在 Go 侧按 rune 截断后与前端不一致时绑定下拉显示乱码。
function truncateRunes(value: string, max: number) {
    const runes = [...value];
    return runes.length > max ? runes.slice(0, max).join('') : value;
}

// publicToolName：把 (来源, 原始工具名) 拼成执行侧认识的公开名。与 Go mcpPublicToolName
// 的「干净路径」一致（不含非法字符 + 不超 64 时无 hash）。超长/含非法字符时 Go 会加 hash，
// 前端无法复刻——这类边缘名会在可用性判定里被当作「未在快照中」按 off 处理（安全侧）。
function publicToolName(sourceId: string, tool: string) {
    return 'mcp__' + sourceId + '__' + tool;
}

// normalizeSource：单个来源归一。stdio 与 http 的字段互斥（与 Go Validate 同口径）。
function normalizeSourceEntry(raw: any) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const transport = String(src.transport || '').toLowerCase() === TRANSPORT_HTTP ? TRANSPORT_HTTP : TRANSPORT_STDIO;
    const out: any = {
        transport,
        enabled: src.enabled !== false,
        enabledTools: Array.isArray(src.enabledTools)
            ? src.enabledTools.map((t: any) => String(t || '').trim()).filter(Boolean).slice(0, 256)
            : [],
        notes: typeof src.notes === 'string' ? truncateRunes(src.notes.trim(), 1000) : '',
    };
    if (transport === TRANSPORT_STDIO) {
        out.command = typeof src.command === 'string' ? src.command.trim() : '';
        out.args = Array.isArray(src.args) ? src.args.map((a: any) => String(a)) : [];
        out.cwd = typeof src.cwd === 'string' ? src.cwd.trim() : '';
        if (src.env && typeof src.env === 'object' && !Array.isArray(src.env)) {
            const env: Record<string, string> = {};
            for (const [k, v] of Object.entries(src.env)) {
                if (typeof k === 'string' && k) env[k] = String(v);
            }
            out.env = env;
        }
        out.startupTimeoutMs = clampInt(src.startupTimeoutMs, 0, 600000, 0);
        out.callTimeoutMs = clampInt(src.callTimeoutMs, 0, 600000, 0);
        out.closeTimeoutMs = clampInt(src.closeTimeoutMs, 0, 600000, 0);
    } else {
        out.url = typeof src.url === 'string' ? src.url.trim() : '';
        if (src.headers && typeof src.headers === 'object' && !Array.isArray(src.headers)) {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(src.headers)) {
                if (typeof k === 'string' && k) headers[k] = String(v);
            }
            out.headers = headers;
        }
        if (src.auth && typeof src.auth === 'object') {
            const kind = String(src.auth.kind || 'none').toLowerCase();
            out.auth = {
                kind: ['none', 'bearer', 'oauth'].includes(kind) ? kind : 'none',
                ...(typeof src.auth.tokenRef === 'string' && src.auth.tokenRef ? {tokenRef: src.auth.tokenRef} : {}),
            };
        }
    }
    return out;
}

// normalizeBuiltinProvider：内置提供方归一。keyRef 只保留合法 dpapi: 引用；明文一律丢弃。
function normalizeBuiltinProvider(raw: any, fallbackId: string) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const id = String(p.id || fallbackId || '').trim();
    const keyRef = typeof p.keyRef === 'string' ? p.keyRef.trim() : '';
    const validRef = /^dpapi:[A-Za-z0-9._-]{1,64}$/.test(keyRef) ? keyRef : '';
    return {
        id,
        name: truncateRunes(String(p.name || '').trim(), 60) || (id ? 'DeepSeek ' + id : ''),
        enabled: p.enabled === true,
        baseUrl: truncateRunes(String(p.baseUrl || '').trim(), 512),
        keyRef: validRef,
        // 派生：是否已配置 Key（掩码视图；前端不接触明文）
        apiKeySet: validRef !== '',
    };
}

// normalizeCapabilityBinding：能力绑定归一。悬浮/悬空引用按 off 或回落默认处理。
// mode 三种：builtin / source / off。builtin 对五个能力都合法（DeepSeek 覆盖全部五能力）；
// search / fetch 另有 bing / fetcher 两种原生实现（与 Go validateBinding 同口径）。
function normalizeCapabilityBinding(raw: any, cap: any, sources: Record<string, any>, providers: Record<string, any>) {
    const entry = raw && typeof raw === 'object' ? raw : {};
    const mode = String(entry.mode || '').toLowerCase();
    const allowed = ['builtin', 'source', 'off'];
    if (!allowed.includes(mode)) {
        // 未知模式：搜索/抓取回落内置，其余关闭（与 Go Default 同口径，避免整份失效）。
        return cap.key === 'search' ? {mode: 'builtin', builtin: 'bing'}
            : cap.key === 'fetch' ? {mode: 'builtin', builtin: 'fetcher'}
            : {mode: 'off'};
    }
    if (mode === 'builtin') {
        let builtin = String(entry.builtin || '').trim().toLowerCase();
        // 能力默认内置实现：搜索 Bing、抓取自写；其余能力只有 DeepSeek。
        if (!builtin) builtin = cap.key === 'search' ? 'bing' : cap.key === 'fetch' ? 'fetcher' : 'deepseek';
        // 非 search/fetch 只接受 deepseek（Go validateBinding：builtin != deepseek 且非搜索/抓取 → 非法）。
        if (builtin !== 'deepseek' && cap.key !== 'search' && cap.key !== 'fetch') builtin = 'deepseek';
        const providerId = typeof entry.providerId === 'string' ? entry.providerId.trim() : '';
        const known = providerId && Object.prototype.hasOwnProperty.call(providers, providerId);
        return {mode: 'builtin', builtin, providerId: builtin === 'deepseek' && known ? providerId : ''};
    }
    if (mode === 'source') {
        const sourceId = typeof entry.sourceId === 'string' ? entry.sourceId.trim() : '';
        const tool = typeof entry.tool === 'string' ? entry.tool.trim() : '';
        const knownSrc = sourceId && Object.prototype.hasOwnProperty.call(sources, sourceId);
        // 悬空来源：清空引用（Go Normalize 同口径），后续按 sourceId 非空判绑定才不会误判。
        return {mode: 'source', sourceId: knownSrc ? sourceId : '', tool: knownSrc ? truncateRunes(tool, 128) : ''};
    }
    return {mode: 'off'};
}

// normalizeExternalToolsConfig：把 Go 的 v2 配置（可能包在 {config} 里）、旧缓存归一成稳定形状。
// 归一化 v2 配置（ToolsConfigGetV2 的 {config,...} 包裹或裸 v2 配置本体）。
// 读路径宽容：非法条目丢弃而非报错（写路径严格由 Go 侧负责）；产出派生只读视图
// providers[] / mcpBindings{}，执行侧与 UI 沿用数组/映射语义。
export function normalizeExternalToolsConfig(raw?: any) {
    const cfg = defaultExternalToolsConfig();
    const src = raw && typeof raw === 'object' ? raw : {};
    // ToolsConfigGetV2 返回 {config, migrated, keyStore}：优先取 config 本体。
    const body = src.config && typeof src.config === 'object' ? src.config : src;
    cfg.searchCount = clampInt(body.searchCount, 1, 50, 10);
    cfg.bridgeMailboxEnabled = body.bridgeMailboxEnabled === true;
    cfg.enabled = body.enabled !== false;

    // ---- sources（v2）----
    const rawSources = body.sources && typeof body.sources === 'object' && !Array.isArray(body.sources)
        ? body.sources : (Array.isArray(body.sources) ? {} : {});
    const sources: Record<string, any> = {};
    let sourceCount = 0;
    for (const [name, entry] of Object.entries(rawSources)) {
        const key = truncateRunes(String(name).trim(), 32);
        if (!key || sourceCount >= MAX_SOURCES) continue;
        sources[key] = normalizeSourceEntry(entry);
        sourceCount++;
    }

    // ---- builtinProviders（v2）----
    const rawProviders = body.builtinProviders && typeof body.builtinProviders === 'object' && !Array.isArray(body.builtinProviders)
        ? body.builtinProviders : {};
    const providers: Record<string, any> = {};
    let providerCount = 0;
    for (const [id, entry] of Object.entries(rawProviders)) {
        const norm = normalizeBuiltinProvider(entry, id);
        if (!norm.id || providerCount >= MAX_BUILTIN_PROVIDERS) continue;
        providers[norm.id] = norm;
        providerCount++;
    }

    // ---- capabilities（v2）----
    const rawCaps = body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        cfg.capabilities[cap.key] = normalizeCapabilityBinding(rawCaps[cap.key], cap, sources, providers);
    }

    cfg.sources = sources;
    cfg.builtinProviders = providers;

    // ---- 派生只读视图 ----
    // providers[]：数组化内置提供方（下拉 / 卡片 / 语音转写沿用数组语义）。排序稳定（按 id）。
    cfg.providers = Object.keys(providers).sort().map((id) => providers[id]);
    // mcpBindings{}：能力 → 公开工具名（仅 mode=source 且有 tool 时）。执行侧据此路由与来源行。
    const mcpBindings: Record<string, string> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const b = cfg.capabilities[cap.key];
        if (b.mode === 'source' && b.sourceId && b.tool) mcpBindings[cap.key] = publicToolName(b.sourceId, b.tool);
        else mcpBindings[cap.key] = '';
    }
    cfg.mcpBindings = mcpBindings;
    return cfg;
}

// buildExternalToolsPatch：由「旧配置 → 新配置」算出 v2 增量补丁（纯函数）。
// 产物对齐 Go toolconfig.Patch：sources（upsert）/ deletedSourceIds / capabilities（按能力覆盖）
// / builtinProviders（upsert）/ deletedProviderIds / searchCount / enabled / bridgeMailboxEnabled。
//
// 约定：
//   - sources 按名字 upsert，消失进 deletedSourceIds；更新已有来源带 tombstone:true（Go 据此
//     拒绝复活已被另一窗口删除的条目），纯新建不带。
//   - builtinProviders 同理，按 id upsert，消失进 deletedProviderIds；**不带明文 Key**——Key 走
//     ToolsConfigSetProviderKey 单独落盘，Patch 只搬运 name/enabled/baseUrl（keyRef 由 Go 保留）。
//   - capabilities 按能力键 diff；source 绑定带 {sourceId, tool}，builtin 带 {builtin, providerId}。
export function buildExternalToolsPatch(oldCfg?: any, newCfg?: any) {
    const oldSources: Record<string, any> = (oldCfg && oldCfg.sources) || {};
    const newSources: Record<string, any> = (newCfg && newCfg.sources) || {};
    const sources: Record<string, any> = {};
    for (const [name, src] of Object.entries(newSources)) {
        const prev = oldSources[name];
        if (!prev || !sourceEqual(prev, src)) {
            sources[name] = {...toWireSource(src), ...(prev ? {tombstone: true} : {})};
        }
    }
    const deletedSourceIds = Object.keys(oldSources).filter((name) => !Object.prototype.hasOwnProperty.call(newSources, name));

    const oldProviders: Record<string, any> = (oldCfg && oldCfg.builtinProviders) || {};
    const newProviders: Record<string, any> = (newCfg && newCfg.builtinProviders) || {};
    const builtinProviders: Record<string, any> = {};
    for (const [id, p] of Object.entries(newProviders)) {
        const prev = oldProviders[id];
        const changed = !prev
            || prev.name !== p.name
            || (prev.enabled === true) !== (p.enabled === true)
            || (prev.baseUrl || '') !== (p.baseUrl || '');
        if (!changed) continue;
        builtinProviders[id] = {
            id,
            name: p.name || '',
            enabled: p.enabled === true,
            baseUrl: p.baseUrl || '',
            ...(prev ? {tombstone: true} : {}),
        };
    }
    const deletedProviderIds = Object.keys(oldProviders).filter((id) => !Object.prototype.hasOwnProperty.call(newProviders, id));

    const capabilities: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const next = newCfg && newCfg.capabilities && newCfg.capabilities[cap.key];
        if (!next) continue;
        const prev = oldCfg && oldCfg.capabilities && oldCfg.capabilities[cap.key];
        if (!prev || !bindingEqual(prev, next)) {
            capabilities[cap.key] = toWireBinding(next);
        }
    }

    const patch: Record<string, any> = {};
    if (Object.keys(sources).length) patch.sources = sources;
    if (deletedSourceIds.length) patch.deletedSourceIds = deletedSourceIds;
    if (Object.keys(builtinProviders).length) patch.builtinProviders = builtinProviders;
    if (deletedProviderIds.length) patch.deletedProviderIds = deletedProviderIds;
    if (Object.keys(capabilities).length) patch.capabilities = capabilities;
    const nextCount = newCfg && newCfg.searchCount;
    if (typeof nextCount === 'number' && nextCount !== (oldCfg && oldCfg.searchCount)) {
        patch.searchCount = nextCount;
    }
    // MCP 客户端总开关：新配置有布尔值时按「缺省=启用」口径比较（与 Go EnabledState 一致）。
    if (typeof (newCfg && newCfg.enabled) === 'boolean') {
        const oldEnabled = oldCfg ? oldCfg.enabled !== false : true;
        if (newCfg.enabled !== oldEnabled) patch.enabled = newCfg.enabled;
    }
    if (typeof (newCfg && newCfg.bridgeMailboxEnabled) === 'boolean'
        && (newCfg.bridgeMailboxEnabled === true) !== (oldCfg && oldCfg.bridgeMailboxEnabled === true)) {
        patch.bridgeMailboxEnabled = newCfg.bridgeMailboxEnabled === true;
    }
    return patch;
}

function sourceEqual(a: any, b: any) {
    return JSON.stringify(toWireSource(a)) === JSON.stringify(toWireSource(b));
}

// toWireSource：把归一化来源裁剪成写盘形状（去掉派生/展示字段，与 Go Source 结构对齐）。
function toWireSource(src: any) {
    const transport = src.transport === TRANSPORT_HTTP ? TRANSPORT_HTTP : TRANSPORT_STDIO;
    const base: any = {
        transport,
        enabled: src.enabled !== false,
        enabledTools: Array.isArray(src.enabledTools) ? src.enabledTools.slice() : [],
    };
    if (transport === TRANSPORT_STDIO) {
        base.command = src.command || '';
        base.args = Array.isArray(src.args) ? src.args.slice() : [];
        if (src.cwd) base.cwd = src.cwd;
        if (src.env && Object.keys(src.env).length) base.env = {...src.env};
        if (src.startupTimeoutMs) base.startupTimeoutMs = src.startupTimeoutMs;
        if (src.callTimeoutMs) base.callTimeoutMs = src.callTimeoutMs;
        if (src.closeTimeoutMs) base.closeTimeoutMs = src.closeTimeoutMs;
    } else {
        base.url = src.url || '';
        if (src.headers && Object.keys(src.headers).length) base.headers = {...src.headers};
        if (src.auth && src.auth.kind && src.auth.kind !== 'none') base.auth = {...src.auth};
    }
    if (src.notes) base.notes = src.notes;
    return base;
}

function bindingEqual(a: any, b: any) {
    return JSON.stringify(toWireBinding(a)) === JSON.stringify(toWireBinding(b));
}

function toWireBinding(b: any) {
    if (!b || b.mode === 'off') return {mode: 'off'};
    if (b.mode === 'builtin') {
        const out: any = {mode: 'builtin', builtin: b.builtin || ''};
        if (b.builtin === 'deepseek' && b.providerId) out.providerId = b.providerId;
        return out;
    }
    if (b.mode === 'source') {
        return {mode: 'source', sourceId: b.sourceId || '', tool: b.tool || ''};
    }
    return {mode: 'off'};
}

// externalProviderById：按 id 取一家内置提供方（归一化配置内查）。
export function externalProviderById(cfg?: any, providerId?: any) {
    const id = String(providerId || '');
    if (!id) return null;
    if (cfg && cfg.builtinProviders && cfg.builtinProviders[id]) return cfg.builtinProviders[id];
    // 兜底：数组视图（旧调用方只拿 providers[] 时也能查到）
    if (cfg && Array.isArray(cfg.providers)) {
        return cfg.providers.find((p: any) => p && p.id === id) || null;
    }
    return null;
}

// externalBoundProvider：解析某能力绑定的内置提供方（非 DeepSeek 内置 / 未绑 / 已删返回 null）。
export function externalBoundProvider(cfg?: any, capability?: any) {
    const entry = cfg && cfg.capabilities && cfg.capabilities[capability];
    if (!entry || entry.mode !== 'builtin' || entry.builtin !== 'deepseek') return null;
    return externalProviderById(cfg, entry.providerId);
}

// externalProviderReady：某家内置提供方是否可直接发请求（已启用且配了 Key）。
export function externalProviderReady(provider?: any) {
    return !!(provider && provider.enabled === true && provider.apiKeySet === true);
}

// externalCapabilityProviderReady：某能力绑定的内置提供方是否就绪。
export function externalCapabilityProviderReady(cfg?: any, capability?: any) {
    return externalProviderReady(externalBoundProvider(cfg, capability));
}

// sourceHasLiveTool：来源是否有一件「当前快照里活着」的工具（mode=source 的可用性判据）。
// mcpToolNames 是公开名数组（执行侧传入）；我们把 {sourceId,tool} 拼成公开名再比对。
function sourceHasLiveTool(sourceId: string, tool: string, mcpToolNames: any) {
    if (!sourceId || !tool) return false;
    const pub = publicToolName(sourceId, tool);
    return Array.isArray(mcpToolNames) && mcpToolNames.includes(pub);
}

// effectiveExternalMode：配置声明 + 运行条件后的真实来源（工具可见性与执行路由共用）。
// 输出词汇保持 builtin | provider | mcp | off（执行侧沿用的三分支 + 关闭）。
//   - builtin：搜索/抓取的内置实现（bing / fetcher），全档可用；
//   - provider：内置 DeepSeek 工具 API，需绑定账号已启用且配了 Key；
//   - mcp：某个工具来源（source）的某工具，需该工具在当前 MCP 快照里；
//   - off：关闭 / 绑定失效。
export function effectiveExternalMode(cfg?: any, capability?: any, mcpToolNames?: any) {
    const b = cfg && cfg.capabilities && cfg.capabilities[capability];
    if (!b || b.mode === 'off') return 'off';
    if (b.mode === 'builtin') {
        if (b.builtin === 'deepseek') return externalCapabilityProviderReady(cfg, capability) ? 'provider' : 'off';
        // bing / fetcher：只有搜索与抓取有内置实现
        return capability === 'search' || capability === 'fetch' ? 'builtin' : 'off';
    }
    if (b.mode === 'source') {
        return sourceHasLiveTool(b.sourceId, b.tool, mcpToolNames) ? 'mcp' : 'off';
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

// formatMcpSourceLine：来源=工具来源（MCP）时统一的结果首行。
export function formatMcpSourceLine(binding?: any) {
    return '来源：工具来源（MCP）· ' + String(binding || '');
}

// capabilitySourceLabel：设置页矩阵里某能力当前绑定的可读来源名（下拉回显用；纯展示）。
export function capabilitySourceLabel(cfg?: any, capability?: any) {
    const b = cfg && cfg.capabilities && cfg.capabilities[capability];
    if (!b || b.mode === 'off') return '关闭';
    if (b.mode === 'builtin') {
        if (b.builtin === 'deepseek') {
            const p = externalProviderById(cfg, b.providerId);
            return '内置：DeepSeek' + (p && p.name ? '·' + p.name : '');
        }
        return b.builtin === 'bing' ? '内置：Bing 搜索' : '内置：自写抓取';
    }
    if (b.mode === 'source') return b.sourceId ? b.sourceId + ' · ' + b.tool : '（未绑定）';
    return '关闭';
}
