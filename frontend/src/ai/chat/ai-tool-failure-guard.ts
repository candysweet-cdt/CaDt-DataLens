// ai-tool-failure-guard.ts：工具失败熔断 + 通用循环检测（纯逻辑，无 DOM）。
//
// 三代能力叠在同一个 guard 里（方案见 docs/finished-plans/ai-tool-loop-hash-guard.md）：
// ① 失败熔断——按「会话 + 工具 + 目标 scope + 错误签名」计数，阈值 toolFailureMax（默认 5，0 关闭）；
//    结果型失败（run_command 非零退出且 stderr 有报错、补丁不落盘、拒绝类 tool:error）与抛错同样记账；
// 两条纠偏通道（补，A + B，起因：read_file 连续传反 startLine/endLine，第 6 次
//    改对也被同一个路径桶拦住——硬拦发生在执行前，改对的调用执行不到、成功不了、桶就永远清不掉）：
//    A. 换参探测——达阈值后若参数指纹与最近一次失败不同，放行一次（只在真正改过的调用上）；
//    B. 参数校验类错误（endLine < startLine、缺必填参数、参数非合法 JSON 等「改参数就能过」的
//       错误）不计入失败桶，单独累计，连续犯到阈值才升级为一次普通失败；
// ② 结果重复——同参数桶内结果签名不变达 3 次后，第 4 次「探测放行」（照常执行、只投提示），
//    仍相同则第 5 次硬拦。探测是必需的：被拦的调用不执行就永远学不到「文件被别的会话改了」；
// ③ 参数兜底——非观察类工具同参数累计 8 次硬拦（结果含进度条等噪声、结果层失效时的最后一道）。
//    ②③ 对「等待类 + 外部工具（mcp__ / plugin__）+ 浏览器动作类」豁免（见 isRepeatGuardExempt）：
//    等待类重复是设计语义；外部工具语义由第三方决定、结果签名只反映返回文本；浏览器动作的效果
//    落在页面 DOM（SPA 的 title/url 恒定），页面指纹看不出来，重复点击是正常业务操作，误判率远
//    高于收益。**① 不受影响**。
//
// 双桶不合并是刻意的：失败桶按 scope 分（粗粒度，同路径换 oldString 仍累加，靠测试钉住；
// 只有「参数真的变了」才给一次换参探测，之后同 scope 一律硬拦），
// 循环桶按参数指纹分（细粒度，参数全同才算重复）。合并的是接口、生命周期与开关。
//
// 失败表达统一：拒绝类失败以 `【tool:error】code=DENY …` 前缀返回（与补丁的 `【patch:error】` 同构），
// 否则「权限拒绝」会被当成成功清零——模型换 query 反复撞同一堵墙时两套防线都看不见。
//
// 循环桶和失败桶都按 sessionId 隔离；拦截提示只投主会话信箱（子代理有自己的收件箱）。

// 注入配置与工具参数的动态对象，逐字段在消费处收窄。
import {snapshotFailureCode} from '../tools/isolation-failure.ts';
import {inspectReadWindow} from '../tools/ai-file-tools.ts';
import {ARGUMENT_ERROR_CODES} from '../tools/ai-tool-contract.ts';
import type {ToolArgumentIssue} from '../tools/ai-tool-contract.ts';

type Dict = Record<string, any>;
interface GuardState {
    deterministic?: boolean;
    sig: string;
    count: number;
    text?: string;
    /** 最近一次失败时的参数指纹（换参探测的判据；环境桶不写）。 */
    fp?: string;
    /** 已用过一次换参探测额度（再用额度要等错误类型变化或成功清零）。 */
    swapped?: boolean;
}
interface LoopBucket {
    noRetryCode?: string;
    paramCount: number;    // 同参数累计次数（观察类会被结果变化重置）
    resultSig: string;     // 最近一次结果签名
    resultCount: number;   // 连续同结果次数
    probed: boolean;       // 已探测放行过（下一次同结果即硬拦）
    failed: boolean;       // 最近一次结果是否失败（决定文案走失败指引）
}
interface GuardOptions {maxAttempts?: unknown | (() => unknown)}
export interface GuardCallResult {
    kind: 'failure' | 'repeat-result' | 'repeat-params';
    count: number;
    lastSig?: string;
    failed?: boolean;
    probe?: boolean;
    blockedCount: number;
}

export const TOOL_FAILURE_GUARD_DEFAULTS = Object.freeze({
    maxAttempts: 5,          // 默认失败阈值（设置缺省时）
    minAttempts: 3,          // 有效最小值（设置项允许 0 = 关闭，非零时至少 3）
    maxAttemptsCap: 20,
    maxRepeatResultCalls: 3, // 同参数同结果达到此数 → 下一次探测放行、再下一次硬拦
    maxRepeatParamCalls: 8,  // 非观察类工具的同参数兜底（观察类靠结果层，不靠它）
});

// 循环检测豁免：轮询/等待类工具的重复调用是设计语义（等后台作业、等子代理），
// 参数相同但每次结果都可能不同，拦了会把正常等待打断。只豁免循环桶，失败桶照常记账。
// 补 browser_wait：它是「等元素 / 文本 / URL 出现」，条件未满足时返回恒定，
// 与 wait_agent 完全同类（早先只进观察类，② 同结果照样会拦）。
export const IDENTICAL_CALL_EXEMPT = Object.freeze(new Set([
    'check_command', 'wait_agent', 'check_gen', 'timer_list', 'agent_tree', 'browser_wait',
]));

// 外部工具（MCP / 插件）：语义由第三方决定，结果签名只反映返回文本——没有页面指纹
// （browser_* 专属）也没有媒体指纹（静态名单只认桌面截图那几个名）。对「效果落在外部状态」
// 的工具，同参数同结果几乎必然出现，② 的「原地打转」判据会稳定误判。
// 实测：mcp__windows__Wait（固定时长等待）连返相同结果 → 第 5 次被硬拦，
// 桌面自动化流程被拦断。裁定是「只豁免重复检测、保留失败熔断」：① 按 scope + 错误签名
// 计数，误伤面窄，对没有自带失败冷却的非桌面 MCP server 仍有价值。
export const EXTERNAL_TOOL_PREFIXES = Object.freeze(['mcp__', 'plugin__']);

// 浏览器动作类（改页面状态、返回文本恒定）：② 的「原地打转」判据对它们会稳定误判。
// 页面指纹只有 {title, url}，hash 路由 SPA / 弹窗 / 表单提交前后都不变；同一按钮在不同轮业务里
// 被点多次（连续录多条表单点「确定提交」、弹窗反复点「确定」）是正常流程，却会攒成同参数同结果
// 3 次 → 探测 → 第 5 次硬拦。实测：同页表单三次提交，
// 中间夹着 type / evaluate / wait，URL 始终 #/pages/form/index?id=110，触发「重复调用探测」。
// 与 MCP / 插件同口径：只豁免 ②③，失败熔断 ① 照常按目标分桶（selector / text）计数。
// 只列动作，不列观察口：browser_snapshot（文本签名字变就变）与 browser_screenshot（图指纹）
// 仍保留重复检测；browser_wait 已在等待类名单。
export const BROWSER_ACTION_TOOLS = Object.freeze(new Set([
    'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload',
    'browser_click', 'browser_type', 'browser_press_key', 'browser_scroll',
    'browser_hover', 'browser_select', 'browser_evaluate', 'browser_resize', 'browser_close',
]));

/**
 * 循环桶（②③）豁免判定：等待类静态名单、外部工具前缀（MCP / 插件）、浏览器动作类，
 * 以及 terminal 的只读动作（读终端尾巴是观察口；send / signal 是动作，不豁免）。
 * **失败熔断 ① 不受此判定影响**——两个调用点都在 ① 判定与记账之后。
 */
export function isRepeatGuardExempt(name: unknown, args?: unknown): boolean {
    const tool = String(name == null ? '' : name);
    if (IDENTICAL_CALL_EXEMPT.has(tool)) return true;
    if (EXTERNAL_TOOL_PREFIXES.some((prefix) => tool.startsWith(prefix))) return true;
    if (BROWSER_ACTION_TOOLS.has(tool)) return true;
    if (tool === 'terminal') {
        const action = args && typeof args === 'object' ? (args as Dict).action : '';
        if (String(action == null ? '' : action) === 'read') return true;
    }
    return false;
}

