// ai-write-exec.ts：`write_file` / `edit_file` 的**写入执行协调**（权限闸门链 → 审批 → 落盘）。
//
// 架构评估第二阶段切口（原 ai-panel.js:7074-7277，226 行）。
//
// 为什么这一块比「渲染调度」值得搬：它有**顺序语义**——哪一道闸先拦，决定了用户看到什么、
// 留痕记成什么、以及会不会把一个本该拒绝的写请求落到盘上。这套顺序以前只能靠人读代码确认，
// 现在每一道闸都有独立断言（见同名测试）。
//
// 闸门顺序（**不可调换**）：
//   ① 停止闸门：规则 / 审批 await 期间用户可能已按停止 → 不再落盘；
//   ② 主根隔离写闸：隔离区开启期间主根只读（全档生效，含完全权限）；
//   ③ 子代理：项目 deny/ask → appdata 敏感 → 能力快照可写根（三者在 decidePermission 之前）；
//      子代理**没有审批通道**，所以 ask 也按拒绝处理；
//   ④ 主会话：decidePermission（含 risky / outOfWorkspace），appdata 敏感把 auto 放行转 ask；
//   ⑤ 子代理 workspace-write 的**落盘前权威判定**（Go 侧 Lstat/EvalSymlinks，前端只是快筛）；
//   ⑥ 落盘（租约回合只发起一次版本校验写入，审阅不接管保存）。
import type {TurnWriteBinding} from '../chat/ai-turn-review.ts';
import {createLogger} from '../../core/logger.ts';

import type {SessionLike} from '../session/ai-session-normalize.ts';
import type {AIPathFn} from '../core/ai-contract-types.ts';
import {aiPathDir} from '../core/ai-path.ts';
// 附加目录成员的限定名（api::src/x.json）：写侧回执与审批卡显示它，真实目标仍由 path 承载。
import {workspaceMemberLabel} from '../core/ai-workspace-paths.ts';
import type {
    decidePermission as decidePermissionFn,
    evaluatePermissionRules as evaluateRulesFn,
} from '../security/ai-permissions.ts';

// decidePermission 的入参/返回是本域权限链的真源——注入的 evaluateRules / decidePermission /
// projectRules 必须与其对齐，别处再手写一份就会漂移。
type DecideInput = NonNullable<Parameters<typeof decidePermissionFn>[0]>;
type DecideResult = ReturnType<typeof decidePermissionFn>;
type AIPermissionRules = NonNullable<DecideInput['rules']>;
type PermissionKindInput = Parameters<typeof evaluateRulesFn>[1];

// 会话运行态字段：子代理派生时挂在会话对象上（不进 normalizeSession 的持久化形状），
// 写闸消费它们做子代理快筛——这里显式补齐，而不是回 any。
type WriteSession = SessionLike & {
    parentSessionId?: string;
    capabilities?: {fs?: {mode?: string; writableRoots?: unknown} | null} | null;
};

/** 工具消息的最小消费面（闸门链改写状态 / 审批对象）。 */
type ToolMessageLike = {
    status?: string;
    activityStatus?: string;
    content?: string;
    approval?: Record<string, unknown>;
    [key: string]: unknown;
};

/** applyWorkspaceWrite 的第三个参数：写执行体与审批卡共用的载荷（read-bundle / file-write-bundle 同形）。 */
type WorkspaceWriteInfo = {
    tool: string;
    path: string;
    relPath: string;
    content: string;
    eol?: string;
    hasBom?: boolean;
    enc?: string;
    expectMtime?: string;
    expectedVersion?: string;
    newFile?: boolean;
    added: number;
    removed: number;
    truncated?: boolean;
    diff?: ReadonlyArray<unknown>;
    outOfWorkspace?: boolean;
    appDataSensitive?: boolean;
    appInitiated?: boolean;
};

