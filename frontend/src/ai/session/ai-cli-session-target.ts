// ai-cli-session-target.ts：`datalens agent --resume / --fork-session` 的落点解析。
//
// CLI 无头运行原本每次都「新建一条一次性会话 → 跑完删掉」。P3 让它能把新回合**追加到已有持久会话**
// （--resume <id|latest>），或者先从那条会话分叉再跑（--fork-session，源会话一字不动）。
//
// 四条口径（改动按行为变化评审）：
//   ① **归属是硬约束**：只能续跑「属于本次 --cwd 所在工作区」的会话。跨工作区续跑会让工具根、
//      记忆、AGENTS.md 与用户预期的仓库不一致——宁可拒绝，不要悄悄换仓库。
//   ② **档位只许更窄**：续跑请求的权限档不得比该会话已有档位更宽。这条同时是给无头写档开的
//      唯一受控出口：用户必须在面板里把该会话放到 auto / full，CLI 才可能写文件；命令行自己
//      升不上去（与编排执行会话同口径，见 ai-orchestration-sessions.ts 语义①）。
//   ③ **占用不抢**：本地在跑（流式 / 压缩）或跨窗口 / 跨进程租约被持有，一律报 busy，
//      不去 acquire 别人的租约——两个写入者交替改写同一份 JSONL 比拒绝执行糟得多。
//   ④ 懒加载会话（`_stub`）必须先读盘；读不出来不许起轮（正文缺失时起轮会写出一份没有历史的会话）。
import {SCOPE_RANK} from './ai-session-create-command.ts';
import {forkMessages, forkSettings} from './ai-session-fork.ts';

/** 会话对象（值类型未收口，同编排模块口径标 any）。 */
type SessionLike = any;

export type CLISessionTargetDeps = {
    /** 面板会话表（含未读正文的 `_stub` 条目）。 */
    sessionList: () => SessionLike[];
    sessionById: (id: string) => SessionLike | null;
    /** 补懒加载正文；成功返回 true。 */
    loadSession: (session: SessionLike) => Promise<boolean>;
    /** 建新会话骨架（标题 + 默认字段）。 */
    createSessionData: (title: string) => SessionLike;
    addSession: (session: SessionLike) => void;
    persistSessions: () => void;
    /** 本窗口的活动判定（流式 / 压缩中）。 */
    isBusy: (id: string) => boolean;
    /** 跨窗口 / 跨进程租约判定（后端 AISessionLeaseStatus.busy）；探测失败按「未被占用」处理。 */
    leaseBusy: (id: string) => Promise<boolean>;
    /** 会话归属工作区的归一化 key。 */
    workspaceKeyOf: (session: SessionLike) => string;
    /** 会话当前权限档。 */
    scopeOf: (session: SessionLike) => string;
    now: () => number;
};

export type CLISessionTargetRequest = {
    /** --resume 原值：会话 id 或 'latest'；空 = 不走本模块（全新运行）。 */
    resume: string;
    /** --fork-session。 */
    fork: boolean;
    /** 本次 --cwd 的归一化工作区 key（归属判定的基准）。 */
    workspaceKey: string;
    runId: string;
    /** --permission-mode 请求档。 */
    permission: string;
};

export type CLISessionTargetResult =
    | {ok: true; mode: 'resumed' | 'forked'; sessionId: string; scope: string; keep: true}
    | {ok: false; reason: ResumeFailure; message: string};

/** 失败类别（Go 侧按它映射退出码，文案只说事实与下一步）。 */
export type ResumeFailure = 'not_found' | 'wrong_workspace' | 'too_wide' | 'busy' | 'load_failed';

// 目标会话的挑选（纯函数，不含 IO）：latest 取本工作区最近更新的一条。
export function pickResumeTarget(
    sessions: SessionLike[],
    opts: {resume: string; workspaceKey: string; keyOf: (s: SessionLike) => string; now?: () => number},
): {session: SessionLike | null; reason: ResumeFailure | ''; message: string} {
    const list = Array.isArray(sessions) ? sessions.filter(Boolean) : [];
    const wanted = String(opts.resume || '').trim();
    if (!wanted) return {session: null, reason: 'not_found', message: '没有给出要续跑的会话'};
    if (wanted.toLowerCase() !== 'latest') {
        const hit = list.find((item) => String(item.id || '') === wanted);
        if (!hit) {
            return {session: null, reason: 'not_found', message: '本窗口没有 id 为 `' + wanted + '` 的会话（可能已被删除或属于别的工作区）'};
        }
        return {session: hit, reason: '', message: ''};
    }
    // latest：只看本工作区、未归档、未停止在跑的候选；updatedAt 缺失按 0 处理。
    const pool = list.filter((item) => !item.archivedAt && opts.keyOf(item) === opts.workspaceKey);
    if (!pool.length) {
        return {session: null, reason: 'not_found', message: '本工作区没有可续跑的会话（--cwd 指向的仓库里还没有历史会话）'};
    }
    let best = pool[0];
    for (const item of pool) {
        const at = Number(item.updatedAt) || 0;
        const bestAt = Number(best.updatedAt) || 0;
        if (at > bestAt) best = item;
    }
    return {session: best, reason: '', message: ''};
}

