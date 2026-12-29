// ai-tool-cards.js：工具卡 / 审批卡渲染（命令审批、写审批、Env、Ask 卡、diff 预览、工具消息壳、助手消息更新）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// 折叠状态 Map 与转录 Map 经 ctx 注入（引用稳定）；dismissedPlanApproval 经 setDismissedPlanApproval 写。
import {spawnCapabilityText} from './ai-tool-card-text.ts';
import {blockedToolLabel} from '../chat/ai-tool-failure-guard.ts';
import {createToolCardParts, planApprovalInstruction, toolIsLive} from './ai-tool-card-parts.ts';
import {isWorkspaceQualifiedPath} from '../../core/workspace/workspace-profile-path.ts';
// 限定路径的正向解析（限定名 → 真实目标）与反向查名共用同一内核，避免两套解析实现。
import {resolveWorkspacePathBinding, workspaceMemberLabel} from '../core/ai-workspace-paths.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
// 这两个仍从本模块导出（测试按 ai-tool-cards 路径引用）
export {planApprovalInstruction, toolIsLive};
import {iconSvg} from '../../core/icons.ts';
import {createFileIcon} from '../../core/fileicons.ts';
import {enhanceWidgets, parkWidgetsForRerender, restoreParkedWidgets} from '../../core/render/widget.ts';
import {createCodeHighlightCache, decodeMermaidSource} from '../../core/render/markdown.ts';
import {Button, IconButton, createBlockToolbar, bindBlockToolbarSafeHover, createButton, createCopyButton} from '../../core/ui/public.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {aiFormatTime, aiTextOf} from '../core/ai-constants.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {diffNoDigits} from '../chat/ai-diff-view.ts';
import {agentLevelText} from '../group/ai-team-model.ts';
import {formatCommandDuration} from './ai-terminal-tools.ts';
import {hasSensitiveStepArgs, quoteStepOutcome, quoteStepPrimary} from '../chat/ai-step-trace.ts';
import {answerThinkingDefaultCollapsed} from '../chat/ai-always-collapse.ts';
import {replaceAnswerTail, revealAnswerTail} from '../chat/ai-answer-reveal.ts';
import {askQuoteFirstQuestion, askQuoteTail, askQuoteTitle} from '../chat/ai-ask-quote.ts';
import {aiThinkTickerAppend, aiThinkTickerFlat, aiThinkTickerTrim} from '../panel/pure-format.ts';
import {CONTINUATION_PROMPT, truncatedNotice, canContinueFromError, errorContinuationPrompt} from '../chat/ai-truncation.ts';
import '../core/ai-plan-file.ts';
// 纯函数改 import（依赖倒置 R1）。
import {computeLineDiff} from '../chat/ai-diff-view.ts';
import {parkImagesForRerender, restoreParkedImages} from '../chat/ai-image-view.ts';
// 禁用配图（聊天会话的禁用档）：主回答里的可视化围栏不生成卡片，按普通代码块显示
import {visualDisabled} from '../session/ai-session-visual-mode.ts';
import {toolArgsSummary} from './ai-tool-card-text.ts';
import type {Backend} from '../../types/backend';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';

// ===== 工具状态与实时摘要 =====
// 解码可能未闭合的 JSON 字符串字面量：截掉不完整转义、补收尾引号再 parse；
// parse 仍失败（如截断的 \uXX）就退回手写替换。仅显示用，无需严格。
function decodePartialJsonString(frag: any) {
    const s = String(frag || '').replace(/\\+$/, '');
    try {
        return JSON.parse('"' + s + '"');
    } catch (e) {
        return s.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t')
            .replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
}

// 流式工具卡的增量解析：路径（可能未闭合）拆成 文件名 / 目录，附已接收体积，
// write_file 另带 content-so-far；edit_file 另带 oldString（**闭合才算完整**，open 收尾引号匹配）
// 与 new_string-so-far（未闭合匹配，闭不闭合都能取到值）——供流式 ± 行数估算。
// 模块级导出纯函数，ai-tool-cards.test.ts 覆盖。
export function liveToolParts(args: any) {
    const raw = String(args || '');
    const size = raw.length >= 1024 ? (raw.length / 1024).toFixed(1) + ' KB' : raw.length + ' B';
    // chars = 已接收的参数字节数（原始长度）：占位行靠它区分「一个字都还没来」与「真收到了 0 B」，
    // 别用 size 字符串反推（格式化后会丢精度）。
    const parts = {path: '', dir: '', name: '', size, chars: raw.length, content: null, oldString: null, newString: null};
    const pathMatch = raw.match(/"path"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (pathMatch) {
        parts.path = decodePartialJsonString(pathMatch[1]);
        const idx = Math.max(parts.path.lastIndexOf('/'), parts.path.lastIndexOf('\\'));
        parts.name = idx >= 0 ? parts.path.slice(idx + 1) : parts.path;
        parts.dir = idx >= 0 ? parts.path.slice(0, idx) : '';
    }
    const contentMatch = raw.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (contentMatch) parts.content = decodePartialJsonString(contentMatch[1]);
    // 工具 schema 用 camelCase（ai-tool-defs 的 oldString/newString）：这里曾按
    // snake_case 取值，流式阶段永远匹配不到，± 行数统计一直不显示。
    const oldMatch = raw.match(/"oldString"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (oldMatch) parts.oldString = decodePartialJsonString(oldMatch[1]);
    const newMatch = raw.match(/"newString"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (newMatch) parts.newString = decodePartialJsonString(newMatch[1]);
    return parts;
}

// 旧版摘要文案（liveToolParts 的字符串形态），保留给测试与可能的复用。
export function liveToolSummary(args: any) {
    const parts = liveToolParts(args);
    if (!parts.path) return '参数接收中 ' + parts.size;
    return parts.path + ' · 参数接收中 ' + parts.size;
}

// 流式占位行右侧状态文案。工具调用头（name）通常远早于参数字节到达，而部分网关
// （实测 sensenova-6.8-flash 走 token.sensenova.cn）把整段工具参数憋完再回放，
// 中间十几秒零字节——这段时间显示「接收中 0 B」看着像卡死 / 计数器坏了。
// 零字节统一显示「等待参数…」，收到首块后才报体积。
// 导出供 ai-tool-cards.test.ts 防回归。
export function liveToolStateText(parts: any) {
    if (!parts || !(parts.chars > 0)) return '等待参数…';
    return '接收中 ' + parts.size;
}

// spinner 的 CSS 动画绑在 ::before 上：节点一旦被 remove + insert（哪怕同一父节点同一位置），
// 动画对象就会被替换、进度归零——这正是「转一点点又被弹回初始状态」的根因。实测 Chrome：
// appendChild(已有子节点) 后旧动画 playState 变 idle、新动画 currentTime = 0。
// 这里给每个 spinner 记一个稳定起始时刻，用负 animation-delay 继承全局相位，
// 于是即便某条路径仍在重建 DOM，视觉上也是接着转而不是回弹。
// WeakMap 以消息对象为键：跨轮自动隔离、消息回收即释放，不需要手动清理。
const AI_SPIN_MS = 900; // 与 style.css .ai-tool-spinner::before 的 0.9s 保持一致
const cardSpinStart = new WeakMap();
const liveSpinStart = new WeakMap();
// 可视化 loading 的相位（转环 0.9s / 扫光 1.9s / 呼吸 1.7s，与 style.css 三条动画周期一致）。
// 流式每帧 md.innerHTML 重建 + park/restore 重新插入会重置 CSS 动画对象（currentTime 归零），
// 给每个 pending widget 补负 animation-delay 继承全局相位，转环才不会「转一点又被弹回」。
const WIDGET_SPIN_MS = 900;
const WIDGET_SWEEP_MS = 1900;
const WIDGET_BREATHE_MS = 1700;
const widgetPhaseStart = new WeakMap();
function syncWidgetLoadingPhase(root: any, message: any) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const pending = root.querySelectorAll('.ai-widget:not([data-widget-ready])');
    if (!pending.length) return;
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let start = widgetPhaseStart.get(message);
    if (start === undefined) {
        start = now;
        widgetPhaseStart.set(message, start);
    }
    const phase = (period: any) => {
        const p = ((now - start) % period + period) % period;
        // floor 避免 round 把 899.7ms 抬成 900ms（≡0）导致相位跳回起点（审查轻微 1）。
        return p >= 1 ? '-' + Math.floor(p) + 'ms' : '0ms';
    };
    const spin = phase(WIDGET_SPIN_MS);
    const sweep = phase(WIDGET_SWEEP_MS);
    const breathe = phase(WIDGET_BREATHE_MS);
    for (const node of pending) {
        node.style.setProperty('--ai-widget-spin-phase', spin);
        node.style.setProperty('--ai-widget-sweep-phase', sweep);
        node.style.setProperty('--ai-widget-breathe-phase', breathe);
    }
}
function makeToolSpinner(reg: any, key: any) {
    const el = document.createElement('span');
    el.className = 'ai-tool-spinner';
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let start = reg.get(key);
    if (start === undefined) {
        start = now;
        reg.set(key, start);
    }
    const phase = ((now - start) % AI_SPIN_MS + AI_SPIN_MS) % AI_SPIN_MS;
    if (phase >= 1) el.style.setProperty('--ai-spin-phase', '-' + Math.round(phase) + 'ms');
    return el;
}

// 引用块流式思考的追加式环形缓冲跑马灯（author 2026-12-25）：
// - 新 token 只追加到单份轨道右端，rAF 平滑把轨道左推，新内容从右进入视口、旧内容从左滚出；
// - 左侧已滚出视口的内容按 Range 实测宽度回收（环形缓冲），位移同步补偿，DOM 不随思考总量增长；
// - 不重写整段文本、不靠双份循环，token 到达不均匀也不会走一段停一段。
const AI_TICKER_CATCHUP_PX_S = 240;
const AI_TICKER_CATCHUP_RATE = 8;
const AI_TICKER_KEEP_PX = 120;
const AI_TICKER_RECYCLE_SCREENS = 1.5;
type ThinkTickerState = {consumed: string; buf: string; offset: number; lastTs: number};
const thinkTickerState = new WeakMap<HTMLElement, ThinkTickerState>();
const activeThinkTickers = new Set<HTMLElement>();
let thinkTickerRaf = 0;
let thinkTickerReduced: boolean | null = null;

function thinkTickerReduceMotion() {
    if (thinkTickerReduced === null) {
        thinkTickerReduced = typeof matchMedia === 'function'
            && matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
    return thinkTickerReduced;
}

function thinkTickerTrackWidth(seg: HTMLElement, track: HTMLElement) {
    return Math.max(seg.scrollWidth, track.scrollWidth);
}

// 中英混排不能按字符估宽，用 Range 实测前 n 个字符的渲染宽度。
function thinkTickerPrefixWidth(seg: HTMLElement, n: number) {
    const node = seg.firstChild;
    if (!node || n <= 0) return 0;
    const len = node.textContent ? node.textContent.length : 0;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(n, len));
    return range.getBoundingClientRect().width;
}

function thinkTickerRecycle(seg: HTMLElement, state: ThinkTickerState, viewport: number) {
    const recycleAt = viewport * AI_TICKER_RECYCLE_SCREENS + AI_TICKER_KEEP_PX;
    if (state.offset <= recycleAt || state.buf.length <= 1) return;
    const target = state.offset - AI_TICKER_KEEP_PX;
    let lo = 0;
    let hi = state.buf.length - 1;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (thinkTickerPrefixWidth(seg, mid) <= target) lo = mid;
        else hi = mid - 1;
    }
    if (lo <= 0) return;
    const next = aiThinkTickerTrim(state.buf, lo, state.offset, thinkTickerPrefixWidth(seg, lo));
    state.buf = next.buf;
    state.offset = next.offsetPx;
    seg.textContent = state.buf;
}

function tickThinkTickers(ts: number) {
    thinkTickerRaf = 0;
    for (const ticker of Array.from(activeThinkTickers)) {
        const seg = ticker.querySelector('.ai-think-ticker-seg') as HTMLElement | null;
        const track = ticker.querySelector('.ai-think-ticker-track') as HTMLElement | null;
        const state = thinkTickerState.get(ticker);
        const viewport = ticker.clientWidth;
        if (!ticker.isConnected || !seg || !track || !state || !viewport) {
            activeThinkTickers.delete(ticker);
            continue;
        }
        const dt = state.lastTs ? Math.min(0.1, Math.max(0, (ts - state.lastTs) / 1000)) : 0;
        state.lastTs = ts;
        const maxOffset = Math.max(0, thinkTickerTrackWidth(seg, track) - viewport);
        const gap = maxOffset - state.offset;
        if (gap > 0.1) {
            const speed = Math.max(AI_TICKER_CATCHUP_PX_S, gap * AI_TICKER_CATCHUP_RATE);
            state.offset = Math.min(maxOffset, state.offset + speed * dt);
        } else {
            state.offset = maxOffset;
        }
        thinkTickerRecycle(seg, state, viewport);
        track.style.transform = 'translateX(' + (-state.offset).toFixed(1) + 'px)';
    }
    if (activeThinkTickers.size) thinkTickerRaf = requestAnimationFrame(tickThinkTickers);
}

// 只有一个可见 ticker 时才挂 rAF；全部离场即停，不留常驻空转。
// ticker 被 CSS 隐藏（display:none）时 clientWidth 为 0，跳过等可见时再判。
function syncThinkTickerScroll(ticker: any, reasoning: any) {
    const seg = ticker.querySelector('.ai-think-ticker-seg') as HTMLElement | null;
    const track = ticker.querySelector('.ai-think-ticker-track') as HTMLElement | null;
    const viewport = ticker.clientWidth;
    if (!seg || !track || !viewport) return;
    const flat = aiThinkTickerFlat(reasoning);
    let state = thinkTickerState.get(ticker);
    if (!state) {
        state = {consumed: '', buf: '', offset: 0, lastTs: 0};
        thinkTickerState.set(ticker, state);
    }
    const delta = aiThinkTickerAppend(state.consumed, flat);
    if (delta === null) {
        state.consumed = flat;
        state.buf = flat;
        state.offset = 0;
        seg.textContent = flat;
    } else if (delta) {
        state.consumed = flat;
        state.buf += delta;
        seg.textContent = state.buf;
    }
    const maxOffset = Math.max(0, thinkTickerTrackWidth(seg, track) - viewport);
    if (thinkTickerReduceMotion()) {
        state.offset = maxOffset;
        track.style.transform = 'translateX(' + (-state.offset).toFixed(1) + 'px)';
        activeThinkTickers.delete(ticker);
        return;
    }
    activeThinkTickers.add(ticker);
    if (!thinkTickerRaf) thinkTickerRaf = requestAnimationFrame(tickThinkTickers);
}

// 流式占位行的顺序对齐：只在顺序真的不同时返回最小的 insertBefore 操作。
// 纯函数（无 DOM），供 ai-tool-cards.test.ts 防回归；顺序不变必须返回空 moves，
// 否则每 80ms 一次的 appendChild 会重启 spinner 动画。
// 执行方式：先 row.remove() 再 box.insertBefore(row, box.children[i] || null)。
export function planLiveRowOrder(current: any, desired: any) {
    const kids = current.slice();
    const moves: any[] = [];
    for (let i = desired.length - 1; i >= 0; i--) {
        if (kids[i] === desired[i]) continue;
        const at = kids.indexOf(desired[i]);
        if (at >= 0) kids.splice(at, 1);
        kids.splice(i, 0, desired[i]);
        moves.push(i);
    }
    const trim = Math.max(0, kids.length - desired.length);
    if (trim) kids.splice(kids.length - trim, trim);
    return {moves, trim, final: kids};
}


// 工具卡头真正指向本地文件的工具：这些卡的 primary 是文件名，可挂「点击打开」超链接。
// list_dir 的 primary 是目录、search_text 是查询词、generate_* 是提示词——都不算文件。
export function toolShowsFileLink(message: any) {
    const n = message && message.name;
    return n === 'read_file' || n === 'read_image' || n === 'write_file' ||
        n === 'edit_file' || n === 'ocr' || n === 'transcribe_audio';
}

// 卡头文件名点击要打开的绝对路径。优先级：执行时记录的目标 > 审批里的落盘绝对路径 >
// 参数里已是绝对路径 > 工作区根 + 卡头相对路径（历史会话 / 执行中兜底）。
// 纯函数，root 由调用方从 getScopeRoot() 传入，便于测试。
export function toolFileOpenTarget(message: any, info: any, root: any) {
    if (!message || !info || info.remote || !info.primary || info.primary === '—') return '';
    if (message.targetPath) return message.targetPath;
    if (message.approval && message.approval.path) return message.approval.path;
    const args = parseJson(message.arguments, {}) || {};
    const raw = aiTextOf(args.path).trim();
    // 限定路径（短名::相对路径）：解析成真实目标再打开。
    // 解析不了（成员被移除 / 越界 / 未知短名）就不给链接——绝不剥前缀回落主目录，
    // 否则历史记录恢复后会指向主目录里的同名文件。
    if (isWorkspaceQualifiedPath(raw)) {
        const resolution = resolveWorkspacePathBinding(String(root || ''), raw, 'file');
        return resolution.code === 'OK' ? resolution.binding.absolutePath : '';
    }
    if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw)) return raw;
    const rel = (info.dir ? info.dir + '/' : '') + info.primary;
    const base = String(root || '').replace(/[\\/]+$/, '');
    return base ? base + '/' + rel : rel;
}


