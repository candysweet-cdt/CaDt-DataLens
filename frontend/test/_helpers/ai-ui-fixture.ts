import {createAISessionList, type AISessionListDeps} from '../../src/ai/session/ai-session-list.ts';
import {SESSION_WORKSPACE_ORDER_KEY, SESSION_WORKSPACE_SORT_KEY} from '../../src/core/storage-keys.ts';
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
    const flashes: string[] = [];
    let liveJob = false;
    const list = createAISessionList({
        sessionListEl: find('#ai-session-list'), aiWorkspaceKey: (s: string) => String(s), aiWorkspaceName: () => '测试工作区',
        windowWorkspacePath: () => ws, sessionWorkspacePath: () => ws, focusedWorkspaceKey: () => ws,
        ui: {updateHeadHud() {}}, backend: {}, el: {}, sessionUseDisk: () => false, reading: (id:string) => id===current,
        getSessions: () => sessions, currentSession: () => sessions.find(s => s.id === current),
        sessionById: (id: string) => sessions.find(s => s.id === id), ensureOpen() {}, persistSessions() {},
        switchSession(id: string) { events.push('switch:' + id); current = id; }, streams,
        sessionHasLiveBgJob: (id: string) => liveJob && id === 'a', showContextMenu: ctxMenu.open,
        flash: (text: string) => flashes.push(text),
        stop: {
            action: (id: string) => streams.has(id) ? 'generate' : '',
            request: (id: string) => { events.push('stop:' + id); return '已请求停止生成'; },
        },
        newSessionInWorkspace: (group: {path?: string}) => events.push('newSessionInWorkspace:' + (group?.path || '')),
        workspaceMenu: {switchRoot: (path: string) => events.push('switchRoot:' + path)},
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
    const badge = find(a + '.ai-session-status');
    verify(Number(getComputedStyle(badge).opacity) === 1 &&
        badge.getBoundingClientRect().bottom <= find(a + '.ai-session-more').getBoundingClientRect().top,
        '聚焦时保留状态，操作不覆盖徽标');
    find(a + '.ai-session-stop').click();
    streams.clear(); list.renderSessionList();
    verify(events.join(',') === 'switch:a,stop:a' && document.activeElement === find(a + '.ai-session-open'), '停止只针对本行，停止按钮消失时焦点回到会话');
    verify(flashes.at(-1)?.startsWith('已请求停止生成') === true, '请求发出不误报为已停止');
    liveJob = true;
    list.renderSessionList();
    verify(find(a + '.ai-session-status.job') && !find(a + '.ai-session-stop'), '后台命令不提供停止生成');
    liveJob = false;
    const messages = sessions[0].messages as any[];
    for (const [field, kind] of [['ask', 'question'], ['approval', 'approval'], ['envAsk', 'environment']]) {
        messages.splice(0, messages.length, {[field]: {state: 'pending'}});
        list.renderSessionList();
        verify(find(a + '.ai-session-status.' + kind) && !find(a + '.ai-session-stop'), '无流待处理项：' + kind);
    }
    messages.length = 0;
    streams.set('a', {});
    list.renderSessionList();
    streams.clear();
    find(a + '.ai-session-stop').click();
    verify(events.join(',') === 'switch:a,stop:a' && flashes.at(-1)?.includes('状态已变化'), '过期按钮不误停或误报');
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
    // 工作区组头双击：阻止冒泡 → 切到该工作区并进入新会话页（不是打开该工作区最近会话）。
    ws = 'fixture:/project';
    list.renderSessionList();
    events.length = 0;
    find('.ai-session-group-head .ai-session-header-toggle')
        .dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));
    verify(!find('.ai-session-group-head.expanded'), '工作区组头第一击仍是折叠 / 展开');
    let dblBubbled = 0;
    const onOuterDblClick = () => { dblBubbled += 1; };
    document.body.addEventListener('dblclick', onOuterDblClick);
    find('.ai-session-group-head .ai-session-header-toggle')
        .dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 2}));
    find('.ai-session-group-head').dispatchEvent(new MouseEvent('dblclick', {bubbles: true, cancelable: true}));
    document.body.removeEventListener('dblclick', onOuterDblClick);
    verify(!dblBubbled, '双击工作区组头阻止冒泡');
    verify(events.join(',') === 'switchRoot:fixture:/project,newSessionInWorkspace:fixture:/project',
        '双击工作区组头先切到该工作区，再进入新会话页（不打开最近会话，dblclick 不重复执行）');
    verify(!!find('.ai-session-group-head.expanded'), '双击后工作区分组保持展开');
    host.remove();
    ctxMenu.rootEl().remove();
    n += await verifyWorkspaceGroupReorder();
    return n;
}

