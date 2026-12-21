// memo-term.js：快捷便签「终端条目」的运行时——条目正文是命令字符串，点运行按钮交给
// run.Runner.RunExec 通道执行（流式 run-out / run-exit、GBK 解码、120s 超时杀树、
// RunStop 手动停止）。输出是会话内存态：只存本模块的 Map，不写 memo.json——
// 重渲染（折叠/编辑/外部变更）从 Map 恢复，关面板（doc.tabUnmount）停运行并清空。
// shell 跟随内置终端默认：pwsh → powershell 兜底（normalizeTermShell 同语义）；
// 命令字符串 → argv 的拼接是本模块纯函数 buildShellArgv。运行 id 固定 `memo-<itemId>`
// 前缀，与 F5 的 run-N-build/run 互不干扰（run.js 对未知 id 静默忽略）。
// 顶部纯函数不依赖 DOM/Wails，node:test 直接导入（memo-term.test.ts）。
import {iconSvg} from '../../core/icons.ts';
import {whenAppEvents} from '../../core/app-events.ts';

// 终端输出行（stream 区分 stdout / stderr 着色）。
type MemoTermLine = { text: string; stream: 'out' | 'err'; };
// 终端运行档（termRuns 的值；输出是会话内存态，不写 memo.json）。
type MemoTermRunEntry = {
    state: 'running' | 'done' | 'exit' | 'timeout' | 'stopped';
    lines: MemoTermLine[];
    code: number | null;
    durationMs: number;
    startedAt: number;
    truncated: boolean;
    shell: string;
};
// run-out / run-exit 事件载荷（run.Runner 通道）。
type MemoTermRunEvent = {
    id: string;
    data?: string;
    stream?: 'out' | 'err';
    code?: number;
    durationMs?: number;
    reason?: string;
};
// ResolveRunShell 的返回（d.ts 尚为待补 unknown，本地收窄）。
type MemoTermShellInfo = { path: string; name?: string; };
// createMemoTerm 依赖（bridge-memo-view / main.js 组合根注入）。
type MemoTermDeps = {
    backend: import('../../types/backend.d').Backend;
    flash: (msg: string, isErr?: boolean) => void;
    strictOwnership?: {
        windowName: string;
        appEvents: { onWindowOrBroadcast: (event: string, cb: (payload: unknown) => void) => () => void; };
    };
    appEvents?: { onWindowOrBroadcast: (event: string, cb: (payload: unknown) => void) => void; };
    normalizeTermText?: (text: string) => string;
    findRow?: (itemId: string) => HTMLElement | null;
};

export const TERM_TIMEOUT_MS = 120000; // 硬超时：不支持挂起任务（npm run dev 这类到点杀树）
export const TERM_MAX_LINES = 500;     // 输出块尾部保留行数（超出丢头部，Map 与 DOM 同步）
export const TERM_RUN_ID_PREFIX = 'memo-';

// buildShellArgv 命令字符串 → shell argv。shellName 是 ResolveRunShell 返回的 Name 字段
// （PowerShell 7 / Windows PowerShell / Git Bash / Command Prompt）。
// PowerShell 用 -Command（多行 = 多语句脚本）；GBK/UTF-8 输出由 run 通道 decodeRunOutput 兜底。
/** @param {string | null | undefined} shellName @param {unknown} command @returns {string[]} */
export function buildShellArgv(shellName: string | null | undefined, command: unknown): string[] {
  const name = String(shellName || '');
  const cmd = String(command == null ? '' : command);
  if (name.indexOf('PowerShell') >= 0) {
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd];
  }
  if (name.indexOf('Git Bash') >= 0) {
    return ['--login', '-c', cmd];
  }
  // 其余按 cmd 语义（Command Prompt / 未知兜底）
  return ['/d', '/s', '/c', cmd];
}