// 观察类：结果在变就是每次都有新信息（git status、文件被外部改动），因此结果变化时
// paramCount 一并重置——拿「同参数 8 次」硬拦它们是纯误杀。宁可漏检，不要误杀。
// run_command 同理（结果驱动）：轮询进度文件 / 构建日志与「改代码 → 重跑 npm test」的迭代
// 都是同一条命令反复调、每次输出在变（2026-12-22 实测：`wc -l; grep -c` 轮询进度超过 8 次
// 会被 ③参数兜底以「没有任何新信息」误拦）。同参数同结果仍由 ② 拦，真报错（stderr 同类报错）
// 仍由 ① 拦；它不在 ②③ 豁免名单里，只是结果变化时重置参数计数、不参与 ③。
// browser_screenshot / app_control（screenshot 动作）与 read_image 同形态：真实结果是
// 附加到对话的图片，返回文本恒为同一句固定文案，结果变化只能靠附加媒体指纹感知
// （见 toolAttachedMediaSignature）；列进观察类是让「图在变」时参数计数一并重置。
// 审计补齐：browser_snapshot / hidden_browser_read / terminal / browser_wait 是
// 页面/终端的观察口（页面加载中反复快照、等终端输出都是标准用法），session_list /
// schedule_list / orchestration_status / cognition_status / memory_list / skill_list /
// preference_list / reminder_list / env_list 是纯读取清单类——结果随状态变化、文本签名
// 能感知，但不在观察类时参数计数不重置，同参数连调 8 次会被③参数兜底误拦。
export const OBSERVE_TOOLS = Object.freeze(new Set([
    'read_file', 'list_dir', 'glob', 'search_text', 'code_outline',
    'read_image', 'read_video', 'web_fetch', 'web_search',
    'browser_screenshot', 'app_control',
    'browser_snapshot', 'hidden_browser_read', 'terminal', 'browser_wait', 'run_command',
    'session_list', 'schedule_list', 'orchestration_status', 'cognition_status',
    'memory_list', 'skill_list', 'preference_list', 'reminder_list', 'env_list',
]));

// 桌面 MCP 的两个截图工具与 browser_screenshot 同形态（真实结果是附加图片、文本带路径），
// 但公开名是 mcp__windows__Screenshot / Snapshot（MCP 动态下发，静态名单装不下），
// 故在 isObserveTool 里按名认这两个——只认这两个，不放宽其它 MCP 工具。
// 判定与 ai-desktop-screenshot.ts 的 DESKTOP_SCREENSHOT_TOOLS / isDesktopToolName 同口径，
// 这里不 import 工具层（守卫是纯逻辑叶子，依赖方向反了）。
const DESKTOP_SCREENSHOT_TOOL_NAMES = Object.freeze(new Set([
    'mcp__windows__Screenshot', 'mcp__windows__Snapshot',
    'mcp__windows__Observe', 'mcp__windows__AppRead',
]));

/** 是否观察类工具：静态名单命中，或桌面 MCP 截图工具（动态名）命中，
 * 或浏览器族（browser_* 前缀，与页面状态采集层 snapshotPageState 同口径）。
 * 浏览器动作类（click/type/press_key/navigate…）真实效果在页面上、返回文本恒定：
 * 它们已按 BROWSER_ACTION_TOOLS 豁免 ②③（页面指纹只有 title/url，SPA 下会误判），
 * 观察类判定保留给未豁免的观察口（browser_snapshot 等）。 */
export function isObserveTool(name: unknown): boolean {
    const tool = String(name == null ? '' : name);
    return OBSERVE_TOOLS.has(tool) || DESKTOP_SCREENSHOT_TOOL_NAMES.has(tool)
        || tool.startsWith('browser_');
}

// 环境型失败码：换参数、换路径都没用（权限墙 / 没工作区 / 后端不支持），
// 所以这类失败桶的 key 忽略 scope，让「换 query 撞同一堵墙」能累加。
// DESKTOP_ 四条来自 Go 桌面执行器的回执（state=blocked / lease）：冷却、用户接管、急停、拿不到输入租约
// 都与目标无关，换一个控件再试一样会撞上。
export const ENV_ERROR_CODES = Object.freeze(new Set([
    'DENY', 'NO_WORKSPACE', 'NO_BACKEND', 'NO_SESSION',
    'DESKTOP_COOLDOWN', 'DESKTOP_INPUT_CHANGED', 'DESKTOP_STOPPED', 'DESKTOP_LEASE',
]));

// Go 桌面执行器的公开工具名前缀（与 ai-desktop-control.ts 的 isDesktopToolName 同口径；
// 守卫是纯逻辑叶子，不 import 工具层）。桌面工具的失败按回执类别表达：code=DESKTOP_<类别>。
const DESKTOP_TOOL_PREFIX = 'mcp__windows__';

// 写类工具：成功后该会话的循环桶整体作废（世界变了，之前的结果不再可信）。
// 这是优化而非兜底——兜底是结果层的「探测放行」，它覆盖得了「别人改」。
export const WRITE_TOOLS = Object.freeze(new Set([
    'write_file', 'edit_file', 'propose_patch', 'delete_path',
]));

// 参数里按路径语义归一的键（相对/绝对、正反斜杠、./ 与重复斜杠、尾斜杠）。
const PATH_KEYS = Object.freeze(new Set([
    'path', 'paths', 'filePath', 'file', 'cwd', 'root', 'outputPath', 'target',
]));

// 各工具「执行体真正使用的默认值」——只登记能对着实现/描述核实的，不凭工具描述猜。
// 目的：让 {path} 与 {path, offset:0, limit:65536} 落到同一个参数桶（「重复读同一范围」漏检的根）。
// 未登记的带参工具必须在 TOOL_PARAM_REGISTERED 里显式出现（= 确认过无需归一）。
export const TOOL_PARAM_DEFAULTS: Record<string, Record<string, unknown> | null> = Object.freeze({
    read_file: {offset: 0, limit: 65536},
    list_dir: {depth: 1},
    code_outline: {action: 'read', offset: 0, limit: 200, sectionsOnly: false},
    // work_tools 的 action 缺省按 enter 执行（plan-bundle：aiTextOf(input.action).trim() || 'enter'）
    work_tools: {action: 'enter'},
    search_text: {
        offset: 0, limit: 50, regex: false, context: 0, caseSensitive: false, wholeWord: false,
        outputMode: 'content', includeIgnored: false,
    },
});

// 已登记「参数归一」判定的工具全集（有默认值的在上面，其余为确认无需归一）。
// 守卫测试按 AI_TOOL_DEFS 双向核对：新增带参工具漏登记 = 静默漏检，编译期完全看不见。
export const TOOL_PARAM_REGISTERED = Object.freeze(new Set([
    'list_dir', 'read_file', 'code_outline', 'read_image', 'read_video', 'search_text', 'glob',
    'memory_read', 'memory_write', 'query_app_action', 'preference_write', 'preference_remove',
    'skill_use', 'session_history', 'session_search', 'session_read', 'notify_send',
    'reminder_add', 'reminder_update', 'reminder_remove', 'start_timer', 'stop_timer',
    'write_worklog', 'plan_mode', 'submit_plan', 'submit_goal_completion', 'consult_advisor', 'ask_user', 'ask_user_async', 'app_control', 'propose_patch',
    'worktree_manage', 'write_file', 'edit_file', 'delete_path', 'todo_write', 'run_command',
    'background_command', 'check_command', 'stop_command', 'schedule_create', 'schedule_delete',
    'schedule_toggle', 'spawn_agent', 'agent_send', 'agent_stop', 'session_list', 'session_send',
    'agent_compact', 'wait_agent', 'web_search', 'web_fetch', 'generate_image', 'generate_video',
    'check_gen', 'browser_navigate', 'browser_snapshot', 'browser_batch', 'browser_click', 'browser_type', 'browser_press_key',
    'browser_wait', 'browser_scroll', 'browser_hover', 'browser_select', 'browser_evaluate',
    'browser_resize', 'hidden_browser_read', 'env_create', 'ocr', 'translate_text', 'text_to_speech',
    'transcribe_audio', 'terminal', 'windows_control_mode', 'work_tools', 'cognition_read', 'cognition_edit',
    'cognition_status', 'orchestration_plan', 'orchestration_report', 'orchestration_status',
    'orchestration_control',
]));

// FNV-1a 32 位（手写，体积预算 0）：签名与桶键都用它。
export function fnv1a(text: unknown): string {
    const s = String(text == null ? '' : text);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

/**
 * 拒绝类失败的统一文本（与补丁的 `【patch:error】` 同构）。
 * 只加前缀、不改 message 原文——这些文本同时进工具卡片与审批提示，内容不能变形。
 * retryable=no 阻止相同参数再次执行；改变参数后仍按原环境阈值判定。
 */
export function toolErrorText(code: string, message: unknown, retryable?: boolean): string {
    return '【tool:error】code=' + String(code || 'UNKNOWN') + ' retryable=' + (retryable ? 'yes' : 'no')
        + '\n' + String(message == null ? '' : message);
}

// 路径值归一：反斜杠→正斜杠、折叠重复斜杠、去 ./ 段与尾斜杠、盘符大写。
// 不做 .. 解析（需要 root 才能正确解析，交给执行体）。
function normalizePathValue(value: string): string {
    const raw = value.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    const drive = /^([a-zA-Z]):\//.exec(raw);
    const absolute = !drive && raw.startsWith('/');
    const rest = drive ? raw.slice(3) : (absolute ? raw.slice(1) : raw);
    const joined = rest.split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
    if (drive) return drive[1].toUpperCase() + ':/' + joined;
    if (absolute) return '/' + joined;
    return joined;
}

// 递归排序键后序列化（键序无关，防模型换键序绕过参数桶）。
function stableJson(value: unknown): string {
    try {
        return JSON.stringify(sortDeep(value)) || '';
    } catch {
        return String(value == null ? '' : value);
    }
}

function sortDeep(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => sortDeep(item));
    if (value && typeof value === 'object') {
        const out: Dict = {};
        for (const key of Object.keys(value as Dict).sort()) {
            const item = (value as Dict)[key];
            if (item === undefined) continue;
            out[key] = sortDeep(item);
        }
        return out;
    }
    return value;
}