// ===== 审批与询问卡片渲染 =====
/**
 * createAIToolCards 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type AIToolCardsDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 命令审批卡「记住规则」写口（family = 命令族 / exact = 精确命令）。 */
    addCommandApprovalRule: (session: unknown, rule:
        {mode: 'family'; signature: string; cwd: string} |
        {mode: 'exact'; command: string; cwd: string}) => void;
    aiThinkKey: (message: unknown, idx: number, session?: unknown) => string;
    aiThinkLabel: (message: unknown, streaming: boolean) => string;
    appendActions: (wrap: HTMLElement, message: unknown, idx: number, session: unknown) => void;
    approvalTraceNote: (approval: unknown) => string;
    assistantName: () => string;
    backend: Backend;
    copyText: (text: string, label?: string) => unknown;
    currentScopeOf: (session: unknown) => string;
    currentSession: () => SessionLike | null;
    enhanceAIFileRefs: (root: HTMLElement) => void;
    flash: AIFlash;
    genStopJob: (jobId: string) => boolean;
    getScopeRoot: () => string;
    openExternal: (url: string) => void;
    openPlan: (session: unknown) => void;
    /** 对话区异步提问卡点「回答」：把这条待答提问送回底部接管区。 */
    openAsyncAsk: (message: unknown, session: unknown) => void;
    openTargets: (targets: ReadonlyArray<{path: string; line?: number; column?: number}>) => void;
    openWidgetFullscreen: (node: HTMLElement) => void;
    /** ```model 围栏卡片的「预览」：内容区标签页开只读 3D 视图（可旋转缩放）。可缺省。 */
    openModelPreview?: ((code: string, label: string) => unknown) | null;
    persistSessions: () => void;
    /** 读文件正文（不存在的文件返回 exists:false），流式 diff 预览的基线来源。 */
    readOptionalText: (path: string) => Promise<{exists?: boolean; text?: string}>;
    resolveAIImages: (root: HTMLElement) => void;
    scopeRootOf: (session: unknown) => string;
    /** 计划审批卡的「本轮不再提醒」开关（值是空串/会话键，不是布尔）。 */
    setDismissedPlanApproval: (value: string) => void;
    settings: {aiShowThinking?: boolean; aiAlwaysCollapse?: boolean} & Record<string, unknown>;
    streamOf: (session: unknown) => unknown;
    /** 子代理转录（subagents 域持有的 Map；按 agent.key / toolCallId 取该卡片的轮次列表）。 */
    subAgentTranscripts: Map<string, Array<{role: string; name?: string; text?: string}>>;
    submitText: (text: string, images?: null, opts?: {preserveScroll?: boolean}) => Promise<boolean>;
    /** 思考卡折叠状态（跨轮以 thinkKey 记忆；undefined = 用户还没点过）。 */
    thinkFoldState: Map<string, boolean>;
    toggleThink: (el: HTMLElement) => void;
    toolStateText: (message: unknown) => string;
};

