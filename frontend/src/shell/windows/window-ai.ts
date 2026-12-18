// 窗口级 AI 启动顺序；不 import AI 或编排域。构造时不触碰 DOM、晚绑定的 bridgeUI、
// 账号或模型。编排可以先收到派发，读取面板不等于创建面板。
import {deliverAIStream, subscribeAIPanelEvents} from '../ai-panel-events.ts';
import type {AIPanelEventsDeps} from '../ai-panel-events.ts';
import type {WindowEvents} from './window-lifetime.ts';

type Stream = {handleEvent: (name: string, payload: unknown) => void};
type Panel = Stream & {boot: () => void; bootSettings: () => void; refreshSessionBadge: () => void};
type Group = {runtime: Stream};
type Host = {
    bootstrapSessionProjections: () => Promise<unknown>;
    subscribe: (events: WindowEvents, workspace: () => string) => void;
};

type StartupPorts<P, G, H> = {
    // 读写同一个窗口槽位，不能在启动器另存一份面板状态。
    panel: P | null;
    createPanel: () => P | null;
    createHost: (getAI: () => P | null, ensureAI: () => P | null) => H;
    installSessionFollow: () => void;
    connectPanel: (panel: P) => void;
    createGroup: (bootstrapSessionProjections: () => void) => G;
    exposeGroup: (group: G, emit: Stream['handleEvent']) => void;
    events: Omit<AIPanelEventsDeps, 'getAiPanel' | 'getAiGroupRuntime'>;
    // 独立设置窗为 true：面板照常构造，但只启动设置域，不启动会话运行时（见 ensureAiPanel）。
    settingsOnly: () => boolean;
};

export function createWindowAI<P extends Panel, G extends Group, H extends Host>(ports: StartupPorts<P, G, H>) {
    let group: G | null = null;
    let host: H | null = null;
    let initializing = false;
    let subscribed = false;
    const getAiPanel = () => ports.panel;
    const getAiGroupRuntime = () => group?.runtime;
    const emit = (name: string, payload: unknown) => deliverAIStream(ports.panel, group?.runtime, name, payload);

    function ensureOrchestrationHost(): H {
        return host ??= ports.createHost(getAiPanel, ensureAiPanel);
    }

    function startOrchestration(currentRoot: () => string) {
        if (subscribed) return;
        subscribed = true;
        ensureOrchestrationHost().subscribe(ports.events.appEvents, currentRoot);
    }

    function bootstrapSessionProjections() {
        ensureOrchestrationHost().bootstrapSessionProjections()
            .catch(e => console.warn('初始化编排会话投影失败', e));
    }

    function ensureAiPanel(): P | null {
        if (ports.panel || initializing) return ports.panel;
        initializing = true;
        try {
            const panel = ports.createPanel();
            if (!panel) return null; // 无挂载节点：不绑定任何事件，后续请求仍可重试。
            // boot 期间会通过宿主再次读面板，必须先发布，再恢复配置、会话及徽标。
            ports.panel = panel;
            if (ports.settingsOnly()) {
                // 设置窗：不读会话、不采纳会话、不挂会话监听、不建群聊、不恢复队列，也不订
                // 运行时事件。它因此不再是第二个会话宿主——定时任务的跨窗口抢占、关闭（隐藏）
                // 后残留的会话目录监听都随之消失。
                panel.bootSettings();
                ports.connectPanel(panel);
                subscribeAIPanelEvents({...ports.events, getAiPanel, getAiGroupRuntime}, {runtime: false});
                return panel;
            }
            panel.boot();
            panel.refreshSessionBadge();
            ports.installSessionFollow();
            ports.connectPanel(panel);
            group = ports.createGroup(bootstrapSessionProjections);
            ports.exposeGroup(group, emit);
            subscribeAIPanelEvents({...ports.events, getAiPanel, getAiGroupRuntime});
            return panel;
        } finally {
            initializing = false;
        }
    }
    return {
        ensureAiPanel, ensureOrchestrationHost, startOrchestration,
        get group() { return group; },
    };
}