/**
 * 档位宽窄：请求档不得比会话已有档更宽。
 *
 * 注意 SCOPE_RANK 的方向是**数值越小越宽**（full:0 / auto:1 / edit:2 / read:3），
 * 与 ai-orchestration-sessions.ts 的「编排执行会话不能比发起会话更宽」同一条判定：
 * 请求档的排名更小 = 更宽 = 拒绝。别照「数字大 = 权限高」的直觉反着写。
 */
export function isWiderThanSession(permission: string, sessionScope: string): boolean {
    const wanted = SCOPE_RANK[String(permission || '').trim()] ?? SCOPE_RANK.read;
    const have = SCOPE_RANK[String(sessionScope || '').trim()] ?? SCOPE_RANK.read;
    return wanted < have;
}

/**
 * 解析并（在 fork 时）建立本次无头运行要落在哪个会话上。
 *
 * resumed 与 forked 两种结果都要求调用方**运行结束后不要删除该会话**（keep=true）：
 * 用户既然点名续跑 / 分叉，就是要留下这份记录。
 */
export async function resolveCLISessionTarget(
    deps: CLISessionTargetDeps,
    req: CLISessionTargetRequest,
): Promise<CLISessionTargetResult> {
    const picked = pickResumeTarget(deps.sessionList(), {
        resume: req.resume, workspaceKey: req.workspaceKey, keyOf: (item) => deps.workspaceKeyOf(item),
    });
    if (!picked.session) return {ok: false, reason: picked.reason || 'not_found', message: picked.message};
    const source = picked.session;
    if (deps.workspaceKeyOf(source) !== req.workspaceKey) {
        return {
            ok: false, reason: 'wrong_workspace',
            message: '会话 `' + source.id + '` 不属于本次 --cwd 的工作区（' + req.workspaceKey + '）。'
                + '跨工作区续跑会让工具根与记忆指向别的仓库，已拒绝；请把 --cwd 指到该会话所属仓库。',
        };
    }
    const scope = deps.scopeOf(source) || 'read';
    if (isWiderThanSession(req.permission, scope)) {
        return {
            ok: false, reason: 'too_wide',
            message: '会话 `' + source.id + '` 的权限档是 ' + scope + '，无头请求的 ' + req.permission
                + ' 比它更宽，已拒绝。要放开写：先在面板里把这条会话切到对应档位（这是用户本人的授权动作），'
                + '或降低 --permission-mode。',
        };
    }
    if (deps.isBusy(source.id)) {
        return {ok: false, reason: 'busy', message: '会话 `' + source.id + '` 正在本窗口生成或压缩上下文，未起新回合（不抢在飞的写入）。'};
    }
    // 租约探测失败按「未被占用」继续：真正的互斥发生在起轮时面板自己 acquire 租约那一步
    // （现有机制），这里把探测失败当占用反而会让「后端刚好没就绪」变成续跑不可用。
    let occupied = false;
    try {
        occupied = await deps.leaseBusy(source.id);
    } catch (e) {
        // 忽略原因：租约探测读不到 ≠ 被占用；真互斥由起轮时的 acquire 兜底。
        occupied = false;
    }
    if (occupied) {
        return {ok: false, reason: 'busy', message: '会话 `' + source.id + '` 的租约被另一个窗口或无头运行持有，未起新回合（不抢租约）。'};
    }
    if (source._stub) {
        const loaded = await deps.loadSession(source);
        if (!loaded) {
            return {
                ok: false, reason: 'load_failed',
                message: '会话 `' + source.id + '` 正文读取失败：' + (source._loadError || '未知原因') + '，未起新回合。',
            };
        }
    }
    if (!req.fork) {
        return {ok: true, mode: 'resumed', sessionId: source.id, scope, keep: true};
    }
    const forked = forkMessages(source);
    if (!forked.ok) {
        return {ok: false, reason: 'load_failed', message: '分叉失败：会话 `' + source.id + '` 的消息快照无法深拷贝（' + forked.reason + '）。'};
    }
    const branch = deps.createSessionData(cliForkTitle(source.title, req.runId));
    Object.assign(branch, forkSettings(source));
    // 工作区固定成本次的 --cwd（归属已校验一致），别沿用 forkSettings 可能带出来的空值：
    // 无头会话没有根就没有工具白名单之外的任何回落可言。
    branch.workspace = source.workspace || '';
    branch.messages = forked.messages;
    branch.updatedAt = deps.now();
    deps.addSession(branch);
    deps.persistSessions();
    return {ok: true, mode: 'forked', sessionId: branch.id, scope: deps.scopeOf(branch) || scope, keep: true};
}

/** 工厂形态（与 ai/session 域其它模块一致）：注入依赖，返回带 `resolve` 的对象。 */
export function createCLISessionTarget(deps: CLISessionTargetDeps) {
    return {resolve: (req: CLISessionTargetRequest) => resolveCLISessionTarget(deps, req)};
}

/** 分叉会话的标题：与面板「分支 · X」同思路，另加 runId 便于在列表里认出是 CLI 建的。 */
export function cliForkTitle(sourceTitle: unknown, runId: string): string {
    const title = String(sourceTitle || '').trim();
    const base = title && title !== '新会话' && title !== '会话' ? title : '会话';
    return ('CLI 分支 · ' + base).slice(0, 52) + ' · ' + String(runId || '').slice(0, 12);
}