export function createAIToolCards(ctx: AIToolCardsDeps) {
    // 独立渲染片段（ai-tool-card-parts.ts）：不碰本文件的状态，只做纯渲染
    const parts = createToolCardParts(ctx);
    const {
        saveWidgetAs,
        renderCommandApprovalBody,
        renderWorktreeApprovalBody,
        renderActionApprovalBody,
        renderEnvAskBody,
        askStateLabel,
        askResultText,
        toolMeta,
        toolPrimary,
        toolFileVerb,
        renderDiffInto,
        renderReadLinesInto,
        codeBlockLanguage,
        setTextIfChanged,
        acceptPlan,
    } = parts;
    const copyText = ctx.copyText;
    const flash = ctx.flash;
    // 可视化卡片「另存为」用：AIEnsureDir + SaveFileChecked 落盘 .cadt/answers/
    // （宿主必传 backend；gen 缩略图等消费点也未做空值兜底，与原行为一致）
    const backend = ctx.backend;
    const openExternal = ctx.openExternal;
    // 可视化卡片「全屏」：复用 AI 面板图片灯箱放大 SVG（经 ai-panel 注入）
    const openWidgetFullscreen = typeof ctx.openWidgetFullscreen === 'function' ? ctx.openWidgetFullscreen : null;
    // ```model 卡片的「预览」：内容区标签页开只读 3D 视图（main.js 的 openModelPreviewTab）
    const openModelPreview = typeof ctx.openModelPreview === 'function' ? ctx.openModelPreview : null;
    // 打开文件并跳行（main.js 的 openTargets，经 ai-panel 透传）：read_file 卡路径超链接用
    const openTargets = typeof ctx.openTargets === 'function' ? ctx.openTargets : null;
    // submit_plan 工具卡「查看计划」：已批准开 .cadt/plan/ 的真文件，未批准开虚拟只读预览
    const openPlan = typeof ctx.openPlan === 'function' ? ctx.openPlan : null;
    const settings = ctx.settings;
    // 助手展示名（ai-panel 注入）：气泡角色标签跟随个性化命名，默认名时仍是「AI」行径不变
    const assistantName = typeof ctx.assistantName === 'function' ? ctx.assistantName : () => 'AI';
    const getScopeRoot = ctx.getScopeRoot;
    // 会话根（批次 B，ai-panel 注入 sessionScopeRoot）：计划审批记规则 / 判 risky 都按会话根，
    // 不按「用户此刻显示的窗口工作区」。未注入时回落 getScopeRoot（旧行为）。
    const scopeRootOf = typeof ctx.scopeRootOf === 'function' ? ctx.scopeRootOf : null;
    const currentSession = ctx.currentSession;
    const currentScopeOf = ctx.currentScopeOf;
    const persistSessions = ctx.persistSessions;
    const submitText = ctx.submitText;
    const streamOf = ctx.streamOf;
    const addCommandApprovalRule = ctx.addCommandApprovalRule;
    const appendActions = ctx.appendActions;
    const aiThinkKey = ctx.aiThinkKey;
    const aiThinkLabel = ctx.aiThinkLabel;
    const resolveAIImages = ctx.resolveAIImages;
    // 文件引用链接（ai-panel 的 enhanceAIFileRefs）：inline code 里的工作区文件路径 → 可点击链接
    const enhanceAIFileRefs = typeof ctx.enhanceAIFileRefs === 'function' ? ctx.enhanceAIFileRefs : null;
    const toggleThink = ctx.toggleThink;
    const toolStateText = ctx.toolStateText;
    const approvalTraceNote = ctx.approvalTraceNote;
    const thinkFoldState = ctx.thinkFoldState;
    // 工具卡折叠偏好（toolCallId -> collapsed）。**本模块是唯一所有者**（S0-1 从宿主闭包迁入）：
    // 手动展开/收起后要跨重渲保留，否则一轮内每次新输出触发全量重建都会把卡片折叠回去。
    // 读写都只在下面的工具卡渲染里，宿主原先只是把它传进来。
    const toolFoldState = new Map();
    // 已结算提问卡在引用块样式下的开合偏好（toolCallId -> 是否收起）。与 toolFoldState 同口径：
    // 本模块是唯一所有者；未记录时默认收起（仅引用块样式生效，胶囊样式不参与开合）。
    const askFoldState = new Map();
    const subAgentTranscripts = ctx.subAgentTranscripts;
    const setDismissedPlanApproval = ctx.setDismissedPlanApproval;

    // saveWidgetAs 可视化卡片「另存为」：用户主动动作，不走 write_file 审批链。
    // 写工作区 .cadt/answers/<slug>.<ext>（父目录自动创建）；与 answer-me-with-html 落盘区共用。


    // 隔离工作区动作（worktree_manage 的 create / discard）：已裁决后的结果态。
    // 没有 diff / 逐文件列表，只在工具卡里给一句结果；完整审批过程在 composer 接管卡。

    // 通用动作审批（危险设置 / 装删插件）：已裁决后只给一句结果，完整过程在 composer 接管卡。

    // 审批卡的路径显示口径：附加目录成员显示限定名（api::src/x.json），
    // 真实绝对路径仍由 approval.path 承载（悬停提示 + 跳转目标）。
    // 主目录与工作区外路径返回空串 → 卡片沿用旧显示，逐字不变。
    function approvalPathLabel(approval: any): string {
        const abs = String((approval && approval.path) || '');
        if (!abs) return '';
        const root = (scopeRootOf && scopeRootOf(currentSession())) || getScopeRoot();
        return workspaceMemberLabel(root, abs) || '';
    }

    function renderApprovalBody(container: any, message: any, approval: any, opts: any) {
        if (approval.state === 'pending') {
            ctx.ui.renderPendingApprovalPlaceholder(container, approval);
            return;
        }
        if (approval.kind === 'command') {
            renderCommandApprovalBody(container, message, approval);
            return;
        }
        if (approval.kind === 'patch') {
            ctx.ui.renderPatchApprovalBody(container, message, approval);
            return;
        }
        if (approval.kind === 'worktree') {
            renderWorktreeApprovalBody(container, message, approval);
            return;
        }
        if (approval.kind === 'action') {
            renderActionApprovalBody(container, message, approval);
            return;
        }
        if (approval.kind === 'orchestration') {
            const result = document.createElement('div');
            result.className = 'ai-approval-result ' + approval.state;
            result.textContent = approval.state === 'approved'
                ? (message.content || '编排计划已批准')
                : (approval.state === 'denied' ? '已取消本次编排' : '编排计划已取消');
            container.appendChild(result);
            return;
        }
        // skipMeta：工具卡头部已带路径与 diff 统计时，正文不再重复
        if (!(opts && opts.skipMeta)) {
            const meta = document.createElement('div');
            meta.className = 'ai-approval-meta';
            const path = document.createElement('span');
            path.className = 'ai-approval-path';
            // 附加目录的成员显示限定名（api::src/x.json），真实绝对路径挂悬停提示；
            // 主目录与工作区外路径保持旧显示，逐字不变。
            path.textContent = approvalPathLabel(approval) || approval.relPath || approval.path;
            path.dataset.tip = approval.path || '';
            // diff 统计只有写类审批才有（read 审批如 list_dir / read_file 没有 added/removed，
            // 直接拼会出「+undefined −undefined」）；与头部统计的判定保持一致。
            if (approval.added || approval.removed) {
                const stat = document.createElement('span');
                stat.className = 'ai-approval-stat';
                const add = document.createElement('span');
                add.className = 'add';
                add.textContent = '+' + approval.added;
                const del = document.createElement('span');
                del.className = 'del';
                del.textContent = '−' + approval.removed;
                stat.append(add, del);
                if (approval.newFile) {
                    const tag = document.createElement('span');
                    tag.className = 'ai-approval-tag';
                    tag.textContent = '新文件';
                    stat.appendChild(tag);
                }
                meta.append(path, stat);
            } else {
                meta.append(path);
            }
            container.appendChild(meta);
        }

        if (approval.dirty) {
            const warn = document.createElement('div');
            warn.className = 'ai-approval-warn';
            warn.textContent = '该文件在编辑器中存在未保存修改；应用后不会自动重载，请手动重新加载。';
            container.appendChild(warn);
        }

        if (approval.outOfWorkspace) {
            // 工作区外提示：写卡可记住、删除卡不提供记住，文案分开
            const note = document.createElement('div');
            note.className = 'ai-approval-more';
            note.textContent = approval.kind === 'delete'
                ? '该条目在工作区外；应用数据目录不受此影响，始终拒绝删除。'
                : '该文件在工作区外。批准仅对这一个文件生效' +
                    '（可勾选记住，免下次再问）；应用数据目录始终拒绝写入。';
            container.appendChild(note);
        }

        if (approval.diff && approval.diff.length) {
            renderDiffInto(container, approval);
            if (approval.truncated) {
                const more = document.createElement('div');
                more.className = 'ai-approval-more';
                more.textContent = '…（diff 预览已截断）';
                container.appendChild(more);
            }
        }

        if (approval.state === 'pending') {
            const options = document.createElement('div');
            options.className = 'ai-approval-remember';
            const sessionLabel = document.createElement('label');
            const sessionBox = document.createElement('input');
            sessionBox.type = 'checkbox';
            sessionBox.dataset.aiRemember = 'session';
            sessionLabel.append(sessionBox, document.createTextNode(' 本会话允许此文件'));
            const alwaysLabel = document.createElement('label');
            const alwaysBox = document.createElement('input');
            alwaysBox.type = 'checkbox';
            alwaysBox.dataset.aiRemember = 'always';
            alwaysLabel.append(alwaysBox, document.createTextNode(' 总是允许此文件'));
            options.append(sessionLabel, alwaysLabel);
            container.appendChild(options);

            const actions = document.createElement('div');
            actions.className = 'ai-approval-actions';
            const deny = Button({label: '放弃'});
            deny.dataset.aiApprove = 'deny';
            const apply = Button({label: '应用', variant: 'primary'});
            apply.dataset.aiApprove = 'apply';
            actions.append(deny, apply);
            container.appendChild(actions);
        } else {
            const result = document.createElement('div');
            result.className = 'ai-approval-result ' + approval.state;
            // 读类审批（read_file / 列目录 / 搜索起点）没有「更改」可应用，文案按读取措辞；
            // 删除审批按回收站措辞（delete_path）
            const readKind = approval.kind === 'read';
            const deleteKind = approval.kind === 'delete';
            const approvedText = toolIsLive(message)
                ? (readKind ? '正在读取…' : (deleteKind ? '正在删除…' : '正在应用更改…'))
                : (readKind ? '已授权读取' : (deleteKind ? (approval.permanent ? '已彻底删除（不进回收站）' : '已移入回收站') : '已应用更改')) + approvalTraceNote(approval);
            result.textContent = approval.state === 'approved'
                ? approvedText
                : approval.state === 'denied'
                    ? (readKind ? '已拒绝，未读取' : (deleteKind ? '已取消，未删除' : '已放弃，文件未修改'))
                    : (approval.state === 'failed'
                        ? ((deleteKind ? '删除失败：' : '应用失败：') + (approval.error || (deleteKind ? '删除条目失败' : '写入文件失败')))
                        : '审批已取消');
            container.appendChild(result);
            if (message.content) {
                const output = document.createElement('div');
                output.className = 'ai-approval-output';
                output.textContent = message.content;
                container.appendChild(output);
            }
        }
    }




    function renderAskCard(wrap: any, message: any, session?: any) {
        const ask = message.ask;
        const card = document.createElement('div');
        card.className = 'ai-ask-card ' + ask.state;
        const head = document.createElement('div');
        head.className = 'ai-ask-head';
        const icon = document.createElement('span');
        icon.className = 'ai-ask-icon';
        icon.innerHTML = iconSvg('question', 16);
        const title = document.createElement('span');
        title.className = 'ai-ask-title';
        title.textContent = askQuoteTitle(ask);
        const state = document.createElement('span');
        state.className = 'ai-ask-state';
        state.textContent = askStateLabel(ask);
        head.append(icon, title, state);
        card.appendChild(head);
        if (ask.state === 'pending') {
            if (ask.async === true) {
                // 非阻塞提问：模型不等，问题整张列在消息流里（同样带强调描边）。作答仍在底部
                // 提问卡——流式期间消息流整块重建，内联输入会丢焦点、打断输入法。
                const list = document.createElement('div');
                list.className = 'ai-ask-body';
                ask.questions.forEach((question: any, index: any) => {
                    const record = document.createElement('div');
                    record.className = 'ai-ask-record';
                    const text = document.createElement('div');
                    text.className = 'ai-ask-question';
                    text.textContent = (ask.questions.length > 1 ? (index + 1) + '. ' : '') + question.question;
                    record.appendChild(text);
                    list.appendChild(record);
                });
                card.appendChild(list);
                const actions = document.createElement('div');
                actions.className = 'ai-approval-actions';
                const answer = Button({label: '回答', variant: 'primary'});
                answer.addEventListener('click', () => ctx.openAsyncAsk(message, session));
                actions.appendChild(answer);
                card.appendChild(actions);
            } else {
                // 待回答不参与折叠：倒计时 / 跳过 / 提交都在底部接管区，消息流里保持带强调描边的整卡。
                const pending = document.createElement('div');
                pending.className = 'ai-ask-question';
                pending.textContent = '等待在底部输入框回答…';
                card.appendChild(pending);
            }
            wrap.appendChild(card);
            return;
        }
        // 引用块样式（aiToolChainStyle='quote'）：已结算提问压成过程里的一步——
        // 收起行（图标 / 动词 / 问题 / 尾部摘要 / 箭头）+ 展开详情（原卡片正文）。
        // 两种样式共用同一份 DOM：收起行在胶囊样式下 display:none、正文照旧；开合只切
        // quote-collapsed 类，切样式只换面板 class，不重绘。手动开合按 toolCallId 记忆
        //（同 toolFoldState），重渲染 / 流式追加不回弹；默认收起。
        const quoteHead = createButton({label: askQuoteTitle(ask), appearance: 'plain', className: 'ai-ask-quote-head'});
        quoteHead.textContent = '';
        const quoteIcon = document.createElement('span');
        quoteIcon.className = 'ai-ask-icon';
        quoteIcon.innerHTML = iconSvg('question', 14);
        const quoteLabel = document.createElement('span');
        quoteLabel.className = 'ai-ask-quote-label';
        quoteLabel.textContent = askQuoteTitle(ask);
        const quoteQuestion = document.createElement('span');
        quoteQuestion.className = 'ai-ask-quote-q';
        quoteQuestion.textContent = askQuoteFirstQuestion(ask);
        const tail = askQuoteTail(ask);
        const quoteTail = document.createElement('span');
        quoteTail.className = 'ai-ask-quote-tail' +
            (tail.tone === 'state' ? ' is-state' : '') + (tail.tone === 'warn' ? ' is-warn' : '');
        if (tail.prefix) {
            const key = document.createElement('span');
            key.className = 'k';
            key.textContent = tail.prefix;
            quoteTail.appendChild(key);
        }
        if (tail.value) {
            const value = document.createElement('span');
            value.className = 'v';
            value.textContent = tail.value;
            quoteTail.appendChild(value);
        }
        const chev = document.createElement('span');
        chev.className = 'ai-ask-quote-chev';
        chev.innerHTML = iconSvg('chevron-down');
        quoteHead.append(quoteIcon, quoteLabel, quoteQuestion, quoteTail, chev);
        const foldKey = message.toolCallId ? String(message.toolCallId) : '';
        const syncQuoteFold = () => {
            quoteHead.setAttribute('aria-expanded', String(!card.classList.contains('quote-collapsed')));
        };
        const storedFold = foldKey ? askFoldState.get(foldKey) : undefined;
        card.classList.toggle('quote-collapsed', storedFold !== undefined ? storedFold : true);
        syncQuoteFold();
        quoteHead.addEventListener('click', () => {
            card.classList.toggle('quote-collapsed');
            if (foldKey) askFoldState.set(foldKey, card.classList.contains('quote-collapsed'));
            syncQuoteFold();
        });
        card.appendChild(quoteHead);

        // 卡片正文（原整卡内容）：胶囊样式直接展示；引用块样式里是展开后的详情块
        const body = document.createElement('div');
        body.className = 'ai-ask-body';
        ask.questions.forEach((question: any, index: any) => {
            const block = document.createElement('div');
            block.className = 'ai-ask-record';
            const q = document.createElement('div');
            q.className = 'ai-ask-question';
            q.textContent = (ask.questions.length > 1 ? (index + 1) + '. ' : '') + question.question;
            block.appendChild(q);
            if (question.detail) {
                const detail = document.createElement('div');
                detail.className = 'ai-ask-detail';
                detail.textContent = question.detail;
                block.appendChild(detail);
            }
            const answer = (ask.answers || []).find((item: any) => item.id === question.id) || {};
            const lines: any[] = [];
            if (answer.selected && answer.selected.length) lines.push('选择：' + answer.selected.join('、'));
            if (answer.custom) lines.push('补充：' + answer.custom);
            const answerEl = document.createElement('div');
            answerEl.className = 'ai-ask-answer' + (lines.length ? '' : ' empty');
            answerEl.textContent = lines.length ? lines.join('；') : '未回答';
            block.appendChild(answerEl);
            body.appendChild(block);
        });
        const note = askResultText(ask);
        if (note) {
            const result = document.createElement('div');
            result.className = 'ai-ask-result';
            result.textContent = note;
            body.appendChild(result);
        }
        card.appendChild(body);
        wrap.appendChild(card);
    }

// ===== 工具元数据表 =====
    // 工具卡 ZCode 风格：动词 + 图标 + 主参数（文件名/路径/命令）+ 目录 + diff 统计 + 状态
    // 每个动作使用独立图标，便于一眼区分「读取 / 搜索 / 写入」等不同操作。



    // diff 视图（带行号：− 行显示旧行号，+/空白行显示新行号；行号取 preview 里
    // 按完整 diff 算好的真实文件行号，旧会话没有该字段时退回从 1 连数）

    // read_file 按行读取片段：与 diff 同款的「背景框 + 行号列 + 代码列」结构，
    // 让读取内容和 edit_file 的 diff 在视觉语义上一致——都是代码块，不是摊在卡片上的裸文本。
    // 正文每行形如「右对齐行号<TAB>代码」（见 ai-file-tools.readWindowOf），末尾可能有截断提示。

    // session：这张卡属于哪个会话（渲染目标会话，不一定是面板当前查看的会话）。
    // 支线对话标签页复用同一套渲染，卡内动作（查看计划）必须按它取，不能用 currentSession。
    function renderToolMessage(wrap: any, message: any, options: any, session: any) {
        if (message.ask) {
            renderAskCard(wrap, message, session);
            return;
        }
        const card = document.createElement('div');
        const approval = message.approval;
        const envAsk = message.envAsk;
        const isCommand = message.name === 'run_command' || message.name === 'background_command';
        // 读取卡：路径名即超链接（点击在标签页打开并跳到读取起始行）。按行读取（startLine/endLine）
        // 额外支持展开折叠——正文显示带行号的内容片段，让用户直接核对 AI 读了哪几行。
        const isRead = message.name === 'read_file';
        let readLineRange = '';
        if (isRead) {
            try {
                const args = parseJson(message.arguments, {}) || {};
                const s = Math.round(Number(args.startLine));
                if (Number.isFinite(s) && s > 0) {
                    const e = Math.round(Number(args.endLine));
                    readLineRange = Number.isFinite(e) && e > 0 ? s + '-' + e : s + '-';
                }
            } catch (e) {}
        }
        const isReadLines = !!readLineRange;
        // 内置技能卡：内容只注入模型上下文，不向用户展示（识别结果首行的来源标注「（内置）」，
        // 该文案来自 ai-panel skillSourceLabel('builtin') 单一来源）；工作区/用户技能照常可展开
        const isBuiltinSkill = message.name === 'skill_use' &&
            /^技能：[^\n]*（内置）/.test(aiTextOf(message.content));
        const agentRunning = message.name === 'spawn_agent' && message.agent && message.agent.state === 'running';
        const bgRunning = message.name === 'background_command' && message.bg && message.bg.state === 'running';
        // 同一条消息既要驱动 spinner / 「执行中…」文案，又要驱动卡片状态色：
        // 统一走 toolIsLive（interrupted 优先），别再用裸 status === 'running'。
        const live = toolIsLive(message);
        const cardState = blockedToolLabel(message.content) ? 'error' : (agentRunning || bgRunning || live) ? 'running' : (message.interrupted ? 'done' : (message.status || 'done'));
        card.className = 'ai-tool-card ' + cardState + (approval ? ' has-approval' : '') + (envAsk ? ' has-approval' : '') + (isCommand ? ' command' : '') + (message.name === 'spawn_agent' ? ' agent' : '') + (message.interrupted ? ' interrupted' : '');
        if ((approval && approval.state === 'pending') || (envAsk && envAsk.state === 'pending')) card.classList.add('approval-pending');
        // 引用块样式（aiToolChainStyle='quote'）下可压平成「一行一步」的卡。
        // 只有**待处理**的审批 / Env 询问必须留壳（按钮与勾选项压平就没法点）；已处理完的
        // 写 / 改 / 删卡照样是一步——「已应用」那行不该永远是个胶囊（作者反馈）。
        // 子代理卡（实时转录）与生成卡（缩略图条）带大块交互内容，压平会丢信息，保持卡片外观。
        const approvalPending = !!(approval && approval.state === 'pending');
        const envPending = !!(envAsk && envAsk.state === 'pending');
        if (!approvalPending && !envPending && message.name !== 'spawn_agent' && !message.gen) card.classList.add('chain-row');
        wrap.appendChild(card);
        // 没有可展开正文的卡（只有「执行中…」/「（无输出）」这类状态占位）不摆折叠箭头：
        // 箭头展开只有一行字，头部状态徽标已经把话说完了。赋值点见下方的通用分支。
        let statusOnlyBody = false;
        const head = document.createElement('div');
        head.className = 'ai-tool-head';
        const toggle = Button({label: '展开工具输出', appearance: 'plain', className: 'ai-tool-head-toggle'});
        toggle.textContent = '';
        head.appendChild(toggle);
        const syncHeadAria = () => {
            toggle.hidden = (isRead && !isReadLines) || isBuiltinSkill || statusOnlyBody;
            if (toggle.hidden) return;
            const expanded = !card.classList.contains('collapsed');
            toggle.setAttribute('aria-expanded', String(expanded));
            toggle.setAttribute('aria-label', (expanded ? '收起' : '展开') + '工具输出：' + meta.verb + (quoteName ? ' ' + quoteName : ''));
        };
        const chev = document.createElement('span');
        chev.className = 'ai-tool-chev';
        chev.innerHTML = iconSvg('chevron-down');
        // 动作词 + 图标 + 主参数（ZCode 风格）
        const meta = toolMeta(message.name, approval);
        const info = toolPrimary(message);
        const quoteName = quoteStepPrimary(String(message.name || ''), String(info.primary || ''));
        const icon = document.createElement('span');
        icon.className = 'ai-tool-icon';
        icon.innerHTML = iconSvg(meta.icon, 14);
        const verb = document.createElement('span');
        verb.className = 'ai-tool-verb';
        verb.textContent = meta.verb;
        // 执行中：头部最前放旋转加载图标（替代旧 border-left 指示）
        // 相位以消息对象为键：refreshToolWrap / ctx.ui.renderMessages 整卡重建后接着转，不回弹。
        if (live) {
            head.appendChild(makeToolSpinner(cardSpinStart, message));
        }
        head.append(chev, icon, verb);
        if ((isRead && !isReadLines) || isBuiltinSkill) chev.remove(); // 无展开功能，折叠箭头不出现（按行读取卡保留箭头）
        if (toolFileVerb(message) && info.primary && info.primary !== '—' && !info.remote) {
            head.appendChild(createFileIcon(info.primary, 'ai-tool-fileicon'));
        }
        if (info.primary) {
            // 文件链接和折叠键是同级按钮，按 Enter 打开文件不触发折叠。
            // 根用**会话根**（harness 下与窗口根不同）：限定名的反查要按会话所在工作区找成员快照
            const cardRoot = (scopeRootOf && scopeRootOf(currentSession())) ||
                (typeof getScopeRoot === 'function' ? getScopeRoot() : '');
            const target = toolShowsFileLink(message) && !info.remote && openTargets
                ? toolFileOpenTarget(message, info, cardRoot) : '';
            if (target && openTargets) {
                const primary = Button({label: String(info.primary).trim() || '打开文件', appearance: 'plain',
                    className: 'ai-tool-primary ai-tool-link', tip: '点击打开文件' + (Number(message.targetLine) > 1 ? '（跳到读取起始行）' : ''),
                    onClick: e => {
                        e.stopPropagation();
                        openTargets([{path: target, line: Number(message.targetLine) || 1, column: 0}]);
                    },
                });
                head.appendChild(primary);
            } else {
                const primary = document.createElement('span');
                primary.className = 'ai-tool-primary';
                primary.textContent = info.primary;
                head.appendChild(primary);
                if (quoteName !== info.primary) {
                    primary.classList.add('ai-step-card-only');
                    if (quoteName) {
                        const short = document.createElement('span');
                        short.className = 'ai-tool-primary ai-step-quote-only';
                        short.textContent = quoteName;
                        head.appendChild(short);
                    }
                }
            }
        }
        if (info.range) {
            // read_file 按行读取的行范围徽标：一眼看出这次读的是哪段，不是整个文件
            const range = document.createElement('span');
            range.className = 'ai-tool-tag';
            range.textContent = '行 ' + info.range;
            range.dataset.tip = '按行读取：第 ' + info.range.replace('–', ' 到 ') + ' 行';
            head.appendChild(range);
        }
        if (isBuiltinSkill) {
            // 内置技能卡没有正文（内容只进模型上下文），徽标替代原来的 hover 说明
            const tag = document.createElement('span');
            tag.className = 'ai-tool-tag';
            tag.textContent = '内置';
            head.appendChild(tag);
        }
        if (message.name === 'submit_plan' && openPlan) {
            // 计划的对话区唯一入口：点开虚拟只读预览（未批准）或 .cadt/plan/ 文件（已批准）
            const view = Button({label: '查看计划', appearance: 'plain', className: 'ai-tool-plan-open',
                tip: '在标签页查看这份计划（未批准为只读预览，批准后是工作区文件）'});
            view.addEventListener('click', (e) => {
                e.stopPropagation(); // 别冒泡到卡头的折叠 toggle
                openPlan(session || currentSession());
            });
            head.appendChild(view);
        }
        if (info.dir) {
            const dir = document.createElement('span');
            dir.className = 'ai-tool-dir';
            dir.textContent = info.dir;
            dir.dataset.tip = info.dir;
            head.appendChild(dir);
        }
        if (approval && toolFileVerb(message) && message.name !== 'read_file' && (approval.added || approval.removed)) {
            const add = document.createElement('span');
            add.className = 'ai-tool-stat add';
            add.textContent = '+' + approval.added;
            const del = document.createElement('span');
            del.className = 'ai-tool-stat del';
            del.textContent = '−' + approval.removed;
            head.append(add, del);
        } else if (message.name === 'edit_file' && live) {
            // 执行中（审批/落盘前）approval 还没挂：edit_file 参数此时已完整，
            // oldString → newString 直接精确算 ±，不必等审批走完（键名是 camelCase）
            try {
                const input = parseJson(message.arguments, {});
                if (typeof input.oldString === 'string' && typeof input.newString === 'string') {
                    const ops = computeLineDiff(input.oldString, input.newString);
                    let added = 0;
                    let removed = 0;
                    for (const op of ops) {
                        if (op.t === '+') added++;
                        else if (op.t === '-') removed++;
                    }
                    if (added || removed) {
                        const add = document.createElement('span');
                        add.className = 'ai-tool-stat add';
                        add.textContent = '+' + added;
                        const del = document.createElement('span');
                        del.className = 'ai-tool-stat del';
                        del.textContent = '−' + removed;
                        head.append(add, del);
                    }
                }
            } catch (e) {}
        }
        // 命令耗时徽标（run_command 完成后 Go 回传的 durationMs 暂存在消息上）：
        // 贴右侧状态字左边（.duration 的 auto margin 吃掉中间空隙，状态字让位成固定间距）。
        const durationText = formatCommandDuration(message.durationMs);
        if (durationText) {
            const dur = document.createElement('span');
            dur.className = 'ai-tool-stat duration';
            dur.textContent = durationText;
            head.appendChild(dur);
        }
        const state = document.createElement('span');
        state.className = 'ai-tool-state';
        state.textContent = toolStateText(message);
        head.append(state);
        const outcome = quoteStepOutcome(message, state.textContent);
        card.dataset.stepTone = outcome.tone;
        if (state.textContent !== outcome.label) {
            state.classList.add('ai-step-card-only');
            const alt = document.createElement('span');
            alt.className = 'ai-tool-state ai-step-quote-only';
            alt.textContent = outcome.label;
            head.appendChild(alt);
        }
        if ((!isRead || isReadLines) && !isBuiltinSkill) {
            head.addEventListener('click', () => {
                if (statusOnlyBody) return; // 无正文可展开，别把它当折叠开关
                card.dataset.userToggled = '1';
                card.classList.toggle('collapsed');
                if (message.toolCallId) toolFoldState.set(message.toolCallId, card.classList.contains('collapsed'));
                if (!card.classList.contains('collapsed')) ensureBody();
                syncHeadAria();
            });
        }
        const body = document.createElement('div');
        body.className = 'ai-tool-body';
        // ── 折叠态懒渲染（2026-12-19）──────────────────────────────────────────
        // 默认折叠的卡先不填 body：行号行 / diff 行一卡几千节点，历史会话整屏重建时是大头。
        // 「状态占位」与默认折叠态只依赖消息字段，在填 body 之前先算好；展开时由 ensureBody
        // 按下面同一分支现填（body 元素本身一直在，只是空着，视觉结果与原先「建完再折起」一致）。
        let bodyText = '';
        const inlineText = String(message.content == null ? '' : message.content);
        if (isRead && isReadLines) {
            const nl = inlineText.indexOf('\n\n');
            bodyText = nl >= 0 ? inlineText.slice(nl + 2) : inlineText;
            statusOnlyBody = !bodyText.trim();
        } else if (!(message.name === 'spawn_agent' && message.agent) && !approval && !envAsk
            && !isCommand && !message.gen && !isBuiltinSkill && !isRead) {
            // 只剩状态占位（执行中 / 无输出）就不是「可展开的正文」：不建 body、不摆箭头。
            // 等它真出内容时（如 wait_agent 返回结算）下一次渲染会带上 body 与箭头。
            statusOnlyBody = !inlineText.trim();
        }
        const pendingApproval = (approval && approval.state === 'pending') || (envAsk && envAsk.state === 'pending');
        if (!pendingApproval) {
            // 终端命令默认只显示一行摘要（命令 + 状态），点击展开完整输出。
            if (isCommand) card.classList.add('collapsed');
            // 文件写入/编辑卡全程折叠（running 也不展开）：running 展开显示「执行中…」body、
            // 完成瞬间折起——卡高度突变把消息区与旁边布局顶得一跳（用户看到的就是这个闪，
            // 不是 spinner）。error 在胶囊卡片下仍默认展开便于看失败原因；状态在头部徽标上始终可见。
            const fileToolCard = message.name === 'write_file' || message.name === 'edit_file';
            if (fileToolCard) card.classList.add('collapsed');
            // 引用块样式（一行一步）失败卡也默认收起（作者 2026-12-19）：头部红字「失败」已给出信号，
            // 错误详情点一下展开再看，别让一整行报错把步骤链撑开。
            const collapseError = message.status === 'error' && settings.aiToolChainStyle === 'quote';
            if ((!isRead || isReadLines) && !isBuiltinSkill && !fileToolCard && !live
                && (message.status !== 'error' || collapseError) && !statusOnlyBody) card.classList.add('collapsed');
            // 生成卡：进行中或已有产物时不默认折叠（缩略图是主要反馈）；用户手动折叠过的仍以其偏好为准
            if (message.gen && (message.gen.status === 'running' || (message.gen.files || []).length)) {
                card.classList.remove('collapsed');
            }
            // 用户手动展开/收起过的卡片以偏好为准，覆盖上面的默认折叠规则。
            if ((!isRead || isReadLines) && !isBuiltinSkill && !statusOnlyBody && message.toolCallId) {
                const storedFold = toolFoldState.get(message.toolCallId);
                if (storedFold !== undefined) card.classList.toggle('collapsed', storedFold);
            }
        }
        let bodyFilled = false;
        const fillBody = () => {
        if (message.name === 'spawn_agent' && message.agent) {
            // 子代理卡片：能力面 + 任务 + 轮次用时 + 实时转录（内存态）/ 最终摘要
            const agent = message.agent;
            const task = document.createElement('div');
            task.className = 'ai-agent-task';
            task.textContent = agent.task || '';
            body.appendChild(task);
            // 能力面一行（能力快照方案 §12.1 回执的 UI 化）：preset + 沙箱档派出时定死，
            // 直接印在卡片上——派单回执原文只回给模型，人看卡片这一行就够了
            const capability = document.createElement('div');
            capability.className = 'ai-agent-meta';
            capability.textContent = spawnCapabilityText(agent);
            body.appendChild(capability);
            // 后台派单：结束时机独立于主回合，卡片上明确「不阻塞、完成才通知」
            if (agent.state === 'running' && agent.mode === 'background') {
                const tip = document.createElement('div');
                tip.className = 'ai-agent-bg-tip';
                tip.textContent = '后台运行中 · 完成后会自动通知主代理，期间主代理继续其他工作';
                body.appendChild(tip);
            }
            const transcript = subAgentTranscripts.get(agent.key || message.toolCallId);
            if (transcript && transcript.length) {
                const list = document.createElement('div');
                list.className = 'ai-agent-transcript';
                for (const entry of transcript.slice(-40)) {
                    const item = document.createElement('div');
                    item.className = 'ai-agent-entry ' + entry.role;
                    const tag = document.createElement('span');
                    tag.className = 'ai-agent-entry-tag';
                    tag.textContent = entry.role === 'tool' ? (entry.name || '工具') : '子代理';
                    const text = document.createElement('span');
                    text.className = 'ai-agent-entry-text';
                    text.textContent = entry.text || '';
                    item.append(tag, text);
                    list.appendChild(item);
                }
                body.appendChild(list);
            } else if (agent.state !== 'running') {
                const archived = document.createElement('div');
                archived.className = 'ai-agent-archived';
                archived.textContent = '子对话已归档（不随会话持久化）';
                body.appendChild(archived);
            }
            if (agent.state !== 'running' && agent.summary) {
                const meta = document.createElement('div');
                meta.className = 'ai-agent-meta';
                meta.textContent = (agent.depth >= 1 ? agentLevelText(agent.depth) + ' · ' : '') +
                    '轮次 ' + (agent.rounds || 0) + ' · 用时 ' + Math.round((agent.ms || 0) / 1000) + 's' +
                    (agent.tokens ? ' · ' + agent.tokens + ' tokens' : '') +
                    (agent.state === 'error' ? ' · 失败' : (agent.state === 'stopped' ? ' · 已停止' : ''));
                const summary = document.createElement('div');
                summary.className = 'ai-agent-summary';
                summary.textContent = agent.summary;
                body.append(meta, summary);
            }
        } else if (approval) {
            body.classList.add('ai-tool-approval-body');
            // 已执行的写文件/编辑：头部已带路径与 diff 统计，正文只渲染 diff 视图
            renderApprovalBody(body, message, approval, {skipMeta: message.name === 'write_file' || message.name === 'edit_file'});
        } else if (envAsk) {
            body.classList.add('ai-tool-approval-body');
            renderEnvAskBody(body, message, envAsk);
        } else if (isCommand) {
            // $ 命令块（长命令折叠「展开命令」）+ 输出
            let command = '';
            try {
                command = aiTextOf(parseJson(message.arguments, {}).command).trim();
            } catch (e) {}
            if (command) {
                const cmdLine = document.createElement('div');
                cmdLine.className = 'ai-cmd-line';
                const dollar = document.createElement('span');
                dollar.className = 'ai-cmd-dollar';
                dollar.textContent = '$';
                const cmdText = document.createElement('span');
                cmdText.className = 'ai-cmd-text';
                cmdText.textContent = command;
                cmdText.dataset.tip = command;
                cmdLine.append(dollar, cmdText);
                // 仅对已落下的命令卡生效；待批命令仍由上面的审批区显示原始操作。
                const compact = hasSensitiveStepArgs(command);
                if (compact) {
                    cmdLine.classList.add('ai-step-card-only');
                    const line = document.createElement('div');
                    line.className = 'ai-step-quote-only';
                    line.textContent = '$ ' + quoteName + ' …（参数已隐藏）';
                    body.appendChild(line);
                }
                if (command.length > 120 || /\n/.test(command)) {
                    cmdLine.classList.add('clamped');
                    const more = Button({label: '展开命令', appearance: 'plain', className: 'ai-cmd-more'});
                    if (compact) more.classList.add('ai-step-card-only');
                    more.setAttribute('aria-expanded', 'false');
                    more.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const clamped = cmdLine.classList.toggle('clamped');
                        more.setAttribute('aria-expanded', String(!clamped));
                        more.textContent = clamped ? '展开命令' : '收起命令';
                    });
                    body.append(cmdLine, more);
                } else {
                    body.appendChild(cmdLine);
                }
            }
            const output = document.createElement('div');
            output.className = 'ai-cmd-output';
            output.textContent = message.content || (live ? '执行中…' : '（无输出）');
            body.appendChild(output);
            // 后台命令：命令下方实时追加输出（cmd-out 广播驱动；重新渲染时从 bgLog 恢复）
            if (message.name === 'background_command') {
                const live = document.createElement('div');
                live.className = 'ai-cmd-output ai-bg-live';
                live.textContent = message.bgLog || '（等待输出…）';
                body.appendChild(live);
            }
        } else if (message.gen) {
            // 生成任务卡（generate_image / generate_video）：提示词块 + 进度行 + 停止钮 + 参考图行 + 产物缩略图条
            // 头部主参数只有 60 字摘要，完整提示词放展开正文（长文折叠，同命令卡模式）
            let genPrompt = '';
            try {
                genPrompt = aiTextOf(parseJson(message.arguments, {}).prompt).trim();
            } catch (e) {}
            if (genPrompt) {
                const promptLine = document.createElement('div');
                promptLine.className = 'ai-cmd-line ai-gen-prompt';
                const promptText = document.createElement('span');
                promptText.className = 'ai-cmd-text';
                promptText.textContent = genPrompt;
                promptLine.appendChild(promptText);
                if (genPrompt.length > 120 || /\n/.test(genPrompt)) {
                    promptLine.classList.add('clamped');
                    const more = Button({label: '展开提示词', appearance: 'plain', className: 'ai-cmd-more'});
                    more.setAttribute('aria-expanded', 'false');
                    more.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const clamped = promptLine.classList.toggle('clamped');
                        more.setAttribute('aria-expanded', String(!clamped));
                        more.textContent = clamped ? '展开提示词' : '收起提示词';
                    });
                    body.append(promptLine, more);
                } else {
                    body.appendChild(promptLine);
                }
            }
            const gen = message.gen;
            const statusLine = document.createElement('div');
            statusLine.className = 'ai-gen-status' + (gen.status === 'running' ? ' running' : '') + (gen.status === 'failed' ? ' failed' : '');
            if (gen.status === 'running') statusLine.textContent = '生成中 · ' + (gen.progressText || '…');
            else if (gen.status === 'failed') statusLine.textContent = '失败 · ' + (gen.error || '未知原因');
            else if (gen.status === 'stopped') statusLine.textContent = '已停止';
            else statusLine.textContent = '已完成';
            body.appendChild(statusLine);
            if (gen.status === 'running' && typeof ctx.genStopJob === 'function' && gen.jobId) {
                const stopBtn = Button({label: '停止生成', className: 'ai-gen-stop'});
                stopBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (ctx.genStopJob(gen.jobId)) flash('已停止生成任务');
                });
                body.appendChild(stopBtn);
            }
            // 参考图行（图生图）：本地图按路径现读缩略图（快照里只存路径，不存 Data URL），
            // 远程 URL 只显示地址不代拉取——卡片重绘不该产生额外网络请求。
            const genRefs = gen.references || [];
            if (genRefs.length) {
                const refRow = document.createElement('div');
                refRow.className = 'ai-gen-refs';
                const refLabel = document.createElement('div');
                refLabel.className = 'ai-gen-refs-label';
                refLabel.textContent = '参考图 · ' + genRefs.length + ' 张';
                refRow.appendChild(refLabel);
                const refStrip = document.createElement('div');
                refStrip.className = 'ai-gen-thumbs';
                for (const ref of genRefs) {
                    if (/^https?:\/\//i.test(ref)) {
                        const chip = document.createElement('div');
                        chip.className = 'ai-gen-ref-url';
                        chip.textContent = ref;
                        chip.dataset.tip = ref;
                        refStrip.appendChild(chip);
                        continue;
                    }
                    const thumb = Button({label: '打开参考图：' + ref.split(/[\\/]/).pop(), tip: ref,
                        appearance: 'plain', className: 'ai-gen-thumb ai-gen-ref-thumb'});
                    thumb.setAttribute('aria-label', thumb.textContent || '打开参考图');
                    thumb.textContent = '';
                    const img = document.createElement('img');
                    img.alt = '参考图';
                    img.loading = 'lazy';
                    thumb.appendChild(img);
                    const refName = document.createElement('span');
                    refName.className = 'ai-gen-thumb-name';
                    refName.textContent = ref.split(/[\\/]/).pop();
                    thumb.appendChild(refName);
                    thumb.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (typeof ctx.openTargets === 'function') ctx.openTargets([{path: ref, line: 1, column: 0}]);
                    });
                    refStrip.appendChild(thumb);
                    Promise.resolve(backend.ReadImageAsDataURL(ref))
                        .then((dataURL: any) => { img.src = dataURL || ''; })
                        .catch(() => {});
                }
                refRow.appendChild(refStrip);
                body.appendChild(refRow);
            }
            const imageFiles = (gen.files || []).filter((file: any) => file.mime && file.mime.startsWith('image/'));
            if (imageFiles.length) {
                const strip = document.createElement('div');
                strip.className = 'ai-gen-thumbs';
                for (const file of imageFiles) {
                    const thumb = Button({label: '打开生成图：' + file.path.split(/[\\/]/).pop(),
                        appearance: 'plain', className: 'ai-gen-thumb'});
                    thumb.setAttribute('aria-label', thumb.textContent || '打开生成图');
                    thumb.textContent = '';
                    const img = document.createElement('img');
                    img.alt = '生成图';
                    img.loading = 'lazy';
                    thumb.append(img);
                    const fileName = document.createElement('span');
                    fileName.className = 'ai-gen-thumb-name';
                    fileName.textContent = file.path.split(/[\\/]/).pop();
                    thumb.appendChild(fileName);
                    thumb.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (typeof ctx.openTargets === 'function') ctx.openTargets([{path: file.path, line: 1, column: 0}]);
                    });
                    strip.appendChild(thumb);
                    // data URL 异步加载（ReadImageAsDataURL 32MB 上限内）；失败保持空占位框，路径可点击排查
                    Promise.resolve(backend.ReadImageAsDataURL(file.path))
                        .then((dataURL: any) => {
                            img.src = dataURL || '';
                        })
                        .catch(() => {}); // 缩略图加载失败属尽力而为路径：空框 + 路径标签仍可点开排查
                }
                body.appendChild(strip);
            } else if ((gen.files || []).length) {
                const paths = document.createElement('div');
                paths.className = 'ai-gen-files';
                paths.textContent = gen.files.map((file: any) => file.path + '（' + file.mime + '，' + file.bytes + ' 字节）').join('\n');
                body.appendChild(paths);
            }
        } else if (isBuiltinSkill) {
            // 内置技能卡：内容只注入模型上下文，不向用户展示（无 body，卡片头即全部）
        } else if (isRead) {
            // 字符模式读取卡不做展开：内容不渲染，路径超链接即全部交互。
            // 按行读取卡：正文显示带行号的内容片段（去掉 head 那两行「文件：…」元信息），
            // 让用户直接核对 AI 读了哪几行；默认折叠，点箭头展开。
            if (isReadLines) {
                // 行号 + tab + 代码，结构与 .ai-diff 同款：每行拆成行号列 + 代码列，
                // 让读取片段和 edit_file 的 diff 待在同一个「背景框」里（视觉语义统一）。
                renderReadLinesInto(body, bodyText);
            }
        } else {
            body.textContent = inlineText || (live ? '执行中…' : '（无输出）');
        }
        };
        const ensureBody = () => {
            if (bodyFilled) return;
            bodyFilled = true;
            fillBody();
        };
        if ((isRead && !isReadLines) || isBuiltinSkill || statusOnlyBody) card.appendChild(head);
        else {
            card.append(head, body);
            // 默认折叠的卡不填 body（折叠态懒渲染）；展开由卡头 click 走 ensureBody。
            if (!card.classList.contains('collapsed')) ensureBody();
        }
        if (pendingApproval) { syncHeadAria(); return; }
        if (statusOnlyBody) chev.remove(); // 无正文：折叠箭头不出现（与读取卡同一口径）
        syncHeadAria();
    }

