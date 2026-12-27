// ai-session-focus.ts：AI 会话聚焦与系统通知激活（从 main.js 拆出的域模块，factory + 显式依赖注入）。
//
// focusAISession：跳到指定会话并前置窗口。跳转逻辑被它收口——消息中心的消息行/toast 点击
// 与系统通知点击（ai-notify-activate 事件）走同一条路。面板收着时先强制展开：只切会话不
// 开面板的话，用户只看到窗口前置、画面无任何变化（open(true) = 强制打开；无参 open() 是
// toggle 语义会关面板）。
// handleNotifyActivation：系统通知点击（Go 侧 COM 激活回调 → WindowShow + ai-notify-activate
// 事件）的 payload 形如 "ai-session=<id>"，解析出自带会话就跳；其余只享受「窗口已拉回前台」。
// 面板未初始化时由宿主 hook 创建（deps.aiPanel 惰性求值）。
// openAISessionHit / activeSessionIdNow / restoreActiveSessionAfterModeSwitch：会话定位族
// （从组合根下沉）。它们读面板槽位的**原值**（deps.getPanel，不触发创建）——搜索入口
// 遇到未初始化要明确报错，窗口模式切换前后只读会话列表，都不该顺手把面板建出来。

/** 本模块用到的面板薄 API（bridge* 是面板暴露给宿主的只读 / 导航桥）。 */
type AiSessionPanel = {
    open: (force?: boolean) => void;
    switchSession?: (sessionId: string, source?: string) => void | Promise<unknown>;
    bridgeListSessions?: () => any[];
    bridgeRevealActiveSession?: () => void;
    bridgeRestoreActiveSession?: (keepId: string) => void;
    bridgeSwitchSession?: (sessionId: string) => any;
    bridgeSwitchSessionDetailed?: (sessionId: string) => any;
    bridgeLocateMessage?: (mid: string, liveIndex: number, sessionId: string) => boolean;
};

/** 会话定位族用到的面板桥。 */
type AiSessionHit = {
    sessionId?: string;
    mid?: string;
    liveIndex?: number;
    title?: string;
};

// createAiSessionFocus 依赖（组合根传函数，调用时才取值）。
type AiSessionFocusDeps = {
    /** switchSession 自本批起返回切换完成 Promise；通知聚焦发起后不等待，但要接住意外 rejection。 */
    aiPanel: () => Pick<AiSessionPanel, 'open' | 'switchSession'> | null;
    /** 面板槽位原值（不触发创建）：会话定位族只读它。 */
    getPanel: () => AiSessionPanel | null;
    /** 用户可见提示（搜索命中但未能定位到消息时）。 */
    flash: (message: string, isError?: boolean) => void;
};

/** @param {AiSessionFocusDeps} deps */
export function createAiSessionFocus(deps: AiSessionFocusDeps) {
    /** @param {string} sessionId */
    function focusAISession(sessionId: string) {
        if (!sessionId) return;
        const panel = deps.aiPanel();
        if (!panel || !panel.switchSession) return;
        panel.open(true); // 强制打开：面板已开时无参 open() 是 toggle 关闭语义，会把面板关掉
        try {
            const pending = panel.switchSession(sessionId, 'notify-activate');
            // 可判定失败在导航内已 flash；这里兜住意外 rejection，避免 fire-and-forget 变成
            // unhandled rejection（诊断走 stderr，不弹窗打断用户）。
            if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
                (pending as Promise<unknown>).catch((e: unknown) => {
                    console.warn('通知聚焦切会话失败：' + ((e && (e as Error).message) || e));
                });
            }
        } catch (e) {}
    }

    /** @param {unknown} payload */
    function handleNotifyActivation(payload: unknown) {
        const hit = /(?:^|&)ai-session=([^&]+)/.exec(String(payload || ''));
        if (!hit) return;
        try { focusAISession(decodeURIComponent(hit[1])); } catch (e) {}
    }

    /**
     * 全局搜索「搜索 AI 会话」命中跳转：打开 AI 面板 → 切到该会话 → 按 mid 定位消息并高亮。
     * mid 在面板里找不到时（索引滞后）退回按 liveIndex 兜底，找不到就只切会话。
     */
    async function openAISessionHit(hit: AiSessionHit): Promise<void> {
        const panel = deps.getPanel();
        if (!panel || !panel.bridgeSwitchSession) throw new Error('AI 面板未初始化');
        panel.open(true);
        // 取本次操作的判别结果：补水统一在导航里等，桥不再预补水。
        // 老面板桩没有 detailed 时退回兼容形状，仍按实际落点比对。
        const legacy = async () => {
            const res = await panel.bridgeSwitchSession!(hit.sessionId as string);
            return res ? {outcome: 'local', id: String(res.id || ''), title: String(res.title || '')} : null;
        };
        const detail = typeof panel.bridgeSwitchSessionDetailed === 'function'
            ? await panel.bridgeSwitchSessionDetailed(hit.sessionId as string)
            : await legacy();
        const wanted = String(hit.sessionId || '');
        // 只有本次操作确实在本窗口打开了命中的会话才定位。被抢占、交给外窗、支线重定向到
        // 母会话或补水失败时，当前会话是另一条：既不跨会话高亮，也不报「已打开」。
        if (!detail || detail.id !== wanted || (detail.outcome !== 'local' &&
            !(detail.outcome === 'side-tab' && wanted.startsWith('side-v1-')))) return;
        if (hit.mid && typeof panel.bridgeLocateMessage === 'function') {
            const located = panel.bridgeLocateMessage(hit.mid, hit.liveIndex as number, wanted);
            if (!located) deps.flash('已打开会话「' + (hit.title || '') + '」，未能定位到该消息（会话可能在此期间有变更）');
        }
    }

    /**
     * 切换窗口模式会换 activeSession 的 key（多工作区=全局回退值，单工作区=工作区槽），
     * 不搬运就会两边各读各的旧值。切前用它记下当前会话，切后交给 restoreActiveSessionAfterModeSwitch。
     * 面板未初始化 / 没有活动会话时返回空串。
     */
    function activeSessionIdNow(): string {
        try {
            const panel = deps.getPanel();
            if (!panel || typeof panel.bridgeListSessions !== 'function') return '';
            const hit = panel.bridgeListSessions().find((s: any) => s.active);
            return hit ? hit.id : '';
        } catch (e) { return ''; }
    }

    /**
     * 让当前会话在会话列表里可见。切模式后排序规则变了（单工作区当前组置顶 / 多工作区名称序），
     * 当前会话可能被挤出滚动区——用户会觉得「我一直在看的那个会话不见了」。
     * 面板未初始化 / 未打开时是安全空操作。
     */
    function revealActiveSessionInList(): void {
        try {
            const panel = deps.getPanel();
            if (panel && typeof panel.bridgeRevealActiveSession === 'function') panel.bridgeRevealActiveSession();
        } catch (e) { /* 定位失败不影响模式切换本身 */ }
    }

    /** 把切换前的当前会话恢复到切换后的槽位，并定位到它在列表里的位置。 */
    function restoreActiveSessionAfterModeSwitch(keepId: string): void {
        try {
            const panel = deps.getPanel();
            if (keepId && panel && typeof panel.bridgeRestoreActiveSession === 'function') {
                panel.bridgeRestoreActiveSession(keepId);
            }
        } catch (e) { /* 恢复失败不影响模式切换本身 */ }
        revealActiveSessionInList();
    }

    return {
        focusAISession,
        handleNotifyActivation,
        openAISessionHit,
        activeSessionIdNow,
        restoreActiveSessionAfterModeSwitch,
    };
}