const READ_WINDOW_KEYS = new Set(['offset', 'limit', 'startLine', 'endLine']);

// read_file 的指纹只认实际读取窗口；先解析，不把无效参数误合并成同一调用。
function canonicalReadFileArgs(input: Dict): Dict {
    const checked = inspectReadWindow(input);
    if (!checked.ok) return input;
    const out: Dict = {};
    for (const key of Object.keys(input)) {
        if (!READ_WINDOW_KEYS.has(key)) out[key] = input[key];
    }
    if (checked.window.mode === 'lines') {
        out.startLine = checked.window.startLine;
        out.endLine = checked.window.endLine;
    } else {
        out.offset = checked.window.offset;
        out.limit = checked.window.limit;
    }
    return out;
}

/**
 * 参数语义归一（治「同一范围两种写法」）。
 * 排序键 → read_file 先解析实际窗口；其他工具补执行体默认值 → 路径归一 → 补丁全文哈希化。
 * 未登记工具走原样，不猜语义。
 */
export function canonicalizeToolArgs(name: unknown, args: unknown): string {
    const tool = String(name == null ? '' : name);
    const src = args && typeof args === 'object' && !Array.isArray(args) ? {...(args as Dict)} : args;
    if (!src || typeof src !== 'object' || Array.isArray(src)) return stableJson(src);
    let copy: Dict = src as Dict;
    for (const key of Object.keys(copy)) {
        if (copy[key] === undefined) delete copy[key];
    }
    // 显式继承只归一化指纹，不重写工具实参或审批载荷。
    if (tool === 'spawn_agent' && copy.reasoning === '') delete copy.reasoning;
    if (tool === 'spawn_agent' && copy.isolation === 'none') delete copy.isolation;
    if ((tool === 'spawn_agent' || tool === 'worktree_manage') && copy.provider === 'auto') delete copy.provider;
    if ((tool === 'run_command' || tool === 'background_command') && copy.shell === 'auto') delete copy.shell;
    if (tool === 'session_list' && copy.state === 'all') delete copy.state;
    if (tool === 'ask_user' && copy.timeoutAction === 'default') delete copy.timeoutAction;
    if (tool === 'ask_user' && copy.timeoutSec === -1) delete copy.timeoutSec;
    if (tool === 'read_file') {
        copy = canonicalReadFileArgs(copy);
    } else {
        const defaults = TOOL_PARAM_DEFAULTS[tool];
        if (defaults) {
            for (const key of Object.keys(defaults)) {
                if (copy[key] === undefined || copy[key] === null) copy[key] = defaults[key];
            }
        }
    }
    for (const key of Object.keys(copy)) {
        if (!PATH_KEYS.has(key)) continue;
        const item = copy[key];
        if (typeof item === 'string') copy[key] = normalizePathValue(item);
        else if (Array.isArray(item)) copy[key] = item.map((x) => (typeof x === 'string' ? normalizePathValue(x) : x));
    }
    if (typeof copy.patch === 'string' && copy.patch) copy.patch = 'h:' + fnv1a(copy.patch);
    return stableJson(copy);
}

// 同一次调用的参数指纹：工具名 + 语义归一后的参数。
// 注意：指纹不截断（截断会把 edit_file 两段不同 oldString 判成同参数），桶键按需再哈希。
export function toolCallFingerprint(name: unknown, args: unknown): string {
    return String(name == null ? '' : name) + '|' + canonicalizeToolArgs(name, args);
}

// 桶键：超长指纹走全串哈希（`edit_file` 的 oldString 经常 > 2000 字符）。
export function paramKeyOf(fingerprint: unknown): string {
    const fp = String(fingerprint == null ? '' : fingerprint);
    return fp.length > 2000 ? 'h:' + fnv1a(fp) : fp;
}

// 结果签名里做正则归一化的前缀长度：只影响归一化的成本，不影响签名的完整性
// （超出部分原样参与哈希，见 normalizeToolResult）。
const SIGNATURE_NORMALIZE_HEAD = 64 * 1024;

// 结果转签名输入：签名函数在 executeTool 热路径上，抛一次就等于工具执行失败，所以绝不能抛。
export function toSignatureText(result: unknown): string {
    if (result == null) return '';
    if (typeof result === 'string') return result;
    try {
        return JSON.stringify(result) || '';
    } catch {
        return '<unserializable>';
    }
}

/**
 * 结果归一化：只抹每次都会变的易变片段，保留一切可能是内容的字符。
 *
 * **不截断签名**（审查 P0）：早先只取前 4000 字符，读大文件（本仓 `ai-panel.ts`
 * 近 8 千行）时「改动发生在 4000 字之后」会被判成同结果 → 探测学不到变化 → 第 5 次误拦。
 * 改法是「头部归一化 + 尾部原样参与哈希」：正则只跑前 64 KB（成本有界），尾部原样参与，
 * 任何位置的变化都能改到签名。代价是尾部若含易变内容会被判成「结果变了」（多一次探测），
 * 这是本模块一贯的取向——宁可漏检，不要误拦。
 *
 * 三条正则都按同一取向收窄过（二次收紧）：抹掉的若是数据，就会把两次
 * **不同**的结果判成相同 → 探测学不到变化 → 第 5 次误拦。所以：
 * - 耗时只认 `· 用时：N ms` 这一段（`run_command` 结果头由 command-bundle 自己拼）；
 *   正文里的 `用时：` 是数据，不能再抹。
 * - `0x…` 只抹地址形态：`@ 0x…` 前缀，以及 12 位以上的裸串（64 位指针宽度）。
 *   8–11 位是 ARGB 颜色（`0xAARRGGBB`）、CRC32、8 位短 hash，属于内容。
 * - 空白只归一 CRLF / CR、行尾空格与行内连续空白，**保留换行与行首缩进**——「只改了缩进」
 *   的文件必须能被判成结果变了，否则重复 read_file 会被误拦。
 * - 不抹时间戳：只有时间在变就说明内容真的变了（日志、数据文件），抹掉会误拦。
 * - 不抹长十六进制串：git commit hash 是 git show / git diff 两种结果的唯一区分项。
 */
export function normalizeToolResult(result: unknown): string {
    const all = toSignatureText(result);
    if (!all) return '';
    const head = all.length > SIGNATURE_NORMALIZE_HEAD ? all.slice(0, SIGNATURE_NORMALIZE_HEAD) : all;
    const headNorm = head
        .replace(/·[ \t]*用时[:：][ \t]*\d+(?:\.\d+)?[ \t]*(?:ms|毫秒|s|秒)?/g, '· 用时：#')
        .replace(/@[ \t]*0x[0-9a-fA-F]+/g, '@ 0x#')
        .replace(/\b0x[0-9a-fA-F]{12,}\b/g, '0x#');
    const tail = all.length > SIGNATURE_NORMALIZE_HEAD ? all.slice(SIGNATURE_NORMALIZE_HEAD) : '';
    return squeezeNoiseWhitespace(headNorm + (tail ? '\n' + tail : ''));
}

// 只抹纯噪声的空白：CRLF / CR、行尾空格、行内连续空白。
// 换行结构与行首缩进是内容（缩进改动、空行增减都该被签名看见），一律保留。
// 不使用 lookbehind：(\S) 已经把行首位置排除（行首前一字符是换行，不是非空白）。
function squeezeNoiseWhitespace(text: string): string {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/(\S)[ \t]+/g, '$1 ')
        .trim();
}

/**
 * 附加媒体指纹：截图类工具（browser_screenshot / app_control screenshot / read_image /
 * read_video / generate_image review）的真实结果是挂到会话上的图片/视频消息，工具
 * 返回文本只是一句固定文案（如「截图已捕获并作为图片附加到对话…」）——每次调用返回
 * 文本完全相同、图片却各不相同，只看文本签名必然把连续截图误判成同结果重复调用。
 * 这里对本次调用新附加的每张图/视频取内容指纹（mime + data 全串哈希；已落盘引用
 * 无 data 时退化为 file/logFile），拼成签名片段供 toolCallSignature 混入：
 * 图不同 → 签名不同 → 结果计数重置放行；图真的完全相同（静态页面反复截）→ 签名
 * 相同 → 照常走探测拦截，不给截图开无条件豁免口子。入参可以是消息数组、单条消息，
 * 或直接的图片/视频对象数组；取不到任何媒体时返回空串（不改变原签名口径）。
 * 纯函数：只读字段、绝不抛错（签名在执行热路径上）。
 */
