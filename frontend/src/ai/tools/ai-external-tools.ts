// ai-external-tools.ts：外部工具来源（v3：tools.json）的归一化、增量补丁与可用性判定（纯函数）。
//
// v3 模型（与 Go internal/toolconfig 一一对应）——单一来源表 + 8 个能力槽的有序后端列表：
//   Source        工具来源（MCP 端点：transport=stdio|http）
//   CapabilitySlot 能力槽：{autoFallback, backends[]}
//   Backend       后端二选一：{source, tool}（MCP 工具）或 {builtin}（主程序自带实现）
//
// 判定只看槽：search/fetch/ocr/asr/translate 全档（含计划模式）；tts/image/video 写档 + 非计划。
// effectiveExternalMode 只输出 on | off（on = 至少一个可用后端）；具体走哪个后端由执行侧
// 按列表顺序解析。单选与回退是同一结构的两种模式：autoFallback=false（默认，不切换）/
// true 且列表 ≥2（失败沿列表往后切）。单后端时开关无意义，UI 置灰。
import {aiClampInt, AI_WRITE_SCOPES} from '../core/ai-constants.ts';
import {formatBytes} from '../../core/humanize.ts';

// 能力清单：label 是界面标题（标准名词），desc 是标题下的一句功能说明（不写权限/时机，
// 那类信息由未启用 tile 的锁形标记 tooltip 承担，见 settings-pane-external-tools）。
// label 仅被「外部工具」页面渲染消费（工具描述由 tools-factory 另行生成），改名不涉配置迁移。
export const EXTERNAL_CAPABILITIES = [
    {key: 'search', label: '网页搜索', desc: '搜索公网网页并返回结构化结果'},
    {key: 'fetch', label: '网页抓取', desc: '抓取单个网页的正文内容'},
    {key: 'ocr', label: 'OCR', desc: '识别图片与文档中的文字'},
    {key: 'asr', label: '语音识别', desc: '把录音转成文字'},
    {key: 'translate', label: '文本翻译', desc: '按语言互译，保留结构'},
    {key: 'tts', label: '语音合成', desc: '把文字读成语音'},
    {key: 'image', label: '图像生成', desc: '按描述生成与编辑图片'},
    {key: 'video', label: '视频生成', desc: '文本或首帧生成短视频'},
];

// 写档 + 非计划的能力：tts 落工作区产物，image/video 产生外部写效应。
export const EXTERNAL_WRITE_CAPABILITIES = ['tts', 'image', 'video'];

// 各槽允许的内置实现（P0 只有 bing / fetcher；webmt-* 在 P4 加入 translate）。
export const EXTERNAL_BUILTIN_IMPLS: Record<string, string[]> = {
    search: ['bing'],
    fetch: ['fetcher'],
    translate: ['webmt-google', 'webmt-bing'],
};

export const OCR_TEXT_BUDGET = 40000;

// 能力级超时的默认值（毫秒）：只在槽显式配置缺失（0）时生效。
// 这是 UI 展示与执行侧共用的**唯一真源**——Go 侧 toolconfig 只管 0/5000–600000 的
// 合法性夹取，不存默认值；前端不传（0）时引擎回落自己的兜底（内置 25 秒 / 服务商 10 分钟）。
// 与 Go 的 MinSlotTimeoutMs（5000）/ MaxSlotTimeoutMs（600000）保持一致。
export const EXTERNAL_TIMEOUT_MIN_MS = 5000;
export const EXTERNAL_TIMEOUT_MAX_MS = 600000;
export const EXTERNAL_CAPABILITY_DEFAULT_TIMEOUT_MS: Record<string, number> = {
    search: 30000,
    fetch: 30000,
    translate: 30000,
    ocr: 120000,
    tts: 120000,
    asr: 300000,
    image: 300000,
    video: 300000,
};

// 预设目录（平台清单）的远端地址：与 model-catalog 同构的单文件仓库。
// 内置一份随 exe 走；同步只是覆盖。设置页「同步」按钮与 app_control 的
// sync_preset_catalog 动作共用这一个默认值，避免两处漂移。
export const PRESET_CATALOG_URL_DEFAULT = 'https://gitee.com/cadt-datalens-data/preset-catalog/raw/main/catalog.json';export const TTS_MAX_CHARS = 5000;   // 单次朗读上限：text_to_speech 的执行体与工具描述都以此为准
// 来源条数上限（与 Go internal/toolconfig MaxSources 同口径）：前端提前拦下，
// 免得用户加到第 33 个保存后被 Go 静默截断却以为已保存。
export const MAX_SOURCES = 32;
// 单个能力槽的后端条数上限（与 Go MaxBackends 同口径）。
export const MAX_BACKENDS = 16;

