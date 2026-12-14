// 命令审核：门禁仍由 command-run-gate 判定。这里只持有本面板的分类作业、
// 一次性 Git 令牌和命令卡交接；不启动终端，也不定义任何新的放行规则。
import {aiNowId, aiTextOf, aiScopeOf as currentScopeOf} from '../core/ai-constants.ts';
import {normalizeApprovalEvidence} from '../chat/ai-message-normalize.ts';
import {toolHalted} from '../panel/pure-metrics.ts';
import {appToastPreview} from '../panel/pure-misc.ts';
import {scopeUpgradedToFull} from '../security/ai-permissions.ts';
import {createGitFlowTokens} from '../security/ai-git-flow-token.ts';
import {createAIAutoClassifier, type AIAutoClassifierDeps} from '../security/ai-auto-classifier.ts';
import {createAICommandGate, type AICommandGateDeps} from './command-run-gate.ts';
import type {AIPendingRegistry, AIPendingRegistryDeps} from './pending-registry.ts';

export type CommandReviewDeps = {
    gate: Pick<AICommandGateDeps, 'note' | 'scopeRootOf' | 'ensureProjectRules' |
        'managedEnvVarNames' | 'matchCommandApproval' | 'classifyLocal' | 'getSemanticReadiness'>;
    classifier: Pick<AIAutoClassifierDeps, 'sendChat' | 'stopChat' | 'sessionModelRef' |
        'configForProfile' | 'displayPath' | 'displayRootLabel' | 'recordLocalDecision'>;
    effects: Pick<AIPendingRegistryDeps, 'config' | 'persistSessions' | 'persistApprovalMutation' |
        'refreshToolWrap' | 'flash' | 'updateComposerTakeover' | 'renderSessionList' |
        'logPermission' | 'markWaitingOnUser'>;
    register: AIPendingRegistry['register'];
};