// ===== 回答正文与代码块增强 =====
    // AI 正文的完整增强链：代码块复制钮 + 本地图片解析 + 可视化卡片（mermaid / echarts / svg /
    // html / 关系图 / 词云）。主消息区与子代理详情标签页共用同一条——少走一步，围栏就只剩
    // 一块源码占位（子代理视图历史遗留问题）。必须在 innerHTML 写入之后调用。
    function enhanceAnswerBody(root: any, opts: any) {
        if (!root) return 0;
        const streaming = !!(opts && opts.streaming);
        enhanceAICodeBlocks(root);
        enhanceAITables(root, {streaming});
        resolveAIImages(root);
        return enhanceWidgets(root, {
            streaming,
            copyText,
            openExternal,
            saveAs: saveWidgetAs,
            resolveImages: resolveAIImages,
            openFullscreen: openWidgetFullscreen,
            openModelPreview,
        });
    }

    // 计划文档（虚拟只读标签）的可视化卡片：与主回答同一条 enhanceWidgets，owner 由文档 id 签发
    // （同一文档跨重渲染稳定，HTML 活卡挂载 / 另存为的归属校验都认它）。modes 与 answerOwner 同口径读设置。
    function planOwner(planDocId: string) {
        const workspace = (getScopeRoot?.() || '');
        const modes = {
            model: settings.aiWidgetModel !== false,
            echarts: settings.aiWidgetChart !== false,
            html: settings.aiWidgetHtml !== false,
            visual: true,
        };
        return {key: JSON.stringify(['plan-doc', planDocId, workspace, modes]), modes, workspace, valid: () => true};
    }
    function enhancePlanWidgets(root: any, planDocId: string) {
        if (!root) return 0;
        const owner = planOwner(String(planDocId || 'plan-doc'));
        return enhanceWidgets(root, {
            owner, modes: owner.modes, notify: flash,
            copyText,
            openExternal,
            saveAs: saveWidgetAs,
            resolveImages: resolveAIImages,
            openFullscreen: openWidgetFullscreen,
            openModelPreview,
        });
    }

    // 围栏语言：markdown.js 把 info 语言写成 code 的 language-<lang> 类；代码块没有围栏信息时为空。

    // 代码块卡片：顶部信息条（左语言 / 右复制图标）+ 下方代码区。
    // 结构必须保持「条 + 体」两层——条高固定、体负责横向滚动，滚动条只在代码区出现。
    // opts.noBar：只留代码区，不建顶部条。思考链这类弱化区域里，「js + 复制」工具栏比代码
    // 本身还跳；代码高亮与边框照旧，只是不摆那条操作栏。主回答区/子代理详情仍走默认带条分支。
    function enhanceAICodeBlocks(root: any, opts?: any) {
        if (!root) return;
        const noBar = !!(opts && opts.noBar);
        const blocks: any[] = [];
        root.querySelectorAll('.md-code-frame').forEach((frame: any) => blocks.push(frame));
        root.querySelectorAll('pre').forEach((pre: any) => {
            // 可视化卡片的源码面板自带复制按钮，不再包一层代码卡片
            if (!pre.closest('.md-code-frame') && !pre.closest('.ai-widget')) blocks.push(pre);
        });
        for (const block of blocks) {
            // 增量渲染可能对同一批节点重复走增强链，已包过的不再包第二层
            if (block.parentNode && block.parentNode.classList.contains('ai-code-body')) continue;
            const code = block.querySelector('code') || block;
            const card = document.createElement('div');
            card.className = 'ai-code-card' + (noBar ? ' no-bar' : '');
            if (!noBar) {
                const bar = document.createElement('div');
                bar.className = 'ai-code-bar';
                const lang = document.createElement('span');
                lang.className = 'ai-code-lang';
                lang.textContent = codeBlockLanguage(block) || '文本';
                // 公共复制按钮（仅图标、不显示文字）：点击/成功/失败图标切换与防重在组件内，宽度不跳
                const copy = createCopyButton({
                    iconOnly: true,
                    appearance: 'plain',
                    className: 'ai-code-copy',
                    label: '复制代码',
                    text: () => code.textContent || '',
                    copy: async (text: string) => (await Promise.resolve(copyText(text, '代码'))) !== false,
                });
                copy.element.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
                bar.append(lang, copy.element);
                card.appendChild(bar);
            }
            const body = document.createElement('div');
            body.className = 'ai-code-body';
            block.parentNode.insertBefore(card, block);
            body.appendChild(block);
            card.appendChild(body);
        }
    }

    // 表格卡片：给带 data-md-table 的表格包一层 .ai-table-wrap，包层顶部预留间距，
    // 右上角上方浮一条通用工具条（core/ui/block-toolbar.ts，纯渲染）：复制钮复制原始
    // Markdown 源码（渲染期切片 + base64，见 core/render/markdown.ts 的 table_open 规则），
    // 全屏钮把表格克隆进铺满宿主的查看层放大看。只认带属性的表格——没开 aiTableCopy 的
    // 渲染面（阅读模式 / 预览）天然没有属性、不会长按钮。已包过的不再包第二层（增量重渲染去重）。
    // 工具条只负责渲染，复制/打开什么、成功后换不换图标都在这里的回调里决定。
    // opts.streaming：流式期间整段跳过（修「浮动按钮随对话渲染疯狂闪动」）——
    // 流式中正文每 80ms 整段 innerHTML 重建（updateAssistantElement 的 mdSig 变化 → 全量重写），
    // 包层与浮条随之被销毁重建，悬停态与 opacity 过渡逐帧重放，看上去就是按钮疯狂闪。
    // 表格内容在流式中本来也每帧在变，复制/全屏没有意义；等这一轮收尾那次非流式重渲染
    // 再挂上来（与思考链流式中不摆代码工具栏、可视化流式中只占位同一口径）。
    function enhanceAITables(root: any, opts?: any) {
        if (!root) return;
        if (opts && opts.streaming) return;
        const tables: any[] = [];
        root.querySelectorAll('.ai-md table[data-md-table]').forEach((t: any) => tables.push(t));
        for (const table of tables) {
            if (table.closest('.ai-table-wrap')) continue;
            if (!table.parentNode) continue;
            const wrap = document.createElement('div');
            wrap.className = 'ai-table-wrap';
            const toolbar = createBlockToolbar([
                {
                    icon: 'copy',
                    tip: '复制表格',
                    className: 'ai-table-copy',
                    onClick: (button) => {
                        let src = '';
                        try { src = decodeMermaidSource(table.dataset.mdTable || ''); } catch { src = ''; }
                        if (!src) return;
                        Promise.resolve(copyText(src, '表格')).then((ok: any) => {
                            if (ok === false || button.dataset.copied) return;
                            // 图标按钮没有文字反馈，短暂换成勾号（1s 后由重渲染或定时器复原）
                            button.dataset.copied = '1';
                            button.innerHTML = iconSvg('check', 14);
                            setTimeout(() => {
                                if (!button.isConnected) return;
                                delete button.dataset.copied;
                                button.innerHTML = iconSvg('copy', 14);
                            }, 1000);
                        }).catch(() => {});
                    },
                },
                {
                    icon: 'expand-diagonal',
                    tip: '全屏查看表格',
                    className: 'ai-table-fullscreen-btn',
                    onClick: () => openTableFullscreen(table),
                },
            ]);
            table.parentNode.insertBefore(wrap, table);
            wrap.appendChild(toolbar);
            wrap.appendChild(table);
            // 浮条浮在包层上沿之外，斜向从表左侧移过去会穿过包层外的缝隙；
            // 绑安全三角悬停防止一离开包层 :hover 丢失、浮条立刻消失。
            bindBlockToolbarSafeHover(wrap, toolbar);
        }
    }

    // 表格全屏查看层：把表格克隆进铺满宿主容器的查看层放大看（宽表横向滚动）。
    // 宿主 = 所在面板（#ai-panel，与图片/卡片灯箱一致）或子代理详情页（.agentview-pane），
    // 不能挂 .ai-md 父层（单条消息气泡只有一屏不到高，查看层会被压成扁条）。
    // Esc/关闭一律走 overlayStack（lightbox 档，与图片灯箱同档）：本层自带遮罩，
    // 点击空白或关闭钮收口到同一条 dispose 路径，不自挂 window 级 Esc 监听。
    let tableFullscreenHandle: any = null;
    let tableFullscreenEl: any = null;
    function closeTableFullscreen() {
        if (tableFullscreenHandle) {
            tableFullscreenHandle.dispose();
            tableFullscreenHandle = null;
        }
        if (tableFullscreenEl) {
            tableFullscreenEl.remove();
            tableFullscreenEl = null;
        }
    }
    function openTableFullscreen(table: any) {
        if (!table) return;
        closeTableFullscreen();
        const host = (table.closest && (table.closest('.agentview-pane') || table.closest('#ai-panel'))) || document.body;
        const layer = document.createElement('div');
        layer.className = 'ai-table-fullscreen hidden' + (host === document.body ? ' ai-table-fullscreen-fixed' : '');
        layer.setAttribute('role', 'dialog');
        layer.setAttribute('aria-modal', 'true');
        layer.setAttribute('aria-label', '表格全屏查看');
        const head = document.createElement('div');
        head.className = 'ai-table-fullscreen-head';
        const title = document.createElement('span');
        title.className = 'ai-table-fullscreen-title';
        title.textContent = '表格';
        const clone = table.cloneNode(true);
        clone.removeAttribute('data-md-table');
        const meta = document.createElement('span');
        meta.className = 'ai-table-fullscreen-meta';
        const totalRows = clone.querySelectorAll('tr').length;
        const headRows = clone.querySelectorAll('thead tr').length || (clone.querySelector('th') ? 1 : 0);
        const firstRow = clone.querySelector('tr');
        const colCount = firstRow ? firstRow.cells.length : 0;
        meta.textContent = Math.max(0, totalRows - headRows) + ' 行 × ' + colCount + ' 列';
        const hint = document.createElement('span');
        hint.className = 'ai-table-fullscreen-hint';
        hint.textContent = 'Esc 或点击空白处关闭';
        const closeBtn = IconButton({icon: 'close', accessibleName: '关闭表格全屏', appearance: 'plain', className: 'ai-table-fullscreen-close'});
        head.append(title, meta, hint, closeBtn);
        const stage = document.createElement('div');
        stage.className = 'ai-table-fullscreen-stage';
        const card = document.createElement('div');
        card.className = 'ai-table-fullscreen-card';
        card.appendChild(clone);
        stage.appendChild(card);
        layer.append(head, stage);
        host.appendChild(layer);
        tableFullscreenEl = layer;
        const handle = overlayStack.open({
            id: 'ai-table-fullscreen',
            kind: 'lightbox',
            el: layer,
            onClose: () => { closeTableFullscreen(); return true; },
        });
        tableFullscreenHandle = handle;
        layer.classList.remove('hidden');
        closeBtn.addEventListener('click', () => closeTableFullscreen());
        layer.addEventListener('click', (e) => {
            if (e.target === layer || e.target === stage) closeTableFullscreen();
        });
    }

    // 流式 ± 行数：write_file 用 content-so-far 对磁盘旧文本（基线每条调用异步取一次）diff；
    // edit_file 用 new_string-so-far 对已接收完整的 old_string diff——流式期间数字会随接收
    // 收敛到真实 ±（old 未到齐时不算）。每帧重算（computeLineDiff 自带上限兜底），
    // 进度没长 ≥256B 就复用上次结果，避免大内容每 80ms 跑一次 LCS。键 = 工具调用序号。
    const liveBaseTexts = new Map();
    const liveStatsCache = new Map();
    let liveTurnMessage: any = null; // 换轮即清缓存：调用序号跨轮复用，基线不能串轮
