// ai-pending-registry.ts：待审批登记簿（登记 / 裁定 / 取消）。
//
// 架构评估提交 3 余项（原 ai-panel.js:5605-5637 登记 + 6229-6350 裁定 + 6352-6377 取消，共 148 行）。
// 此前这三段都直接摸宿主闭包里的 `pendingApprovals` Map：表在宿主、逻辑在宿主，审批域（approval/）只能算
// 「文案与纯策略」，算不上「请求生命周期」。
//
// 收口后这张表的写口只剩三个，且都在本文件：`hold`（发起）、`decide`（用户裁定）、`cancel`（停止 / 会话删除 / 全清）。
// `register` / `get` / `table()` 是给两个既有消费方的**窄门面**：补丁审批卡（chat/ai-takeover.ts）自己登记一条，再用 get
// 找回同一条；流式状态条（chat/ai-stream-ticker.ts）只读 `.values()` 判断「这个会话是否在等审批」。
//
// 三条不可动的顺序（改了就改语义，不是重构）：
//   ① 先登记表、再刷接管区：接管区的查找逻辑依赖表里已有条目；
//   ② 裁定里先落授权（config / 会话字段 / 项目规则）再结算 Promise：调用方拿到 approved 时授权必须已经生效，否则后续工具会按旧权限跑；
//   ③ 取消时先结案再失效消息：sessionStore.invalidateMessage 读到的是已改写的 status。
import {planRemember} from './remember-plan.ts';
import {desktopAppCard} from '../desktop/app-approval.ts';
import {notifyPermissionLifecycle} from './permission-lifecycle.ts';
// 包内模块之间允许直接 import 内部文件（守卫只约束包外）；对外统一由 index.ts 转出本模块。
import {
    approvalAuditDetail, approvalAuditKind, approvalAuditRule, approvalAuditSubject, approvalResultText,
} from './decide-result.ts';
import {hasVerdictDisagreement} from '../security/ai-local-classifier.ts';
import {writeRuleSubject} from '../security/ai-permissions.ts';
import {createWaitLifecycle} from './wait-lifecycle.ts';

type SessionLike = any;
type ToolMessageLike = any;
type ApprovalLike = any;

export type AIPendingApprovalEntry = {
    session: SessionLike;
    toolMessage: ToolMessageLike;
    resolve: ((decision: {approved: boolean; remember?: string; cancelled?: boolean; permanent?: boolean}) => void) | null;
    approval: ApprovalLike;
    /** 只存在于本机等待表，不序列化到审批记录中。 */
    evidenceCurrent?: () => boolean;
    /** 运行期等待票据 id / 是否计入会话等待计数（不序列化）。 */
    waitTicketId?: string;
    waitCounted?: boolean;
};

export type AIPendingRegistryDeps = {
    /** 当前配置（**函数**不是对象：宿主会整体替换 config，快照会写到旧对象上）。 */
    config: () => any;
    saveConfig: () => void;
    persistSessions: () => void;
    persistApprovalMutation: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    refreshToolWrap: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    renderSessionList: () => void;
    updateComposerTakeover: (force?: boolean) => void;
    renderApprovedSettings: () => void;
    toolHalted: (toolMessage: ToolMessageLike) => boolean;
    logPermission: (...args: any[]) => void;
    flash: (message: string, isError?: boolean) => void;
    clearSessionUnread: (session: SessionLike) => void;
    /** 后台轮次等待用户：未读 + 桌面通知 + 60 秒再提醒一次（不自动放行）。 */
    markWaitingOnUser: (session: SessionLike, approval: ApprovalLike, title: string, body?: string) => void;
    addCommandApprovalRule: (session: SessionLike, rule: any) => void;
    aiAddUnique: (list: any[], value: any) => void;
    addProjectRule: (kind: string, behavior: string, subject: string) => Promise<boolean>;
    addReadRoot: (roots: any[], root: string) => any[];
    /** 编排 Worker 的截止时限要冻结在审批上（审批是正常等待，不是 stalled）；缺省 = 无编排。 */
    onTurnWaiting?: (session: SessionLike, waiting: boolean) => void;
    /** 取消时把已落盘的消息也标成终态；缺省 = 内存态存储。 */
    invalidateMessage?: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    /** 端侧分类器（可能未启用）：只在「三层结论分歧」时回流一次学习样本。 */
    localClassifier?: () => any;
    /** 裁定后接管卡的收起状态复位（下一条审批恢复默认展开）。 */
    resetTakeoverState: () => void;
    /** 编排审批的编辑器句柄（取消时要让它也收尾）。 */
    orchestrationEditorOf?: (key: string) => any;
    dropOrchestrationEditor?: (key: string) => void;
    /** 生成审批表键（toolCallId 缺失时兜底）。 */
    newKey: (prefix: string) => string;
};

