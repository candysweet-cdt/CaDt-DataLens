// ai-delete-exec.ts：`delete_path` 的**删除执行协调**（闸门链 → 审批 → 逐条删除）。
//
// 架构评估第二阶段切口（原 ai-panel.js:7129-7294，166 行）。
// 与写入平行但**更严**，这三条差异是本模块存在的理由：
//   ① **没有「记住」通道**：授权写 ≠ 授权删，`decidePermission` 不传 sessionAllow；
//   ② **子代理确定性拒绝**：工具面本就不下发，幻觉调用在这里兜住；
//   ③ **整单一张卡**：任一条命中 deny 整单拒绝；ask 与 allow 混合时整单弹卡（批准覆盖整单）。
//
// 闸门顺序（**不可调换**）：
//   停止闸 → 主根隔离写闸（逐条判，任一 deny 整单拒）→ 子代理拒绝 → 风险合成 →
//   逐条 decidePermission → deny 整单拒 / ask 整单弹卡 → 编排 owns 闸（逐条，fail-closed）→ 逐条删除
//
// 执行侧的两个硬约束：
//   · 默认**一律进系统回收站**，只有「模型请求彻底删除且人工批准」或「用户卡上勾选」才走
//     DeleteEntryPermanent——绝不因为参数写错就退化成不可恢复直删；
//   · 逐条独立，**单条失败不中断其余**，结果里汇总（全失败才抛错）。
import {AI_DELETE_BULK_WARN, AI_DELETE_SIZE_ASK} from '../core/ai-constants.ts';

type SessionLike = any;
type ToolMessageLike = any;

export type AIDeleteExecDeps = {
    scopeOf: (session: SessionLike) => string;
    projectRules: (force?: boolean, session?: SessionLike) => Promise<any>;
    toolHalted: (toolMessage: ToolMessageLike) => boolean;
    scopeRootOf: (session: SessionLike) => string;
    relPathOf: (root: string, path: string) => string;
    ruleSubject: (relPath: string) => string;
    normalizeWorktree: (value: any) => any;
    mainRootWriteVerdict: (worktree: any, relPath: string) => {verdict: string; message?: string};
    logPermission: (kind: string, subject: string, decision: string, source: string, rule: string) => void;
    refreshTool: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    decidePermission: (input: any) => {decision: string; source: string; rule: string};
    persistApproval: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    /** 删除审批卡（与写入的卡不同：整单一张）。 */
    requestDeleteApproval: (session: SessionLike, toolMessage: ToolMessageLike, info: any) => Promise<any>;
    orchestration: () => any;
    backend: () => any;
    notifyFileChanged: (path: string) => void;
    humanSizeBytes: (size: any) => string;
};

