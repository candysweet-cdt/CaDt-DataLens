// 每个面板一套审批生命周期。登记和结算只走原 pending-registry；审批 UI、
// 存储与账号配置仍由原端口提供。查询按存活会话对象隔离，不将 pending 表交给视图改写。
import {aiNowId, aiTextOf} from '../core/ai-constants.ts';
import {toolHalted} from '../panel/pure-metrics.ts';
import {addReadRoot} from '../security/ai-read-roots.ts';
import {permissionAuditActor} from '../security/ai-permissions.ts';
import {createApprovalObserve, type ApprovalObserveDeps} from '../session/ai-approval-observe.ts';
import {createAIPendingRegistry, type AIPendingApprovalEntry, type AIPendingRegistryDeps} from './pending-registry.ts';
import {createAIPendingRequests} from './pending-requests.ts';
import {createCommandReview, type CommandReviewDeps} from './command-review.ts';
import {createActionRequests, type ActionRequestsDeps} from './action-requests.ts';

export type ApprovalWorkflowDeps = {
    effects: Pick<AIPendingRegistryDeps, 'config' | 'saveConfig' | 'persistSessions' | 'persistApprovalMutation' |
        'refreshToolWrap' | 'renderSessionList' | 'updateComposerTakeover' | 'renderApprovedSettings' |
        'flash' | 'clearSessionUnread' | 'addCommandApprovalRule' | 'aiAddUnique' | 'addProjectRule' |
        'onTurnWaiting' | 'invalidateMessage' | 'localClassifier'>;
    audit: Pick<ApprovalObserveDeps, 'logActivity' | 'renderPermissionSettings' | 'setSessionUnread' |
        'notifyDesktop' | 'appForeground' | 'isOpen' | 'currentSession' | 'schedule'>;
    gate: CommandReviewDeps['gate'];
    classifier: CommandReviewDeps['classifier'];
    desktop: ActionRequestsDeps['desktop'];
    mailbox: ActionRequestsDeps['mailbox'];
    sessionById: (id: string) => unknown;
    isFileDirty: (path: string) => boolean;
};

