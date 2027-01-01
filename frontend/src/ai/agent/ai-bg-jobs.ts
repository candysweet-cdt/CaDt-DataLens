// ai-bg-jobs.ts：后台命令作业的四张表与全部写口（B25）。
//
// 为什么单独成模块：三张表 + 监听集合原住 ai-subagents.ts，而**写操作**（追加输出 / 结算 / 对账 / 登记 / 游标）
// 散在 ai-panel.js 与 compose/tools-factory.ts 里，各自经 `bgJobLiveRef()` / `bgJobIndexRef()` / `bgJobCursorsRef()`
// 拿活引用直接改——「表有主人、但没有唯一写口」，面板与工具两侧都能造 / 改 / 删条目，对账还得自己读游标 Map。
// ai-subagents.ts 已接近 3,000 行硬限，搬回去会越线，故按工作单把表与操作整体提到这里。
//
// 收口后的写入面只有本文件：register / setCursor（作业启动与 check_command 的增量游标，工具侧唯一入口）、
// append（cmd-out 追加，限长 + 250ms 节流重渲）、finish（状态翻转、刷新、通知监听者，并在**满足原条件时**唤醒模型）、
// syncCardState（check_command / 停止命令的结果回写）、reconcile（「后台终端」弹层对账，1 秒重入闸门，不消费输出游标）、
// stop（停止作业，设游标 + 回写卡片）。
//
// 必须守住的旧语义：**reconcile 不写 bgJobCursors**——那是 check_command 的增量游标，读走会吞掉模型端未读输出；
// 对账只是问「真实状态如何」，拿到的 cursor 不落地。
//
// 唤醒只在该投时发一次：finish 里 `opts.wake && 状态刚翻转 && code !== -1 && 有作业条目` 四个条件同时成立才调
// `onExit`（由 ai-subagents 用它拼通知并投信箱）。check_command 轮询与弹层对账走同一函数但不带 wake——模型已主动
// 查询就不再打扰；code=-1 是被停止，也不投。

import {AI_BG_LIVE_MAX_CHARS} from '../core/ai-constants.ts';
import {sha256Hex} from '../../core/ai-settings/model-catalog-v2-digest.ts';
import {newId} from '../../core/id.ts';
import {legacyPathKey, stripTrailingSlashes} from '../../core/path-key.ts';
import {takeBgReconcileSlot} from '../core/ai-throttle.ts';

// Go 的 bg-N 在重启后会复用。把启动时的归属与一次性代际随工具消息保存；
// 支线复制消息、会话换根时不能把旧输出当作本会话启动的作业。
export function bgJobInstanceOwner(root: string, sessionId: string, jobId: string) {
    const path = /^(?:[a-z]:|[\\/]{2})/i.test(root) ? legacyPathKey(root) : stripTrailingSlashes(root);
    return sha256Hex(JSON.stringify([path, sessionId, jobId])).slice(0, 32);
}
export function validBgJobInstance(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{32}\.[a-z0-9]{17,32}$/.test(value);
}

/** 实时输出保留的行数上限（超出丢最早的）。 */
const AI_BG_LIVE_MAX_LINES = 200;

export type AIBgJobsDeps = {
    /** 后端命令桥（AICommandStatus / AICommandStop）。 */
    backend: any;
    /** 单条工具消息原地刷新（面板 ui 端口）。 */
    refreshToolWrap: (session: any, message: any) => void;
    /** 头部徽标 / 会话列表的运行中标记刷新。 */
    notifyBackgroundActivity: () => void;
    /**
     * 真实退出后唤醒模型。**只在 finish 判定该投时调用一次**；文案与投递由 ai-subagents 负责
     * （它持有 deliverBgExitNotice 与 buildBgJobExitNotice）。
     */
    onExit: (entry: any, info: any) => void;
};

