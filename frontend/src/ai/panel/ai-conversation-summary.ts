// ai-conversation-summary.ts：同一窗口内的会话摘要实例。共享业务渲染器，
// 每个标签页独立绑定会话、容器、展开状态、弹层及销毁时机。
import {newId} from '../../core/id.ts';
import {createAITodos} from '../chat/ai-todos.ts';
import {paintSummaryChanges} from '../chat/ai-changes-ui.ts';
import {createAiSummaryPanel, type AISummaryPanelDeps, type AISummaryPanelHandle} from './ai-summary-panel.ts';

export function createSummaryPanels(deps: AISummaryPanelDeps, subscribe?: (listener: () => void) => () => unknown) {
    // 在第一次渲染分区前保存骨架，避免复制主面板的内容和当前状态。
    const template = deps.elements.root.cloneNode(true) as HTMLElement;
    const trigger = deps.elements.toggleBtn.cloneNode(true) as HTMLElement;
    const tabs = new Map<AISummaryPanelHandle, () => void>();
    const main = createAiSummaryPanel(deps);
    const unsubscribe = subscribe?.(() => main.relayout());

    function mount(panel: HTMLElement, currentSession: () => any) {
        const prefix = newId('summary') + '-';
        const root = template.cloneNode(true) as HTMLElement;
        const button = trigger.cloneNode(true) as HTMLElement;
        const changes = root.querySelector<HTMLElement>('#ai-changes')!;
        for (const el of [root, button, ...root.querySelectorAll<HTMLElement>('[id]')]) {
            el.id = prefix + el.id;
            const controls = el.getAttribute('aria-controls');
            if (controls) el.setAttribute('aria-controls', prefix + controls);
        }
        button.classList.add('conversation-summary-btn');
        root.classList.add('conversation-summary');
        panel.append(root);
        const head = panel.querySelector('.ai-agent-view-head');
        (head || panel).append(button);

        const collapsed = new Set<string>();
        const sessionId = () => currentSession()?.id || '';
        const mainTab = panel.dataset.conversation === 'main';
        const updateChanges = () => paintSummaryChanges(changes, currentSession()?.changes);
        const handle = createAiSummaryPanel({
            elements: {panel, root, toggleBtn: button, prefix, mainPanel: deps.elements.panel},
            // 标签页沿用主面板的初始宽度，之后的开合和拖宽只在本标签生效。
            settings: {aiSummaryWidth: deps.settings.aiSummaryWidth, aiSummaryOpen: false},
            persistLight: () => {},
            sessions: {...deps.sessions, current: currentSession},
            subagents: {
                hudSummaryStats: () => deps.subagents.hudSummaryStats(currentSession() ?? null),
                renderChipsPop: (kind, opts) => deps.subagents.renderChipsPop(kind, {...opts, session: currentSession() ?? null, collapsed}),
                prepareSummaryTerms: () => deps.subagents.prepareSummaryTerms(currentSession() ?? null),
                hideChipsPop: () => {},
            },
            timers: {
                summaryState: () => deps.timers.summaryState(sessionId()),
                renderPop: (host, opts) => deps.timers.renderPop(host, {...opts, sessionId: sessionId()}),
                unmountPop: deps.timers.unmountPop,
            },
            schedules: {
                summaryState: () => mainTab && sessionId() ? deps.schedules.summaryState(sessionId()) : {visible:false,count:0,text:''},
                renderSchedulePop: (host, opts) => deps.schedules.renderSchedulePop(host, {...opts, sessionId: sessionId()}),
                renderChip: deps.schedules.renderChip,
            },
            mailbox: {
                count: () => deps.mailbox.count(currentSession() ?? null),
                renderInto: host => deps.mailbox.renderInto(host, currentSession() ?? null, () => {
                    if (handle.mode() === 'drawer') handle.close();
                    panel.querySelector<HTMLElement>('.ai-input')?.focus({preventScroll:true});
                }),
            },
            pending: {
                list: () => deps.pending.list(currentSession() ?? null),
                renderPop: (host, opts) => deps.pending.renderPop(host, {...opts, session: currentSession() ?? null,
                    jumpToAsk: index => panel.querySelector('[data-ai-idx="' + index + '"]')?.scrollIntoView({block:'center'}),
                }),
            },
            changes: {
                updateChangesUI: updateChanges,
                renderChangesListInto: (host, folders, all) => deps.changes.renderChangesListInto(host, folders, all, currentSession() ?? null),
                setChangesViewListener: () => {},
            },
            worktree: panel.dataset.conversation==='subagent' ? {} : deps.worktree,
            desktop: panel.dataset.conversation==='subagent'
                ? {enabledOn:()=>false,activeOn:()=>false,openTab:()=>{},toggle:()=>{}}
                : deps.desktop,
            hideLegacyOverlays: () => {},
        });
        let lastTodos: unknown;
        let lastChange: unknown;
        let changeCount = -1;
        let messageCount = -1;
        function refresh() {
            const title=root.querySelector('.ai-summary-title');
            const label=currentSession()?.partialHistory?'摘要 · 已加载记录':'摘要';
            if(title && title.textContent!==label) title.textContent=label;
            handle.invalidate('workTools');
            if (!handle.isOpen()) return;
            const session = currentSession();
            // 流式正文刷新不重新挂载已展开的文件树或任务列表。
            const count = session?.messages?.length || 0;
            if (messageCount !== count) {
                messageCount = count;
                handle.invalidate('pending');
            }
            if (lastTodos !== session?.todos) {
                lastTodos = session?.todos;
                handle.invalidate('todos');
            }
            const records = session?.changes;
            if (changeCount !== (records?.length || 0) || lastChange !== records?.at(-1)) {
                changeCount = records?.length || 0;
                lastChange = records?.at(-1);
                handle.invalidate('changes');
                updateChanges();
            }
        }
        function dispose() {
            if (!tabs.delete(handle)) return;
            handle.dispose();
            root.remove();
            button.remove();
        }
        tabs.set(handle, dispose);
        return {button, refresh, dispose};
    }

    // 子代理的任务条与摘要都跟随同一份转录投影，清理也随视图一起执行。
    function mountAgentActivity(panel: HTMLElement, todos: HTMLDivElement, positionOverlays: () => void) {
        let session: any = null;
        const currentSession = () => session;
        const summary = mount(panel, currentSession);
        const tasks = createAITodos({el: {todos}, currentSession, settings: deps.settings, positionOverlays});
        return {
            button: summary.button,
            refresh(next: any) {
                session = next;
                tasks.refresh();
                summary.refresh();
            },
            dispose() {
                tasks.dispose();
                summary.dispose();
            },
        };
    }

    return {
        mount, mountAgentActivity,
        openFromExternal: main.openFromExternal,
        invalidate(kind: string) {
            main.invalidate(kind);
            for (const tab of tabs.keys()) tab.invalidate(kind);
        },
        dispose() {
            unsubscribe?.();
            for (const dispose of tabs.values()) dispose();
            main.dispose();
        },
    };
}