// 无回合租约的旧宿主、子代理和应用代发动作仍走普通文件接口。
type WriteBackend = {
    AISaveFileChecked?: (request: Record<string, unknown>) => Promise<unknown>;
    WriteBoundaryCheck?: (rootsJSON: string, path: string) => Promise<string>;
    AIEnsureDir?: (dir: string) => Promise<void>;
    SaveFileChecked?: (path: string, content: string, eol: string, hasBom: boolean, enc: string, expectMtime: string) => Promise<{conflict?: boolean; deleted?: boolean; mtime?: string}>;
    SaveFile?: (path: string, content: string, eol: string, hasBom: boolean, enc: string) => Promise<void>;
};

export type AIWriteExecDeps = {
    turnWrite?: (toolMessage: ToolMessageLike, info: WorkspaceWriteInfo) => TurnWriteBinding | undefined;
    /** 读会话权限档。 */
    scopeOf: (session: WriteSession) => NonNullable<DecideInput['scope']>;
    /** 该文件在本次会话里已被改脏（达阈值转人工）。 */
    isFileDirty: (path: string) => boolean;
    /** 自动写风险合成（路径敏感 / 体量等）。 */
    isAutoWriteRisky: (path: string, session: WriteSession) => boolean;
    /** 项目权限规则（惰性读盘）。 */
    projectRules: (force?: boolean, session?: WriteSession) => Promise<AIPermissionRules>;
    /** 轮次是否已被用户停止 / 终止。 */
    toolHalted: (toolMessage: ToolMessageLike) => boolean;
    /** 相对会话根的路径。 */
    relPathOf: AIPathFn<'aiRelPath'>;
    /** 会话作用域根。 */
    scopeRootOf: (session: WriteSession) => string;
    /** 规则主体归一（写进规则的路径形态）。 */
    ruleSubject: (relPath: string) => string;
    /** 会话上的 worktree 状态归一。 */
    normalizeWorktree: (value: unknown) => unknown;
    /** 主根只读判定（隔离期间）。 */
    mainRootWriteVerdict: (worktree: unknown, relPath: string) => {verdict: string; message?: string};
    logPermission: (kind: string, subject: string, decision: string, source: string, rule?: string) => void;
    refreshTool: (session: WriteSession, toolMessage: ToolMessageLike) => void;
    evaluateRules: (rules: AIPermissionRules, kind: PermissionKindInput, subject: unknown) => ReturnType<typeof evaluateRulesFn>;
    /** 子代理能力快照的可写根判定。 */
    subWriteVerdict: (caps: unknown, path: string) => {verdict: string; source?: string; reason?: string};
    decidePermission: (input: DecideInput) => DecideResult;
    isPathApproved: (session: WriteSession, path: string) => boolean;
    /** 审批结果落盘（保住「已批准」这个事实不被排队写盘覆盖）。 */
    persistApproval: (session: WriteSession, toolMessage: ToolMessageLike) => void;
    /** 弹审批卡。 */
    requestApproval: (session: WriteSession, toolMessage: ToolMessageLike, info: WorkspaceWriteInfo) => Promise<{approved: boolean; cancelled?: boolean}>;
    /** 后端（惰性）。 */
    backend: () => WriteBackend | null;
    /** 回写读指纹（同会话后续写入不必重读）。 */
    recordWrite: (session: WriteSession, path: string, mtime: unknown) => void;
    /** 记一次改动（工具卡 / 变更汇总）。 */
    recordChange: (session: WriteSession, info: WorkspaceWriteInfo) => void;
    /** 通知外部「文件变了」（编辑器 / 监听）。 */
    notifyFileChanged: (path: string) => void;
};

type WriteReply = {ok?: boolean; conflict?: boolean; deleted?: boolean; mtime?: string};
const writeLog = createLogger('ai.write');