export function createAIBgJobs(deps: AIBgJobsDeps) {
    const index = new Map<string, any>();       // jobId -> {session, message, command, cwd, startedAt}
    const live = new Map<string, any>();        // jobId -> {session, message, lines, text, timer}
    const cursors = new Map<string, any>();     // jobId -> check_command 的增量读取游标
    const listeners = new Set<(jobId: any) => void>();

    function notifyListeners(jobId: any) {
        for (const fn of listeners) {
            try { fn(jobId); } catch (e) { /* 订阅方自己出错不影响作业状态推进 */ }
        }
    }

    // ---- 查询面（HUD / 弹层 / 会话列表 / LRU 保护读这里，不再拿 Map） ----

    /** 作业条目（启动时登记；查不到返回 undefined）。 */
    function entryOf(jobId: any) {
        return index.get(String(jobId || ''));
    }

    /** 全部作业条目（HUD 计数、对账遍历）。 */
    function entries() {
        return [...index.values()];
    }

    /** 作业归属的会话 id（LRU 淘汰保护名单：正文抽空会丢输出）。 */
    function sessionIds() {
        return [...index.values()].map((entry) => entry && entry.session && entry.session.id).filter(Boolean) as string[];
    }

    function cursorOf(jobId: any) {
        return cursors.get(String(jobId || '')) || 0;
    }

    /** 订阅作业状态变化（返回取消订阅函数）。 */
    function subscribe(fn: (jobId: any) => void) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
    }

    /** 作业快照（内容区终端标签页读取：命令、工作目录、状态、日志）。 */
    function snapshot(jobId: any) {
        const key = String(jobId || '');
        const entry = index.get(key);
        if (!entry) return null;
        const item = live.get(key);
        const bg = (entry.message && entry.message.bg) || {};
        return {
            jobId: key,
            command: entry.command,
            cwd: entry.cwd,
            startedAt: entry.startedAt,
            state: bg.state || 'unknown',
            code: bg.code == null ? null : bg.code,
            log: (item && item.text) || String(entry.message.bgLog || ''),
        };
    }

    // ---- 写口 ----

    /** 作业启动登记（工具侧唯一入口；归属校验读同一个 index）。 */
    function register(jobId: any, entry: any) {
        const bg = entry?.message?.bg;
        const root = entry?.session?.workspace;
        if (bg && bg.jobId === jobId && root && entry.rootSessionId) {
            const owner = bgJobInstanceOwner(root, entry.rootSessionId, jobId);
            bg.instance = owner + '.' + newId('', {suffixLength: 18});
        }
        index.set(String(jobId || ''), entry);
    }

    /** check_command 的增量游标（读走会推进模型端已读位置，只有 check_command 用）。 */
    function setCursor(jobId: any, cursor: any) {
        cursors.set(String(jobId || ''), cursor);
    }

    /**
     * cmd-out 追加：限长 → 同步 message.bgLog → 250ms 节流重渲 + 通知监听者。
     * 完全没有输出的作业不会进 live 表（结算时退回 index 取消息，见 finish）。
     */
    function append(session: any, message: any, stream: any, data: any) {
        if (!message || !message.bg) return;
        const key = message.bg.jobId;
        let item = live.get(key);
        if (!item) {
            item = {session, message, lines: [], text: '', timer: 0};
            live.set(key, item);
        }
        item.session = session;
        item.message = message;
        item.lines.push((stream === 'err' ? '[stderr] ' : '') + data);
        if (item.lines.length > AI_BG_LIVE_MAX_LINES) item.lines.splice(0, item.lines.length - AI_BG_LIVE_MAX_LINES);
        item.text = item.lines.join('\n');
        if (item.text.length > AI_BG_LIVE_MAX_CHARS) item.text = '…（早期输出已省略）\n' + item.text.slice(-AI_BG_LIVE_MAX_CHARS);
        message.bgLog = item.text;
        if (!item.timer) {
            item.timer = setTimeout(() => {
                item.timer = 0;
                deps.refreshToolWrap(session, message);
                notifyListeners(key);
            }, 250);
        }
    }

    /**
     * 结算：状态翻转（只在 running 时翻，迟到/重复退出不会改写已定状态）、刷新、
     * 通知监听者，并按原条件唤醒一次。
     */
    function finish(jobId: any, code: any, opts?: any) {
        const key = String(jobId || '');
        const item = live.get(key);
        const entry = index.get(key);
        // live 只在首次收到 cmd-out 时创建；完全没有输出的作业（如 sleep 2; exit 0）从出生到
        // 结束都没有该条目，直接 return 会让卡片永远停在 running——退回 index 取消息对象。
        const target = (item && item.message && item.message.bg)
            ? item
            : (entry && entry.message && entry.message.bg
                ? {session: entry.session, message: entry.message}
                : null);
        if (!target) return;
        const bg = target.message.bg;
        // 退出码可能以字符串到达（cmd-exit 广播 / 后端返回值），统一换算成数字再判 -1
        const codeNum = (code == null || code === '') ? null : Number(code);
        const exitedNow = bg.state === 'running';
        if (exitedNow) {
            bg.state = codeNum === -1 ? 'stopped' : 'exited';
            bg.code = codeNum;
        } else {
            // 迟到 / 重复退出：只补退出码，不改已定状态（stopped 不能被后来的 exited 覆盖）
            bg.code = codeNum;
        }
        if (item && item.timer) {
            clearTimeout(item.timer);
            item.timer = 0;
        }
        deps.refreshToolWrap(target.session, target.message);
        deps.notifyBackgroundActivity();
        notifyListeners(key);
        // 真实退出事件（cmd-exit）且状态刚刚翻转才唤醒：check_command 轮询 / 弹层对账走同一
        // 函数但没带 wake——模型已主动查询就不再打扰；code=-1 是被停止，同样不投递。
        if (opts && opts.wake && exitedNow && codeNum !== -1 && entry) {
            deps.onExit(entry, {
                jobId: key,
                command: entry.command,
                code: codeNum,
                durationMs: entry.startedAt ? Date.now() - entry.startedAt : 0,
            });
        }
    }

    /** check_command / stop_command 的结果同步回作业卡片状态。 */
    function syncCardState(jobId: any, st: any) {
        if (!st || st.state !== 'exited') return;
        finish(jobId, st.code);
    }

    /**
     * 「后台终端」弹层对账：running 只来自内存里的 message.bg.state，靠 cmd-exit 事件推进。
     * 事件一旦错过（修复前结束的作业、或事件早于登记到达），卡片会永久停在「后台运行中…」，
     * 而事件不会重放。打开弹层时按需向后端确认一次真实状态。
     *
     * 注意：**不写游标** —— 那是 check_command 的增量游标，读走会吞掉模型端未读输出。
     * 1 秒重入闸门在 ai/core/ai-throttle.ts（takeBgReconcileSlot）。
     */
    async function reconcile(): Promise<{ok: boolean; failed: number; changed: boolean; skipped?: boolean}> {
        if (!deps.backend.AICommandStatus) return {ok: true, failed: 0, changed: false};
        const now = Date.now();
        if (!takeBgReconcileSlot(now)) return {ok: true, failed: 0, changed: false, skipped: true};
        const pending: string[] = [];
        let changed = false;
        let failed = 0;
        for (const [jobId, entry] of index) {
            const bg = entry && entry.message && entry.message.bg;
            if ((bg && bg.state) === 'running') pending.push(jobId);
        }
        for (const jobId of pending) {
            let st = null;
            try {
                st = await deps.backend.AICommandStatus(jobId, cursors.get(jobId) || 0);
            } catch (e) {
                failed += 1;
                continue; // 查询失败保持原状，下次打开弹层再试；汇总进 failed 供摘要提示重试
            }
            if (!st) continue;
            if (st.state === 'exited') {
                syncCardState(jobId, st);
            } else if (st.state === 'notfound') {
                // 应用重启后作业表已清空：收敛为已停止，避免永久转圈
                const entry = index.get(jobId);
                const bg = entry && entry.message && entry.message.bg;
                if (bg && bg.state === 'running') {
                    bg.state = 'stopped';
                    bg.code = -1;
                    deps.refreshToolWrap(entry.session, entry.message);
                    changed = true;
                }
            }
        }
        if (changed) deps.notifyBackgroundActivity();
        return {ok: failed === 0, failed, changed};
    }

    /** 停止作业：设游标 + 回写卡片状态（旧实现的 bridgeStopBgJob）。 */
    async function stop(jobId: any) {
        if (!deps.backend.AICommandStop) throw new Error('当前版本不支持停止后台命令');
        const key = String(jobId || '');
        const st = await deps.backend.AICommandStop(key);
        cursors.set(key, Number(st && st.cursor) || 0);
        syncCardState(key, st);
        return st || null;
    }

    return {
        register, entryOf, entries, sessionIds, cursorOf, setCursor, subscribe,
        append, finish, syncCardState, reconcile, snapshot, stop,
    };
}

export type AIBgJobs = ReturnType<typeof createAIBgJobs>;
