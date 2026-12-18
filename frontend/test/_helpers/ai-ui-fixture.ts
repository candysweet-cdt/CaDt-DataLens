import {createAISessionList, type AISessionListDeps} from '../../src/ai/session/ai-session-list.ts';
import {createAIGroupSidebar} from '../../src/ai/group/ai-group-sidebar.ts';
import {createAIGroupView} from '../../src/ai/group/ai-group-view.ts';
import {createAIToolCards, type AIToolCardsDeps} from '../../src/ai/tools/ai-tool-cards.ts';
import {createContextMenu} from '../../src/core/ui/contextmenu.ts';
import {overlayStack} from '../../src/core/ui/overlay-stack.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';

export async function verifyAISurfaces(check: (truthy: unknown, label: string) => void) {
    let n = 0;
    const verify = (value: unknown, label: string) => { check(value, label); n += 1; };
    const host = document.createElement('main');
    document.body.appendChild(host);
    host.innerHTML = '<section id="ai-session-list"></section><section id="ai-group-list"></section><section id="gc-host"></section><section id="tool-host"></section>';
    const find = (s: string) => host.querySelector<HTMLButtonElement>(s)!;
    const key = (node: HTMLElement, name: string, shiftKey = false) => node.dispatchEvent(
        new KeyboardEvent('keydown', {key: name, shiftKey, bubbles: true, cancelable: true}));
    overlayStack.install(window);
    const ctxMenu = createContextMenu();
    const streams = new Map<string, unknown>([['a', {}]]);
    let ws = 'fixture:/project';
    let current = 'b';
    const sessions = [{id: 'a', title: '测试会话 A', group: '第 1 组', messages: [], updatedAt: 20},
        {id: 'b', title: '测试会话 B', group: '第 2 组', messages: [], updatedAt: 10}];
    const events: string[] = [];
    const list = createAISessionList({
        sessionListEl: find('#ai-session-list'), aiWorkspaceKey: (s: string) => String(s), aiWorkspaceName: () => '测试工作区',
        windowWorkspacePath: () => ws, sessionWorkspacePath: () => ws, focusedWorkspaceKey: () => ws,
        ui: {updateHeadHud() {}}, backend: {}, el: {}, sessionUseDisk: () => false, isOpen: () => true,
        getSessions: () => sessions, currentSession: () => sessions.find(s => s.id === current),
        sessionById: (id: string) => sessions.find(s => s.id === id), ensureOpen() {}, persistSessions() {},
        switchSession(id: string) { events.push('switch:' + id); current = id; }, streams,
        sessionHasLiveBgJob: () => false, showContextMenu: ctxMenu.open,
        stopSessionTurn: (id: string) => events.push('stop:' + id),
    } as unknown as AISessionListDeps);
    list.renderSessionList();
    const a = '[data-ai-session-id="a"] ';
    const open = find(a + '.ai-session-open');
    const more = find(a + '.ai-session-more');
    const levels = [
        find('[data-ai-session-section="workspace"] .ai-session-section-toggle > span'),
        find('.ai-session-group-name'), find('.ai-session-subgroup-name'), open,
    ].map(node => node?.getBoundingClientRect().left ?? NaN);
    verify(levels[0] < levels[1] && levels[1] < levels[2] && levels[2] === levels[3],
        '工作区总区、项目、子分组逐级缩进，会话条目文字对齐子分组头');
    verify(open instanceof HTMLButtonElement && !find('[role="button"]') && !find('button button'), '原生会话操作，无伪按钮或嵌套按钮');
    for (const theme of BUILTIN_UI_THEMES) {
        for (const [k, v] of Object.entries(theme.vars)) document.documentElement.style.setProperty(k, String(v));
        open.focus();
        const style = getComputedStyle(open);
        const row = getComputedStyle(open.closest('.ai-session-item')!);
        verify(open.getBoundingClientRect().width > 0 && style.color !== row.backgroundColor &&
            Number(getComputedStyle(more).opacity) > 0, theme.id + ' 会话按钮有文本且键盘显示更多');
    }
    verify(!key(open, 'F10', true) && ctxMenu.isOpen(), 'Shift+F10 打开当前会话菜单');
    verify(ctxMenu.rootEl().contains(document.activeElement), '焦点落进菜单');
    const submenu = ctxMenu.rootEl().querySelector<HTMLButtonElement>('button[aria-haspopup]:not(:disabled)')!;
    submenu.focus(); key(submenu, 'ArrowRight');
    verify(!!document.activeElement?.closest('.ctx-sub'), '右键进入子菜单完成聚焦');
    key(document.activeElement as HTMLElement, 'ArrowLeft');
    verify(!document.querySelector('.ctx-sub') && document.activeElement === submenu, '左键回到父菜单项');
    key(document.activeElement as HTMLElement, 'Escape');
    verify(!ctxMenu.isOpen() && document.activeElement === open && !events.length, 'Esc 只退出菜单，并回焦');
    const subgroup = find('.ai-session-subgroup-head button[aria-expanded]');
    subgroup.focus(); subgroup.click();
    verify(document.activeElement?.getAttribute('aria-expanded') === 'false' && !find(a + '.ai-session-open'), '折叠子组后保留折叠键焦点');
    (document.activeElement as HTMLButtonElement).click();
    const currentOpen = find(a + '.ai-session-open');
    currentOpen.focus(); currentOpen.click();
    list.renderSessionList();
    verify(events.join(',') === 'switch:a' && find(a + '.ai-session-open').getAttribute('aria-current') === 'true', '同一点击只切一次，高亮刷新同步 aria-current');
    find(a + '.ai-session-stop').focus();
    find(a + '.ai-session-stop').click();
    streams.clear(); list.renderSessionList();
    verify(events.join(',') === 'switch:a,stop:a' && document.activeElement === find(a + '.ai-session-open'), '停止只针对本行，停止按钮消失时焦点回到会话');
    // 唯一的无工作区桶没有项目头，子组自然成为直属层，而不是凭空再缩一档。
    ws = '';
    list.renderSessionList();
    const directSubgroup = find('.ai-session-subgroup-name');
    verify(!find('.ai-session-group-name') && directSubgroup.getBoundingClientRect().left === levels[1]
        && find(a + '.ai-session-open').getBoundingClientRect().left === levels[2], '无工作区头时不留空缩进层');
    const meta = {id: 'group-fixture', title: '合成群聊', mode: 'free', memberIds: [], topic: '这是议题'};
    let notify = () => {};
    const group = {meta, messages: [], events: []};
    let stream: {roundId: string; agentId: string; agentName: string; content: string; startedAt: number} | null = null;
    const runtime = {
        groupById: () => group, activeStreamOf: () => stream, discussionSnapshot: () => null,
        subscribe: (f: () => void) => { notify = f; return () => {}; }, openGroup: () => events.push('group'),
        compressShared: async () => { events.push('compress'); return {ok: true}; },
    };
    const sidebar = createAIGroupSidebar({runtime});
    sidebar.renderGroupList([]);
    verify(!!find('#ai-group-list .empty-state'), '群聊列表使用公共空态');
    sidebar.renderGroupList([meta]);
    const groupOpen = find('.gc-list-open');
    groupOpen.focus();
    sidebar.renderGroupList([meta]);
    verify(document.activeElement === find('.gc-list-open'), '群聊列表后台刷新不会丢焦点');
    find('.gc-list-open').click();
    const view = createAIGroupView({runtime, openGroupSettings: () => events.push('settings'), flash() {}});
    const mounted = view.mountPanel({groupId: meta.id}, find('#gc-host'))!;
    const menu = find('.gc-top-actions [aria-haspopup]');
    menu.focus(); menu.click(); 
    const first = find('.gc-menu button');
    verify(!!first && document.activeElement === first && menu.getAttribute('aria-expanded') === 'true', '群聊更多菜单聚焦首项');
    key(first, 'ArrowDown');
    verify(document.activeElement !== first && document.activeElement?.textContent?.includes('群设置'), '群聊更多使用方向键换项');
    key(document.activeElement as HTMLElement, 'Escape');
    verify(!find('.gc-menu') && document.activeElement === menu && !events.includes('compress'), 'Esc 不执行群聊菜单动作');
    group.messages.push({role: 'user', content: '合成消息', ts: Date.now()} as never);
    notify();
    await new Promise(resolve => setTimeout(resolve, 135));
    verify(find('.gc-list').textContent?.includes('合成消息'), '群聊订阅仍增量追加消息');
    stream = {roundId: 'r1', agentId: 'a', agentName: '测试成员', content: '片段甲', startedAt: Date.now()};
    notify(); await new Promise(resolve => setTimeout(resolve, 135));
    const bubble = find('.gc-bubble-streaming');
    stream.content = '片段甲乙';
    notify(); await new Promise(resolve => setTimeout(resolve, 135));
    verify(bubble === find('.gc-bubble-streaming') && bubble.textContent === '片段甲乙', '流式气泡原地更新，未重建');
    mounted.dispose();

    const tools = createAIToolCards({settings: {}, toolStateText: () => '完成',
        openPlan: () => events.push('plan'), currentSession: () => ({id: current}),
        openTargets: () => events.push('file'), getScopeRoot: () => ws,
    } as unknown as AIToolCardsDeps);
    const toolHost = find('#tool-host');
    const plan = {name: 'submit_plan', toolCallId: 'qa-plan', content: '计划正文', status: 'done'};
    tools.renderToolMessage(toolHost, plan, {}, undefined);
    verify(!find('button button') && find('.ai-tool-head-toggle') instanceof HTMLButtonElement, '工具卡头与计划按钮为同级控件');
    const toggle = find('.ai-tool-head-toggle');
    const before = toggle.getAttribute('aria-expanded');
    find('.ai-tool-plan-open').click();
    verify(events.includes('plan') && toggle.getAttribute('aria-expanded') === before, '打开计划不会折叠工具卡');
    toggle.click();
    const changed = toggle.getAttribute('aria-expanded');
    toolHost.replaceChildren();
    tools.renderToolMessage(toolHost, plan, {}, undefined);
    verify(changed !== before && find('.ai-tool-head-toggle').getAttribute('aria-expanded') === changed, '流式重绘保留手动折叠选择');
    toolHost.replaceChildren();
    tools.renderToolMessage(toolHost, {name: 'read_file', targetLine: 14, toolCallId: 'file', status: 'done',
        arguments: JSON.stringify({path: 'readme.md'}), content: '文件：readme.md'}, {}, undefined);
    const link = find('button.ai-tool-link');
    verify(link instanceof HTMLButtonElement && find('.ai-tool-head-toggle').hidden, '只读摘要卡没有空折叠停靠点，文件按钮可访问');
    link.click();
    verify(events.includes('file'), '文件按钮只调用打开文件的宿主接口');
    verify(!overlayStack.size(), '清理后无残留弹层');
    host.remove();
    ctxMenu.rootEl().remove();
    return n;
}