/**
 * 工作区分组头的拖动排序（按住整头上下拖，无手柄）。用真实的指针事件序列走内核的
 * pointerdown → 阈值 → 捕获 → move → up 链：列表挂在本夹具自建的容器上，与上面的用例互不影响。
 * 返回校验数（交给调用方累加）。顺序表与排序方式落在 localStorage，跑完清掉。
 */
async function verifyWorkspaceGroupReorder(): Promise<number> {
    let n = 0;
    const verify = (value: unknown, label: string) => { if (!value) throw new Error(label); n += 1; };
    localStorage.removeItem(SESSION_WORKSPACE_ORDER_KEY);
    localStorage.removeItem(SESSION_WORKSPACE_SORT_KEY);
    localStorage.removeItem('cadt.sessionSectionFold.v1:workspace');
    const host = document.createElement('main');
    document.body.appendChild(host);
    host.innerHTML = '<section id="reorder-list"></section>';
    const listEl = host.querySelector<HTMLElement>('#reorder-list')!;
    // 三个工作区各一条会话 + 一条未关联。单工作区窗口的缺省排序是 recent；这里名称序与活动序
    // 恰好相同（alpha 最新），所以初始顺序两种模式下都是 alpha → beta → gamma，未关联置底。
    const wsOf = new Map<string, string>([['s-a', 'fixture:/alpha'], ['s-b', 'fixture:/beta'], ['s-c', 'fixture:/gamma'], ['s-none', '']]);
    const sessions = ['s-a', 's-b', 's-c', 's-none'].map((id, i) => ({id, title: '会话 ' + id, group: '', messages: [], updatedAt: 40 - i * 10}));
    // 工作区配置：delta 有配置但没有会话 → 渲染成空分组（结构键里没有它，见 emptyWorkspaceKeys）
    const profile = (name: string, path: string) => ({id: 'p-' + name, revision: 1, name, icon: '', color: '', major: 'main',
        roots: [{id: 'main', path}], retiredAliases: []});
    let profiles: any[] = [];
    const sectionBtn = () => host.querySelector<HTMLButtonElement>('[data-ai-session-section="workspace"] .ai-session-section-toggle')!;
    const heads = () => Array.from(host.querySelectorAll<HTMLElement>('.ai-session-group-head'));
    const names = () => heads().map(h => h.querySelector('.ai-session-group-name')?.textContent || '');
    const headOf = (name: string) => heads().find(h => h.querySelector('.ai-session-group-name')?.textContent === name)!;
    const center = (el: Element) => { const r = el.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; };
    const fire = (target: EventTarget, type: string, x: number, y: number) => target.dispatchEvent(new PointerEvent(type, {
        pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true,
    }));
    // 夹具整页只有 1500ms 虚拟时间预算（ui-browser.ts 的 --virtual-time-budget），这里的时间戳要省着用：
    // 内核在 pointermove 里同步更新落点，事件之间只需让出一轮事件循环，不必等真实帧间隔。
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const TICK = 4;
    /** 按住 src 的组头并移动越过阈值（已起拖、未松手）。返回松手要用的坐标。 */
    const pressAndDrag = async (src: string, dst: string, before: boolean) => {
        const a = center(headOf(src)), b = center(headOf(dst));
        const endY = before ? b.y - 6 : b.y + 6;
        fire(headOf(src), 'pointerdown', a.x, a.y);
        await wait(TICK);
        for (let i = 1; i <= 6; i += 1) { fire(document, 'pointermove', a.x, a.y + (endY - a.y) * i / 6); await wait(0); }
        return {x: a.x, y: endY};
    };
    /** 完整的一次拖放；返回是否起拖。 */
    const drag = async (src: string, dst: string, before: boolean) => {
        const end = await pressAndDrag(src, dst, before);
        const started = document.querySelectorAll('.drag-reorder-ghost').length === 1;
        fire(document, 'pointerup', end.x, end.y);
        await wait(TICK);
        return started;
    };
    const leftovers = () => document.querySelectorAll('.drag-reorder-ghost, .drag-reorder-slot, .drag-reorder-before, .drag-reorder-after, .drag-reorder-src').length;
    const list = createAISessionList({
        sessionListEl: listEl, aiWorkspaceKey: (s: string) => String(s), aiWorkspaceName: (path: unknown) => String(path || '').split('/').pop() || '',
        windowWorkspacePath: () => '', sessionWorkspacePath: (s: {id: string}) => wsOf.get(s.id) ?? '', focusedWorkspaceKey: () => '',
        ui: {updateHeadHud() {}}, backend: {}, el: {}, sessionUseDisk: () => false, reading: (id:string) => id===sessions[0]?.id,
        getSessions: () => sessions, currentSession: () => sessions[0], sessionById: (id: string) => sessions.find(s => s.id === id),
        ensureOpen() {}, persistSessions() {}, switchSession() {}, streams: new Map<string, unknown>(),
        sessionHasLiveBgJob: () => false, showContextMenu: () => {}, flash() {},
        stop: {action: () => '', request: () => ''},
        newSessionInWorkspace() {}, workspaceMenu: {workspaceProfiles: () => profiles, createWorkspace() {}},
    } as unknown as AISessionListDeps);
    try {
        list.renderSessionList();
        if (sectionBtn().getAttribute('aria-expanded') !== 'true') { sectionBtn().click(); await wait(TICK); }

        // ── 初始：名称序（夹具数据下与活动序相同），三个工作区组头可拖（光标 grab、带 id），未关联组不可拖 ──
        verify(JSON.stringify(names()) === JSON.stringify(['alpha', 'beta', 'gamma', '未关联工作区']), '初始顺序，未关联置底：' + names().join(' > '));
        verify(heads().slice(0, 3).every(h => h.dataset.dragId && getComputedStyle(h).cursor === 'grab'), '可拖组头带拖拽 id 且光标为 grab');
        verify(!headOf('未关联工作区').dataset.dragId && getComputedStyle(headOf('未关联工作区')).cursor === 'pointer',
            '未关联工作区不带拖拽 id，光标保持 pointer');
        verify(!listEl.hasAttribute('data-ws-reorder-off'), '非过滤、非读盘态：容器不带禁排标记');

        // ── ① 把 gamma 拖到 alpha 之前：列表重排、自动切到自定义顺序、顺序表落盘 ──
        verify(await drag('gamma', 'alpha', true), '按住组头移动越过阈值后起拖（出现克隆预览）');
        verify(JSON.stringify(names()) === JSON.stringify(['gamma', 'alpha', 'beta', '未关联工作区']), '松手后按新顺序重排：' + names().join(' > '));
        verify(localStorage.getItem(SESSION_WORKSPACE_SORT_KEY) === 'custom', '拖动即切到「自定义顺序」');
        verify(JSON.stringify(JSON.parse(localStorage.getItem(SESSION_WORKSPACE_ORDER_KEY) || 'null')) === JSON.stringify(['fixture:/gamma', 'fixture:/alpha', 'fixture:/beta']),
            '顺序表按落点落盘，且不含未关联工作区');
        verify(leftovers() === 0, '松手后没有残留的预览 / 占位 / 指示线');

        // ── ② 拖动中触发列表刷新：被推迟，拖动源与 DOM 不动；松手后回放 ──
        const gamma = headOf('gamma'), alpha = headOf('alpha');
        const pos = await pressAndDrag('gamma', 'alpha', false);
        verify(document.querySelectorAll('.drag-reorder-ghost').length === 1, '第二次拖动已起拖');
        // 新会话归入 alpha 工作区（该组默认展开）：它出现与否才直接反映「被推迟的那次刷新已生效」
        wsOf.set('s-new', 'fixture:/alpha');
        sessions.push({id: 's-new', title: '拖动中新增', group: '', messages: [], updatedAt: 99});
        list.renderSessionList();      // 拖动中新增会话触发刷新
        await wait(TICK);
        verify(headOf('gamma') === gamma && headOf('alpha') === alpha, '拖动中触发的刷新被推迟：组头节点未被重建');
        verify(!host.textContent?.includes('拖动中新增') && document.querySelectorAll('.drag-reorder-ghost').length === 1,
            '拖动中新增的会话还没画出来，克隆预览仍在');
        fire(document, 'pointerup', pos.x, pos.y);
        await wait(TICK);
        verify(headOf('gamma') !== gamma, '松手后回放被推迟的刷新：列表已重建');
        verify(!!host.textContent?.includes('拖动中新增'), '回放后被推迟的那次刷新生效：新会话出现');
        // gamma 落在 alpha 之后 = 与下一格换位（回放按新的顺序表重排，不是按拖动前的旧顺序）
        verify(JSON.stringify(names()) === JSON.stringify(['alpha', 'gamma', 'beta', '未关联工作区']), '回放按落点后的新顺序重排：' + names().join(' > '));

        // ── ③ Esc 取消拖动：不提交落点，被推迟的刷新仍要回放（deferred 不卡死）──
        const orderBeforeCancel = JSON.stringify(names());
        const held = headOf('beta');
        const pos2 = await pressAndDrag('beta', 'alpha', true);
        verify(document.querySelectorAll('.drag-reorder-ghost').length === 1, '取消用例的拖动已起拖');
        sessions.push({id: 's-during-cancel', title: '取消期间新增', group: '', messages: [], updatedAt: 98});
        wsOf.set('s-during-cancel', 'fixture:/alpha');
        list.renderSessionList();
        await wait(TICK);
        verify(headOf('beta') === held, '取消用例：拖动中的刷新同样被推迟');
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
        await wait(TICK);
        verify(document.querySelectorAll('.drag-reorder-ghost').length === 0 && leftovers() === 0, 'Esc 后拖动视觉全部清除');
        verify(JSON.stringify(names()) === orderBeforeCancel, 'Esc 取消不提交落点，顺序不变');
        verify(headOf('beta') !== held && !!host.textContent?.includes('取消期间新增'),
            'Esc 取消后被推迟的刷新照样回放——推迟标志不会卡死');
        // 取消之后再刷新一次必须正常生效（若 deferred 卡在 true，这里会被静默吞掉）
        sessions.push({id: 's-after-cancel', title: '取消之后新增', group: '', messages: [], updatedAt: 97});
        wsOf.set('s-after-cancel', 'fixture:/alpha');
        list.renderSessionList();
        await wait(TICK);
        verify(!!host.textContent?.includes('取消之后新增'), '取消之后的列表刷新恢复正常');

        // ── ④ 单击组头（位移小于阈值）不起拖，仍是折叠 / 展开 ──
        const beta = headOf('beta');
        const expandedBefore = beta.querySelector('.ai-session-header-toggle')!.getAttribute('aria-expanded');
        const c = center(beta);
        const orderBeforeClick = JSON.stringify(names());
        fire(beta, 'pointerdown', c.x, c.y);
        await wait(TICK);
        fire(document, 'pointermove', c.x, c.y + 3);       // 3px < 6px 阈值
        await wait(0);
        fire(document, 'pointerup', c.x, c.y + 3);
        await wait(TICK);
        verify(document.querySelectorAll('.drag-reorder-ghost').length === 0, '位移小于阈值不起拖');
        headOf('beta').dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));
        await wait(TICK);
        verify(headOf('beta').querySelector('.ai-session-header-toggle')!.getAttribute('aria-expanded') !== expandedBefore,
            '单击组头仍是折叠 / 展开');
        verify(JSON.stringify(names()) === orderBeforeClick, '单击不改变顺序');

        // ── ⑤ 未关联工作区拖不动 ──
        verify(!await drag('未关联工作区', 'alpha', true), '未关联工作区按住拖动不起拖');
        verify(JSON.stringify(names()) === orderBeforeClick, '顺序不变');

        // ── ⑤b 组头右侧的「新建会话 / 工作区操作」按钮上按下拖动：不变成拖整组 ──
        const addButton = headOf('beta').querySelector<HTMLElement>('.ai-session-group-actions button')!;
        verify(!!addButton, '组头里有操作按钮');
        const ap = center(addButton), target = center(headOf('alpha'));
        fire(addButton, 'pointerdown', ap.x, ap.y);
        await wait(TICK);
        for (let i = 1; i <= 6; i += 1) { fire(document, 'pointermove', ap.x, ap.y + (target.y - 8 - ap.y) * i / 6); await wait(0); }
        verify(document.querySelectorAll('.drag-reorder-ghost').length === 0, '在操作按钮上按下并移动不起拖');
        fire(document, 'pointerup', ap.x, target.y - 8);
        await wait(TICK);
        verify(JSON.stringify(names()) === orderBeforeClick, '在操作按钮上拖动不改变顺序');

        // ── ⑥ 空分组参与的拖动：落点必须立刻生效（结构键里没有空分组，靠后缀补上）──
        //    场景 A：delta 有配置但没有会话 → 空分组，排在名称序的 alpha 之后。
        //    只把 delta 拖动的话，有会话的分组相对顺序不变 → 不补后缀时结构键不变 → 命中快路径不重建。
        //    （清的是列表内容；容器节点要留着——列表模块构造时已把它作为依赖持有）
        listEl.replaceChildren();
        profiles = [profile('alpha', 'fixture:/alpha'), profile('delta', 'fixture:/delta'), profile('beta', 'fixture:/beta'), profile('gamma', 'fixture:/gamma')];
        list.renderSessionList();
        await wait(TICK);
        if (sectionBtn().getAttribute('aria-expanded') !== 'true') { sectionBtn().click(); await wait(TICK); }
        // 排序方式与顺序表仍是前面用例留下的（闭包里的 custom + [gamma, alpha, beta]）：delta 不在表里 → 排在表内之后。
        // 这里不假设初始排序方式，只以拖动前的实际顺序为基准。
        const beforeEmpty = names();
        verify(beforeEmpty.length === 5 && beforeEmpty[beforeEmpty.length - 1] === '未关联工作区' && beforeEmpty.includes('delta'),
            '空分组已渲染：' + beforeEmpty.join(' > '));
        verify(!!headOf('delta').dataset.dragId, '空分组同样可拖（带拖拽 id）');
        //    场景 A：只把空分组 delta 拖到首位——有会话的分组（gamma/alpha/beta）相对顺序不变，
        //    不补结构键后缀时键不变 → 命中快路径 → DOM 不重建、落点不生效。
        const firstHeadBefore = heads()[0];
        verify(await drag('delta', 'gamma', true), '拖动空分组已起拖');
        verify(heads()[0] !== firstHeadBefore, '拖动空分组后列表立刻重建（不能命中快路径）');
        // 顺序表从 [alpha, gamma, beta] 变成 [alpha, delta, gamma, beta]：delta 插到 gamma 之前，界面与表一致
        verify(JSON.stringify(names()) === JSON.stringify(['alpha', 'delta', 'gamma', 'beta', '未关联工作区']),
            '空分组的落点松手后立刻在界面上生效：' + names().join(' > '));
        verify(JSON.stringify(JSON.parse(localStorage.getItem(SESSION_WORKSPACE_ORDER_KEY) || 'null')) === JSON.stringify(
            ['fixture:/alpha', 'fixture:/delta', 'fixture:/gamma', 'fixture:/beta']), '空分组的 key 进了顺序表');
        verify(localStorage.getItem(SESSION_WORKSPACE_SORT_KEY) === 'custom', '空分组的拖动同样切到「自定义顺序」');
        //    场景 A2：把有会话的分组拖到空分组之后——同样只改变空分组的相对位置。
        verify(await drag('gamma', 'delta', true), '把 gamma 拖到 delta 之前已起拖');
        verify(JSON.stringify(names()) === JSON.stringify(['alpha', 'gamma', 'delta', 'beta', '未关联工作区']),
            '有会话的分组拖过空分组后立刻重排：' + names().join(' > '));
        //    空分组获得会话后不再有空分组；其位置改由结构键的分组头序列承担。
        wsOf.set('s-d', 'fixture:/delta');
        sessions.push({id: 's-d', title: 'delta 的会话', group: '', messages: [], updatedAt: 96});
        list.renderSessionList();
        await wait(TICK);
        verify(JSON.stringify(names()) === JSON.stringify(['alpha', 'gamma', 'delta', 'beta', '未关联工作区']), '空分组获得会话后顺序保持');
        //    delta 组默认折叠（只展开首组），所以不检查它的条目；能证明「会话真的归到了 delta」的是
        //    空分组集合：delta 此刻应从后缀里消失。
        profiles = [profile('alpha', 'fixture:/alpha'), profile('beta', 'fixture:/beta'), profile('gamma', 'fixture:/gamma'),
            profile('delta', 'fixture:/delta'), profile('zeta', 'fixture:/zeta')];
        const beforeZeta = heads()[0];
        list.renderSessionList();
        await wait(TICK);
        verify(heads()[0] !== beforeZeta, '空分组集合变化后列表重建（不能命中快路径）');
        verify(JSON.stringify(names()) === JSON.stringify(['alpha', 'gamma', 'delta', 'beta', 'zeta', '未关联工作区']),
            '表外的空分组排在表内工作区之后、未关联之前：' + names().join(' > '));
        return n;
    } finally {
        host.remove();
        localStorage.removeItem(SESSION_WORKSPACE_ORDER_KEY);
        localStorage.removeItem(SESSION_WORKSPACE_SORT_KEY);
        localStorage.removeItem('cadt.sessionSectionFold.v1:workspace');
    }
}