// 传输类型（与 Go 的 TransportStdio / TransportHTTP 一致）。
export const TRANSPORT_STDIO = 'stdio';
export const TRANSPORT_HTTP = 'http';

function defaultBackendsFor(key: string) {
    if (key === 'search') return [{name: 'bing', builtin: 'bing'}];
    if (key === 'fetch') return [{name: 'fetcher', builtin: 'fetcher'}];
    return [];
}

export function defaultExternalToolsConfig() {
    const capabilities: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        capabilities[cap.key] = {autoFallback: false, backends: defaultBackendsFor(cap.key)};
    }
    return {
        version: 3,
        enabled: true,
        sources: {} as Record<string, any>,
        capabilities,
        searchCount: 10,
        bridgeMailboxEnabled: false,
    };
}

// 按 rune（码点）截断，与 Go 侧 trimRunes 同口径：按 UTF-16 单元 slice 会把代理对
// 从中间切开，名称在 Go 侧按 rune 截断后与前端不一致时后端下拉显示乱码。
function truncateRunes(value: string, max: number) {
    const runes = [...value];
    return runes.length > max ? runes.slice(0, max).join('') : value;
}

// publicToolName：把 (来源, 原始工具名) 拼成执行侧认识的公开名。与 Go mcpPublicToolName
// 的「干净路径」一致（不含非法字符 + 不超 64 时无 hash）。超长/含非法字符时 Go 会加 hash，
// 前端无法复刻——这类边缘名会在可用性判定里被当作「未在快照中」按不可用处理（安全侧）。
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
        out.startupTimeoutMs = aiClampInt(src.startupTimeoutMs, 0, 600000, 0);
        out.callTimeoutMs = aiClampInt(src.callTimeoutMs, 0, 600000, 0);
        out.closeTimeoutMs = aiClampInt(src.closeTimeoutMs, 0, 600000, 0);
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
                // OAuth 的非机密刷新输入：不参与展示，但必须原样带回去，否则保存来源会丢 client_id。
                ...(typeof src.auth.clientId === 'string' && src.auth.clientId ? {clientId: src.auth.clientId} : {}),
                ...(typeof src.auth.clientMetadataUrl === 'string' && src.auth.clientMetadataUrl ? {clientMetadataUrl: src.auth.clientMetadataUrl} : {}),
                ...(Number(src.auth.expiresAt) > 0 ? {expiresAt: Number(src.auth.expiresAt)} : {}),
            };
        }
    }
    return out;
}

function normalizeRename(raw: any) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
        if (Object.keys(out).length >= 16) break;
        const from = truncateRunes(String(k || '').trim(), 64);
        const to = truncateRunes(String(v == null ? '' : v).trim(), 128);
        if (from && to) out[from] = to;
    }
    return Object.keys(out).length ? out : undefined;
}

function normalizeExtra(raw: any) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
        if (Object.keys(out).length >= 16) break;
        const key = truncateRunes(String(k || '').trim(), 64);
        if (!key) continue;
        try {
            if (JSON.stringify(v).length > 4096) continue;
        } catch (e) {
            continue;
        }
        out[key] = v;
    }
    return Object.keys(out).length ? out : undefined;
}

// normalizeBackend：后端二选一 + 槽内合法内置实现 + 来源与勾选工具存在。
function normalizeBackend(raw: any, capKey: string, sources: Record<string, any>) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const name = truncateRunes(String(item.name || '').trim(), 32);
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return null;
    const builtin = String(item.builtin || '').trim().toLowerCase();
    const sourceId = String(item.source || '').trim();
    const tool = truncateRunes(String(item.tool || '').trim(), 128);
    const rename = normalizeRename(item.rename);
    const extra = normalizeExtra(item.extra);
    if (builtin && (sourceId || tool)) return null;
    if (builtin) {
        if (!(EXTERNAL_BUILTIN_IMPLS[capKey] || []).includes(builtin)) return null;
        // systemProxy 只对内置搜索有意义（「服务高级 · bing」的「走系统代理」开关，缺省关）。
        return {name, builtin, ...(rename ? {rename} : {}), ...(extra ? {extra} : {}),
            ...(builtin === 'bing' && item.systemProxy === true ? {systemProxy: true} : {})};
    }
    if (!sourceId || !tool) return null;
    if (!/^[A-Za-z0-9_.:@/-]{1,128}$/.test(tool)) return null;
    const src = sources[sourceId];
    if (!src) return null;
    // 后端只能指向该来源已勾选的工具（空勾选 = 一个都不给，沿用 v1 安全默认）。
    if (!Array.isArray(src.enabledTools) || !src.enabledTools.includes(tool)) return null;
    return {name, source: sourceId, tool, ...(rename ? {rename} : {}), ...(extra ? {extra} : {})};
}

