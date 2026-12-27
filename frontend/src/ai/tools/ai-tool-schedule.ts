// ai-tool-schedule.ts：一轮内多个工具调用的执行批次划分（纯函数 + 资源冲突判定）。
//
// 背景：四家参考 harness 都给只读工具留了并发路径——codex 的 `can_run_in_parallel`、
// deepseek-harness 的 `executionMode` 分类器（只有明确声明可并行才并行）、
// ZCode 工具条目上的 `metadata.concurrentSafe`、opencode 的并行 dispatch。
// 之前 CaDt 是一轮内 for + await 全串行：模型一轮读 5 个文件就是 5 次串行往返。
//
// 并发模型（修订：从「只读白名单」扩为「资源不冲突即可并发」）：
//   · free  —— 无资源冲突、自身可并发进批（后台 spawn_agent，host 内置 preset）；
//   · read  —— 只读调用。读-读永不冲突；与写同一路径（含父子路径）冲突；
//              web_search / web_fetch 没有文件资源，不与任何调用冲突；
//   · write —— 带路径的写调用（write_file / edit_file / delete_path）。路径集合与批内
//              任意 read/write 重叠（相等 / 互为父子 / 大小写不敏感）即冲突，另起一批；
//   · barrier —— 其余一切工具（命令、UI、浏览器、未知 MCP/插件工具、blocking spawn、
//              code_outline maintain 等），独占一批。
// 并发还按资源消耗分等级（PARALLEL_TIER_LIMITS）：轻量本地读上限最高、搜索重扫描最低、
// 网络/写/后台派单居中；单批同时受总硬顶 PARALLEL_MAX_BATCH 约束。
// 审批不是并发的禁忌：pendingRegistry 按插入序排队（currentPendingApprovalEntry 取首条），
// composer 接管区一次显示一条，裁定后自动显示下一条——并发触发的审批天然排队等待。
// 批次必须是连续的（保持调用顺序）：扫描时遇到冲突或 barrier 就切批，绝不跨过中间调用合并。
// 批次内的相对顺序不变（按调用出现顺序执行），所以 UI 与消息顺序不受影响。

import {collectDeleteTargets} from './ai-file-tools.ts';

// 工具调用形参（runToolCall 消费的字段子集）。
export type ToolCallLike = { name?: string; arguments?: unknown; };

// 路径解析器：把调用参数里的路径解析成绝对路径（宿主注入）；解析不了返回 null → 该调用按 barrier 串行。
export type ToolPathResolver = (rawPath: string) => string | null;

// 并发等级：按资源消耗/副作用分层，不同等级有各自的单批并发上限。
//   lite-read 轻量本地读（read_file / list_dir / code_outline read）—— 几乎不占资源，上限最高；
//   scan      工作区重扫描（search_text / glob）—— CPU/磁盘密集，上限最低；
//   web       网络只读（web_search / web_fetch）—— 网络等待主导，中等上限；
//   write     路径写（write_file / edit_file / delete_path）—— 受审批排队约束，中等上限；
//   spawn     后台派单（spawn_agent host preset）—— 注册即返回，中等上限。
export type ToolParallelTier = 'lite-read' | 'scan' | 'web' | 'write' | 'spawn';

export type ToolParallelLimits = Record<ToolParallelTier, number>;

export const TOOL_PARALLEL_TIERS: ToolParallelTier[] = ['lite-read', 'scan', 'web', 'write', 'spawn'];

export const PARALLEL_TIER_LIMITS: ToolParallelLimits = {
    'lite-read': 12,
    scan: 2,
    web: 6,
    write: 4,
    spawn: 4,
};

// 配置项键名（ai-config.json 顶层字段：扁平字段便于三方合并与导入导出逐项合并）。
export const TOOL_PARALLEL_LIMIT_CONFIG_KEYS = {
    'lite-read': 'toolParallelLiteRead',
    scan: 'toolParallelScan',
    web: 'toolParallelWeb',
    write: 'toolParallelWrite',
    spawn: 'toolParallelSpawn',
} as const satisfies Record<ToolParallelTier, string>;

export const TOOL_PARALLEL_LIMIT_MIN = 1;
export const TOOL_PARALLEL_LIMIT_MAX = 32;

/** 归一化单个等级的并发上限：非法 / 缺失回落默认值，越界钳到 [1, 32]。 */
export function clampToolParallelLimit(value: unknown, tier: ToolParallelTier): number {
    const def = PARALLEL_TIER_LIMITS[tier];
    const raw = value == null ? '' : String(value).trim();
    if (!raw) return def;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n)) return def;
    return Math.min(TOOL_PARALLEL_LIMIT_MAX, Math.max(TOOL_PARALLEL_LIMIT_MIN, n));
}