// trimTermLines 就地裁剪到尾部 max 行，返回丢掉的行数（0 = 没丢）。
/** @param {MemoTermLine[]} lines @param {unknown} max @returns {number} */
export function trimTermLines(lines: MemoTermLine[], max: unknown): number {
  const cap = Math.max(1, Number(max) || 1);
  if (!Array.isArray(lines) || lines.length <= cap) return 0;
  const dropped = lines.length - cap;
  lines.splice(0, dropped);
  return dropped;
}

// formatTermDuration 时长格式化：1.25 s / 12.3 s / 2 m 05 s；非法输入（null/负数/NaN）返回 ''。
/** @param {unknown} ms @returns {string} */
export function formatTermDuration(ms: unknown): string {
  if (ms == null) return '';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 10000) return (n / 1000).toFixed(2) + ' s';
  if (n < 60000) return (n / 1000).toFixed(1) + ' s';
  const m = Math.floor(n / 60000);
  const s = Math.round((n % 60000) / 1000);
  return m + ' m ' + String(s).padStart(2, '0') + ' s';
}

// formatTermStatus 状态行文案：运行中给实时感（ startedAt 起算），终态给退出码与耗时；
// 输出被 500 行截断时追加提示（truncated）。
/** @param {MemoTermRunEntry | null} entry @returns {string} */
export function formatTermStatus(entry: MemoTermRunEntry | null): string {
  if (!entry) return '';
  /** @param {number} now */
  const dur = (now: number) => formatTermDuration(Math.max(0, now - (entry.startedAt || now)));
  let text = '';
  switch (entry.state) {
    case 'running': {
      const t = dur(Date.now());
      text = t ? '运行中 ⋅ ' + t : '运行中';
      break;
    }
    case 'done':
      text = '完成 ⋅ 退出码 0' + (formatTermDuration(entry.durationMs) ? ' ⋅ ' + formatTermDuration(entry.durationMs) : '');
      break;
    case 'exit':
      text = '退出码 ' + entry.code + (formatTermDuration(entry.durationMs) ? ' ⋅ ' + formatTermDuration(entry.durationMs) : '');
      break;
    case 'timeout':
      text = '已超时终止（不支持挂起任务）' + (formatTermDuration(entry.durationMs) ? ' ⋅ ' + formatTermDuration(entry.durationMs) : '');
      break;
    case 'stopped':
      text = '已停止' + (formatTermDuration(entry.durationMs) ? ' ⋅ ' + formatTermDuration(entry.durationMs) : '');
      break;
    default:
      text = '';
  }
  return text + (entry.truncated ? '（输出已截断）' : '');
}

/** @param {string} itemId @returns {string} */
export function termRunId(itemId: string): string {
  return TERM_RUN_ID_PREFIX + String(itemId);
}