export type AIPendingRegistry = {
    /** 登记一条待审批并返回「等用户裁定」的 Promise。 */
    hold: (session: SessionLike, toolMessage: ToolMessageLike, approval: ApprovalLike, notifyBody?: string) => Promise<any>;
    /** 用户裁定（允许 / 拒绝）：落授权 → 结算 → 刷新。 */
    decide: (toolMessage: ToolMessageLike, approved: boolean, remember?: string, extra?: any) => void;
    /** 取消：sessionId 缺省 = 全清（停 A 不能连坐 B）。 */
    cancel: (reason?: string, sessionId?: string) => void;
    /** 窄门面：补丁卡自己登记的写口。 */
    register: (key: string, entry: AIPendingApprovalEntry) => void;
    get: (key: string) => AIPendingApprovalEntry | undefined;
    /** 窄门面：只读视图（流式状态条判「是否在等审批」用），约定不写。 */
    table: () => Map<string, AIPendingApprovalEntry>;
    size: () => number;
    values: () => IterableIterator<AIPendingApprovalEntry>;
    /** 外部等待（如环境变量填写）登记进同一票据生命周期并计入编排等待。 */
    openExternalWait: (session: SessionLike, toolMessage: ToolMessageLike, kind: 'approval' | 'question' | 'resource' | 'input' | 'plan', reason: string) => string;
    settleExternalWait: (ticketId: string, cancelled?: boolean) => void;
};