// ===== 实时行与差异统计 =====
    function liveDiffStats(key: any, name: any, parts: any) {
        let baseText: any = null;
        let progress = -1;
        if (name === 'write_file') {
            if (parts.content === null || !parts.path) return null;
            let base = liveBaseTexts.get(key);
            if (base === undefined) {
                liveBaseTexts.set(key, null); // pending 标记：基线还没读到
                const fetch = ctx.readOptionalText
                    ? ctx.readOptionalText(parts.path)
                    : Promise.resolve({exists: false, text: ''});
                fetch.then((r: any) => liveBaseTexts.set(key, {exists: !!r.exists, text: r.text || ''}))
                    .catch(() => liveBaseTexts.set(key, {exists: false, text: ''}));
                return null;
            }
            if (base === null) return null;
            baseText = base.exists ? base.text : '';
            progress = parts.content.length;
        } else if (name === 'edit_file') {
            // old_string 带闭合引号匹配才算接收完整；new_string 未闭合匹配到多少算多少
            if (parts.oldString === null || parts.newString === null) return null;
            baseText = parts.oldString;
            progress = parts.newString.length;
        } else {
            return null;
        }
        const cached = liveStatsCache.get(key);
        if (cached && cached.len <= progress && progress - cached.len < 256) return cached;
        const ops = computeLineDiff(baseText, name === 'write_file' ? parts.content : parts.newString);
        let added = 0;
        let removed = 0;
        for (const op of ops) {
            if (op.t === '+') added++;
            else if (op.t === '-') removed++;
        }
        const stats = {len: progress, added, removed};
        liveStatsCache.set(key, stats);
        return stats;
    }

    // 流式占位行：与真实工具卡头部同款结构（加载图标 / 动词 / 文件图标 / 文件名 / 目录 / ±统计 / 右侧状态），
    // 整轮结束后由真实工具卡接替。行按调用 key 复用（updateLiveTools 原位更新文本），
    // 避免每个流帧整行重建导致 spinner 动画重启 / hover 丢失的疯狂闪烁。
    // 注意：不只是「重建」，把已有节点 appendChild 回同一父节点同一位置同样会重启动画，
    // 所以顺序不变时一个 DOM 写都不能做（见 planLiveRowOrder）。
    function buildLiveRow(call: any, parts: any, stats: any, shape: any, spinReg: any) {
        const meta = toolMeta(call.name);
        const row = document.createElement('div');
        row.className = 'ai-live-tool';
        row.dataset.liveKey = String(call.key);
        row.dataset.shape = shape;
        const spinner = makeToolSpinner(spinReg, String(call.key));
        const icon = document.createElement('span');
        icon.className = 'ai-tool-icon';
        icon.innerHTML = iconSvg(meta.icon || 'gear', 14);
        const verb = document.createElement('span');
        verb.className = 'ai-tool-verb';
        verb.textContent = meta.verb || call.name;
        row.append(spinner, icon, verb);
        if (parts.path) {
            if (parts.name) {
                row.appendChild(createFileIcon(parts.name, 'ai-tool-fileicon'));
                row.dataset.liveName = parts.name;
            }
            const primary = document.createElement('span');
            primary.className = 'ai-tool-primary';
            primary.textContent = parts.name || parts.path;
            primary.dataset.tip = parts.path;
            row.appendChild(primary);
            if (parts.dir) {
                const dir = document.createElement('span');
                dir.className = 'ai-tool-dir';
                dir.textContent = parts.dir;
                dir.dataset.tip = parts.dir;
                row.appendChild(dir);
            }
            if (stats) {
                const add = document.createElement('span');
                add.className = 'ai-tool-stat add';
                add.textContent = '+' + stats.added;
                const del = document.createElement('span');
                del.className = 'ai-tool-stat del';
                del.textContent = '−' + stats.removed;
                row.append(add, del);
            }
        }
        const state = document.createElement('span');
        state.className = 'ai-tool-state';
        state.textContent = liveToolStateText(parts);
        row.appendChild(state);
        return row;
    }


    // 原位更新一行：结构形态（有无 path / 有无 ±统计）变了才整行重建，其余只改文本。
    // 文件图标只在文件名变化时重建：createFileIcon 的 scopeSvgIds 每次生成唯一 id，
    // 用 fresh.innerHTML 跟旧值比较会永远不等，等于每个流帧都重写图标 DOM。
    function updateLiveRow(row: any, call: any, parts: any, stats: any) {
        const meta = toolMeta(call.name);
        setTextIfChanged(row.querySelector('.ai-tool-verb'), meta.verb || call.name);
        if (parts.path) {
            const name = parts.name || parts.path;
            const fileIcon = row.querySelector('.ai-tool-fileicon');
            if (fileIcon && row.dataset.liveName !== name) {
                const fresh = createFileIcon(name, 'ai-tool-fileicon');
                fileIcon.className = fresh.className;
                fileIcon.innerHTML = fresh.innerHTML;
            }
            if (row.dataset.liveName !== name) row.dataset.liveName = name;
            const primary = row.querySelector('.ai-tool-primary');
            setTextIfChanged(primary, parts.name || parts.path);
            if (primary) primary.dataset.tip = parts.path;
            const dir = row.querySelector('.ai-tool-dir');
            setTextIfChanged(dir, parts.dir);
            if (dir) dir.dataset.tip = parts.dir;
            if (stats) {
                setTextIfChanged(row.querySelector('.ai-tool-stat.add'), '+' + stats.added);
                setTextIfChanged(row.querySelector('.ai-tool-stat.del'), '−' + stats.removed);
            }
        }
        setTextIfChanged(row.querySelector('.ai-tool-state'), liveToolStateText(parts));
    }