export function createAIDeleteExec(deps: AIDeleteExecDeps) {
    /** 拒绝收尾：状态、留痕、卡片、文案四处同时落定，避免「已拒绝」被显示成「完成」。 */
    function deny(session: SessionLike, toolMessage: ToolMessageLike, info: any, content: string, message: string, extra?: any) {
        toolMessage.status = 'done';
        toolMessage.activityStatus = 'denied';
        toolMessage.content = content;
        if (extra) toolMessage.approval = extra;
        deps.refreshTool(session, toolMessage);
        return message;
    }

    async function applyDelete(session: SessionLike, toolMessage: ToolMessageLike, info: any) {
        const scope = deps.scopeOf(session);
        const entries = info.entries || [];
        const rules = await deps.projectRules(false, session);
        const totalEntries = entries.reduce((sum: number, e: any) => sum + (e.impact && e.impact.isDir ? e.impact.entries : 1), 0);
        const totalSize = entries.reduce((sum: number, e: any) => sum + (e.impact && !e.impact.isDir ? (e.impact.size || 0) : 0), 0);
        const anyTruncated = entries.some((e: any) => e.impact && e.impact.truncated);
        // 彻底删除双通道：模型传 permanent（非 full 档强制转人工）或用户在卡上勾选。
        const permanent = !!info.permanent;
        const root = deps.scopeRootOf(session);
        const summaryRel = entries.length === 1 ? entries[0].relPath : '共 ' + entries.length + ' 个条目';
        if (deps.toolHalted(toolMessage)) {
            toolMessage.status = 'error';
            toolMessage.content = '用户已停止生成，删除已取消。';
            deps.refreshTool(session, toolMessage);
            return '用户已停止生成，删除已取消。';
        }
        // 隔离区开启期间主根只读：逐条判，任一 deny 整单拒（范围外盘符路径的豁免与写侧一致）
        const ownWorktree = (!session.parentSessionId && !info.appInitiated)
            ? deps.normalizeWorktree(session.worktree)
            : null;
        if (ownWorktree) {
            for (const entry of entries) {
                const verdict = deps.mainRootWriteVerdict(ownWorktree, deps.relPathOf(root, entry.path));
                if (verdict.verdict === 'deny') {
                    deps.logPermission('delete', entry.relPath, 'deny', 'worktree-isolation', '');
                    return deny(session, toolMessage, info, '隔离工作区开启期间主根只读', verdict.message as string);
                }
            }
        }
        // 子代理没有审批通道：删除一律确定性拒绝（工具面不下发，幻觉调用在这里兜住）
        if (session.parentSessionId) {
            deps.logPermission('delete', summaryRel, 'deny', 'agent-caps', '');
            return deny(session, toolMessage, info, '子代理没有删除权限',
                '删除被拒绝：子代理没有审批通道，不能删除文件。请在最终结论中说明需要删除的路径，由主代理发起删除。');
        }
        // auto 档直删的风险合成（与 write 的 risky 同源口径）：工作区外 / 风险路径 / 脏文件 /
        // 应用数据目录敏感子树 / 展开超量级 / 文件总大小超阈 / 模型请求彻底删除，任一命中整单转人工。
        // appDataSensitive 必须计入——否则 auto 档删 appdata 密钥文件静默放行，
        // 与工具描述承诺的「edit/auto 弹卡」不符。
        const risky = entries.some((e: any) => e.riskyPath || e.dirty || e.outOfWorkspace || e.appDataSensitive) ||
            totalEntries > AI_DELETE_BULK_WARN || anyTruncated ||
            totalSize >= AI_DELETE_SIZE_ASK || permanent;
        // 逐条判定：任一 deny 整单拒；ask 与 allow 混合时整单弹卡（批准覆盖整单）
        const decisions = entries.map((entry: any) => {
            const decision = deps.decidePermission({
                scope,
                kind: 'delete',
                rules,
                subject: deps.ruleSubject(deps.relPathOf(root, entry.path)),
                risky,
            });
            deps.logPermission('delete', entry.relPath, decision.decision, decision.source, decision.rule);
            return decision;
        });
        const deniedIndex = decisions.findIndex((d: any) => d.decision === 'deny');
        if (deniedIndex >= 0) {
            const deniedEntry = entries[deniedIndex];
            return deny(session, toolMessage, info, '项目权限规则禁止删除该条目',
                '项目权限规则禁止删除：' + deniedEntry.relPath + '（规则 ' + decisions[deniedIndex].rule +
                    '），整单未执行。请从清单中移除该条目后重新发起。',
                {
                    state: 'denied',
                    kind: 'delete',
                    tool: info.tool,
                    relPath: summaryRel,
                    impact: {totalEntries, anyTruncated, entriesCount: entries.length},
                    entries: entries.map((e: any) => ({relPath: e.relPath, impact: e.impact})),
                    denyRule: decisions[deniedIndex].rule,
                });
        }
        let answer: any = null;
        if (decisions.some((d: any) => d.decision === 'ask')) {
            answer = await deps.requestDeleteApproval(session, toolMessage, {
                tool: info.tool, entries, totalEntries, anyTruncated, totalSize, permanent,
            });
            if (!answer.approved) {
                return answer.cancelled
                    ? '用户已停止生成，删除已取消。'
                    : '用户取消了本次删除，条目未动。';
            }
        } else if (!toolMessage.approval) {
            // 直删路径（auto 干净清单 / full / 项目 allow 规则）：补审批留痕（卡片显示回收站态）
            toolMessage.approval = {
                state: 'approved',
                kind: 'delete',
                tool: info.tool,
                relPath: summaryRel,
                impact: {totalEntries, anyTruncated, entriesCount: entries.length, totalSize},
                entries: entries.map((e: any) => ({relPath: e.relPath, impact: e.impact})),
                permanent,
                remember: 'auto',
                actor: 'auto',
            };
            deps.persistApproval(session, toolMessage);
            deps.refreshTool(session, toolMessage);
        }
        // 编排 owns 闸与写同源（fail-closed）：逐条判，任一拒绝整单停（已完成条目保留）
        const orchestration = deps.orchestration();
        if (orchestration && typeof orchestration.authorizeWrite === 'function') {
            for (const entry of entries) {
                const verdict = await orchestration.authorizeWrite(session, entry.path);
                if (verdict && verdict.allowed === false) {
                    return deny(session, toolMessage, info, '编排写闸拒绝',
                        (verdict.message || '路径不在本批 owns 内，删除被拒绝') +
                        '（条目 ' + entry.relPath + '，整单未执行）');
                }
            }
        }
        // 执行：彻底删除（模型 permanent 且人工批准 / 用户卡上勾选）走 DeleteEntryPermanent，
        // 其余一律进回收站。逐条独立，单条失败不中断其余，结果里汇总。
        const backend = deps.backend() || {};
        const usePermanent = permanent || !!(answer && answer.permanent);
        const binding = usePermanent ? backend.DeleteEntryPermanent : backend.DeleteEntryRecycle;
        if (typeof binding !== 'function') {
            throw new Error('当前版本不支持回收站删除（请重新构建或更新应用）');
        }
        if (usePermanent && toolMessage.approval) {
            toolMessage.approval.permanent = true;
            deps.persistApproval(session, toolMessage);
        }
        const failures: string[] = [];
        for (const entry of entries) {
            try {
                await binding.call(backend, entry.path);
                deps.notifyFileChanged(entry.path);
            } catch (e: any) {
                failures.push(entry.relPath + '：' + String((e && e.message) || e));
            }
        }
        if (failures.length === entries.length) {
            if (toolMessage.approval) {
                toolMessage.approval.state = 'failed';
                toolMessage.approval.error = failures.join('；');
                deps.persistApproval(session, toolMessage);
            }
            throw new Error('删除全部失败：' + failures.join('；'));
        }
        const okCount = entries.length - failures.length;
        if (usePermanent) {
            const prefix = entries.length === 1
                ? '已彻底删除：' + entries[0].relPath + '（不进回收站，不可恢复）。'
                : '已彻底删除 ' + okCount + ' 个条目（不进回收站，不可恢复；清单共 ' + entries.length + ' 条）。';
            return failures.length ? prefix + '失败 ' + failures.length + ' 条：' + failures.join('；') : prefix;
        }
        if (entries.length === 1) {
            const impact = entries[0].impact || {};
            const scaleText = impact.isDir
                ? '（目录，' + (impact.truncated ? '超过 ' + impact.entries + ' 项' : impact.entries + ' 项') + '）'
                : (impact.size ? '（' + deps.humanSizeBytes(impact.size) + '）' : '');
            return '已移入系统回收站：' + entries[0].relPath + scaleText + '。可在系统回收站还原。';
        }
        let message = '已移入系统回收站 ' + okCount + ' 个条目（清单共 ' + entries.length + ' 条）。可在系统回收站还原。';
        if (failures.length) message += '失败 ' + failures.length + ' 条：' + failures.join('；');
        return message;
    }

    return {applyDelete};
}