// ===== 待决注册表（createAIPendingRegistry：hold 挂起 / decide 裁决 / cancel 取消） =====
export function createAIPendingRegistry(deps: AIPendingRegistryDeps): AIPendingRegistry {
    const table = new Map<string, AIPendingApprovalEntry>();
    const waits = createWaitLifecycle();
    // 每会话待决审批计数：多卡重叠时只在首卡冻结编排、末卡结算后恢复。
    const waitingBySession = new Map<string, number>();
    const externalWaitSessions = new Map<string, SessionLike>();

    function sessionKey(session: SessionLike): string {
        return String((session && session.id) || '');
    }

    function waitKeyOf(entry: AIPendingApprovalEntry): string {
        const withTicket = entry as AIPendingApprovalEntry & {waitTicketId?: string};
        return withTicket.waitTicketId || '';
    }

    /** 按工具消息身份找表项：toolCallId 在不同会话可能重复，不能只按字符串键。 */
    function findEntry(toolMessage: ToolMessageLike): {key: string; entry: AIPendingApprovalEntry} | null {
        if (!toolMessage) return null;
        const directKey = toolMessage.toolCallId;
        const direct = directKey ? table.get(directKey) : undefined;
        if (direct && direct.toolMessage === toolMessage) {
            return {key: directKey, entry: direct};
        }
        for (const [key, entry] of table) {
            if (entry.toolMessage === toolMessage) return {key, entry};
        }
        return null;
    }

    function notifyTurnWaiting(session: SessionLike, delta: number = 1, notify: boolean = true): void {
        const sid = sessionKey(session);
        if (!sid) return;
        const prev = waitingBySession.get(sid) || 0;
        const next = Math.max(0, prev + delta);
        if (next === prev) return;
        if (next === 0) waitingBySession.delete(sid);
        else waitingBySession.set(sid, next);
        if (notify && deps.onTurnWaiting) {
            try { deps.onTurnWaiting(session, next > 0); } catch (e) { /* 编排未接线时忽略 */ }
        }
    }

// ===== 记忆动作应用（applyRememberActions：总是允许授权落账） =====
    function applyRememberActions(session: SessionLike, actions: any[]): void {
        for (const action of actions) {
            if (action.target !== 'command') continue;
            if (action.scope === 'session') {
                deps.addCommandApprovalRule(session, action.mode === 'family'
                    ? {mode: 'family', signature: action.signature, cwd: action.cwd}
                    : {mode: 'exact', command: action.command, cwd: action.cwd});
            } else {
                deps.addProjectRule('command', 'allow', action.signature).then((added) => {
                    if (added) deps.flash('已加入项目权限规则：' + action.signature);
                }).catch((e: any) => deps.flash('项目权限规则保存失败：' + ((e && e.message) || e), true));
            }
        }
    }

    async function hold(session: SessionLike, toolMessage: ToolMessageLike, approval: ApprovalLike, notifyBody?: string): Promise<any> {
        // PermissionRequest 统一挂点：所有审批（读 / 写 / 命令 / 动作 / worktree）都经此登记，
        // 在审批卡出现前阻塞执行匹配的工具钩子。之前散落在三个 request* 里的钩子已移除，
        // 避免覆盖遗漏（命令/读取审批直走这里）或重复触发。
        await notifyPermissionLifecycle(
            (approval && (approval.tool || approval.actionName || (approval.action ? 'worktree:' + approval.action : ''))) || '',
            session);
        // 钩子期间用户可能已经停止本轮：停止后的迟到审批不再登记，避免悬空卡/二次启动。
        if (deps.toolHalted(toolMessage)) {
            toolMessage.status = 'error';
            toolMessage.content = '用户已停止生成，审批未登记。';
            try { deps.persistSessions(); } catch (e) { /* 尽力落盘 */ }
            deps.refreshToolWrap(session, toolMessage);
            return {approved: false, cancelled: true};
        }
        const app = desktopAppCard(approval);
        if (app && (!app.current() || !toolMessage.toolCallId)) {
            return {approved: false, cancelled: true};
        }
        toolMessage.approval = approval;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户审批…';
        deps.persistSessions();
        deps.refreshToolWrap(session, toolMessage);
        // 表键保持 toolCallId 兼容读取方；冲突时（跨会话同 id）改用票据唯一键，绝不覆盖旧等待。
        const baseKey = toolMessage.toolCallId || deps.newKey('approval-');
        const ticket = waits.open(sessionKey(session), String(toolMessage.toolCallId || ''), {
            kind: 'approval', reason: String((approval && (approval.kind || approval.tool || approval.actionName)) || ''),
            needsUser: true, deadline: null,
        });
        const key = table.has(baseKey) ? baseKey + ':' + ticket.id : baseKey;
        const entry: AIPendingApprovalEntry = {session, toolMessage, resolve: null, approval};
        (entry as any).waitTicketId = ticket.id;
        (entry as any).waitCounted = true;
        table.set(key, entry);
        // 先登记再刷新接管区：查找逻辑依赖表里已有条目。
        deps.updateComposerTakeover(true);
        // 列表条目的「待确认」状态跟着审批走（用户可能正在看别的会话）。
        deps.renderSessionList();
        // 后台轮次触发审批（§4.14.1）：接管卡只渲染「当前查看会话」的审批，而写操作审批没有
        // 超时——不通知就等于让这一轮挂在用户看不见的输入区里永不结束。**不自动放行**，
        // 只做「可见 + 可跳转」：桌面通知带 sessionId（消息中心点击即跳），条目打未读。
        deps.markWaitingOnUser(session, approval, 'AI 待审批', notifyBody);
        // 编排 Worker 的截止时限要冻结在审批上：审批是正常等待，不是 stalled。
        // 按会话计数：并发的第二张卡不重复冻结，只有最后一张结算才恢复。
        notifyTurnWaiting(session, 1);
        return new Promise((resolve) => {
            entry.resolve = resolve as AIPendingApprovalEntry['resolve'];
        });
    }

    function decide(toolMessage: ToolMessageLike, approved: boolean, remember?: string, extra?: any): void {
        if (!toolMessage) return;
        const found = findEntry(toolMessage);
        if (!found) return;
        const key = found.key;
        const entry = found.entry;
        const app = desktopAppCard(entry.approval);
        if (app) {
            if (entry.toolMessage !== toolMessage || toolMessage.approval !== entry.approval) return;
            approved = !!approved && app.current() && !deps.toolHalted(toolMessage);
            remember = approved && app.canAdd && remember === 'desktop-app' ? 'desktop-app' : '';
        }
        // 唯一结算：先摘表，重复/迟到回调自然找不到条目。
        table.delete(key);
        const ticketId = waitKeyOf(entry);
        if (ticketId) waits.settle(ticketId, approved ? 'settled' : 'cancelled', {approved: !!approved});
        if (entry.approval && entry.approval.kind === 'orchestration' && deps.dropOrchestrationEditor) {
            deps.dropOrchestrationEditor(key);
        }
        // 审批已决定：丢弃接管卡的收起状态（下一条审批恢复默认展开）
        deps.resetTakeoverState();
        const approval = entry.approval;
        if (approval.kind === 'command' && entry.evidenceCurrent && !entry.evidenceCurrent()) {
            // 用户当次明确裁定仍有效；失效的分类依据不可用于长期记忆或个性化学习。
            approval.manualRequired = true;
            approval.singleUse = true;
            approval.classifyScore = null;
            approval.classifyInfo = null;
            approval.classifyNote = '语义分类器已重载，本次判定失效';
        }
        if (approval.kind === 'command' && approval.manualRequired) remember = '';
        approval.state = approved ? 'approved' : 'denied';
        approval.actor = 'user';
        approval.remember = typeof remember === 'string' ? remember : '';
        if (approval.kind === 'command') {
            // 记住策略交给 ai/approval（纯函数，可穷举）：危险命令不落长期授权、
            // family/exact 互斥、项目级独立判断，这些规则有 26 条测试守着。
            const commandPlan = planRemember({
                kind: 'command',
                approved: !!approved,
                // 宿主侧 remember 是自由字符串（卡上传来 'session' | 'always' | 'project' | ''），
                // 策略函数只要它自己认识的那几个值，认不出的会自行回落。
                remember: remember as any,
                singleUse: !!approval.singleUse,
                dangerous: !!approval.danger,
                command: approval.command || '',
                cwd: approval.cwd || '',
                hasSession: !!entry.session,
            });
            approval.remember = commandPlan.remember;
            applyRememberActions(entry.session, commandPlan.actions);
        } else if (approval.kind === 'read') {
            // 读授权的「记住」：目录粒度（rootDir），进已批准读根而不是 approvedPaths（写路径）。
            if (approved && approval.rootDir) {
                if (remember === 'session' && entry.session) {
                    entry.session.readRoots = deps.addReadRoot(entry.session.readRoots, approval.rootDir);
                } else if (remember === 'always') {
                    const config = deps.config();
                    config.approvedReadRoots = deps.addReadRoot(config.approvedReadRoots, approval.rootDir);
                    deps.saveConfig();
                } else if (remember === 'project') {
                    deps.addProjectRule('read', 'allow', writeRuleSubject(approval.rootDir) + '/**').then((added) => {
                        if (added) deps.flash('已加入项目权限规则：Read(' + writeRuleSubject(approval.rootDir) + '/**)');
                    }).catch((e: any) => deps.flash('项目权限规则保存失败：' + ((e && e.message) || e), true));
                }
            }
        } else if (approval.kind === 'action') {
            // 动作审批默认一次性授权；两类「记住」例外（都仅本会话有效，不落全局/项目规则）：
            //   · browser_evaluate：记脚本指纹（相同脚本免重复确认）；
            //   · browser_click/type/...：记站点 origin（同站点免重复确认）。
            if (approved && remember === 'session' && approval.scriptHash && entry.session) {
                deps.aiAddUnique(entry.session.browserScriptAllow, approval.scriptHash);
                deps.persistSessions();
                approval.remember = 'session';
            } else if (approved && remember === 'session' && approval.actionName === 'compact_session' && entry.session) {
                // 「本会话总是允许 AI 压缩」：会话级开关，换会话重新问
                entry.session.compactAllowAlways = true;
                deps.persistSessions();
                approval.remember = 'session';
            } else if (approved && remember === 'session' && approval.actionName === 'browser_act'
                && approval.rememberPayload && entry.session) {
                if (!Array.isArray(entry.session.browserActAllowOrigins)) entry.session.browserActAllowOrigins = [];
                deps.aiAddUnique(entry.session.browserActAllowOrigins, approval.rememberPayload);
                deps.persistSessions();
                approval.remember = 'session';
            } else if (approved && remember === 'session' && approval.actionName === 'browser_background_access'
                && entry.session) {
                // 「本会话允许后台浏览器全部操作（含页面脚本）」：只覆盖 AI 自己创建的标签页。
                // 接管 / 用户标签页永不继承这个开关（闸门按 browserTabAdopted 判定）。
                entry.session.browserBackgroundGrant = true;
                deps.persistSessions();
                approval.remember = 'session';
            }
        } else if (approval.kind === 'delete') {
            // 删除不提供「记住」：授权写 ≠ 授权删，风险合成之外的删除每次必问。
            // 彻底删除（不进回收站）由人在卡上勾选（extra.permanent）或模型请求
            // （approval.permanent，非 full 档已被 risky 合成强制转人工到这张卡）。
            approval.remember = '';
            approval.permanent = !!approval.permanent || !!(extra && extra.permanent);
        } else if (approved && remember === 'always') {
            deps.aiAddUnique(deps.config().approvedPaths, approval.path);
            deps.saveConfig();
            deps.renderApprovedSettings();
        } else if (approved && remember === 'session' && entry.session) {
            deps.aiAddUnique(entry.session.approvedPaths, approval.path);
        } else if (approved && remember === 'project' && approval.relPath) {
            deps.addProjectRule('write', 'allow', writeRuleSubject(approval.relPath)).then((added) => {
                if (added) deps.flash('已加入项目权限规则：Write(' + writeRuleSubject(approval.relPath) + ')');
            }).catch((e: any) => deps.flash('项目权限规则保存失败：' + ((e && e.message) || e), true));
        }
        // 放弃 / 拒绝不是「执行中」：状态落 cancelled（此前无条件 running，卡片会转圈 + 已放弃同框）
        // 已停止的轮（用户点停止与点击执行撞在一起的竞态）同理：保持终止态，别把卡片点亮。
        // 六类审批 × 允许/拒绝 × 是否已停止 = 18 种组合的文案在 approval/decide-result.ts。
        const halted = deps.toolHalted(toolMessage);
        toolMessage.status = halted ? 'error' : (approved ? 'running' : 'cancelled');
        toolMessage.content = approvalResultText(approval, !!approved, halted);
        // 用户裁定也进审批记录：来源标 user，避免只看到「待审批」看不到结果。
        deps.logPermission(approvalAuditKind(approval), approvalAuditSubject(approval),
            approved ? 'allow' : 'deny', 'user', approvalAuditRule(approval), approvalAuditDetail(approval));
        // 用户裁定的唯一学习点 = **三层结论分歧**（线性 / 语义 / 云端 AI 放行结论不一致）：此时不一致的是模型之间，
        // 用户的允许 / 拒绝是在裁决「谁对谁错」，值得回流；结论一致时（如写文件场景端侧与云端都转人工，用户允许只是执行
        // 预期行为）不学——否则一次性授权会被学成永久放行。模型蒸馏路径不变（云端结论 / 语义结论随时可学）。
        const classifier = deps.localClassifier ? deps.localClassifier() : null;
        // 开关关闭时不回流：个性化学习是显式开启的能力，默认关（作者口径）。
        if (approval.kind === 'command' && !approval.manualRequired && deps.config().localClassifierPersonalize === true && classifier) {
            const info = approval.classifyInfo || {};
            const verdicts = {
                linear: (info.verdicts && info.verdicts.linear) || null,
                plugin: (info.verdicts && info.verdicts.plugin) || null,
                cloud: info.aiVerdict || null,
            };
            if (hasVerdictDisagreement(verdicts)) {
                Promise.resolve(classifier.recordDecision(approval.command, approved, {source: 'user'}))
                    .catch((e: any) => deps.flash('分类器学习失败：' + ((e && e.message) || e), true));
            }
        }
        deps.persistApprovalMutation(entry.session, toolMessage);
        deps.refreshToolWrap(entry.session, toolMessage);
        if (ticketId && (entry as any).waitCounted) {
            // 计数必须归还；已停止的轮次不再向编排发恢复事件（finishStream 会发 turn_failed）。
            notifyTurnWaiting(entry.session, -1, !deps.toolHalted(toolMessage));
        }
        if (entry.resolve) {
            entry.resolve({
                approved: !!approved,
                remember: remember || '',
                // 删除卡勾选的「彻底删除」经这里带回执行链（applyDelete 选绑定）
                permanent: !!(extra && extra.permanent),
            });
        }
        deps.updateComposerTakeover(true);
        // 用户已经在处理这个会话了，「未查看」圆点顺手清掉。
        if (entry.session) deps.clearSessionUnread(entry.session);
        deps.renderSessionList();
    }

    function cancel(reason?: string, sessionId?: string): void {
        for (const [key, entry] of table) {
            if (sessionId && !(entry.session && entry.session.id === sessionId)) continue;
            const tid = waitKeyOf(entry);
            if (tid) waits.settle(tid, 'cancelled', {approved: false, cancelled: true});
            // 停止路径不在这里发回合恢复（随后 finishStream 发 turn_failed）；
            // 但计数必须归还，否则同会话后续审批会被旧卡占着。
            if ((entry as any).waitCounted) {
                const sid = sessionKey(entry.session);
                const cur = waitingBySession.get(sid) || 0;
                if (cur <= 1) waitingBySession.delete(sid);
                else waitingBySession.set(sid, cur - 1);
            }
            entry.approval.state = 'cancelled';
            entry.toolMessage.status = 'done';
            entry.toolMessage.content = reason || '审批已取消';
            table.delete(key);
            if (entry.approval && entry.approval.kind === 'orchestration' && deps.orchestrationEditorOf) {
                const editor = deps.orchestrationEditorOf(key);
                if (editor && typeof editor.cancelFromHost === 'function') editor.cancelFromHost();
                if (deps.dropOrchestrationEditor) deps.dropOrchestrationEditor(key);
            }
            // 停止路径不在这里发“回合恢复”：随后 finishStream 会发 turn_failed(user_stopped)，
            // 迟到的 turn_started 会把已 blocked 的批次重新挂上 deadline。
            if (entry.resolve) entry.resolve({approved: false, cancelled: true});
            if (deps.invalidateMessage && entry.session) {
                try { deps.invalidateMessage(entry.session, entry.toolMessage); } catch (e) { /* 存储失效尽力而为 */ }
            }
            deps.refreshToolWrap(entry.session, entry.toolMessage);
        }
        if (!sessionId && table.size) table.clear();
        deps.persistSessions();
        deps.updateComposerTakeover(true);
        deps.renderSessionList();
    }

    return {
        hold,
        decide,
        cancel,
        register: (key, entry) => {
            const existing = table.get(key);
            let finalKey = key;
            if (!waitKeyOf(entry)) {
                const ticket = waits.open(sessionKey(entry.session), String((entry.toolMessage && entry.toolMessage.toolCallId) || key), {
                    kind: 'approval', reason: String((entry.approval && entry.approval.kind) || 'approval'), needsUser: true, deadline: null,
                });
                (entry as any).waitTicketId = ticket.id;
                (entry as any).waitCounted = true;
                // 跨会话同 toolCallId：不覆盖旧等待，改用票据唯一键；decide/cancel 按对象身份查找。
                if (existing && existing !== entry && existing.toolMessage !== entry.toolMessage) finalKey = key + ':' + ticket.id;
                table.set(finalKey, entry);
                notifyTurnWaiting(entry.session, 1);
                return;
            }
            if (existing && existing !== entry && existing.toolMessage !== entry.toolMessage) {
                finalKey = key + ':' + waitKeyOf(entry);
            }
            table.set(finalKey, entry);
        },
        openExternalWait: (session, toolMessage, kind, reason) => {
            const ticket = waits.open(sessionKey(session), String(toolMessage && toolMessage.toolCallId || ''), {
                kind, reason, needsUser: true, deadline: null,
            });
            externalWaitSessions.set(ticket.id, session);
            notifyTurnWaiting(session, 1);
            return ticket.id;
        },
        settleExternalWait: (ticketId, cancelled = false) => {
            const ticket = waits.get(ticketId);
            if (!ticket || ticket.state !== 'pending') return;
            waits.settle(ticketId, cancelled ? 'cancelled' : 'settled', {approved: !cancelled, cancelled});
            const session = externalWaitSessions.get(ticketId);
            externalWaitSessions.delete(ticketId);
            if (session) notifyTurnWaiting(session, -1);
        },
        get: (key) => table.get(key),
        table: () => table,
        size: () => table.size,
        values: () => table.values(),
    };
}