// normalizeSlotTimeout：槽超时归一（与 Go clampSlotTimeout 同口径）。
// 0 / 非法 = 用默认；非 0 但低于下限的上抬到 5 秒、超上限的压到 600 秒。
function normalizeSlotTimeout(value: any) {
    const n = aiClampInt(value, 0, EXTERNAL_TIMEOUT_MAX_MS, 0);
    if (n <= 0) return 0;
    return Math.max(EXTERNAL_TIMEOUT_MIN_MS, n);
}

function normalizeSlot(raw: any, capKey: string, sources: Record<string, any>) {
    const entry = raw && typeof raw === 'object' ? raw : {};
    const backends: any[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(entry.backends) ? entry.backends : [];
    for (const item of list) {
        if (backends.length >= MAX_BACKENDS) break;
        const backend = normalizeBackend(item, capKey, sources);
        if (!backend || seen.has(backend.name)) continue;
        seen.add(backend.name);
        backends.push(backend);
    }
    return {
        autoFallback: entry.autoFallback === true,
        timeoutMs: normalizeSlotTimeout(entry.timeoutMs),
        backends,
    };
}

// externalSlotTimeoutMs：某能力的实际超时（毫秒）。槽显式值优先，否则取能力默认。
// 执行侧每次调用都用它算预算；UI 用它显示「未配置时的默认值」。
export function externalSlotTimeoutMs(cfg?: any, capability?: any) {
    const slot = cfg && cfg.capabilities && cfg.capabilities[capability];
    const explicit = normalizeSlotTimeout(slot && slot.timeoutMs);
    if (explicit > 0) return explicit;
    return EXTERNAL_CAPABILITY_DEFAULT_TIMEOUT_MS[String(capability)] || 30000;
}

// normalizeExternalToolsConfig：把 Go 的 v3 配置（可能包在 {config} 里）归一成稳定形状。
// 读路径宽容：非法后端丢弃而非报错（写路径严格由 Go 侧负责）。
export function normalizeExternalToolsConfig(raw?: any) {
    const cfg = defaultExternalToolsConfig();
    const src = raw && typeof raw === 'object' ? raw : {};
    // ToolsConfigGetV2 返回 {config, migrated, keyStore}：优先取 config 本体。
    const body = src.config && typeof src.config === 'object' ? src.config : src;
    cfg.searchCount = aiClampInt(body.searchCount, 1, 50, 10);
    cfg.bridgeMailboxEnabled = body.bridgeMailboxEnabled === true;
    cfg.enabled = body.enabled !== false;

    // ---- sources ----
    const rawSources = body.sources && typeof body.sources === 'object' && !Array.isArray(body.sources)
        ? body.sources : {};
    const sources: Record<string, any> = {};
    let sourceCount = 0;
    for (const [name, entry] of Object.entries(rawSources)) {
        const key = truncateRunes(String(name).trim(), 32);
        if (!key || sourceCount >= MAX_SOURCES) continue;
        sources[key] = normalizeSourceEntry(entry);
        sourceCount++;
    }

    // ---- capabilities（能力槽 = 有序后端列表 + autoFallback）----
    const rawCaps = body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        cfg.capabilities[cap.key] = normalizeSlot(rawCaps[cap.key], cap.key, sources);
    }

    cfg.sources = sources;
    return cfg;
}

