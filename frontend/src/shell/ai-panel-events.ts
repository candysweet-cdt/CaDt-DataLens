// shell/ai-panel-events.ts：AI 面板与群聊共享的 app 级事件订阅。
//
// 从 initAIPanel 尾部搬出。搬出的理由不是行数，而是这些订阅与面板
// 构造无关：它们只要求「面板实例已存在」，面板晚建/重建都应能重新订阅。
//
// 一条纪律：ai-* 流事件必须**同时**投给面板与群聊运行时。漏投一边不会报错，
// 只会表现为「群聊里看不到流式输出」。
//
// settings-changed 的基线用 payload 的权威值比较，不能用 settings.aiCognition：
// 本地开关是「先改 settings 再广播」，广播到达时 settings 已是新值，拿它比较恒 false。
export interface AIPanelEventsDeps {
    appEvents: any;
    /** Wails runtime；浏览器 mock 下为 null，此时不订阅任何 app 事件。 */
    rt: any;
    getAiPanel: () => any;
    getAiGroupRuntime: () => any;
    getDocs: () => any[];
    applyRemoteSettings: (values: any) => void;
    refreshAppPagesNavIfVisible: () => void;
    refreshCognitionPageIfVisible: () => void;
    refreshExternalToolsPaneIfVisible: () => void;
    getMavenUi: () => any;
    querySelector: (selector: string) => any;
}

type StreamReceiver = {handleEvent(name: string, payload: unknown): void};

// 本地模拟和 Wails 走同一分发；一边渲染抛错时，另一边仍要收到结束/错误事件。
export function deliverAIStream(panel: StreamReceiver | null, group: StreamReceiver | null | undefined,
    name: string, payload: unknown) {
    try { panel?.handleEvent(name, payload); }
    finally { group?.handleEvent(name, payload); }
}

// 会话运行时才需要的事件：流、定时任务、计时器、会话级桌面授权。独立设置窗不订这一组
// （见 subscribeAIPanelEvents 的 runtime 选项）。
function subscribeRuntimeEvents(deps: AIPanelEventsDeps): void {
    // 新增 Go 侧 aiEvent* 常量时必须同步加进这里，否则事件发出后前端无人接收
    // （ai-retry 曾长期漏订阅，导致流式状态条的重试提示是死代码）。
    for (const eventName of ['ai-chunk', 'ai-think', 'ai-toolcall', 'ai-done', 'ai-error', 'ai-retry', 'ai-param-adjust', 'ai-queue']) {
        deps.appEvents.onApp(eventName, (payload: any) => {
            deliverAIStream(deps.getAiPanel(), deps.getAiGroupRuntime(), eventName, payload);
        });
    }

    // 定时任务：sched-fire 由 Go 调度器广播（多窗口都会收到，执行去重在面板内裁决）
    deps.appEvents.onApp('sched-fire', (payload: any) => {
        const panel = deps.getAiPanel();
        if (panel && typeof panel.handleScheduleFire === 'function') {
            try { panel.handleScheduleFire(payload); } catch (e) {}
        }
    });

    // AI 计时器：到点/停止事件（多窗口都会收到，胶囊只在启动窗口注册过）
    deps.appEvents.onApp('ai-timer-fired', (info: any) => {
        const panel = deps.getAiPanel();
        if (panel && typeof panel.handleTimerEvent === 'function') {
            try { panel.handleTimerEvent('ai-timer-fired', info); } catch (e) {}
        }
    });
    deps.appEvents.onApp('ai-timer-stopped', (info: any) => {
        const panel = deps.getAiPanel();
        if (panel && typeof panel.handleTimerEvent === 'function') {
            try { panel.handleTimerEvent('ai-timer-stopped', info); } catch (e) {}
        }
    });

    // 桌面控制状态广播（desktop-grant-changed）：别的窗口改了同一会话的启用状态时刷新本窗口 UI
    deps.appEvents.onApp('desktop-grant-changed', (payload: any) => {
        const panel = deps.getAiPanel();
        if (panel && typeof panel.handleDesktopGrantEvent === 'function') {
            try { panel.handleDesktopGrantEvent(payload); } catch (e) {}
        }
    });
}

export function subscribeAIPanelEvents(deps: AIPanelEventsDeps, options?: {runtime?: boolean}): void {
    if (!deps.rt) return;
    // runtime=false：设置窗专用。那里只启动了设置域、没有会话运行时，上面这一组事件都与它无关；
    // sched-fire 更是「收到即参与跨窗口抢占」的语义，隐藏的设置窗订了就会和主窗竞争同一次触发。
    if (options?.runtime !== false) subscribeRuntimeEvents(deps);

    deps.appEvents.onApp('schedules-changed', () => {
        // 设置面板可见时刷新（兼容旧路径）
        const activePane = deps.querySelector('.settings-pane[data-pane="schedules"]:not(.hidden)');
        const panel = deps.getAiPanel();
        if (activePane && panel && typeof panel.refreshScheduleSettings === 'function') {
            try { panel.refreshScheduleSettings(); } catch (e) {}
        }
        // 应用页面标签页开着时也要刷新（修复跨窗口 / 工具 CRUD 后标签页陈旧）
        const schedDoc = deps.getDocs().find((d: any) => d.appPage === 'schedules');
        if (schedDoc && schedDoc.appPageRoot && schedDoc.appPageRoot.isConnected
            && panel && typeof panel.refreshScheduleSettings === 'function') {
            try { panel.refreshScheduleSettings(); } catch (e) {}
        }
    });

    // 跨窗口设置同步：别的窗口改了设置后广播全量快照，本窗口原地合并记忆并重绘。
    // 发出的窗口自己也收（v3 广播无定向），applyRemoteSettings 会写回同源值，幂等。
    // lastCog 是「上次处理时的权威开关值」（null = 尚未收到过事件）。
    let lastCog: any = null;
    deps.appEvents.onApp('settings-changed', (payload: any) => {
        const values = payload && payload.values;
        if (!values) return;
        // 认知索引开关翻转：入口可见性（visibleWhen=aiCognition）与已开的认知页要跟着变。
        const nowCog = values.aiCognition === true;
        try { deps.applyRemoteSettings(values); } catch (e) {}
        if (lastCog !== null && nowCog !== lastCog) {
            deps.refreshAppPagesNavIfVisible();
            deps.refreshCognitionPageIfVisible();
        }
        lastCog = nowCog;
        const mavenUi = deps.getMavenUi();
        if (mavenUi) mavenUi.revalidate(); // Maven 图标随设置重算
    });

    // MCP 客户端：Go 侧世代/状态事件都推全量快照，面板整表替换
    deps.appEvents.onApp('mcp-tools-changed', (snapshot: any) => {
        const panel = deps.getAiPanel();
        if (panel && typeof panel.handleMcpEvent === 'function') {
            try { panel.handleMcpEvent(snapshot); } catch (e) {}
        }
        deps.refreshExternalToolsPaneIfVisible();
    });
    deps.appEvents.onApp('mcp-status-changed', (snapshot: any) => {
        const panel = deps.getAiPanel();
        if (panel && typeof panel.handleMcpEvent === 'function') {
            try { panel.handleMcpEvent(snapshot); } catch (e) {}
        }
        deps.refreshExternalToolsPaneIfVisible();
    });
}