// ===== 助手元素实时更新 =====
    // 占位区增量更新：按 key 复用行、按 live 顺序就位、消失的行移除；
    // 形态（path 是否已收到 / ±统计是否可算）变化才重建那一行。
    function updateLiveTools(box: any, live: any, message: any) {
        const existing = new Map();
        for (const row of [...box.querySelectorAll('.ai-live-tool')]) {
            existing.set(row.dataset.liveKey, row);
        }
        let spinReg = liveSpinStart.get(message);
        if (!spinReg) {
            spinReg = new Map();
            liveSpinStart.set(message, spinReg);
        }
        const seen = new Set();
        const desired: any[] = [];
        for (const call of live) {
            const key = String(call.key);
            seen.add(key);
            const parts = liveToolParts(call.arguments);
            const stats = liveDiffStats(call.key, call.name, parts);
            const shape = (parts.path ? 'p' : '-') + (stats ? 's' : '-');
            let row = existing.get(key);
            if (row && row.dataset.shape !== shape) {
                row.remove();
                row = null;
            }
            if (!row) {
                row = buildLiveRow(call, parts, stats, shape, spinReg);
            } else {
                updateLiveRow(row, call, parts, stats);
            }
            desired.push(row);
        }
        for (const [key, row] of existing) {
            if (!seen.has(key)) row.remove();
        }
        // 顺序对齐：顺序不变时 moves 为空 → 零 DOM 写，spinner 动画不会每 80ms 重启。
        // 旧实现无条件 box.appendChild(row)「移动」既有节点，实测会把 ::before 动画归零。
        const plan = planLiveRowOrder(Array.from(box.children), desired);
        for (const i of plan.moves) {
            const row = desired[i];
            row.remove();
            box.insertBefore(row, box.children[i] || null);
        }
        for (let n = 0; n < plan.trim; n++) {
            const last = box.lastElementChild;
            if (last) last.remove();
        }
    }

    // 归属只取宿主窗口、本展示面及会话/消息对象，不信任模型声明中的名称。
    const answerRevisions = new WeakMap<HTMLElement, {
        content: string; owner: string; highlightCache?: ReturnType<typeof createCodeHighlightCache>;
    }>();
    const messageKeys = new WeakMap<object, number>();
    let nextMessage = 0;
    function answerOwner(message: any, options: any) {
        const session = options?.session || currentSession?.();
        if (options?.archived || !session?.id || session !== currentSession?.()) return undefined;
        if (!messageKeys.has(message)) messageKeys.set(message, ++nextMessage);
        const workspace = (scopeRootOf ? scopeRootOf(session) : getScopeRoot?.()) || '';
        const modes = {model:settings.aiWidgetModel !== false,
            echarts:settings.aiWidgetChart !== false, html:settings.aiWidgetHtml !== false,
            // 禁用配图也进归属键：切换档位后消息必须重画（卡片 ↔ 源码），否则内容没变就会被跳过
            visual: !visualDisabled(session)};
        return {
            key: JSON.stringify(['main-answer', session.id, messageKeys.get(message), workspace, modes]), modes,
            workspace, message,
            valid: () => session === currentSession?.() && workspace === ((scopeRootOf ? scopeRootOf(session) : getScopeRoot?.()) || ''),
        };
    }

    function updateAssistantElement(wrap: any, message: any, streaming: any, options: any) {
        if (!wrap) return;
        const hideThinking = !!(options && options.hideThinking);
        wrap.classList.toggle('streaming', !!streaming);
        if (!streaming) wrap.classList.remove('actions-visible');
        const meta = wrap.querySelector('.ai-msg-meta');
        if (meta) {
            // 流式每帧都会走到这里；名字 / 模型 / 时间没变就别清空重建整行
            // （同类「无谓 DOM 重建」，会丢 hover 与选区）。
            const metaSig = [assistantName(), message.model || '', aiFormatTime(message.ts)].join('\u0001');
            if (meta.dataset.renderSig !== metaSig) {
                meta.innerHTML = '';
                const who = document.createElement('span');
                who.textContent = assistantName();
                const model = document.createElement('span');
                model.className = 'ai-model';
                model.textContent = message.model || '';
                const time = document.createElement('span');
                time.textContent = aiFormatTime(message.ts);
                meta.append(who);
                if (model.textContent) meta.appendChild(model);
                meta.appendChild(time);
                meta.dataset.renderSig = metaSig;
            }
        }

        // 思考是否仍在进行（流式中、且还没产出正文 / 实时工具卡）：驱动思考块默认展开还是收起。
        // 开始作答后流式还没结束，但思考阶段已过——思考块就该默认收起（2026-12-19 作者口径）。
        const hasLiveTools = !!(streaming && options?.liveTools?.length);
        const answering = !!streaming && !!message.reasoning && (!!message.content || hasLiveTools);
        const stillThinking = !!streaming && !answering;

        // 占位条件：有思考内容照常显示；流式中还没内容时显示「等待模型响应」占位（限流
        // 重试 / 排队期间不该谎报「正在思考」）；正文一旦开始流式（不思考的模型）就撤掉，
        // 与轮结束时的移除条件（无 reasoning 即移除）保持同一口径，避免收尾时跳变。
        let think = wrap.querySelector('.ai-think');
        if (settings.aiShowThinking !== false && !hideThinking &&
            (message.reasoning || (streaming && !message.content))) {
            // M3：思考卡键按渲染会话取（支线标签页 / 归档伪会话不能落到面板会话的命名空间）。
            const thinkKey = aiThinkKey(message, Number(wrap.dataset.aiIdx), (options && options.session) || undefined);
            if (!think) {
                think = document.createElement('div');
                think.className = 'ai-think';
                think.dataset.thinkKey = thinkKey;
                const head = Button({label: '思考过程', appearance: 'plain', className: 'ai-think-head'});
                head.textContent = '';
                const chev = document.createElement('span');
                chev.className = 'ai-think-chev';
                chev.innerHTML = iconSvg('chevron-down');
                const label = document.createElement('span');
                label.className = 'ai-think-label';
                const compact = document.createElement('span');
                compact.className = 'ai-quote-think-label';
                // 引用块样式的流式思考只占一行：单份追加式轨道，新 token 从右推入、旧内容从左滚出。
                const ticker = document.createElement('span');
                ticker.className = 'ai-think-ticker';
                const track = document.createElement('span');
                track.className = 'ai-think-ticker-track';
                const seg = document.createElement('span');
                seg.className = 'ai-think-ticker-seg';
                track.appendChild(seg);
                ticker.appendChild(track);
                head.append(chev, label, compact, ticker);
                head.addEventListener('click', () => {
                    toggleThink(think);
                    // 折叠态懒渲染：收起时思考体没建 DOM，展开这一下按需补渲染
                    //（内容没变时 renderThinkBody 自带签名判等，直接跳过）。
                    if (!think.classList.contains('collapsed')) {
                        const bodyEl = think.querySelector('.ai-think-body');
                        if (bodyEl) delete bodyEl.dataset.lazy;
                        ctx.ui.renderThinkBody(bodyEl, message, message.status === 'streaming');
                    } else if (!thinkTickerReduceMotion()) {
                        // 重新收起：跑马灯恢复可见，接回滚动循环（不传 message，避免复用 DOM 时引用旧对象）
                        activeThinkTickers.add(ticker);
                        if (!thinkTickerRaf) thinkTickerRaf = requestAnimationFrame(tickThinkTickers);
                    }
                });
                const body = document.createElement('div');
                body.className = 'ai-think-body';
                think.append(head, body);
                wrap.insertBefore(think, wrap.querySelector('.ai-bubble'));
            }
            think.dataset.thinkKey = thinkKey;
            think.classList.toggle('thinking', !!streaming);
            // 流式阶段只展示已有进度，不把空占位或正在接收的工具参数误报为思考。
            // 未收到思考 token 时这张卡只是「等待模型响应」占位（不是步骤）：引用块下整行隐藏
            // （等待状态归底部流式状态条 / 限流提示），胶囊样式照旧显示占位。
            think.classList.toggle('ai-step-waiting', !message.reasoning);
            think.classList.toggle('ai-step-answered', answering);
            const label = think.querySelector('.ai-think-label');
            if (label) {
                // 已开始作答（思考已结束）就不再说「正在思考…」，改报「已深度思考 · 用时 · 字数」。
                setTextIfChanged(label, aiThinkLabel(message, stillThinking));
                const compact = think.querySelector('.ai-quote-think-label');
                if (compact) setTextIfChanged(compact, answering ? aiThinkLabel(message, false) : '');
                const ticker = think.querySelector('.ai-think-ticker');
                if (ticker) syncThinkTickerScroll(ticker, message.reasoning);
                const guardState = message.guard && message.guard.state;
                label.classList.toggle('ai-think-guard',
                    guardState === 'warned' || guardState === 'pending' ||
                    guardState === 'continued' || guardState === 'stopped');
            }
            const storedThink = thinkFoldState.get(thinkKey);
            if (storedThink === undefined && !streaming) think.dataset.stepDefault = 'closed';
            else delete think.dataset.stepDefault;
            if (storedThink !== undefined) think.classList.toggle('collapsed', storedThink);
            else think.classList.toggle('collapsed',
                answerThinkingDefaultCollapsed(stillThinking, settings.aiAlwaysCollapse === true,
                    settings.aiToolChainStyle === 'quote'));
            // 折叠态懒渲染：收起的思考块不建正文 DOM（历史思考动辄数万字，整屏 markdown 渲染
            // 是切会话卡顿的大头）；展开由上面的卡头 click 按需补渲染。
            // data-lazy 标记空 body 是「还没渲染」而不是「等待模型响应」（引用块样式据此决定是否显示箭头）。
            const thinkBody = think.querySelector('.ai-think-body');
            if (!think.classList.contains('collapsed')) {
                if (thinkBody) delete thinkBody.dataset.lazy;
                ctx.ui.renderThinkBody(thinkBody, message, !!streaming);
            } else if (thinkBody) {
                thinkBody.dataset.lazy = '1';
            }
            // 可访问性：卡头是原生 button（Enter/Space 自带），补 aria-expanded 并与折叠态保持同步
            //（点击路径由 chat-factory 的 toggleThink 统一同步，这里覆盖初始态与每帧重渲染）。
            const thinkHead = think.querySelector('.ai-think-head');
            if (thinkHead) thinkHead.setAttribute('aria-expanded', String(!think.classList.contains('collapsed')));
            // 思考卡头部不给 tooltip：标签 + 箭头已经把「点一下展开 / 收起点思考」说清楚了
        } else if (think) {
            think.remove();
        }

        // 只找正文容器的 markdown 区：think body 也带 ai-md class 且在 DOM 序上先于 bubble，
        // 裸查 '.ai-md' 会命中它——content 为空时 textContent='' 会清掉刚渲染好的思考内容。
        const md = wrap.querySelector('.ai-bubble .ai-md');
        if (md) {
            md.classList.toggle('error-text', message.status === 'error' && !message.content);
            // 长度和尾片段只是快筛；等长改写也必须精确核对正文。签名带 streaming，
            // 保证轮结束（false）时重渲染一次，把可视化占位换成真实卡片。
            // 工具参数接收帧里 content 往往不变，跳过整块 innerHTML 重写可避免
            // 打字点 / 代码块复制钮 / 图片 / widget 每 80ms 重建一次。
            const content = message.content || '';
            const mdSig = (content
                ? (streaming ? 's' : 'd') + content.length + ':' + content.slice(-64)
                : (message.status === 'error' && !content ? 'e:' + (message.error || '') :
                    (streaming ? 't' : (message.status === 'stopped' ? 'stop' : 'empty'))));
            const owner = answerOwner(message, options);
            const ownerKey = owner?.key || '';
            const previous = answerRevisions.get(md);
            if (md.dataset.renderSig !== mdSig || previous?.content !== content || previous?.owner !== ownerKey) {
                let highlightCache = previous?.owner === ownerKey ? previous.highlightCache : undefined;
                if (streaming && content.length >= 4096 && !highlightCache) highlightCache = createCodeHighlightCache();
                if (message.status === 'error' && !content) {
                    md.textContent = message.error ? ('请求失败：' + message.error) : '请求失败';
                } else if (content) {
                    // 流式期间整段重建会销毁可视化占位 → CSS loading 动画时钟归零（上方
                    // 思考链 / 工具卡每帧更新时「正在生成可视化…」永远停在前几帧，看着一直闪）。
                    // 占位先按文档顺序摘出（已挂载卡片也摘，key 没变的卡片跨帧复用免重渲染），
                    // 写完移植回同序槽位。流式期间复用 pending 占位；轮结束只复用 key 没变的
                    // 已挂载卡，pending 占位让位给带最终源码的新占位供 mountCard 渲染。
                    const parked = parkWidgetsForRerender(md);
                    // 图片节点跨帧保活：重建前摘出、写回后按源键移植回去，避免每帧重新走后端
                    // 读取（读回前高度为 0）导致图片闪烁与整块上下跳动。
                    const parkedImages = parkImagesForRerender(md);
                    // 本会话禁用配图：围栏不生成可视化占位，按普通代码块显示（与思考链同一条路，但表格复制照常）
                    const visualOff = visualDisabled(options?.session || currentSession?.());
                    const withVisual = (extra: any) => (visualOff ? {...extra, visualOff: true} : extra);
                    if (!streaming && options?.deferCodeHighlight) {
                        md.innerHTML = ctx.ui.renderMarkdown(content, withVisual({deferCodeHighlight: true}));
                    } else if (streaming && previous?.owner === ownerKey && ownerKey &&
                            previous.content && content.startsWith(previous.content) &&
                            md.dataset.renderSig?.startsWith('s') && !parkedImages.length && !parked.length) {
                        const opts = highlightCache ? withVisual({highlightCache}) : visualOff ? {visualOff: true} : undefined;
                        replaceAnswerTail(md, ctx.ui.renderMarkdown(content, opts));
                    } else if (highlightCache) {
                        md.innerHTML = ctx.ui.renderMarkdown(content, withVisual({highlightCache}));
                    } else {
                        md.innerHTML = ctx.ui.renderMarkdown(content, visualOff ? {visualOff: true} : undefined);
                    }
                    enhanceAICodeBlocks(md);
                    enhanceAITables(md, {streaming: !!streaming});
                    // 必须在 resolveAIImages 之前移植：已解析节点带 aiResolved / aiZoomable，
                    // 解析器会跳过它，不再发第二次读取；未解析完的节点其回调仍指向这个节点。
                    restoreParkedImages(parkedImages, md);
                    resolveAIImages(md);
                    if (enhanceAIFileRefs) enhanceAIFileRefs(md);
                    restoreParkedWidgets(parked, md, {streaming: !!streaming});
                    // 重建/重新插入会重置 widget loading 的 CSS 动画对象，按消息起点补负 delay 相位，
                    // 让扫光 / 转环 / 呼吸接着走而不是每帧回弹（用户反馈「转一点又被重置」）。
                    if (streaming) syncWidgetLoadingPhase(md, message);
                    // 流式期间 HTML / SVG 渐进预览，完整静态围栏提前挂载；活卡脚本留到收尾。
                    enhanceWidgets(md, {
                        owner, modes: owner?.modes, notify: flash,
                        streaming: !!streaming,
                        copyText,
                        openExternal,
                        saveAs: saveWidgetAs,
                        resolveImages: resolveAIImages,
                        openFullscreen: openWidgetFullscreen,
                        openModelPreview,
                    });
                } else if (streaming) {
                    md.innerHTML = '<div class="ai-typing"><span></span><span></span><span></span></div>';
                } else if (message.status === 'stopped') {
                    md.textContent = '（已停止生成）';
                } else {
                    md.textContent = '';
                }
                const append = previous?.owner === ownerKey && content.startsWith(previous.content)
                    && message.status !== 'stopped' && message.status !== 'error';
                revealAnswerTail(md, !!streaming, append ? content.length - previous.content.length : -1);
                md.dataset.renderSig = mdSig;
                // 收尾时可读最后一次结果，但不把缓存留在历史消息；切换宿主由 WeakMap 回收。
                answerRevisions.set(md, {content, owner: ownerKey, highlightCache: streaming ? highlightCache : undefined});
            }
            // 错误条：只在文本变化时改，别每帧删了又建
            let errorBox = wrap.querySelector('.ai-error-box');
            if (message.status === 'error' && message.error && content) {
                if (!errorBox) {
                    errorBox = document.createElement('div');
                    errorBox.className = 'ai-error-box';
                    wrap.querySelector('.ai-bubble').appendChild(errorBox);
                }
                setTextIfChanged(errorBox, message.error);
            } else if (errorBox) {
                errorBox.remove();
            }
            // 截断提示条：打满输出预算（length）或上游没给结束原因且正文悬空（suspect）时，
            // 在回复末尾给一条「继续」出口——否则用户只看到话说到一半，分不清是模型没写完
            // 还是软件断了（那次「莫名其妙停下来」）。只在收尾后显示。
            let truncBox = wrap.querySelector('.ai-truncated-box');
            const truncKind = !streaming && message.truncated ? String(message.truncated) : '';
            if (truncKind && content) {
                const viewing = typeof currentSession === 'function' ? currentSession() : null;
                const owner = options && options.session;
                const sameSession = !!(viewing && owner && viewing.id === owner.id);
                const signature = truncKind + '|' + (sameSession ? 'live' : 'read');
                if (!truncBox) {
                    truncBox = document.createElement('div');
                    truncBox.className = 'ai-truncated-box';
                    wrap.querySelector('.ai-bubble').appendChild(truncBox);
                }
                if (truncBox.dataset.signature !== signature) {
                    truncBox.dataset.signature = signature;
                    truncBox.textContent = truncatedNotice(truncKind);
                    if (sameSession && typeof submitText === 'function') {
                        const cont = Button({label: '继续', appearance: 'plain', className: 'ai-truncated-continue',
                            tip: '让 AI 从断点接着写，不重复已输出的内容'});
                        cont.addEventListener('click', async () => {
                            cont.disabled = true;
                            const ok = await submitText(CONTINUATION_PROMPT, null, {preserveScroll: true});
                            if (ok) {
                                truncBox.remove();
                            } else {
                                cont.disabled = false;
                                flash('「继续」没有发出，请手动发言', true);
                            }
                        });
                        truncBox.appendChild(cont);
                    }
                }
            } else if (truncBox) {
                truncBox.remove();
            }
            // 错误中断的「续写」入口：error 消息不进模型上下文（ai-context-estimate.ts 跳过
            // status=error 的 assistant），点「续写」时把已输出正文的尾部片段包进续写消息的
            // <interrupted_output> 块（ai-truncation.ts errorContinuationPrompt），模型才看得到断点。
            // 只挂在「会话最后一条」上：用户发出任何消息（含续写本身）后按钮即消失。
            {
                let continueBox = wrap.querySelector('.ai-error-continue');
                const viewing = typeof currentSession === 'function' ? currentSession() : null;
                const ownerSession = options && options.session;
                const ownerMsgs = ownerSession && Array.isArray(ownerSession.messages) ? ownerSession.messages : null;
                const isLast = !!(ownerMsgs && ownerMsgs.length && ownerMsgs[ownerMsgs.length - 1] === message);
                const sameSession = !!(viewing && ownerSession && viewing.id === ownerSession.id);
                const canContinue = !streaming && isLast && sameSession &&
                    typeof submitText === 'function' && canContinueFromError(message);
                if (canContinue) {
                    if (!continueBox) {
                        continueBox = document.createElement('div');
                        continueBox.className = 'ai-error-continue';
                        wrap.querySelector('.ai-bubble').appendChild(continueBox);
                    }
                    const contSig = String(content.length) + ':' + content.slice(-64);
                    if (continueBox.dataset.contSig !== contSig) {
                        continueBox.dataset.contSig = contSig;
                        continueBox.replaceChildren();
                        const cont = Button({label: '续写', appearance: 'plain', className: 'ai-error-continue-btn',
                            tip: '从被中断的断点接着写，不重复已输出的内容'});
                        cont.addEventListener('click', async () => {
                            cont.disabled = true;
                            const ok = await submitText(errorContinuationPrompt(message.content), null, {preserveScroll: true});
                            if (ok) {
                                continueBox.remove();
                            } else {
                                cont.disabled = false;
                                flash('「续写」没有发出，请手动发言', true);
                            }
                        });
                        continueBox.appendChild(cont);
                    }
                } else if (continueBox) {
                    continueBox.remove();
                }
            }
        }
        // 流式工具调用占位：name 已到、参数还在增量接收时先亮卡（写大文件不再像卡住），
        // 整轮结束后由真实工具卡接替（非流式渲染时移除残留占位）
        const bubble = wrap.querySelector('.ai-bubble');
        if (bubble) {
            // 非流式渲染（轮结束 / 历史回放）才清残留占位；流式期间绝不能每帧删——
            // 占位区被删后 updateLiveTools 面对空盒子全量重建行，spinner 动画每帧重启（闪烁回归）
            if (!streaming) {
                const staleLive = bubble.querySelector('.ai-live-tools');
                if (staleLive) staleLive.remove();
            }
            const live = (streaming && options && Array.isArray(options.liveTools)) ? options.liveTools : null;
            let box = bubble.querySelector('.ai-live-tools');
            if (!live || !live.length) {
                if (box) box.remove();
            } else {
                // 换轮清缓存并重建占位区（调用 key 跨轮复用，基线不能串轮）
                if (message !== liveTurnMessage) {
                    liveTurnMessage = message;
                    liveBaseTexts.clear();
                    liveStatsCache.clear();
                    if (box) box.remove();
                    box = null;
                }
                if (!box) {
                    box = document.createElement('div');
                    box.className = 'ai-live-tools';
                    bubble.appendChild(box);
                }
                updateLiveTools(box, live, message);
            }
            // 非流式渲染完成后补渲染 mermaid 占位（AI 回复里的 ```mermaid 围栏，报告 §1.3.3）
            if (!streaming && typeof ctx.ui.renderMermaidBlocks === 'function') {
                const mdEl = bubble.querySelector('.ai-md');
                if (mdEl && mdEl.querySelector('.md-mermaid')) {
                    ctx.ui.renderMermaidBlocks(mdEl).catch(() => {}); // 渲染失败静默：writing-ui 内部已按块兜底
                }
            }
        }
        wrap.classList.toggle('error', message.status === 'error');

        // 用量不再单独占一行：并进操作行的「用量」徽标（点开是本轮明细）
        // 卡片所属会话（options.session；缺省=面板当前会话）：支线标签页渲染时若不认目标会话，
        // 「最后一条 / 该会话是否在生成」会按面板会话算，操作按钮会出现在错的条目上。
        if (!streaming) appendActions(wrap, message, Number(wrap.dataset.aiIdx), (options && options.session) || currentSession());
    }

// ===== 计划批准 =====
    // grantItems：批准卡勾选的条目（{mode:'family', signature} / {mode:'exact', command}）。
    // 危险 / 复合条目（mode null）不会进勾选集合，这里再兜一层——危险命令永不落会话规则。
    // opts.inWorktree：批准卡「在隔离区中执行」开关——勾选后先建隔离区再执行，批准指令也随之不同。
    return {
        renderCommandApprovalBody,
        renderApprovalBody,
        renderEnvAskBody,
        renderAskCard,
        renderDiffInto,
        renderToolMessage,
        updateAssistantElement,
        toolMeta,
        acceptPlan,
        askStateLabel,
        askResultText,
        enhanceAICodeBlocks,
        enhanceAITables,
        enhanceAnswerBody,
        enhancePlanWidgets,
    };
}