async function saveTurnFile(backend: WriteBackend, message: ToolMessageLike, info: WorkspaceWriteInfo, binding: TurnWriteBinding) {
    if (!backend.AISaveFileChecked || !binding.stamp) {
        message.activityStatus = 'denied';
        throw new Error('缺少会话写权，未执行写入。');
    }
    const {observe, ...identity} = binding;
    // 发起后只认这一次调用的结果，不能在异常或不完整回包后再走 SaveFileChecked。
    const result = await backend.AISaveFileChecked({...identity, path: info.path, content: info.content,
        eol: info.eol || '', bom: !!info.hasBom, encoding: info.enc || 'utf-8',
        expected: info.expectedVersion || info.expectMtime || '', absent: !!info.newFile}) as
        {saved?: WriteReply; rejected?: string; reviewToken?: unknown; captured?: boolean} | null;
    if (typeof result?.rejected === 'string' && result.rejected && !result.saved) {
        message.activityStatus = 'denied';
        throw new Error(result.rejected);
    }
    const saved = result?.saved;
    if (!saved || !(saved.ok === true || saved.conflict === true || saved.deleted === true)) {
        throw new Error('写入状态无法确认，未自动重试。');
    }
    try { observe(result?.reviewToken, result?.captured === true); }
    catch { writeLog.warn('未能登记差异，保留原写入结果'); }
    return saved;
}