/** 从 AI 配置对象解析出完整的工具并行上限表（逐等级套默认值与钳位）。 */
export function resolveToolParallelLimits(config: any): ToolParallelLimits {
    const out = {} as ToolParallelLimits;
    for (const tier of TOOL_PARALLEL_TIERS) {
        const key = TOOL_PARALLEL_LIMIT_CONFIG_KEYS[tier];
        out[tier] = clampToolParallelLimit(config ? config[key] : undefined, tier);
    }
    return out;
}

// 调用的资源足迹（纯数据，供冲突判定与单测使用）。
export type ToolCallFootprint = {
    kind: 'free' | 'read' | 'write' | 'barrier';
    /** 并发等级（barrier 没有）。 */
    tier?: ToolParallelTier;
    /** 归一化后的绝对路径集合（read/write 用；free 与无路径只读为空）。 */
    paths: string[];
};

// 可并发的内置只读工具。memory_read / skill_list 之类虽然也只读，但不影响墙钟时间，
// 先不放开（免得扩大面）；code_outline 的 maintain 分支在 classifyToolCall 里单独拦（barrier）。
// read_image 与别家 harness 同口径声明可并发（codex view_image.supports_parallel_tool_calls、
// claude-code FileReadTool.isConcurrencySafe、dsh read_image.isConcurrencySafe）：一轮读多张图
// 不再逐张独占批次；图片消息仍在轮边界统一挂上，按入队（完成）顺序排列，每条自带路径标注。
export const PARALLEL_READ_TOOLS = [
    'read_file', 'list_dir', 'search_text', 'glob', 'code_outline', 'read_image',
    'web_search', 'web_fetch',
];

// 参数里带路径的只读工具（需要解析路径做与写调用的冲突判定）。
const PARALLEL_PATH_READ_TOOLS = ['read_file', 'list_dir', 'search_text', 'glob', 'code_outline'];

// 可并发但需按路径判冲突的写工具（路径不相交才同批）。
export const PARALLEL_WRITE_TOOLS = ['write_file', 'edit_file', 'delete_path'];

// 旧接口 groupToolCalls 的默认单批上限（兼容历史调用 / 测试）；生产路径 planToolBatches 不设总硬顶，
// 完全按各等级上限独立计数（等级上限可在 AI 配置里调整，见 TOOL_PARALLEL_LIMIT_CONFIG_KEYS）。
export const PARALLEL_MAX_BATCH = 12;

/** 工具名是否属于「可并发只读」名单（参数级条件——如 code_outline 的 maintain——由 classifyToolCall 判定）。 */
export function isParallelToolCall(name: unknown): boolean {
    return PARALLEL_READ_TOOLS.indexOf(String(name == null ? '' : name)) >= 0;
}

// 解析工具参数：坏 JSON / 非对象一律 null（调用方按 barrier 串行，交给执行体报参数错误）。
function parseToolArgs(call?: ToolCallLike | null): Record<string, unknown> | null {
    const raw = call ? call.arguments : undefined;
    if (raw == null || raw === '') return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
    if (typeof raw !== 'string') return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        return parsed as Record<string, unknown>;
    } catch (e) {
        return null;
    }
}

// 后台派单能否并发：mode=background 且 preset 是 host 内置（host.* 或未指定）。
// - blocking 派单有「等它跑完拿结论」的顺序语义，必须串行；
// - 插件 preset 首次派单会弹能力确认卡（agent-preset-grant），并发弹卡会互相遮挡，退回串行。
// 只认 host. 前缀而不 import 预设注册表：本模块是纯函数，注册表 import 了 AI_TOOL_DEFS，
// 反向依赖会成环；宿主内置 preset id 一律以 host. 开头（host.default / host.read-only / host.full-write）。
export function isParallelSpawnCall(call?: ToolCallLike | null): boolean {
    if (!call || call.name !== 'spawn_agent') return false;
    const args = parseToolArgs(call);
    if (!args) return false;
    if (String(args.mode || '').toLowerCase() !== 'background') return false;
    const preset = String(args.preset || '').trim();
    if (preset === 'host.editor' || preset === 'host.workspace-write') return false; // 每次单独审批
    return preset === '' || preset.startsWith('host.');
}

// 资源路径归一化：反斜杠转正斜杠、合并重复斜杠（保留 UNC 前导 //）、去尾斜杠、小写。
// 小写是保守口径（Windows 路径大小写不敏感；Linux 上多串行一次而已，不会误并发）。
export function normalizeResourcePath(raw: unknown): string {
    let p = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
    if (!p) return '';
    const unc = p.startsWith('//');
    p = p.replace(/\/{2,}/g, '/');
    if (unc) p = '/' + p;
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p.toLowerCase();
}

function pathWithin(child: string, parent: string): boolean {
    if (child === parent) return true;
    if (parent === '/') return child.startsWith('/');
    return child.startsWith(parent + '/');
}