// buildExternalToolsPatch：由「旧配置 → 新配置」算出 v3 增量补丁（纯函数）。
// 产物对齐 Go toolconfig.Patch：sources（upsert）/ deletedSourceIds / capabilities（整槽覆盖）
// / searchCount / enabled / bridgeMailboxEnabled。
//
// 约定：
//   - sources 按名字 upsert，消失进 deletedSourceIds；更新已有来源带 tombstone:true（Go 据此
//     拒绝复活已被另一窗口删除的条目），纯新建不带。
//   - capabilities 按能力键 diff，整槽覆盖 {autoFallback, backends}。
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

    const capabilities: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        const next = newCfg && newCfg.capabilities && newCfg.capabilities[cap.key];
        // 旧设置页（P1 前过渡）仍按 {mode, builtin} 编辑能力：那不是 v3 槽形状，
        // 一律不写能力补丁——否则会把槽静默清成空列表（关闭）。
        if (!next || !Array.isArray(next.backends)) continue;
        const prev = oldCfg && oldCfg.capabilities && oldCfg.capabilities[cap.key];
        if (!prev || !slotEqual(prev, next)) {
            capabilities[cap.key] = toWireSlot(next);
        }
    }

    const patch: Record<string, any> = {};
    if (Object.keys(sources).length) patch.sources = sources;
    if (deletedSourceIds.length) patch.deletedSourceIds = deletedSourceIds;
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

function slotEqual(a: any, b: any) {
    return JSON.stringify(toWireSlot(a)) === JSON.stringify(toWireSlot(b));
}

function toWireSlot(slot: any) {
    const backends = Array.isArray(slot && slot.backends) ? slot.backends : [];
    const out: any = {
        autoFallback: !!(slot && slot.autoFallback),
        backends: backends.map(toWireBackend),
    };
    // 0 省略（Go 侧 omitempty 同口径）：旧配置不会因为多一个 0 字段被判成「改过了」。
    const timeoutMs = normalizeSlotTimeout(slot && slot.timeoutMs);
    if (timeoutMs > 0) out.timeoutMs = timeoutMs;
    return out;
}

function toWireBackend(backend: any) {
    const out: any = {name: String(backend && backend.name || '')};
    if (backend && backend.builtin) {
        out.builtin = backend.builtin;
        if (backend.builtin === 'bing' && backend.systemProxy === true) out.systemProxy = true;
    } else if (backend) {
        out.source = backend.source || '';
        out.tool = backend.tool || '';
    }
    if (backend && backend.rename && Object.keys(backend.rename).length) out.rename = {...backend.rename};
    if (backend && backend.extra && Object.keys(backend.extra).length) out.extra = {...backend.extra};
    return out;
}

// externalSlotBackends：某能力槽的全部后端（按配置顺序，未做可用性过滤）。
export function externalSlotBackends(cfg?: any, capability?: any) {
    const slot = cfg && cfg.capabilities && cfg.capabilities[capability];
    return slot && Array.isArray(slot.backends) ? slot.backends : [];
}

// externalBackendPublicName：MCP 后端的公开工具名；内置后端返回空串。
export function externalBackendPublicName(backend?: any) {
    if (!backend || backend.builtin || !backend.source || !backend.tool) return '';
    return publicToolName(String(backend.source), String(backend.tool));
}

// backendAvailable：内置实现恒可用；MCP 后端要求来源启用且工具在当前 tools/list 快照里。
// publicNameOf 用于反查带 hash 的公开名（快照是唯一可靠来源）；缺省按干净路径拼名。
function backendAvailable(backend: any, mcpToolNames: any, publicNameOf?: (source: string, tool: string) => string) {
    if (!backend) return false;
    if (backend.builtin) return true;
    const pub = publicNameOf
        ? publicNameOf(String(backend.source || ''), String(backend.tool || ''))
        : externalBackendPublicName(backend);
    return !!pub && Array.isArray(mcpToolNames) && mcpToolNames.includes(pub);
}

// externalAvailableBackends：某能力槽里当前可用（可下发 / 可执行）的后端，保持配置顺序。
// 不可用后端只跳过，不算失败（§3.1 的「可用」口径）。
export function externalAvailableBackends(cfg?: any, capability?: any, mcpToolNames?: any,
    publicNameOf?: (source: string, tool: string) => string) {
    return externalSlotBackends(cfg, capability)
        .filter((backend: any) => backendAvailable(backend, mcpToolNames, publicNameOf));
}