/** @param {MemoTermDeps} deps */
export function createMemoTerm(deps: MemoTermDeps) {
  // deps：{backend, flash, rt, normalizeTermText, findRow(itemId)->HTMLElement|null}
  // findRow 由 bridge-memo-view 提供（在 view.root 里查条目行）；活更新直接改 DOM、
  // 不整面板重渲染——流式期间可能正在编辑命令文本，整渲染会把行内编辑打掉。
  // termRuns: itemId → {state: 'running'|'done'|'exit'|'timeout'|'stopped', lines, code,
  //                     durationMs, startedAt, truncated, shell}
  
  const termRuns: Map<string, MemoTermRunEntry> = new Map();

  const strict = deps.strictOwnership;
  const runIDs = new Map<string, string>();
  const itemForRun = new Map<string, string>();
  const mounting = new Map<string, symbol>();
  const dispatched = new Set<string>();
  const stopping = new Map<string, Promise<{ok: boolean}>>();
  const cleanups: Array<() => void> = [];
  let disposed = false;
  let draining = false;
  let drain: Promise<void> | null = null;
  // Token is unique per view incarnation and is never derived from memo content.
  const instance = strict && globalThis.crypto?.randomUUID?.();
  let generation = 0;

  function forgetID(itemId: string) {
    const current = runIDs.get(itemId);
    if (current) itemForRun.delete(current);
    runIDs.delete(itemId);
  }

  function eventItemId(id: string): string | undefined {
    return strict ? itemForRun.get(id) : id.slice(TERM_RUN_ID_PREFIX.length);
  }

  async function stopRegistered(runId: string) {
    // Avoid waiting indefinitely for a lost IPC acknowledgement. An unsettled
    // strict stop is false rather than a claim that the process stopped.
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => deps.backend.RunStop(runId)).then(() => true, () => false),
        new Promise<boolean>(resolve => { timer = globalThis.setTimeout(() => resolve(false), 1500); }),
      ]);
    } finally {
      if (timer !== undefined) globalThis.clearTimeout(timer);
    }
  }

  function reportStopFailure() {
    deps.flash('未能确认该便签命令已停止；进程仍由运行超时限制', true);
  }

  // ===== 活更新（查不到行就跳过，整渲染自然从 Map 恢复） =====
  // ensureResultBlock 结果块就地创建（插入位置与 buildItem 一致：actions 之前）——
  // run() 建档后行内还没有这个块（整渲染才会画），流式 append 需要落点。
  /** @param {HTMLElement} row @returns {HTMLElement} */
  function ensureResultBlock(row: HTMLElement): HTMLElement {
    
    let box: HTMLElement | null = row.querySelector('.memo-term-result');
    if (!box) {
      box = document.createElement('div');
      box.className = 'memo-term-result';
      const status = document.createElement('div');
      status.className = 'memo-term-status';
      const out = document.createElement('div');
      out.className = 'memo-term-out';
      box.append(status, out);
      const actions = row.querySelector('.memo-item-actions');
      if (actions) row.insertBefore(box, actions);
      else row.appendChild(box);
    }
    return box;
  }

  /** @param {string} itemId */
  function removeResultBlock(itemId: string) {
    const row = deps.findRow ? deps.findRow(itemId) : null;
    const box = row && row.querySelector('.memo-term-result');
    if (box) box.remove();
  }

  /** @param {string} itemId */
  function paintLive(itemId: string) {
    const row = deps.findRow ? deps.findRow(itemId) : null;
    if (!row) return;
    const entry = termRuns.get(itemId);
    const btn =  (row.querySelector('.memo-run-btn')) as (HTMLButtonElement | null);
    if (btn) {
      const running = !!entry && entry.state === 'running';
      btn.innerHTML = iconSvg(running ? 'stop' : 'play', 12);
      btn.classList.toggle('running', running);
      btn.setAttribute('data-tip', running ? '停止运行' : (btn.dataset.cwdTip || '运行命令'));
    }
    if (entry) {
      const box = ensureResultBlock(row);
      // 结果块的 status/out 子节点由 ensureResultBlock 创建，必然存在
      const status =  (box.querySelector('.memo-term-status')) as (HTMLElement);
      status.textContent = formatTermStatus(entry);
      status.className = 'memo-term-status st-' + entry.state;
    }
  }

  /** @param {string} itemId @param {MemoTermLine[]} lines */
  function appendLiveLines(itemId: string, lines: MemoTermLine[]) {
    const row = deps.findRow ? deps.findRow(itemId) : null;
    const out = row && row.querySelector('.memo-term-out');
    if (!out) return;
    for (const line of lines) {
      const div = document.createElement('div');
      div.className = 'memo-term-line' + (line.stream === 'err' ? ' err' : '');
      div.textContent = line.text;
      out.appendChild(div);
    }
    // 循环条件已保证 childElementCount > 0，firstElementChild 非 null
    while (out.childElementCount > TERM_MAX_LINES) out.removeChild( (out.firstElementChild) as (Node));
    // 贴底滚动：仅当用户本来就停在输出块底部附近（跟 run.js 的 pinned 逻辑同款）
    const nearBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 32;
    if (nearBottom) out.scrollTop = out.scrollHeight;
  }

  /** @param {string} itemId */
  function resetLiveBlock(itemId: string) {
    const row = deps.findRow ? deps.findRow(itemId) : null;
    const out = row && row.querySelector('.memo-term-out');
    if (out) out.textContent = '';
  }

  // ===== 事件（run-out / run-exit，按 id 前缀过滤；run.js 对这些 id 不感知） =====
  /** @param {unknown} payload */
  function onRunOut(payload: unknown) {
    const p =  (payload) as (MemoTermRunEvent | null);
    if (!p || typeof p.id !== 'string' || !p.id.startsWith(TERM_RUN_ID_PREFIX)) return;
    const itemId = eventItemId(p.id);
    if (itemId === undefined) return;
    const entry = termRuns.get(itemId);
    if (!entry || entry.state !== 'running') return;
    const raw = String(p.data || '');
    const clean = deps.normalizeTermText ? deps.normalizeTermText(raw) : raw;
    if (!clean) return;
    const stream = p.stream === 'err' ? 'err' : 'out';
    const incoming =  (clean.split('\n').map((text) => ({text, stream}))) as (MemoTermLine[]);
    entry.lines.push(...incoming);
    if (trimTermLines(entry.lines, TERM_MAX_LINES)) entry.truncated = true;
    // DOM 的行数上限与 Map 的裁剪同口径：append 后把超限的旧行摘掉即可
    appendLiveLines(itemId, incoming);
  }

  /** @param {unknown} payload */
  function onRunExit(payload: unknown) {
    const p =  (payload) as (MemoTermRunEvent | null);
    if (!p || typeof p.id !== 'string' || !p.id.startsWith(TERM_RUN_ID_PREFIX)) return;
    const itemId = eventItemId(p.id);
    if (itemId === undefined) return;
    const entry = termRuns.get(itemId);
    if (!entry) return;
    const code = Number(p.code);
    const reason = p.reason === 'timeout' ? 'timeout'
      : entry.state === 'stopped' ? 'stopped'
        : code === 0 ? 'done' : 'exit';
    entry.state = entry.state === 'running' ? reason : entry.state;
    entry.code = code;
    entry.durationMs = Number(p.durationMs) || entry.durationMs;
    paintLive(itemId);
  }

  // 事件桥：宿主可注入（测试）；生产由 main.js 创建，经就绪队列注册。
  if (strict) {
    // Existing event bridge rejects broadcasts addressed to another window;
    // for unattributed frames only the currently registered exact run token counts.
    cleanups.push(strict.appEvents.onWindowOrBroadcast('run-out', onRunOut));
    cleanups.push(strict.appEvents.onWindowOrBroadcast('run-exit', onRunExit));
  } else if (deps.appEvents) {
    deps.appEvents.onWindowOrBroadcast('run-out', onRunOut);
    deps.appEvents.onWindowOrBroadcast('run-exit', onRunExit);
  } else {
    whenAppEvents((bridge: {onWindowOrBroadcast: (event: string, cb: (payload: unknown) => void) => void}) => {
      bridge.onWindowOrBroadcast('run-out', onRunOut);
      bridge.onWindowOrBroadcast('run-exit', onRunExit);
    });
  }

  // ===== 编排 =====
  // run(itemId, command, cwd)：解析 shell → RunExec。返回 {ok, error?}（失败已 flash）。
  /** @param {string} itemId @param {unknown} [command] @param {string | null | undefined} [cwd] @returns {Promise<{ok: boolean, error?: string}>} */
  async function run(itemId: string, command?: unknown, cwd?: string | null | undefined): Promise<{ ok: boolean; error?: string; }> {
    const cmd = String(command == null ? '' : command).trim();
    if (!cmd) return {ok: false, error: '命令为空'};
    if (disposed || draining) return {ok: false, error: '便签终端正在关闭'};
    if (strict && (!strict.windowName.trim() || !instance ||
        typeof deps.backend?.RegisterEventOwner !== 'function' ||
        typeof deps.backend?.RunStop !== 'function')) {
      return {ok: false, error: '当前窗不能登记终端命令归属'};
    }
    if (!deps.backend || typeof deps.backend.RunExec !== 'function' ||
        typeof deps.backend.ResolveRunShell !== 'function') {
      return {ok: false, error: '当前环境不支持运行终端条目'};
    }
    const prev = termRuns.get(itemId);
    if ((prev && prev.state === 'running') || mounting.has(itemId) || stopping.has(itemId)) {
      return {ok: false, error: '该条目正在运行或停止中'};
    }
    const reservation = Symbol();
    if (strict) mounting.set(itemId, reservation);
    try {
      return await startRun(itemId, cmd, cwd, reservation);
    } finally {
      if (mounting.get(itemId) === reservation) mounting.delete(itemId);
    }
  }

  async function startRun(itemId: string, cmd: string, cwd: string | null | undefined, reservation: symbol) {
    const cancelled = () => !!strict && (disposed || draining || mounting.get(itemId) !== reservation);
    const cancelledResult = {ok: false, error: '便签命令已取消'};
    // shell 跟随内置终端默认：pwsh 优先，不可用回退 Windows PowerShell
    
    let shell: MemoTermShellInfo | null = null;
    for (const kind of ['pwsh', 'powershell']) {
      try {
        // d.ts 的 RunShellInfo 尚为待补 unknown，按 Go 侧形状收窄
        const info =  (await deps.backend.ResolveRunShell(kind)) as (MemoTermShellInfo | null);
        if (cancelled()) return cancelledResult;
        if (info && info.path) { shell = info; break; }
      } catch (e) { /* 该 shell 不存在，试下一个 */ }
    }
    if (cancelled()) return cancelledResult;
    if (!shell) {
      deps.flash('未找到可用的 shell（pwsh / powershell）', true);
      return {ok: false, error: '未找到可用的 shell'};
    }
    
    const entry: MemoTermRunEntry = {
      state: 'running',
      lines: [],
      code: null,
      durationMs: 0,
      startedAt: Date.now(),
      truncated: false,
      shell: shell.name || '',
    };
    const runId = strict ? TERM_RUN_ID_PREFIX + instance + '-' + (++generation).toString(36) : termRunId(itemId);
    forgetID(itemId);
    runIDs.set(itemId, runId);
    itemForRun.set(runId, itemId);
    termRuns.set(itemId, entry);
    paintLive(itemId);
    resetLiveBlock(itemId);
    try {
      if (strict) {
        await deps.backend.RegisterEventOwner('run', runId);
        if (cancelled()) {
          await unregisterUnused(runId);
          return cancelledResult;
        }
      } else if (deps.backend && deps.backend.RegisterEventOwner) {
        Promise.resolve(deps.backend.RegisterEventOwner('run', runId)).catch(() => {});
      }
      if (strict) dispatched.add(runId);
      try {
        await deps.backend.RunExec(runId, shell.path, buildShellArgv(shell.name, cmd), String(cwd || ''), '', TERM_TIMEOUT_MS);
      } finally {
        dispatched.delete(runId);
      }
      if (cancelled()) {
        // Stop may have crossed the start IPC; retry by exact generation once
        // the host acknowledges the start, never stop a newer run.
        if (runIDs.get(itemId) !== runId || entry.state === 'stopped') {
          if (!await stopRegistered(runId)) reportStopFailure();
          return cancelledResult;
        }
      }
      return {ok: true};
    } catch (e) {
      if (strict) await unregisterUnused(runId);
      if (cancelled() || (strict && runIDs.get(itemId) !== runId)) return cancelledResult;
      forgetID(itemId);
      termRuns.delete(itemId);
      const msg = String((e &&  (e as ({ message?: string; })).message) || e);
      // 同窗口防重入已挡掉重复 id：走到这里基本是另一窗口正在运行同一条目
      const friendly = /已在运行/.test(msg) ? '该条目已在运行（可能正在另一窗口）' : '终端条目运行失败：' + msg;
      deps.flash(friendly, true);
      removeResultBlock(itemId);
      paintLive(itemId);
      return {ok: false, error: friendly};
    }
  }

  async function unregisterUnused(runId: string) {
    try { await deps.backend.UnregisterEventOwner?.('run', runId); }
    catch (e) { console.warn('未启动的便签命令归属由窗口关闭时清理', e); }
  }

  // stop(itemId)：手动停止。状态立刻翻 stopped（run-exit 随后到达时保留 stopped）。
  /** @param {string} itemId @returns {Promise<{ok: boolean}>} */
  function stop(itemId: string): Promise<{ok: boolean}> {
    if (!strict) return stopEntry(itemId);
    const previous = stopping.get(itemId);
    if (previous) return previous;
    const attempt = stopEntry(itemId).finally(() => {stopping.delete(itemId);});
    stopping.set(itemId, attempt);
    return attempt;
  }

  async function stopEntry(itemId: string): Promise<{ ok: boolean; }> {
    const pending = mounting.delete(itemId);
    const entry = termRuns.get(itemId);
    if (!entry || entry.state !== 'running') return {ok: true};
    entry.state = 'stopped';
    paintLive(itemId);
    if (strict) {
      const runId = runIDs.get(itemId);
      if (pending && runId && !dispatched.has(runId)) return {ok: true};
      if (runId && await stopRegistered(runId)) return {ok: true};
      if (entry.code !== null) return {ok: true}; // an actual exit overtook stop
      if (termRuns.get(itemId) === entry) {
        entry.state = 'running';
        paintLive(itemId);
      }
      reportStopFailure();
      return {ok: false};
    }
    if (deps.backend && typeof deps.backend.RunStop === 'function') {
      try { await deps.backend.RunStop(termRunId(itemId)); } catch (e) { /* 进程可能已退出，尽力而为 */ }
    }
    return {ok: true};
  }

  /** @param {string} itemId */
  function clear(itemId: string) {
    if (strict) void stop(itemId);
    forgetID(itemId);
    termRuns.delete(itemId);
    removeResultBlock(itemId);
    paintLive(itemId);
  }

  // stopAll：关面板（doc.tabUnmount）调用——停掉仍在跑的运行、清空内存态。
  /** @returns {Promise<void>} */
  async function stopAll() {

    draining = true;
    try {
      const ids = Array.from(new Set([...termRuns.keys(), ...stopping.keys()]));
      if (strict) {
        const outcome = await Promise.all(ids.map(stop));
        if (outcome.some(result => !result.ok)) throw new Error('仍有便签命令未确认停止');
      } else {
        const jobs: Array<Promise<void>> = [];
        for (const [itemId, entry] of termRuns) {
          if (entry.state === 'running' && deps.backend && typeof deps.backend.RunStop === 'function') {
            jobs.push(deps.backend.RunStop(termRunId(itemId)).catch(() => { /* 进程可能已退出，尽力而为 */ }));
          }
        }
        await Promise.all(jobs);
      }
      termRuns.clear();
      runIDs.clear();
      itemForRun.clear();
    } finally {
      // 取消还未建档、只在等 shell 解析的启动。
      mounting.clear();
      draining = false;
    }
  }

  async function dispose() {
    if (disposed) return stopAll();
    disposed = true;
    for (const off of cleanups.splice(0)) off();
    await stopAll();
  }

  /** @param {string} itemId @returns {MemoTermRunEntry | null} */
  function entryOf(itemId: string): MemoTermRunEntry | null {
    return termRuns.get(itemId) || null;
  }

  /** @returns {number} */
  function runningCount() {
    let n = 0;
    for (const entry of termRuns.values()) if (entry.state === 'running') n++;
    return n;
  }

  return {run, stop, clear, stopAll, dispose, entryOf, runningCount};
}