/** 两条路径是否重叠：相等或互为父子目录（路径边界匹配，不会把 src/a 当成 src/ab 的子路径）。 */
export function pathsOverlap(a: unknown, b: unknown): boolean {
    const pa = normalizeResourcePath(a);
    const pb = normalizeResourcePath(b);
    if (!pa || !pb) return true;
    return pathWithin(pa, pb) || pathWithin(pb, pa);
}

function resolvePathKey(raw: string, resolvePath?: ToolPathResolver): string | null {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return null;
    if (typeof resolvePath !== 'function') {
        const norm = normalizeResourcePath(text);
        return norm || null;
    }
    let resolved: unknown;
    try {
        resolved = resolvePath(text);
    } catch (e) {
        return null;
    }
    const norm = normalizeResourcePath(resolved);
    return norm || null;
}

/**
 * classifyToolCall：把一个调用归为 free / read / write / barrier 并提取路径足迹。
 * 路径解析失败、参数坏 JSON、缺少必需路径、未知工具一律 barrier（宁可串行，不冒进）。
 */
export function classifyToolCall(call?: ToolCallLike | null, resolvePath?: ToolPathResolver): ToolCallFootprint {
    const barrier: ToolCallFootprint = {kind: 'barrier', paths: []};
    if (!call || !call.name) return barrier;
    const name = String(call.name);
    if (name === 'spawn_agent') {
        return isParallelSpawnCall(call) ? {kind: 'free', tier: 'spawn', paths: []} : barrier;
    }
    const args = parseToolArgs(call);
    if (!args) return barrier;

    if (name === 'web_search' || name === 'web_fetch') {
        // 纯网络只读：无文件资源、彼此不冲突；联网开关/域名 ask 触发的审批走 pendingRegistry 排队。
        return {kind: 'read', tier: 'web', paths: []};
    }
    if (name === 'read_image') {
        // 网图直链（http/https，与 read-bundle 的判定同源）与 web_fetch 同口径：无文件资源、归网络等级；
        // 本地图片按路径判冲突（与同路径写调用串行）、归轻量本地读。缺 path / 解析不出退回串行。
        const rawPath = String(args.path == null ? '' : args.path).trim();
        if (!rawPath) return barrier;
        if (/^https?:\/\//i.test(rawPath)) return {kind: 'read', tier: 'web', paths: []};
        const key = resolvePathKey(rawPath, resolvePath);
        if (!key) return barrier;
        return {kind: 'read', tier: 'lite-read', paths: [key]};
    }
    if (PARALLEL_PATH_READ_TOOLS.indexOf(name) >= 0) {
        // code_outline 的 maintain 是写分支（同 edit_file 链路），保持串行。
        if (name === 'code_outline' && args.action === 'maintain') return barrier;
        const rawPath = String(args.path == null ? '' : args.path).trim();
        // read_file / code_outline 必填 path；list_dir / search_text / glob 缺省 = 工作区根（'.'）。
        const target = (name === 'read_file' || name === 'code_outline') ? rawPath : (rawPath || '.');
        if (!target) return barrier;
        const key = resolvePathKey(target, resolvePath);
        if (!key) return barrier;
        const tier: ToolParallelTier = (name === 'search_text' || name === 'glob') ? 'scan' : 'lite-read';
        return {kind: 'read', tier, paths: [key]};
    }
    if (PARALLEL_WRITE_TOOLS.indexOf(name) >= 0) {
        let rawPaths: string[] = [];
        if (name === 'delete_path') {
            const collected = collectDeleteTargets(args) as {ok?: boolean; rawList?: unknown[]};
            if (!collected.ok || !Array.isArray(collected.rawList) || !collected.rawList.length) return barrier;
            rawPaths = collected.rawList.map((item) => String(item));
        } else {
            const single = String(args.path == null ? '' : args.path).trim();
            if (!single) return barrier;
            rawPaths = [single];
        }
        const keys: string[] = [];
        for (const rawPath of rawPaths) {
            const key = resolvePathKey(rawPath, resolvePath);
            if (!key) return barrier;
            keys.push(key);
        }
        return {kind: 'write', tier: 'write', paths: keys};
    }
    return barrier;
}

/** 两个调用的资源足迹是否冲突（不能进同一并发批）。 */
export function footprintsConflict(a: ToolCallFootprint | null | undefined, b: ToolCallFootprint | null | undefined): boolean {
    if (!a || !b) return true;
    if (a.kind === 'barrier' || b.kind === 'barrier') return true;
    if (a.kind === 'free' || b.kind === 'free') return false;
    if (a.kind === 'read' && b.kind === 'read') return false;
    const aPaths = Array.isArray(a.paths) ? a.paths : [];
    const bPaths = Array.isArray(b.paths) ? b.paths : [];
    // 写调用没有可解析路径时按冲突处理（classifyToolCall 已把这类调用归为 barrier，这里是防御）。
    if ((a.kind === 'write' && !aPaths.length) || (b.kind === 'write' && !bPaths.length)) return true;
    for (const pa of aPaths) {
        for (const pb of bPaths) {
            if (pathsOverlap(pa, pb)) return true;
        }
    }
    return false;
}

/**
 * planToolBatches：把一轮的调用序列切成执行批次（保持原顺序，批次连续）。
 * 不能并发的调用（barrier）各自独占一批；可并发调用顺序扫描，只有同时满足
 * ① 与批次内已有调用资源不冲突、② 该调用所属并发等级未到单批上限时才并入，否则切新批。
 * 各等级计数独立，没有全局总上限——上限来自 AI 配置（resolveToolParallelLimits）或调用方
 * 传入的 tierLimits（缺项回落 PARALLEL_TIER_LIMITS 默认值）。
 */
export function planToolBatches<T extends ToolCallLike>(
    calls?: ReadonlyArray<T> | null,
    resolvePath?: ToolPathResolver,
    tierLimits: Partial<Record<ToolParallelTier, number>> = {},
    boundBrowser = false,
): T[][] {
    const list = Array.isArray(calls) ? calls.filter((call): call is T => !!call) : [];
    const limitOf = (tier: ToolParallelTier) => {
        const raw = (tierLimits as Record<string, unknown>)[tier];
        if (raw == null || raw === '') return PARALLEL_TIER_LIMITS[tier];
        const override = Number(raw);
        if (Number.isFinite(override) && override > 0) {
            return Math.min(TOOL_PARALLEL_LIMIT_MAX, Math.max(TOOL_PARALLEL_LIMIT_MIN, Math.floor(override)));
        }
        return PARALLEL_TIER_LIMITS[tier];
    };
    const out: T[][] = [];
    let batch: T[] = [];
    let batchFootprints: ToolCallFootprint[] = [];
    let tierCounts: Partial<Record<ToolParallelTier, number>> = {};
    const flush = () => {
        if (!batch.length) return;
        out.push(batch);
        batch = [];
        batchFootprints = [];
        tierCounts = {};
    };
    // Only adjacent, independent web reads may overlap. Keep same-tab
    // operations and the one hidden reader lane strictly ordered. Never
    // overlap an implicit tab creation, local file approval or a mutation.
    const laneOf = (call?:T) => {
        if(!call || !boundBrowser) return '';
        const args=parseToolArgs(call);
        if(!args) return '';
        if(call.name==='browser_snapshot') return 'tab';
        if(!/^https?:\/\//i.test(String(args.url||''))) return '';
        return call.name==='hidden_browser_read'?'hidden':call.name==='web_fetch'?'fetch':'';
    };
    for (let index=0;index<list.length;index++) {
        const call=list[index], next=list[index+1];
        const lane=laneOf(call), other=laneOf(next);
        if(lane && other && lane!==other && limitOf('web')>=2) {
            flush();
            out.push([call,next]);
            index++;
            continue;
        }
        const footprint = classifyToolCall(call, resolvePath);
        if (footprint.kind === 'barrier') {
            flush();
            out.push([call]);
            continue;
        }
        const tier: ToolParallelTier = footprint.tier || 'lite-read';
        if (batch.length) {
            const conflicts = batchFootprints.some((other) => footprintsConflict(other, footprint));
            const tierFull = (tierCounts[tier] || 0) >= limitOf(tier);
            if (conflicts || tierFull) flush();
        }
        batch.push(call);
        batchFootprints.push(footprint);
        tierCounts[tier] = (tierCounts[tier] || 0) + 1;
    }
    flush();
    return out;
}

// groupToolCalls：按 eligible 谓词切批（旧接口，兼容既有调用与测试；生产路径用 planToolBatches）。
// 相邻且都 eligible 的调用合成一批（不超过 maxBatch），其余每个调用自成一批。
export function groupToolCalls<T extends ToolCallLike = ToolCallLike>(
    calls?: ReadonlyArray<T> | null,
    eligible?: (call: T) => boolean,
    maxBatch: number = PARALLEL_MAX_BATCH,
): T[][] {
    const list = Array.isArray(calls) ? calls.filter((call): call is T => !!call) : [];
    const allow = typeof eligible === 'function' ? eligible : (call: T) => isParallelToolCall(call && call.name);
    const cap = Math.max(1, Number(maxBatch) || PARALLEL_MAX_BATCH);

    const out: T[][] = [];
    for (let i = 0; i < list.length; i++) {
        const call = list[i];
        if (!allow(call)) {
            out.push([call]);
            continue;
        }
        const run = [call];
        while (run.length < cap && i + 1 < list.length && allow(list[i + 1])) run.push(list[++i]);
        out.push(run);
    }
    return out;
}