export function toolAttachedMediaSignature(attached: unknown): string {
    const parts: string[] = [];
    const pushOne = (item: unknown): void => {
        if (!item || typeof item !== 'object') return;
        const o = item as Dict;
        const mime = String(o.mime || '');
        const data = typeof o.data === 'string' ? o.data : '';
        if (data) {
            parts.push(mime + ':' + fnv1a(data));
            return;
        }
        const ref = String(o.file || o.logFile || '');
        if (ref) parts.push(mime + ':ref:' + ref);
    };
    const pushMessage = (msg: unknown): void => {
        if (!msg || typeof msg !== 'object') return;
        const m = msg as Dict;
        if (Array.isArray(m.images)) for (const img of m.images) pushOne(img);
        if (Array.isArray(m.videos)) for (const vid of m.videos) pushOne(vid);
    };
    if (Array.isArray(attached)) {
        for (const item of attached) {
            // 数组元素既可能是消息（带 images/videos），也可能是图片对象本身
            const before = parts.length;
            pushMessage(item);
            if (parts.length === before) pushOne(item);
        }
    } else if (attached && typeof attached === 'object') {
        pushMessage(attached);
        if (!parts.length) pushOne(attached);
    }
    return parts.length ? 'media:' + parts.join(',') : '';
}

/**
 * 页面状态指纹：对执行后页面状态（BrowserState 的 title+url）取指纹拼进签名，让页面导航
 * （title/url 变化）能改到浏览器族工具的签名。注意它只覆盖 title+url：hash 路由 SPA /
 * 弹窗 / 表单提交前后都不变，所以动作类工具（click/type/press_key…）现已按
 * BROWSER_ACTION_TOOLS 整体豁免 ②③，指纹只服务未豁免的观察口
 * （browser_snapshot）。入参是状态对象（{title, url}）或已拼好的字符串；取不到返回空串
 * （不改变原签名口径）。纯函数：只读字段、绝不抛错。
 */
export function toolPageStateSignature(state: unknown): string {
    if (state == null) return '';
    if (typeof state === 'string') return state ? 'page:' + fnv1a(state) : '';
    if (typeof state !== 'object') return '';
    const o = state as Dict;
    const raw = String(o.title || '') + '\n' + String(o.url || '');
    return raw.trim() ? 'page:' + fnv1a(raw) : '';
}

/**
 * 调用签名：hash(工具名 + 语义归一参数 + 失败码 + 归一化结果 [+ 附加媒体指纹] [+ 页面状态指纹])。
 * 不含调用 id（每次唯一，含了 hash 永不相等，检测直接失效）。
 * 第五参 attachedMedia 是本次调用新附加的图片/视频（消息数组或图片数组），
 * 第六参 pageState 是浏览器动作执行后的页面状态（{title, url} 或字符串）；
 * 两者缺省时签名与旧口径逐字一致。
 */
export function toolCallSignature(name: unknown, args: unknown, failureCode: unknown, result: unknown, attachedMedia?: unknown, pageState?: unknown): string {
    const mediaSig = attachedMedia == null ? '' : toolAttachedMediaSignature(attachedMedia);
    const pageSig = pageState == null ? '' : toolPageStateSignature(pageState);
    return fnv1a(
        String(name == null ? '' : name) + '\n' + canonicalizeToolArgs(name, args) + '\n'
        + String(failureCode == null ? '' : failureCode) + '\n' + normalizeToolResult(result)
        + (mediaSig ? '\n' + mediaSig : '')
        + (pageSig ? '\n' + pageSig : ''),
    );
}

// 结果型失败判定：返回失败签名（非空字符串），null 表示这次结果算成功。
// 覆盖四类：统一的 tool:error 前缀、补丁的 patch:error、补丁不落盘 / 回滚失败、run_command 非零退出且 stderr 有报错。
// 历史消息也按宿主返回的拦截标记渲染，不能只看旧的 done 状态。
export function blockedToolLabel(result: unknown): string {
    if (typeof result !== 'string') return '';
    if (result.startsWith('【工具熔断】')) return '已熔断';
    if (result.startsWith('【重复调用拦截】')) return '已拦截';
    return '';
}

export function toolResultFailure(name: unknown, result: unknown): string | null {
    if (typeof result !== 'string') return null;
    if (blockedToolLabel(result)) return 'tool blocked';
    const head = result.slice(0, 400);
    if (name === 'worktree_manage' && result.startsWith('【worktree:error】')) {
        return 'code ' + (/^【worktree:error】([A-Z_]+)/.exec(head)?.[1] || 'WORKTREE_ERROR');
    }
    if (result.startsWith('【tool:error】') || result.startsWith('【patch:error】')) {
        const code = /code=([A-Za-z0-9_]+)/.exec(head);
        return 'code ' + (code ? code[1] : 'UNKNOWN');
    }
    if (result.startsWith('【patch:result】')) {
        if (head.includes('PATCH_ROLLBACK_FAILED')) return 'patch rollback-failed';
        const applied = /applied=(\d+)/.exec(head);
        if (applied && Number(applied[1]) === 0) {
            const unselected = /unselected=(\d+)/.exec(head);
            // 用户取消勾选不是模型的问题：不计失败。但若同时有「失败：xxx」逐文件条目，
            // 说明确实有文件写不进去（那一条必须计入，否则部分应用真失败会被漏检）。
            if (unselected && Number(unselected[1]) > 0 && !/(^|\n)失败：/.test(result.slice(0, 2000))) return null;
            return 'patch no-apply';
        }
        return null;
    }
    if (result.startsWith('【patch:preview】')) return null; // dry_run 零副作用预检
    if (name !== 'run_command') return null;
    const exit = /退出码：(-?\d+)/.exec(head);
    if (!exit) return null;
    const code = Number(exit[1]);
    if (!Number.isFinite(code) || code === 0) return null;
    // stderr 段形如 `stderr：\n<内容>`（command-bundle.ts 拼装），跳过标签后的换行取第一个非空行。
    const stderrAt = result.indexOf('stderr：');
    const firstLine = stderrAt >= 0
        ? (result.slice(stderrAt + 7, stderrAt + 207).split('\n').find((line) => line.trim()) || '').trim()
        : '';
    // 没有 stderr 就没有可归类的错误：复合命令取最后一段的退出码，`grep -c` 零匹配、`test` / `diff`
    // 这类把退出码当数据的命令会返回非零却不报错，硬记成失败时签名只能退化成 `exit #`（数字被
    // normalizeToolError 抹掉）——连续轮询同一命令会被误熔断（实测 `wc -l …; grep -c '"kind":"fail"' …`
    // 零匹配 exit 1 连 5 次）。无 stderr 的非零退出不计失败，重复交给循环桶 ②③ 兜底。
    if (!firstLine) return null;
    return 'exit ' + code + ' ' + normalizeToolError(firstLine);
}

// 从失败签名里取环境型错误码（`code DENY` → DENY）；非环境码返回空串。
export function envFailureCode(failureSig: unknown): string {
    const sig = String(failureSig == null ? '' : failureSig);
    if (!sig.startsWith('code ')) return '';
    const code = sig.slice(5).trim();
    return ENV_ERROR_CODES.has(code) ? code : '';
}

// 配置值 → 有效阈值。0 / 缺省 / 非法 → 0（关闭熔断）；非零按 [3, 20] 钳制。
// 与 resolveSubAgentRounds 同款口径：null / '' 不当成 0 参与 clamp。
export function resolveToolFailureMax(value: unknown): number {
    if (value === null || value === undefined || value === '') return TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    const n = Number(value);
    if (!Number.isFinite(n)) return TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    const r = Math.round(n);
    if (r === 0) return 0; // 显式 0 = 关闭熔断
    if (r < 0) return TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    return Math.min(TOOL_FAILURE_GUARD_DEFAULTS.maxAttemptsCap,
        Math.max(TOOL_FAILURE_GUARD_DEFAULTS.minAttempts, r));
}

// 目标标识取常见路径参数；无路径的工具（run_command 等）退化为命令前缀，
// 避免不同命令的失败混进同一个计数桶。补丁没有 path/command，按补丁内容 hash 分桶
// （否则所有补丁共用一个桶）。
// selector/text/id 是浏览器与终端工具的目标键（browser_click 的 selector、
// browser_wait 的等待条件、terminal 的会话 id）：不进 scope 时不同目标的失败会
// 并进同一个桶，5 次不同元素的点击失败就误熔断（审计）。
export function toolFailureScope(name: unknown, args: unknown): string {
    const a = args && typeof args === 'object' ? args as Dict : {} as Dict;
    if (String(name) === 'worktree_manage' && String(a.action).trim() === 'create') {
        return 'worktree_manage|create|' + (a.provider === 'snapshot' ? 'snapshot' : 'auto');
    }
    if (String(name) === 'spawn_agent' && String(a.isolation).trim() === 'worktree') {
        return 'spawn_agent|worktree|' + (a.provider === 'snapshot' ? 'snapshot' : 'auto');
    }
    if (String(name) === 'propose_patch') {
        const patch = toSignatureText(a.patch);
        return patch ? 'propose_patch|h:' + fnv1a(patch) : 'propose_patch';
    }
    // 桌面工具的目标是控件 / 窗口 / 引用：不按 query 分桶会把「找五个不同按钮各失败一次」并成一次熔断。
    // 不取 text：那是输入内容（可能敏感），不该出现在熔断提示与 toast 里。
    const raw = String(name).startsWith(DESKTOP_TOOL_PREFIX)
        ? a.query || a.ref || a.url || a.target || a.window_name || a.label || a.action || ''
        : a.path || a.filePath || a.file || a.url || a.target || a.command
            || a.selector || a.text || a.id || '';
    const target = String(raw == null ? '' : raw).replace(/\\/g, '/').trim();
    if (!target) return String(name);
    // 展示前缀 + 超长时才追加全串 hash：深路径只在前 80 字符不同时不能并进同一个失败桶
    // （否则「改 5 个深层文件各错 1 次」会被合并成 5 次同类失败而误熔断）。
    return String(name) + '|' + target.slice(0, 80) + (target.length > 80 ? '#h:' + fnv1a(target) : '');
}