export function createCommandReview(deps: CommandReviewDeps) {
    const {persistSessions, persistApprovalMutation, refreshToolWrap, flash, updateComposerTakeover,
        renderSessionList, logPermission, markWaitingOnUser} = deps.effects;
    // ---------- Git 快捷操作一次性窄豁免 ----------
    // 令牌表随 security/ai-git-flow-token.ts 自持（TTL 15 分钟、按会话、不持久化），宿主只有 set / get 两个口。
    const gitFlowTokens = createGitFlowTokens();
    const setGitFlowToken = (sessionId: any, root: any) => gitFlowTokens.set(sessionId, root);
    const gitFlowTokenFor = (sessionId: any) => gitFlowTokens.get(sessionId);

    const autoClassifier = createAIAutoClassifier({
        ...deps.classifier,
        note: deps.gate.note,
        getConfig: deps.effects.config,
        scopeRootOf: (session) => deps.gate.scopeRootOf(session) || '',
    });
    const commandGate = createAICommandGate({
        ...deps.gate,
        scopeOf: currentScopeOf,
        gitFlowTokenFor,
        autoClassifier: () => deps.effects.config().autoClassifier === true,
        logPermission, persistApprovalMutation, refreshToolWrap,
        classifyRemote: (session, cmd, cwd, hint, evidence) => autoClassifier.classify(session, cmd, cwd, hint, evidence),
        markAutoApproved: markCommandAutoApproved,
        requestApproval: requestCommandApproval,
    });

    function approveCommandForRun(session: any, toolMessage: any, command: any, cwd: any, toolName: any, shell: any) {
        return commandGate.approve(session, toolMessage, command, cwd, toolName, shell);
    }

    const COMMAND_AUTO_LABELS = {
        readonly: '自动审批已放行（只读命令）',
        family: '自动审批已放行（已知命令族）',
        classifier: '自动审批已放行（AI 分类器）',
        'local-classifier': '自动审批已放行（端侧分类器）',
        'git-flow': '自动审批已放行（Git 快捷操作一次性豁免）',
        session: '已按本会话授权，正在执行…',
        project: '已按项目权限规则放行，正在执行…',
        full: '完全权限，直接执行…',
    };

    function cancelClassifierJobs(sessionId: any) {
        autoClassifier.cancelSession(sessionId);
    }

    function markCommandAutoApproved(session: any, toolMessage: any, command: any, cwd: any, toolName: any, source: any, detail: any, shell: any) {
        toolMessage.approval = {
            state: 'approved',
            kind: 'command',
            tool: toolName || 'run_command',
            command,
            cwd,
            // 显式指定的 shell（空串 = 自动档）；卡片头部据此如实显示语言环境
            shell: aiTextOf(shell),
            remember: 'pre',
            autoRule: source,
            actor: 'auto',
        };
        if (toolHalted(toolMessage)) {
            // 停止后才回来的自动放行（分类器 / 规则 await 期间用户按了停止）：
            // 审批记录照写（审计要用），但绝不把卡片点回 running —— 见 toolHalted 注释。
            persistApprovalMutation(session, toolMessage);
            refreshToolWrap(session, toolMessage);
            return;
        }
        toolMessage.status = 'running';
        let text = (COMMAND_AUTO_LABELS as Record<string, string>)[source] || '自动审批已放行，正在执行…';
        if (source === 'classifier' || source === 'local-classifier') {
            const reason = aiTextOf(detail).replace(/\s+/g, ' ').slice(0, 80);
            const label = source === 'classifier' ? 'AI 分类器' : '端侧分类器';
            text = reason ? '自动审批已放行（' + label + '：' + reason + '）' : '自动审批已放行（' + label + '）';
        }
        toolMessage.content = text;
        // 消息可能已被排队中的持久化任务以「未审批」状态落盘：标记重写，保住放行来源。
        persistApprovalMutation(session, toolMessage);
        refreshToolWrap(session, toolMessage);
    }

    function requestCommandApproval(session: any, toolMessage: any, info: any) {
        // 已停止的轮不再弹审批接管：停止之后迟到的分类器 / 规则结论一律按「取消」处理，
        // 否则用户先看到「已停止」，几秒后又冒出待审批卡片。
        if (toolHalted(toolMessage)) return Promise.resolve({approved: false, cancelled: true});
        // 档位竞态：判定发起后、卡片弹出前用户可能已把档位提升到完全权限（分类器最长等 12s）。只有命令通道会带 source
        // （project / dangerous / classifier / scope…）；项目 ask 和本次分类器强制人工不参与 full 重判。
        if (scopeUpgradedToFull(currentScopeOf(session), info.source, info.manualRequired === true)) {
            logPermission('command', info.command || '', 'allow', 'full',
                '审批等待期间已提升到完全权限');
            flash('审批等待期间已切换到完全权限，命令自动放行');
            return Promise.resolve({approved: true});
        }
        const danger = info.danger && info.danger.dangerous
            ? {ruleId: info.danger.ruleId, label: info.danger.label || info.danger.ruleId}
            : null;
        const approval = {
            state: 'pending',
            kind: 'command',
            tool: info.tool || 'run_command',
            // 网络类审批（web_fetch / read_image 网图）：审批卡按「访问网址」渲染，审计记 kind web
            web: info.web === true,
            command: info.command,
            cwd: info.cwd,
            // 显式指定的 shell（空串 = 自动档）：审批卡如实显示要在哪个语言环境里跑
            shell: aiTextOf(info.shell),
            remember: '',
            danger,
            singleUse: info.singleUse === true || info.manualRequired === true || !!danger,
            ...normalizeApprovalEvidence(info),
        };
        toolMessage.approval = approval;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户审批命令…';
        persistSessions();
        refreshToolWrap(session, toolMessage);
        const key = toolMessage.toolCallId || aiNowId('approval-');
        const entry = {session, toolMessage, resolve: null, approval, evidenceCurrent: info.evidenceCurrent};
        deps.register(key, entry);
        updateComposerTakeover(true);
        renderSessionList();
        markWaitingOnUser(session, approval, 'AI 待审批',
            (session.title || '会话') + ' · 命令待批准：' + appToastPreview(info.command || '', 60));
        return new Promise((resolve: any) => {
            entry.resolve = resolve;
        });
    }

    return {approveCommandForRun, requestCommandApproval, cancelClassifierJobs,
        handleStreamEvent: autoClassifier.handleStreamEvent, setGitFlowToken};
}