// effectiveExternalMode：配置声明 + 运行条件后的真实状态（工具可见性与执行路由共用）。
// v3 只输出 on | off：on = 至少一个可用后端。具体后端由执行侧按列表顺序解析。
export function effectiveExternalMode(cfg?: any, capability?: any, mcpToolNames?: any,
    publicNameOf?: (source: string, tool: string) => string) {
    return externalAvailableBackends(cfg, capability, mcpToolNames, publicNameOf).length ? 'on' : 'off';
}

export function externalToolsAvailability(cfg?: any, mcpToolNames?: any) {
    const out: Record<string, any> = {};
    for (const cap of EXTERNAL_CAPABILITIES) {
        out[cap.key] = effectiveExternalMode(cfg, cap.key, mcpToolNames);
    }
    return out;
}

// externalErrorSwitchable：失败是否允许沿 autoFallback 切下一个后端（§6.5）。
// 4xx 参数错误（429 除外）、用户取消 / 审批拒绝不切；连接失败 / 超时 / 5xx / 产物失败可切。
export function externalErrorSwitchable(message?: any) {
    const text = String(message || '');
    if (/用户未允许|已停止生成|用户取消/.test(text)) return false;
    const match = /HTTP\s*(\d{3})/i.exec(text);
    if (match) {
        const code = Number(match[1]);
        if (code >= 400 && code < 500 && code !== 408 && code !== 429) return false;
    }
    return true;
}

// externalCapabilityUsable：某槽在某权限档 / 计划模式下能否向模型下发。
// 档位只看槽：tts/image/video 写档 + 非计划；其余全档（含只读档与计划模式）。
export function externalCapabilityUsable(capability?: any, mode?: any, scope?: any, planMode?: any) {
    if (!mode || mode === 'off') return false;
    if (EXTERNAL_WRITE_CAPABILITIES.includes(capability)) {
        return AI_WRITE_SCOPES.includes(scope) && !planMode;
    }
    return true;
}

// defaultSearchCount：设置里的条数受工具单次上限 10 约束。
export function defaultSearchCount(cfg?: any) {
    const raw = cfg && cfg.searchCount != null ? cfg.searchCount : undefined;
    return aiClampInt(raw, 1, 10, 10);
}

export function formatExternalMoney(amount?: any) {
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return '约 ¥0';
    const text = value >= 0.01 ? value.toFixed(3) : value.toFixed(4);
    return '约 ¥' + text.replace(/0+$/, '').replace(/\.$/, '');
}

// priceNote：费用只在结果带 price（桥配置声明 price 后由执行侧透传）时显示。
// units 是本次用量（页数 / 字符数 / 小时数）；没有声明就不出现任何费用文案。
function priceNote(result: any, units: any) {
    const price = result && result.price;
    const amount = Number(price && price.amount);
    const count = Number(units);
    if (!Number.isFinite(amount) || amount <= 0) return '';
    if (!Number.isFinite(count) || count <= 0) return '';
    return '，' + formatExternalMoney(amount * count);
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
    const lines = ['OCR（' + pageCount + ' 页' + priceNote(result, pageCount) + '）'];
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
        '语音合成（' + chars + ' 字符，voice=' + voice + priceNote(result, chars) + '）',
        '已保存：' + shownPath + '（' + formatBytes(result && result.bytes) + '）',
    ].join('\n');
}

export function formatAsrOutput(result?: any) {
    const durationMs = Math.max(0, Number(result && result.durationMs) || 0);
    const text = String((result && result.text) || '').trim();
    return [
        '语音识别（' + formatAudioClock(durationMs) + priceNote(result, durationMs / 3600000) + '）',
        '',
        text || '（没有识别到文字）',
    ].join('\n');
}

// formatMcpSourceLine：来源=工具来源（MCP）时统一的结果首行（中性，不带厂商名）。
export function formatMcpSourceLine(binding?: any) {
    return '来源：' + String(binding || '');
}

// capabilitySourceLabel：设置页矩阵里某能力当前的可读来源名（后端名按顺序串联；纯展示）。
export function capabilitySourceLabel(cfg?: any, capability?: any) {
    const backends = externalSlotBackends(cfg, capability);
    if (!backends.length) return '关闭';
    const label = backends
        .map((b: any) => b.builtin ? b.builtin : (b.source + ' · ' + b.tool))
        .join(' → ');
    const slot = cfg && cfg.capabilities && cfg.capabilities[capability];
    return label + (slot && slot.autoFallback ? '（自动回退）' : '');
}