export function createAIWriteExec(deps: AIWriteExecDeps) {
    /** 拒绝收尾：状态、留痕、卡片、文案四处同时落定，避免「已拒绝」被显示成「完成」。 */
    function deny(session: WriteSession, toolMessage: ToolMessageLike, info: WorkspaceWriteInfo, content: string, message: string, extra?: Record<string, unknown>) {
        toolMessage.status = 'done';
        toolMessage.activityStatus = 'denied';
        toolMessage.content = content;
        if (extra) toolMessage.approval = extra;
        deps.refreshTool(session, toolMessage);
        return message;
    }

    async function applyWorkspaceWrite(session: WriteSession, toolMessage: ToolMessageLike, info: WorkspaceWriteInfo) {
        const scope = deps.scopeOf(session);
        const dirty = deps.isFileDirty(info.path);
        const risky = dirty || deps.isAutoWriteRisky(info.path, session);
        const rules = await deps.projectRules(false, session);
        // 规则 / 审批 await 期间用户可能已按停止：不再落盘（同 run_command 的停止闸门）
        if (deps.toolHalted(toolMessage)) {
            toolMessage.status = 'error';
            toolMessage.content = '用户已停止生成，写入已取消。';
            deps.refreshTool(session, toolMessage);
            return '用户已停止生成，写入已取消。';
        }
        const relRaw = deps.relPathOf(deps.scopeRootOf(session), info.path);
        const rel = deps.ruleSubject(relRaw);
        // 显示用名字：附加目录成员显示限定名（api::src/x.json），主目录与工作区外保持旧显示。
        // **规则主体仍用 relRaw**（授权口径不变：限定路径不扩大任何规则的匹配面）。
        const shownPath = workspaceMemberLabel(deps.scopeRootOf(session), info.path) || info.relPath;
        // 主会话隔离写闸：隔离区开启期间主根只读（全档生效，含完全权限）——回灌只能走
        // worktree_manage(export) 的补丁审批卡。否则导出预检冲突时模型会「直接改主根对齐」
        // 把未审阅内容写进主根（真机）。/init 是应用代发的用户动作，不在此列。
        const ownWorktree = (!session.parentSessionId && !info.appInitiated)
            ? deps.normalizeWorktree(session.worktree)
            : null;
        if (ownWorktree) {
            const worktreeVerdict = deps.mainRootWriteVerdict(ownWorktree, relRaw);
            if (worktreeVerdict.verdict === 'deny') {
                deps.logPermission('write', rel, 'deny', 'worktree-isolation', '');
                // 操作留痕与工具卡头据此显示「已拒绝」，而不是伪装成「完成」
                return deny(session, toolMessage, info, '隔离工作区开启期间主根只读',
                    worktreeVerdict.message as string);
            }
        }
        // 子代理写：按能力快照 fs.mode + writableRoots 快筛——只读确定性拒绝（写工具本不该挂载，
        // 幻觉调用在这里兜住）、workspace-write 限可写根内、danger-full-access 直通。
        // 项目 deny 规则先于能力快照：子代理不能审批，ask 同样确定性拒绝——那是用户的明确禁令 /
        // 要求人工把关的项，写能力再大也不能越过（含 permissions.json 自改链）。
        // 前端快筛只做字符串规范化比对，落盘前的权威判定（符号链接 / TOCTOU）在 Go 侧。
        let decision: DecideResult;
        const subCaps = session.parentSessionId ? session.capabilities : null;
        if (subCaps) {
            const ruleHit = deps.evaluateRules(rules, 'write', rel);
            if (ruleHit.decision === 'deny' || ruleHit.decision === 'ask') {
                deps.logPermission('write', rel, 'deny', 'project', ruleHit.rule);
                return deny(session, toolMessage, info, '项目权限规则禁止写入该文件',
                    ruleHit.decision === 'ask'
                        ? '项目权限规则对该路径要求人工审批，子代理没有审批通道：写入被拒绝（规则 ' + ruleHit.rule
                            + '）。不要重试，在最终结论中说明该限制，由主代理决定如何处理。'
                        : '项目权限规则禁止写入：' + info.relPath + '（规则 ' + ruleHit.rule + '）');
            }
            // 子代理没有审批通道：appdata 敏感写入确定性拒绝（对齐读侧 ask→deny）。
            // 否则 full 父派出的 danger-full-access 子代理可写 appdata，却读不了同一文件（倒挂）。
            if (info.appDataSensitive) {
                deps.logPermission('write', rel, 'deny', 'appdata', '');
                return deny(session, toolMessage, info, '子代理不能写入应用数据目录',
                    '写入被拒绝：应用数据目录含 API 密钥与会话数据，子代理没有审批通道，不能写入其中的文件。' +
                    '请在最终结论中说明需要写入的路径，由主代理发起并接受审批。');
            }
            const verdict = deps.subWriteVerdict(subCaps, info.path);
            if (verdict.verdict === 'deny') {
                deps.logPermission('write', rel, 'deny', 'agent-caps', '');
                return deny(session, toolMessage, info, '超出子代理可写范围', verdict.reason as string);
            }
            decision = {decision: 'allow', source: verdict.source || '', rule: ''};
        } else {
            decision = deps.decidePermission({
                scope,
                kind: 'write',
                rules,
                subject: rel,
                sessionAllow: deps.isPathApproved(session, info.path),
                risky,
                // 工作区外写入（resolveWritePath 捕获越界标记后继续走管线）：auto 档绝不
                // 自动应用，非 full 档一律转人工——判定在 decidePermission write 分支。
                outOfWorkspace: info.outOfWorkspace === true,
            });
            // 应用数据目录敏感写入：auto 档的静默放行强制转 ask，交用户审核。
            // session（已批准路径）/ project（显式 allow）的放行予以保留，尊重用户显式授权。
            if (info.appDataSensitive && decision.decision === 'allow' && decision.source === 'auto') {
                decision = {decision: 'ask', source: 'appdata', rule: ''};
            }
        }
        deps.logPermission('write', rel, decision.decision, decision.source, decision.rule);
        if (decision.decision === 'deny') {
            return deny(session, toolMessage, info, '项目权限规则禁止写入该文件',
                '项目权限规则禁止写入：' + info.relPath + '（规则 ' + decision.rule + '）',
                {
                    state: 'denied',
                    tool: info.tool,
                    path: info.path,
                    relPath: info.relPath,
                    added: info.added,
                    removed: info.removed,
                    newFile: info.newFile,
                    dirty,
                    truncated: info.truncated,
                    diff: info.diff,
                    denyRule: decision.rule,
                });
        }
        if (decision.decision === 'allow') {
            toolMessage.approval = {
                state: 'approved',
                tool: info.tool,
                path: info.path,
                relPath: shownPath,
                added: info.added,
                removed: info.removed,
                newFile: info.newFile,
                dirty,
                truncated: info.truncated,
                diff: info.diff,
                remember: decision.source === 'auto' ? 'auto' : 'pre',
                autoRule: decision.source,
                actor: 'auto',
            };
            toolMessage.status = 'running';
            toolMessage.content = decision.source === 'auto' ? '自动审批已放行，正在应用更改…' : '已授权，正在应用更改…';
            // 消息可能已被排队中的持久化任务以「未审批」状态落盘：标记重写，保住放行来源。
            deps.persistApproval(session, toolMessage);
            deps.refreshTool(session, toolMessage);
        } else {
            const answer = await deps.requestApproval(session, toolMessage, info);
            if (!answer.approved) {
                return answer.cancelled
                    ? '用户已停止生成，写操作已取消。'
                    : '用户放弃了本次更改，文件未修改。';
            }
        }
        // 子代理 workspace-write 写入的落盘前权威判定：Go 逐节 Lstat 拒绝 symlink/junction、
        // EvalSymlinks 归一化后可写根前缀比对——JS 不解析 reparse point，这一遍才是权威；
        // 前端 subWriteVerdict 只是快筛。full 档不设边界（用户显式授权完全权限）。
        const backend: WriteBackend = deps.backend() || {};
        if (subCaps && subCaps.fs && subCaps.fs.mode === 'workspace-write'
            && typeof backend.WriteBoundaryCheck === 'function') {
            try {
                await backend.WriteBoundaryCheck(JSON.stringify(subCaps.fs.writableRoots || []), info.path);
            } catch (e: any) {
                deps.logPermission('write', rel, 'deny', 'agent-caps-go', '');
                return deny(session, toolMessage, info, '写边界判定拒绝（Go 侧）',
                    '写入被拒绝：' + ((e && e.message) || e));
            }
        }
        try {
            if (info.newFile && backend.AIEnsureDir) {
                // 新文件可能位于尚不存在的目录（如 .cadt/）：SaveFile 只写文件、不建父目录。
                try { await backend.AIEnsureDir(aiPathDir(info.path)); } catch (e) { /* 建目录失败由后面的写入报错兜住 */ }
            }
            const binding = deps.turnWrite?.(toolMessage, info);
            if (deps.toolHalted(toolMessage) || (binding && binding.session !== session.id)) {
                toolMessage.activityStatus = 'cancelled';
                throw new Error('原轮次已结束，未执行等待中的写入。');
            }
            if (binding || typeof backend.SaveFileChecked === 'function') {
                const result = binding ? await saveTurnFile(backend, toolMessage, info, binding) : await backend.SaveFileChecked!(
                    info.path, info.content, info.eol || '', !!info.hasBom, info.enc || 'utf-8', info.expectedVersion || info.expectMtime || '');
                if (result && (result.conflict || result.deleted)) {
                    toolMessage.activityStatus = 'denied';
                    throw new Error(result.deleted
                        ? '文件已被外部删除，写入取消：' + info.relPath + '（如需重建请重新发起写入）'
                        : '落盘前检测到文件刚被外部修改，写入取消：' + info.relPath + '（请 read_file 重读后再试）');
                }
                // 回写指纹：同会话对该文件的后续写入不需重读
                deps.recordWrite(session, info.path, result && result.mtime);
            } else {
                // 旧后端必有 SaveFile（SaveFileChecked 是后加的）：缺省走无校验旧通道。
                await backend.SaveFile!(info.path, info.content, info.eol || '', !!info.hasBom, info.enc || 'utf-8');
            }
        } catch (e: any) {
            if (toolMessage.approval) {
                toolMessage.approval.state = 'failed';
                toolMessage.approval.error = String((e && e.message) || e);
                deps.persistApproval(session, toolMessage);
            }
            throw e;
        }
        deps.recordChange(session, info);
        deps.notifyFileChanged(info.path);
        return '已应用更改：' + shownPath + '（+' + info.added + ' −' + info.removed + '）';
    }

    return {applyWorkspaceWrite};
}