// 错误签名：抹掉数字、路径、文件名、引号内容与多余空白，只留错误类型骨架。
// 目的：模型微调 oldString / 行号后错误文本里的数字会变，但错误类型不变 → 仍算同类失败；
// 而错误类型不同的失败（「未找到」vs「多处命中」）互不累加，避免误伤。
export function normalizeToolError(error: unknown): string {
    let s = String(error == null ? '' : (error as Error | null)?.message || error);
    s = s.replace(/^工具执行失败[:：]\s*/, '');
    s = s.replace(/[A-Za-z]:[\\/][^\s，。；,;）)]+/g, '<path>'); // Windows 绝对路径（正/反斜杠）
    s = s.replace(/(?:^|[\s(（])[\w./\\-]+\.[\w]{1,5}\b/g, '<file>'); // 文件名（含相对路径，兼容反斜杠）
    s = s.replace(/\d+/g, '#'); // 数字：行号、处数、字节数
    s = s.replace(/[「『'"`][^「」『』'"`]*[」』'"`]/g, '<q>'); // 引号内的具体值
    s = s.replace(/\s+/g, ' ').trim().toLowerCase();
    return s.slice(0, 200);
}

// 「改参数就能过」的错误骨架（用 normalizeToolError 之后的形态：数字已抹成 #、引号内容已抹成 <q>，
// 所以端侧文案微调不影响判定）。只登记能对着产生处核实的：
// - read_file：endLine < startLine / offset 与 startLine 或 limit 与 endLine 混用 / limit < 1
//   （ai/tools/ai-file-tools.ts 的 normalizeReadWindow）
// - write_file / edit_file / spawn_agent：缺少必填参数（ai-panel.ts 的 assertRequiredToolParams）
// - 工具调用参数不是合法 JSON（ai-panel.ts 的 toolArgsErrorText / panel/pure-format.ts）
// - 桌面执行器的参数类错误：回执 code=invalid_param，结果末尾自带正确示例（engine/receipt.go）
// 不属于这一类的（文件不存在、oldString 未找到、权限拒绝）照常计入失败桶——那是「同一堵墙」。
const SELF_CORRECTABLE_TOOL_ERRORS = Object.freeze([
    '不能小于 startline',
    '不能混用',
    'limit 至少为',
    '缺少必填参数',
    '参数不是合法 json',
    'code desktop_invalid_param',
]);

const ARGUMENT_ERROR_CODE_SET = new Set<string>(ARGUMENT_ERROR_CODES);

/**
 * 参数校验类错误：把参数改对就消失，与目标文件 / 权限无关。
 * 这类失败**不计入失败熔断**（B）：硬拦发生在执行前，模型改对参数后执行不到、成功不了、
 * 失败桶就永远清不掉——实测 read_file 连续 5 次传反 startLine/endLine，
 * 第 6 次改对仍被熔断拦下。它们仍照常记循环桶（同参数反复错 5 次照样硬拦），
 * 另由 recordCall 单独累计，连续犯到阈值仍升级成一次普通失败（防「永远在改参数」无限放行）。
 *
 * 判定优先走结构化错误码（`【tool:error】code=…` 结果或 toolResultFailure 产出的 `code …`
 * 失败签名），只有没有结构化前缀的旧通道（JSON 解析错误、桌面执行器回执等）才回退到文案骨架。
 */
export function isSelfCorrectableToolError(error: unknown): boolean {
    const text = String(error == null ? '' : (error as Error | null)?.message || error).trim();
    if (!text) return false;
    const structuredCode = text.startsWith('【tool:error】')
        ? (/^【tool:error】\s*code=([A-Za-z0-9_]+)/.exec(text) || [])[1]
        : (/^code\s+([A-Za-z0-9_]+)$/.exec(text) || [])[1];
    if (structuredCode) {
        const upper = structuredCode.toUpperCase();
        return ARGUMENT_ERROR_CODE_SET.has(upper) || upper === 'DESKTOP_INVALID_PARAM';
    }
    const skeleton = normalizeToolError(error);
    if (!skeleton) return false;
    return SELF_CORRECTABLE_TOOL_ERRORS.some((fragment) => skeleton.includes(fragment));
}

export function createToolFailureGuard(options?: GuardOptions | null) {
    const source = options && typeof options === 'object' ? options as GuardOptions : {} as GuardOptions;
    // maxAttempts 可以是数字，也可以是 getter（实时读设置，改阈值后无需重建 guard）。
    // 返回 0 表示关闭熔断：checkCall 恒不命中，记账也跳过（含循环检测）。
    const maxAttemptsSource = source.maxAttempts;
    function threshold(): number {
        const raw = typeof maxAttemptsSource === 'function' ? maxAttemptsSource() : maxAttemptsSource;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.round(n) : TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    }
    const states = new Map<string, GuardState>();       // 非环境失败桶：session|scope -> {sig,count}
    const envStates = new Map<string, GuardState>();    // 环境失败桶：session|工具|env:CODE -> {sig,count}
    const argErrors = new Map<string, number>();        // session|scope -> 连续旧式参数校验错误次数（B）
    const argumentErrors = new Map<string, {count: number; sig: string}>(); // 执行前按同因归类的参数错误
    const loopBuckets = new Map<string, LoopBucket>();  // session|paramKey -> LoopBucket
    const blockedCounts = new Map<string, number>();    // 触发判据的 key -> 硬拦次数

    const prefixOf = (sessionId: unknown) => (sessionId ? String(sessionId) + '|' : '');
    const argumentPrefixOf = (name: unknown, sessionId: unknown) =>
        prefixOf(sessionId) + 'arg:' + String(name == null ? '' : name) + '|';
    const scopeKeyOf = (name: unknown, args: unknown, sessionId: unknown) =>
        prefixOf(sessionId) + toolFailureScope(name, args);
    const envPrefixOf = (name: unknown, sessionId: unknown) =>
        prefixOf(sessionId) + String(name) + '|env:';
    const loopKeyOf = (name: unknown, args: unknown, sessionId: unknown) =>
        prefixOf(sessionId) + paramKeyOf(toolCallFingerprint(name, args));

    function bumpBlocked(key: string): number {
        const next = (blockedCounts.get(key) || 0) + 1;
        blockedCounts.set(key, next);
        return next;
    }

    // 成功调用后清掉该工具在本会话的全部被拦计数（卡关掉 / 换策略成功都该重新计）。
    function clearBlockedFor(name: unknown, sessionId: unknown): void {
        const base = prefixOf(sessionId) + String(name);
        for (const key of [...blockedCounts.keys()]) {
            if (key === base || key.startsWith(base + '|')) blockedCounts.delete(key);
        }
    }

    // 成功调用后清掉该工具在本会话的全部环境桶（`env:` 的 key 不含 scope，按 scope 删不掉）。
    // 反例：路径 A 被拒 4 次 → 路径 B 成功 → 路径 C 再拒 1 次就熔断，而墙可能早就通了。
    function clearToolEnv(name: unknown, sessionId: unknown): void {
        const prefix = envPrefixOf(name, sessionId);
        for (const key of [...envStates.keys()]) {
            if (key.startsWith(prefix)) envStates.delete(key);
        }
    }

    function clearSessionLoops(sessionId: unknown): void {
        const prefix = prefixOf(sessionId);
        for (const key of [...loopBuckets.keys()]) {
            if (key.startsWith(prefix)) loopBuckets.delete(key);
        }
    }

    // 有效参数说明模型已脱离上一轮参数错误：清该工具在本会话的计数与参数拦截次数。
    function clearArgumentErrors(name: unknown, sessionId: unknown): void {
        const prefix = argumentPrefixOf(name, sessionId);
        for (const key of [...argumentErrors.keys()]) {
            if (key.startsWith(prefix)) argumentErrors.delete(key);
        }
        for (const key of [...blockedCounts.keys()]) {
            if (key.startsWith(prefix)) blockedCounts.delete(key);
        }
    }

    // 执行前确定性参数错误：按「工具 + 目标范围 + 错误码 + 规则 + 字段名」归类，不含具体值。
    function argumentKeyOf(name: unknown, args: unknown, issue: ToolArgumentIssue, sessionId: unknown): string {
        const fields = [...new Set(issue.fields)].sort().join(',');
        return argumentPrefixOf(name, sessionId) + fnv1a(toolFailureScope(name, args))
            + '|' + String(issue.code) + '|' + String(issue.rule) + '|' + fields;
    }

    /**
     * 记录一次校验拒绝。前 threshold 次只回错误；超过后才返回硬拦结果。
     * 与 recordCall 的旧参数文案匹配分开，避免同一次失败重复累计。
     */
    function recordInvalidCall(
        name: unknown,
        args: unknown,
        issue: ToolArgumentIssue,
        sessionId: unknown,
    ): {count: number; hit: GuardCallResult | null} {
        const max = threshold();
        if (max <= 0) return {count: 0, hit: null};
        const fields = [...new Set(issue.fields)].sort().join(',');
        const sig = 'code ' + String(issue.code).toLowerCase() + ' fields=' + fields;
        const key = argumentKeyOf(name, args, issue, sessionId);
        const prev = argumentErrors.get(key);
        const count = (prev ? prev.count : 0) + 1;
        argumentErrors.set(key, {count, sig});
        if (count <= max) return {count, hit: null};
        return {
            count,
            hit: {
                kind: 'failure',
                count,
                lastSig: sig,
                failed: true,
                blockedCount: bumpBlocked(key),
            },
        };
    }

    /**
     * 调用前判定（三判据，首个命中即返回）。返回 null = 放行。
     * `probe:true` = 探测放行——投提示但**照常执行**，调用方绝不能在这里 return。
     * `blockedCount` 只在硬拦时 +1（探测不减不加），调用方据此决定投通知 / 只回文本 / 弹接管卡。
     */
    function checkCall(name: unknown, args: unknown, sessionId: unknown): GuardCallResult | null {
        const max = threshold();
        if (max <= 0) return null;
        const tool = String(name == null ? '' : name);

        // ① 失败熔断：环境桶（忽略 scope）优先，其次按 scope 的桶，取计数更高的那个。
        const envPrefix = envPrefixOf(tool, sessionId);
        let envBest: {key: string, st: GuardState} | null = null;
        for (const [key, st] of envStates) {
            if (!key.startsWith(envPrefix)) continue;
            if (!envBest || st.count > envBest.st.count) envBest = {key, st};
        }
        const scopedKey = scopeKeyOf(tool, args, sessionId);
        const scoped = states.get(scopedKey);
        let hit: {key: string, st: GuardState} | null = envBest;
        if (scoped && (scoped.deterministic || !hit || scoped.count >= hit.st.count)) hit = {key: scopedKey, st: scoped};
        if (hit && (hit.st.deterministic || hit.st.count >= max)) {
            // 换参探测（A）：失败桶按 scope 粗粒度计数，硬拦本来不看参数；但「改正参数」是唯一
            // 出路，它必须真的能执行——执行不到成功，桶就永远清不掉（实际死锁：
            // read_file 传反行号 5 次后，第 6 次改对也被拦）。所以参数指纹一变就放行一次探测，
            // 并记下额度已用；若这次仍失败，此后同 scope 无论怎么换参都硬拦（防「换参数撞墙」）。
            // 环境桶（DENY / NO_WORKSPACE…）不写 fp，天然不参与——换参数绕不过那堵墙，探测没意义。
            const st = hit.st;
            if (st.fp) {
                const fp = paramKeyOf(toolCallFingerprint(tool, args));
                if (fp !== st.fp && !st.swapped) {
                    st.swapped = true;
                    return {
                        kind: 'failure',
                        count: st.count,
                        lastSig: st.text || st.sig,
                        failed: true,
                        probe: true,
                        blockedCount: blockedCounts.get(hit.key) || 0,
                    };
                }
            }
            // 被拦计数按「桶」走（scope 桶不含错误签名）：模型在不同错误之间来回撞，
            // 仍然是同一个卡点，该继续升级到接管卡，而不是换个错误就重新数一遍。
            return {
                kind: 'failure',
                count: st.count,
                lastSig: st.text || st.sig,
                failed: true,
                blockedCount: bumpBlocked(hit.key),
            };
        }

        // 循环桶豁免（等待类 / 外部工具 / terminal 只读）只作用于 ②③
        if (isRepeatGuardExempt(tool, args)) return null;
        const loopKey = loopKeyOf(tool, args, sessionId);
        const bucket = loopBuckets.get(loopKey);
        if (!bucket) return null;
        if (bucket.noRetryCode) {
            return {kind: 'failure', count: bucket.resultCount, lastSig: 'code ' + bucket.noRetryCode,
                failed: true, blockedCount: bumpBlocked(loopKey)};
        }

        // ② 结果重复：3 次同结果 → 第 4 次探测放行 → 仍相同则第 5 次起硬拦
        if (bucket.resultCount >= TOOL_FAILURE_GUARD_DEFAULTS.maxRepeatResultCalls) {
            if (!bucket.probed) {
                bucket.probed = true;
                return {
                    kind: 'repeat-result',
                    count: bucket.resultCount,
                    lastSig: bucket.resultSig,
                    failed: bucket.failed,
                    probe: true,
                    blockedCount: blockedCounts.get(loopKey) || 0,
                };
            }
            return {
                kind: 'repeat-result',
                count: bucket.resultCount,
                lastSig: bucket.resultSig,
                failed: bucket.failed,
                blockedCount: bumpBlocked(loopKey),
            };
        }

        // ③ 参数兜底（观察类不参与：结果在变就说明每次都有新信息）
        if (!isObserveTool(tool) && bucket.paramCount >= TOOL_FAILURE_GUARD_DEFAULTS.maxRepeatParamCalls) {
            return {
                kind: 'repeat-params',
                count: bucket.paramCount,
                lastSig: bucket.resultSig,
                failed: bucket.failed,
                blockedCount: bumpBlocked(loopKey),
            };
        }
        return null;
    }

    /**
     * 执行后统一记账：抛错 / 结果型失败 → 失败桶 + 循环桶；成功 → 清失败桶 + 循环桶照常计数。
     * `resultText` 与 `error` 二选一（抛错时 resultText 传 null）。
     * `attachedMedia`（可选）：本次调用新附加到会话的图片/视频消息数组——截图类工具
     * 的真实结果在图片里、返回文本恒定，不混入指纹就会把连续截图误判成同结果重复。
     * `pageState`（可选）：浏览器动作执行后的页面状态（{title, url}）——动作类工具
     * 返回文本恒定、真实效果在页面上，不混入页面指纹就会把连按回车/重复点击误判重复。
     */
    function recordCall(name: unknown, args: unknown, resultText: unknown, error: unknown, sessionId: unknown, attachedMedia?: unknown, pageState?: unknown): void {
        const max = threshold();
        if (max <= 0) return;
        const tool = String(name == null ? '' : name);
        const failureSig = error != null ? '' : (toolResultFailure(tool, resultText) || '');
        const failed = error != null || !!failureSig;
        // 参数指纹只算一次：失败桶的 fp（A 的探测判据）与循环桶键共用同一份，
        // 512 KB oldString 场景下按记忆里的实测可省 ~2 ms（不跨函数复用，只在本函数内收敛）。
        const paramKey = paramKeyOf(toolCallFingerprint(tool, args));

        if (failed) {
            const envCode = error != null ? '' : envFailureCode(failureSig);
            if (envCode) {
                const key = envPrefixOf(tool, sessionId) + envCode;
                const sig = 'env:' + envCode;
                const prev = envStates.get(key);
                // 环境桶按码合并计数，但文案要给人看：留一句去掉前缀后的错误正文骨架
                // （单行结果没有第二行，就退回整串）。
                const lines = String(resultText == null ? '' : resultText).split('\n');
                const body = lines.length > 1 ? lines.slice(1).join(' ') : lines[0];
                const text = normalizeToolError(body) || '未知错误';
                envStates.set(key, {sig, count: prev && prev.sig === sig ? prev.count + 1 : 1, text});
            } else {
                const key = scopeKeyOf(tool, args, sessionId);
                const sig = normalizeToolError(error != null ? error : failureSig);
                const fp = paramKey;
                // B：参数校验类错误（改参数就能过）不计入失败桶，单独累计；连续犯到阈值说明
                // 模型根本没在改正，那一次按「已达上限」计入，随后 A 的换参探测仍给最后一次机会。
                // 只截断明确的快照预检拒绝。改任务名、提示词无法改变源目录，切换后端仍可重试。
                const snapshot = tool === 'spawn_agent' || tool === 'worktree_manage'
                    ? snapshotFailureCode(error ?? resultText) : '';
                if (snapshot && snapshot !== 'SNAPSHOT_CHANGED') {
                    states.set(key, {sig: snapshot, count: 1, deterministic: true});
                } else if (isSelfCorrectableToolError(error != null ? error : failureSig)) {
                    const n = (argErrors.get(key) || 0) + 1;
                    if (n < max) {
                        argErrors.set(key, n);
                    } else {
                        argErrors.delete(key);
                        states.set(key, {sig, count: max, text: sig, fp, swapped: false});
                    }
                } else {
                    const prev = states.get(key);
                    // 错误类型变了 = 新的一轮卡点，换参探测额度跟着恢复
                    if (prev && prev.sig === sig) {
                        states.set(key, {sig, count: prev.count + 1, text: sig, fp, swapped: !!prev.swapped});
                    } else {
                        states.set(key, {sig, count: 1, text: sig, fp, swapped: false});
                    }
                }
            }
        } else {
            const key = scopeKeyOf(tool, args, sessionId);
            states.delete(key);
            argErrors.delete(key);
            clearArgumentErrors(tool, sessionId);
            clearToolEnv(tool, sessionId);
            clearBlockedFor(tool, sessionId);
        }

        if (isRepeatGuardExempt(tool, args)) return;
        // 失败也用「错误文本」当结果参与签名：同参数换一个错误 = 结果变了 = 重新计数
        const resultInput = error != null ? String((error as Error | null)?.message || error) : resultText;
        const sig = toolCallSignature(tool, args, failureSig, resultInput, attachedMedia, pageState);
        const loopKey = prefixOf(sessionId) + paramKey;
        // 写类工具成功：该会话所有循环桶作废（世界变了，之前的结果不再可信），
        // 包括刚记的这一笔——所以必须在 upsert 之前清，否则第一次写入时清不掉。
        if (!failed && WRITE_TOOLS.has(tool)) {
            clearSessionLoops(sessionId);
            loopBuckets.set(loopKey, {paramCount: 1, resultSig: sig, resultCount: 1, probed: false, failed});
            return;
        }
        const noRetry = typeof resultText === 'string' && failed
            ? /^【tool:error】code=([A-Z0-9_]+) retryable=no\b/.exec(resultText)?.[1] : undefined;
        const prev = loopBuckets.get(loopKey);
        if (noRetry) {
            loopBuckets.set(loopKey, {paramCount: (prev?.paramCount || 0) + 1, resultSig: sig,
                resultCount: prev?.resultSig === sig ? prev.resultCount + 1 : 1, probed: false, failed, noRetryCode: noRetry});
            return;
        }
        if (!prev) {
            loopBuckets.set(loopKey, {paramCount: 1, resultSig: sig, resultCount: 1, probed: false, failed});
            return;
        }
        delete prev.noRetryCode;
        prev.paramCount += 1;
        prev.failed = failed;
        if (prev.resultSig === sig) {
            prev.resultCount += 1;
        } else {
            prev.resultCount = 1;
            prev.probed = false;
            if (isObserveTool(tool)) prev.paramCount = 1;
        }
        prev.resultSig = sig;
    }

    // 回合首轮调用：清该会话的三态（失败桶、循环桶、被拦计数）。
    // 漏清被拦计数会让上一轮攒的 2 次带进新回合，第 1 次被拦就弹卡。
    // 按 sessionId 清而不是清全表：多会话并行时，A 起新回合不该抹掉 B 正在跑的循环账。
    // 不传 sessionId = 清全部（退出 / 面板销毁等收尾用）。
    function reset(sessionId?: unknown): void {
        if (!sessionId) {
            states.clear();
            envStates.clear();
            argErrors.clear();
            argumentErrors.clear();
            loopBuckets.clear();
            blockedCounts.clear();
            return;
        }
        const prefix = String(sessionId) + '|';
        for (const map of [states, envStates, argErrors, argumentErrors, loopBuckets, blockedCounts]) {
            for (const key of [...map.keys()]) {
                if (key.startsWith(prefix)) map.delete(key);
            }
        }
    }

    // 「继续观察」：把该会话的被拦计数归零，下次要重新攒够 3 次才会再弹卡。
    function resetBlocked(sessionId?: unknown): void {
        if (!sessionId) {
            blockedCounts.clear();
            return;
        }
        const prefix = String(sessionId) + '|';
        for (const key of [...blockedCounts.keys()]) {
            if (key.startsWith(prefix)) blockedCounts.delete(key);
        }
    }

    // stats() 保持旧形状（失败桶数组；测试用 deepEqual([], …) 钉住），循环桶另开 loopStats()。
    function stats(): Array<{key: string} & GuardState> {
        return [...states.entries()].map(([key, st]) => ({key, ...st}))
            .concat([...envStates.entries()].map(([key, st]) => ({key, ...st})));
    }

    function loopStats(): Array<{key: string} & LoopBucket> {
        return [...loopBuckets.entries()].map(([key, bucket]) => ({key, ...bucket}));
    }

    function argumentStats(): Array<{key: string; count: number; sig: string}> {
        return [...argumentErrors.entries()].map(([key, item]) => ({key, ...item}));
    }

    function guardKeySession(key: string): string {
        const at = key.indexOf('|');
        return at >= 0 ? key.slice(0, at) : '';
    }

    /**
     * 只读脱敏快照（诊断视图用）：只含工具名、哈希后的目标、错误码/规则/字段与次数，
     * 不回传原始路径、命令、补丁或文件正文。不改变任何判定/计数状态。
     */
    function snapshot(sessionId?: unknown) {
        const want = sessionId == null || sessionId === '' ? '' : String(sessionId);
        const matched = (key: string) => !want || key.startsWith(want + '|');
        const argumentErrorsView: Array<{
            sessionId: string; tool: string; scopeHash: string; code: string; rule: string;
            fields: string[]; count: number; blocked: number; sig: string;
        }> = [];
        for (const [key, item] of argumentErrors) {
            if (!matched(key)) continue;
            const sid = guardKeySession(key);
            const parts = key.slice(sid.length + 1).split('|'); // arg:<tool>|<hash>|<code>|<rule>|<fields>
            const tool = parts[0].startsWith('arg:') ? parts[0].slice(4) : parts[0];
            argumentErrorsView.push({
                sessionId: sid, tool, scopeHash: parts[1] || '', code: parts[2] || '', rule: parts[3] || '',
                fields: parts[4] ? parts[4].split(',').filter(Boolean) : [],
                count: item.count, blocked: blockedCounts.get(key) || 0, sig: item.sig,
            });
        }
        const failureStatesView: Array<{
            sessionId: string; tool: string; scopeHash: string; sig: string; count: number; blocked: number;
        }> = [];
        for (const [key, st] of states) {
            if (!matched(key)) continue;
            const sid = guardKeySession(key);
            const rest = key.slice(sid.length + 1);
            const at = rest.indexOf('|');
            const tool = at >= 0 ? rest.slice(0, at) : rest;
            const scope = at >= 0 ? rest.slice(at + 1) : '';
            failureStatesView.push({
                sessionId: sid, tool, scopeHash: fnv1a(scope),
                sig: /^(?:SNAPSHOT_[A-Z_]+|code [A-Za-z0-9_]+)$/.test(st.sig) ? st.sig : 'id ' + fnv1a(st.sig),
                count: st.count, blocked: blockedCounts.get(key) || 0,
            });
        }
        const envStatesView: Array<{
            sessionId: string; tool: string; code: string; sig: string; count: number; blocked: number;
        }> = [];
        for (const [key, st] of envStates) {
            if (!matched(key)) continue;
            const sid = guardKeySession(key);
            const rest = key.slice(sid.length + 1);
            const at = rest.indexOf('|env:');
            const tool = at >= 0 ? rest.slice(0, at) : rest;
            const code = st.sig.startsWith('env:') ? st.sig.slice(4) : (at >= 0 ? rest.slice(at + 5) : '');
            envStatesView.push({
                sessionId: sid, tool, code, sig: st.sig, count: st.count, blocked: blockedCounts.get(key) || 0,
            });
        }
        return {argumentErrors: argumentErrorsView, failureStates: failureStatesView, envStates: envStatesView};
    }

    return {
        threshold, checkCall, recordCall, recordInvalidCall, clearArgumentErrors,
        reset, resetBlocked, stats, loopStats, argumentStats, snapshot,
    };
}

// 桌面工具连续同类失败后的出路，按执行器回执的类别给（每类至多 4 条，与 ①②③④ 对应）。
// 类别名与 engine/receipt.go 的 errorClasses 一致；没登记的类别走默认。
const DESKTOP_FAILURE_ADVICE: Record<string, readonly string[]> = {
    unknown: [
        '重新 Observe 或 Snapshot(use_vision=true) 看当前界面的真实状态，再决定下一步；',
        '按结果里的回执类别与提示调整做法，不要用相同或相近的参数再试；',
    ],
    invalid_param: ['按错误文本末尾的「示例」改参数；参数写对之前目标界面没有变化。'],
    no_match: [
        '重新 Observe 或 Snapshot 看当前界面的真实控件名称，再用 exact=true 的 query 或 Observe 引用；',
        '名称可能被截断或带有图标文字：改用更短的一段，或 regex=true；',
    ],
    ambiguous: [
        '先 Find(action=list) 看清多个匹配，再换更完整的名称；',
        '或从 Observe 结果里取目标那一行的引用，用 ref= 精确指定；',
    ],
    stale_ref: ['引用会随界面变化失效：重新 Observe 取新引用；已完成的步骤不要重放。'],
    combo_container: [
        '目标是并排放着多个按钮的单元格，点它的中心会落到相邻按钮上；',
        '改用 Find(query=按钮全名, exact=true, action=click)，或按候选里给出的按钮中心坐标 Click(loc=[x,y])；',
    ],
    focus_mismatch: [
        '目标窗口不在前台或落点没有落进输入框：先 App(mode=ensure 或 switch, name=窗口标题)，或 WaitFor(condition=active_window)；',
        '已有窗口引用时先 App(mode=focus, window=win@…)（若可用），再重新观察；不要靠试点切换焦点。',
        '输入用 Type(query=输入框名称) 让执行器先点进输入框并核对焦点；',
    ],
    target_changed: ['目标窗口、界面或上次观察后的输入状态变了：先只读重新观察，不沿用旧坐标、截图引用或控件引用。已发送的步骤不要重放。'],
    window_missing: [
        '目标窗口不存在或已关闭：用 App(mode=ensure, name=…) 打开，或 ListWindows 核对标题；',
        '页面标题会变：ListWindows 获取或刷新 win@… 引用并重新观察，旧页面的目标不能复用；',
    ],
    wait_timeout: [
        '先 Observe 看当前窗口与标题，核对条件里的文字与界面一致；',
        '页面还在加载时等 document_ready 或 text_exists；Chromium/CEF/WebView 窗口的 ui_stable 只能按约 600ms 无变化降级判定，别依赖它；不要用固定时长的 Wait；',
    ],
    input_mismatch: [
        '地址栏里的内容被输入法或自动补全改写，网址没有提交：先 Observe 核对地址栏，切到英文输入法后再试一次 App(mode=navigate)；',
    ],
    title_mismatch: [
        '页面已经打开，但标题与预期不符（网址可能被重定向）：用 Observe 或 Scrape 核对当前页面是不是要去的那个；',
    ],
    result_unknown: ['动作可能已经生效：只用只读工具（Observe / Snapshot / Verify）核实当前状态，禁止重发，也不要重放整个批次。'],
    cooldown: ['执行器正在冷却：等几秒后重新观察，不要连点；连续失败的原因通常是目标定位不对。'],
    input_changed: ['用户正在操作电脑：停下来，等用户明确示意后再继续。'],
    stopped: ['用户按了急停（Ctrl+Alt+F10）：停止一切桌面操作，不要重放；向用户说明进度与未知结果，等待确认后可调用 app_control 的 desktop_worker {action:"restart"} 重启执行器，再 windows_control_mode(action=enter) 重新进入控制模式并先重新观察。'],
    lease: ['拿不到输入租约（前台状态无法确认）：让目标窗口回到前台后重新观察再试。'],
    secret_mismatch: [
        '凭据只能写入受保护的密码框：请用户在「桌面控制」页面点「安全提供凭据」，不要向用户索要明文；',
        '用 Observe 找到标记 protected 的输入框，再用 Type(secret=引用, protected=序号) 写入；',
    ],
    unsupported: ['这个动作当前执行器不支持：换用 Observe 里列出的可用动作，或改用坐标点击。'],
};

// 按工具类别给「换策略」指引。旧版把 edit_file 的模板（重读文件 / 改 oldString /
// write_file 覆盖）套给所有工具：read_file 自己熔断时会被要求「先用 read_file 重读 /
// 用 write_file 写入」——自相矛盾，还可能把只读任务诱导成写任务。
function toolRecoveryAdvice(name: unknown): string[] {
    const tool = String(name == null ? '' : name);
    if (tool === 'edit_file' || tool === 'write_file') {
        return [
            '① 先用 read_file 重读该文件当前内容（文件可能已被其他会话或用户改动，oldString 已失效）；',
            '② 基于重读后的原文重新构造 oldString，或直接用 write_file 整文件写入；',
            '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续调用工具。',
        ];
    }
    if (tool === 'read_file') {
        return [
            '① 核对 path 后只保留一种读取窗口：按行读传 startLine+endLine（可加 limit 作行数），字符分页传 offset+limit；参数设为 0 仍算传入，必须删掉整个字段；',
            '② 换只读方式取信息：code_outline 看结构、search_text 找关键段、list_dir 看目录；',
            '③ 若仍无法完成，向用户说明卡点并停止本轮，不要改为写文件或继续重试。',
        ];
    }
    if (tool.startsWith('browser_')) {
        return [
            '① 先用 browser_snapshot 重新看当前页面与控件（selector 会随页面状态变化）；',
            '② 换更精确的 selector，或改用 text 按可见文本操作；',
            '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续重试。',
        ];
    }
    return [
        '① 按错误文本核对参数与目标是否与工具描述一致，去掉多余或填 0 的字段；',
        '② 换一种工具或不同参数完成同一意图（只读任务不要改成写操作）；',
        '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续调用工具。',
    ];
}

// 熔断工具回执包含失败原因、重试限制和可用的恢复路径。
export function toolFailureGiveupText(name: unknown, args: unknown, state: GuardState | null | undefined): string {
    if (state?.count === 1 && state.sig?.startsWith('code ')) {
        return '【工具熔断】' + String(name) + ' 已明确返回不可重试（' + state.sig + '），相同参数未再次执行。'
            + '请遵守原权限与审批要求，不要绕过拒绝。仅在目标或条件确实改变时改用合适的参数，否则说明阻塞原因。';
    }
    const head = [
        '【工具熔断】同一操作（' + toolFailureScope(name, args) + '）已连续失败 ' +
            (state && state.count || 0) + ' 次，且每次都是同一类错误：' +
            (state && state.sig || '未知错误'),
        '禁止再用相同或相近的参数重试这个工具，继续重试不会成功。',
    ];
    if (name === 'worktree_manage' && state?.sig?.startsWith('SNAPSHOT_')) {
        return head.concat('隔离区未创建。保留隔离要求，不要换名称重试。可从 snapshot 改为 auto，否则报告阻塞。').join('\n');
    }
    if (name === 'spawn_agent' && (state?.sig?.startsWith('SNAPSHOT_') || state?.sig?.includes('未启动隔离任务'))) {
        return head.concat('子代理未启动，无需停止。修改 task 或 name 无法解决快照问题。若允许直接处理，请自行完成。必须隔离时保留隔离要求，报告阻塞原因。').join('\n');
    }
    if (String(name) === 'propose_patch') {
        return head.concat([
            '请改用以下方式之一：',
            '① 改用 write_file / edit_file 逐文件修改，不要重复提交同一补丁；',
            '② 若必须用补丁，先 read_file 目标文件，按当前内容重写对应 hunk（文件可能已被其他会话改动）；',
            '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续调用工具。',
        ]).join('\n');
    }
    if (String(name) === 'run_command') {
        return [
            head[0],
            '禁止再原样重试同一条命令（换别的命令不受影响），继续重试不会成功。',
            '请改用以下方式之一：',
            '① 先核对上一次结果里的退出码与 stdout / stderr：是命令真的报错，还是退出码只是数据（grep 零匹配、test、diff 都会返回非零）；',
            '② 换一种写法或工具表达同一意图（例如把复合 shell 命令拆开、改用 node -e / 脚本，或看后台作业的输出）；',
            '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续调用工具。',
        ].join('\n');
    }
    if (String(name).startsWith(DESKTOP_TOOL_PREFIX)) {
        // 桌面工具没有「重读文件」这条路：出路是重新观察界面。sig 形如 `code desktop_no_match`。
        const code = String((state && state.sig) || '').replace(/^code desktop_/i, '').replace(/\s.*$/, '').toLowerCase();
        const advice = DESKTOP_FAILURE_ADVICE[code];
        return head.concat(['请改用以下方式之一：'],
            (advice || DESKTOP_FAILURE_ADVICE.unknown).map((line, index) => '①②③④'[index] + ' ' + line),
            ['若仍无法完成，向用户说明卡点，并调用 windows_control_mode（action=exit）交还控制权。'],
        ).join('\n');
    }
    return head.concat(['请改用以下方式之一：'], toolRecoveryAdvice(name)).join('\n');
}

// 拦截指引只通过本次 tool 结果传递，主会话和子代理都不依赖后续信箱消息。
export function toolFailureToolResultText(): string {
    return '【工具熔断】失败条件未变或已达重试上限，本次未执行。不要重试，请说明阻塞原因。';
}

export function toolRepeatResultText(kind: unknown, count: unknown, name?: string, failed?: boolean): string {
    const reason = kind === 'repeat-result' ? '已执行 ' + count + ' 次、结果完全相同' : '已调用 ' + count + ' 次';
    const head = '【重复调用拦截】' + (name || '同一工具') + ' 以完全相同的参数' + reason + '，本次未执行。不要原样重试。';
    if (failed) return head + '\n' + toolRecoveryAdvice(name).join('\n');
    return head + '请直接使用已有结果，缺少必要信息时说明卡点。';
}

// 用户 toast 文案（应用内即时提示）：简短告知熔断发生，AI 将自行换策略。
export function toolFailureToastText(name: unknown, args: unknown, state: GuardState | null | undefined): string {
    if (state?.count === 1) return '工具熔断：' + String(name) + ' 的失败条件未变，已拦截重复请求。';
    return '工具熔断：' + toolFailureScope(name, args) +
        ' 连续失败 ' + (state && state.count || 0) + ' 次已停止，AI 将换策略处理。';
}