export function createApprovalWorkflow(deps: ApprovalWorkflowDeps) {
    const {persistSessions, refreshToolWrap, updateComposerTakeover, renderSessionList} = deps.effects;
    const {sessionById, isFileDirty} = deps;
    const viewed = deps.audit.currentSession;
    const approvalObserve = createApprovalObserve({
        ...deps.audit, now: () => Date.now(), actorOfSource: permissionAuditActor,
        notifyApproveEnabled: () => deps.effects.config().notifyApprove !== false,
    });
    const {log: logPermission, waiting: markWaitingOnUser} = approvalObserve;
    const orchestrationApprovals = new Map<string, any>();
    const pendingRequests = createAIPendingRequests();
    let approvalTakeoverKey = '';
    let approvalTakeoverCollapsed = false;
    const pendingRegistry = createAIPendingRegistry({
        ...deps.effects, logPermission, markWaitingOnUser, toolHalted, addReadRoot, newKey: aiNowId,
        resetTakeoverState: () => { approvalTakeoverKey = ''; approvalTakeoverCollapsed = false; },
        orchestrationEditorOf: (key) => orchestrationApprovals.get(key),
        dropOrchestrationEditor: (key) => { orchestrationApprovals.delete(key); },
    });
    function registerPendingApproval(session: any, toolMessage: any, approval: any, notifyBody: any) {
        return pendingRegistry.hold(session, toolMessage, approval, notifyBody);
    }

    // 历史卡片既传记忆范围也传勾选项对象，保留入口原形；裁定仍由 pending-registry 统一负责。
    function decideApproval(toolMessage: any, approved: boolean, remember?: any, extra?: any) {
        return pendingRegistry.decide(toolMessage, approved, remember, extra);
    }

    function cancelPendingApprovals(reason?: string, sessionId?: string) {
        return pendingRegistry.cancel(reason, sessionId);
    }

    const commands = createCommandReview({
        effects: {...deps.effects, logPermission, markWaitingOnUser},
        gate: deps.gate, classifier: deps.classifier, register: pendingRegistry.register,
    });
    const actions = createActionRequests({
        hold: registerPendingApproval, desktop: deps.desktop, mailbox: deps.mailbox,
    });

    // 隔离工作区动作审批（AI 主动 create / discard）：接管 composer 的审批卡，而不是居中二次确认弹窗。与写/命令审批共用
    // pendingApprovals 通道；非 Full 档必须弹卡（Full 档由 worktree 工具按自动策略执行，不经过本函数）。
    async function requestWorktreeApproval(session: any, toolMessage: any, info: any) {
        // 停止竞态：弹卡前若本工具已被停止（如 discard 前等 GitWorktreeStat 的窗口），
        // 绝不能再注册一张「已死轮次」的 pending 卡——它会永久待审批并顶掉下一轮的审批。
        if (toolHalted(toolMessage)) return {approved: false, cancelled: true};
        const approval = {
            kind: 'worktree',
            state: 'pending',
            action: info && info.action === 'discard' ? 'discard' : 'create',
            name: aiTextOf(info && info.name),
            label: aiTextOf(info && info.label),
            relPath: aiTextOf(info && info.relPath),
            branch: aiTextOf(info && info.branch),
            stat: aiTextOf(info && info.stat),
            carry: !!(info && info.carry),
            provider: aiTextOf(info && info.provider),
            slug: aiTextOf(info && info.slug),
            // 必填原因（create / discard）：审批卡首要信息，让用户看到「为什么」而不只是「做什么」
            reason: aiTextOf(info && info.reason),
        };
        const summary = approval.action === 'discard'
            ? 'AI 请求丢弃隔离工作区 ' + (approval.name || '')
            : 'AI 请求创建隔离工作区' + (approval.label ? '（' + approval.label + '）' : '');
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + summary);
    }

    async function requestApproval(session: any, toolMessage: any, info: any) {
        const approval = {
            state: 'pending',
            tool: info.tool,
            path: info.path,
            relPath: info.relPath,
            added: info.added,
            removed: info.removed,
            newFile: info.newFile,
            dirty: isFileDirty(info.path),
            truncated: info.truncated,
            diff: info.diff,
            outOfWorkspace: !!info.outOfWorkspace,
            remember: '',
        };
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + (info.relPath || info.tool || '操作') + ' 需要你确认');
    }

    // 编排审批（计划 / 控制）共用 composer 接管通道；editor 由 orchestration 域提供。
    function requestOrchestrationApproval(session: any, toolMessage: any, editor: any, mode: any) {
        if (!session || !toolMessage || !editor) {
            return Promise.resolve({approved: false, error: '缺少编排审批上下文'});
        }
        if (toolHalted(toolMessage)) return Promise.resolve({approved: false, cancelled: true});
        const isControl = mode === 'control';
        const approval = {
            state: 'pending',
            kind: 'orchestration',
            mode: isControl ? 'control' : 'plan',
            tool: isControl ? 'orchestration_control' : 'orchestration_plan',
            title: editor.title || (isControl ? '编排控制' : '编排计划审批'),
            summary: editor.subtitle || '',
            sessionId: session.id,
        };
        orchestrationApprovals.set(toolMessage.toolCallId, editor);
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + (isControl ? '编排控制待确认' : '编排计划待批准')
            + (editor.subtitle ? '：' + editor.subtitle : ''));
    }

    // ---- env_create：AI 提供名称与描述，值由用户在卡片里亲自填写（值不进对话） ----

    function requestEnvCreation(session: any, toolMessage: any, info: any) {
        // 停止竞态：停止完成后迟到的 env_create 不再登记悬空填写卡/等待计数。
        if (toolHalted(toolMessage)) {
            toolMessage.status = 'error';
            toolMessage.content = '用户已停止生成，变量创建未登记。';
            refreshToolWrap(session, toolMessage);
            return Promise.resolve({approved: false, cancelled: true});
        }
        const envAsk = {
            state: 'pending',
            name: info.name,
            description: info.description || '',
        };
        toolMessage.envAsk = envAsk;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户填写变量值…';
        persistSessions();
        refreshToolWrap(session, toolMessage);
        const waitTicketId = pendingRegistry.openExternalWait(session, toolMessage, 'input', 'env:' + (info.name || ''));
        // 跨会话同 toolCallId 不覆盖旧条目；缺省/冲突时用票据唯一键，并回写 toolMessage 供 decide 取回。
        const baseKey = toolMessage.toolCallId || aiNowId('env-ask-');
        const key = pendingRequests.envCreationTable().has(baseKey) ? waitTicketId : baseKey;
        (toolMessage as any)._envWaitKey = key;
        const entry: any = {session, toolMessage, resolve: null, waitTicketId};
        pendingRequests.registerEnvCreation(key, entry);
        // 先登记再刷新接管区：查找逻辑依赖表里已有条目。
        updateComposerTakeover(true);
        renderSessionList();
        markWaitingOnUser(session, envAsk, 'AI 待填写',
            (session.title || '会话') + ' · 需要你填写环境变量 ' + (info.name || '') + ' 的值');
        return new Promise((resolve: any) => {
            entry.resolve = resolve;
        });
    }

    function decideEnvCreation(toolMessage: any, approved: any, value: any) {
        if (!toolMessage) return;
        let entry = toolMessage._envWaitKey ? pendingRequests.takeEnvCreation(toolMessage._envWaitKey) : undefined;
        if (!entry) {
            for (const [key, e] of pendingRequests.envCreationEntries()) {
                if (e.toolMessage === toolMessage) { entry = pendingRequests.takeEnvCreation(key); break; }
            }
        }
        if (!entry) return;
        if (entry.waitTicketId && pendingRegistry.settleExternalWait) pendingRegistry.settleExternalWait(entry.waitTicketId, !approved);
        const envAsk = toolMessage.envAsk;
        if (envAsk) envAsk.state = approved ? 'approved' : 'cancelled';
        toolMessage.status = 'running';
        toolMessage.content = approved ? '正在创建变量…' : '用户取消了变量创建';
        persistSessions();
        refreshToolWrap(entry.session, toolMessage);
        // value 只经此 Promise 传给执行器，不写入 toolMessage / 会话持久化
        entry.resolve({approved: !!approved, value: approved ? String(value == null ? '' : value) : ''});
        updateComposerTakeover(true);
        renderSessionList();
    }

    function cancelPendingEnvCreations(reason: any, sessionId: any) {
        for (const [key, entry] of pendingRequests.envCreationEntries()) {
            if (sessionId && !(entry.session && entry.session.id === sessionId)) continue;
            if (entry.toolMessage.envAsk) entry.toolMessage.envAsk.state = 'cancelled';
            entry.toolMessage.status = 'done';
            entry.toolMessage.content = reason || '变量创建已取消';
            pendingRequests.takeEnvCreation(key);
            if (entry.waitTicketId && pendingRegistry.settleExternalWait) pendingRegistry.settleExternalWait(entry.waitTicketId, true);
            entry.resolve({approved: false, cancelled: true});
            refreshToolWrap(entry.session, entry.toolMessage);
        }
        if (!sessionId && pendingRequests.envCreationSize()) pendingRequests.clearEnvCreations();
        persistSessions();
        updateComposerTakeover(true);
        renderSessionList();
    }

    // 待办查找一律带会话：多宿主之后「待办属于哪个视图」必须由调用方指定，否则支线标签页的接管区会显示母会话的待审批项——
    // 在 A 会话的视图里批准 B 会话的写操作。无参调用 = 面板当前会话，与改动前逐字节等价。
    function pendingSessionOf(sessionId: any) {
        return sessionId ? sessionById(sessionId) : viewed();
    }

    function currentPendingEnvEntry(sessionId: any) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        for (const entry of pendingRequests.envCreationValues()) {
            if (entry.session === session && entry.toolMessage && entry.toolMessage.envAsk && entry.toolMessage.envAsk.state === 'pending') return entry;
        }
        return null;
    }

    function currentPendingApprovalEntry(sessionId: any) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        for (const entry of pendingRegistry.values()) {
            if (entry.session === session && entry.toolMessage && entry.approval && entry.approval.state === 'pending') return entry;
        }
        return null;
    }

    return {
        commands, actions, logPermission, markWaitingOnUser, permissionAudit: approvalObserve.snapshot,
        registerPendingApproval, requestWorktreeApproval, requestApproval, requestOrchestrationApproval,
        decideApproval, cancelPendingApprovals,
        requestEnvCreation, decideEnvCreation, cancelPendingEnvCreations,
        pending: {
            values: pendingRegistry.values, size: pendingRegistry.size, table: pendingRegistry.table,
            forEachSessionOf: pendingRequests.forEachSessionOf, envCreationTable: pendingRequests.envCreationTable,
        },
        takeover: {
            currentPendingApprovalEntry, currentPendingEnvEntry,
            pendingApprovals: {
                set: (key: string, entry: unknown) => pendingRegistry.register(key, entry as AIPendingApprovalEntry),
                get: pendingRegistry.get,
            },
            getOrchestrationApproval: (toolMessage: any) => (toolMessage && orchestrationApprovals.get(toolMessage.toolCallId)) || null,
            getApprovalTakeoverKey: () => approvalTakeoverKey,
            setApprovalTakeoverKey: (value: string) => { approvalTakeoverKey = value; },
            getApprovalTakeoverCollapsed: () => approvalTakeoverCollapsed,
            setApprovalTakeoverCollapsed: (value: boolean) => { approvalTakeoverCollapsed = value; },
        },
    };
}
