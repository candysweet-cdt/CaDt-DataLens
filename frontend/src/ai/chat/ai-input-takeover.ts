// 输入接管仅选择当前会话的表单和绑定交互；审批结果仍由 approval 域唯一裁决。
import {iconSvg} from '../../core/icons.ts';
import {askCountdownText} from '../panel/pure-imports.ts';
import type {createAIUserQuestions, createApprovalWorkflow} from '../approval/index.ts';
import {stickBottomOn} from './ai-scroll-runtime.ts';
import {createAITakeover, type AITakeoverDeps as Takeover} from './ai-takeover.ts';

import type {createSystemTakeoverHost} from '../core/ai-system-takeover.ts';

type SystemHost = Takeover['systemTakeoverHost'] & Pick<ReturnType<typeof createSystemTakeoverHost>, 'pick'>;
type Questions = Pick<ReturnType<typeof createAIUserQuestions>,
    'records' | 'viewOf' | 'skip' | 'submit' | 'togglePause' | 'draftOf' | 'asyncRecords' | 'closeAsync'>;
type Session = ReturnType<Takeover['currentSession']>;
type SessionAccess = {
    currentSession: Takeover['currentSession'];
    sessionById: (id: string) => Session;
};

// 按会话对象（不只是 id）匹配，避免重载后的同名会话误领已过期的回答。
export function createPendingInput(sessions: SessionAccess,
                                   askFacade: Pick<Questions, 'records' | 'viewOf'> & Partial<Pick<Questions, 'asyncRecords'>>,
                                   systemTakeoverHost: SystemHost) {
    const {currentSession, sessionById} = sessions;
    function pendingSessionOf(sessionId?: string) {
        return sessionId ? sessionById(sessionId) : currentSession();
    }

    function currentSystemTakeoverEntry(sessionId?: string) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        return systemTakeoverHost.pick(session.id);
    }

    // 提问的在途请求归窗口服务；这里只保留旧的查询口径——无参取当前会话、显式 id 按
    // **存活会话对象**匹配（同 id 的 stub 与已水合对象不是同一个宿主），同一会话取第一条。
    function currentPendingAskEntry(sessionId?: string) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        for (const record of askFacade.records()) {
            const subject = record.subject || {};
            if (subject.session === session && record.ask && record.ask.state === 'pending') {
                return askFacade.viewOf(record);
            }
        }
        return null;
    }

    // 非阻塞提问里正占着接管区的那条（按会话对象匹配，取最后登记的）。它的优先级最低，
    // 见 ai-takeover.ts 的分发器。旧测试桩可能没接 asyncRecords：没有这个口就当没有异步提问。
    function currentOpenAsyncAskEntry(sessionId?: string) {
        const session = pendingSessionOf(sessionId);
        if (!session || typeof askFacade.asyncRecords !== 'function') return null;
        let found = null;
        for (const record of askFacade.asyncRecords()) {
            const subject = record.subject || {};
            if (subject.session === session && record.open) found = record;
        }
        return found ? askFacade.viewOf(found) : null;
    }

    return {currentPendingAskEntry, currentOpenAsyncAskEntry, currentSystemTakeoverEntry};
}

export type AIInputTakeoverDeps = {
    view: Pick<Takeover, 'ui' | 'el' | 'flash' | 'positionOverlays' | 'scrollToBottom' | 'openPath'>;
    sessions: SessionAccess & Pick<Takeover, 'compactOf' | 'currentScopeOf' | 'persistSessions' | 'setScope' | 'streamOf'>;
    approvals: ReturnType<typeof createApprovalWorkflow>['takeover'];
    decisions: Pick<Takeover, 'decideApproval' | 'decideEnvCreation' | 'toolMeta' | 'notifyWaiting'>;
    plans: Pick<Takeover, 'openPlan' | 'projectRulesPath' | 'hasProjectScope' | 'acceptPlan' | 'getDismissedPlanApproval' | 'setDismissedPlanApproval'>;
    questions: Questions;
    systemTakeoverHost: SystemHost;
};

export function createAIInputTakeover(deps: AIInputTakeoverDeps) {
    const {approvals, questions: askFacade, systemTakeoverHost} = deps;
    const {ui: aiUiPort, el, flash, positionOverlays, scrollToBottom, openPath} = deps.view;
    const {compactOf, currentSession, currentScopeOf, persistSessions, setScope, streamOf} = deps.sessions;
    const {openPlan, projectRulesPath, hasProjectScope, acceptPlan, getDismissedPlanApproval, setDismissedPlanApproval} = deps.plans;
    const {decideApproval, decideEnvCreation, toolMeta, notifyWaiting} = deps.decisions;
    const {currentPendingAskEntry, currentOpenAsyncAskEntry, currentSystemTakeoverEntry} = createPendingInput(deps.sessions, askFacade, systemTakeoverHost);
    const AI_CHEVRON_SVG = iconSvg('chevron-down');
    const takeoverMod = createAITakeover({
            ui: aiUiPort,
        el,
        flash,
        openPath,
        // 计划卡「查看完整计划」：已批准开 .cadt/plan/ 的真文件（缺了补写），未批准开虚拟只读预览
        openPlan,
        compactOf,
        currentSession,
        currentScopeOf,
        persistSessions,
        decideApproval,
        decideEnvCreation,
        currentPendingApprovalEntry: approvals.currentPendingApprovalEntry,
        currentPendingAskEntry,
        currentOpenAsyncAskEntry,
        currentPendingEnvEntry: approvals.currentPendingEnvEntry,
        currentSystemTakeoverEntry,
        systemTakeoverHost,
        projectRulesPath,
        hasProjectScope,
        scrollToBottom,
        setScope,
        // 提问的三个写口已归窗口服务（B21），宿主只交薄转发；submit 返回 false 只可能来自「一题都没答」（已结算的卡片不会再调它）。
        skipAsk: (entry: any) => askFacade.skip(entry),
        submitAskAnswers: (entry: any, answers: any) => {
            if (!askFacade.submit(entry, answers)) flash('请至少回答一个问题', true);
        },
        askCountdownText,
        toggleAskPause: (entry: any) => askFacade.togglePause(entry),
        // 异步提问卡右上角「×」：只让出接管区，不结算。
        closeAsk: (entry: any) => askFacade.closeAsync(entry),
        // 未提交草稿归服务（主面板与支线共享同一份），卡片只读活引用。
        draftOf: (entry: any) => askFacade.draftOf(entry),
        streamOf,
        positionOverlays,
        // 消费方（ai/chat/ai-takeover.ts）只调 set / get，这里给的就是这对方法的窄门面，按 Map 声明处断言。
        pendingApprovals: approvals.pendingApprovals,
        getOrchestrationApproval: approvals.getOrchestrationApproval,
        AI_CHEVRON_SVG,
        getApprovalTakeoverKey: approvals.getApprovalTakeoverKey,
        setApprovalTakeoverKey: approvals.setApprovalTakeoverKey,
        getApprovalTakeoverCollapsed: approvals.getApprovalTakeoverCollapsed,
        setApprovalTakeoverCollapsed: approvals.setApprovalTakeoverCollapsed,
        getDismissedPlanApproval, setDismissedPlanApproval,
        getStickBottom: () => stickBottomOn(),
        toolMeta, acceptPlan, notifyWaiting,
    });
    return {takeoverMod, currentPendingAskEntry};
}
