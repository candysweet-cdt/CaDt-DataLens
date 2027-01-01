// 真实终端登记表、后台命令消息及窗口浏览器登记接到只读 provider；不启动进程或 WebView。
// 用相同短编号重建，并把旧定位点送回注册表，避免只测候选而漏掉历史误接管。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIBgJobs} from '../../../src/ai/agent/ai-bg-jobs.ts';
import {createAIHeadHud} from '../../../src/ai/agent/ai-head-hud.ts';
import {normalizeMessage} from '../../../src/ai/chat/ai-message-normalize.ts';
import {runtimeObjects, type RuntimeObjectDeps} from '../../../src/ai/chat/composer-runtime-objects.ts';
import {serializeSessionMessage} from '../../../src/ai/session/ai-session-store.ts';
import {installComposerObjects, objectLocator, ObjectRegistry, objectSourceDrag, type ObjectTarget} from '../../../src/core/ai-settings/composer-objects.ts';
import {createTerminalSessions} from '../../../src/terminal/terminal-sessions.ts';
import {buildAIPanelDeps} from '../../../src/shell/ai-panel-deps.ts';
import {createSessionBrowserController} from '../../../src/shell/sessions/session-browser-controller.ts';

const ctx = {root: 'D:/work', sessionId: 'session-1', windowId: 'main'};
const nope = () => assert.fail('引用不得执行、接管、导航、停止、读取输出或弹出窗口');
function session() {
    return {id: ctx.sessionId, workspace: ctx.root, messages: [] as any[], browserTabId: 'browser-1', browserTabAdopted: false};
}
function jobTable() {
    return createAIBgJobs({backend: {AICommandStop: nope, AICommandStatus: nope},
        refreshToolWrap() {}, notifyBackgroundActivity() {}, onExit: nope});
}
function startJob(jobs: ReturnType<typeof jobTable>, owner: ReturnType<typeof session>, id = 'bg-1', rootSessionId = owner.id) {
    const message = {role: 'tool', name: 'background_command', ts: 1770000000000, toolCallId: 'call-1',
        content: 'private-content', arguments: 'private-args', bgLog: 'private-log', bg: {jobId: id, state: 'running', code: null}};
    owner.messages.push(message);
    jobs.register(id, {session: owner, rootSessionId, message, command: 'private-command', cwd: 'private-cwd', startedAt: message.ts});
    return message;
}
function harness(owner = session(), extra: Partial<RuntimeObjectDeps> = {}) {
    const deps: RuntimeObjectDeps = {windowId: () => ctx.windowId, sessionById: id => id === owner.id ? owner : null,
        terminals: () => [], jobs: () => [], ownsBrowser: () => false, browserState: nope, ...extra};
    const providers = runtimeObjects(deps);
    const provider = (kind: string) => providers.find(p => p.kind === kind)!;
    const inserted: ObjectTarget[] = [];
    const menu: {label: string; icon: string; action: () => void}[] = [];
    const registry = new ObjectRegistry({context: () => ctx, enabled: () => true, sessions: () => [],
        insert: t => {inserted.push(t); return true;}, flash: nope, menu: (items, _x, _y, options) => {
            assert.deepEqual(options, {variant: 'compact'});
            menu.splice(0, menu.length, ...items);
        }}, providers);
    return {deps, owner, providers, provider, registry, inserted, menu};
}
const raw = (t: ObjectTarget) => objectLocator(t, ctx.windowId)!;
const state = () => ({id: 'browser-1', pageEpoch: 'instanceA.2', title: 'private-title', place: 'stowed', loading: false,
    url: 'https://private-user:private-password@example.org:8443/private-path?key=private-query#private-fragment'});

test('同根、同窗口、真实会话且代际非空才可解引用；不能靠改标签或去掉会话归属伪造', async () => {
    const owner = session(), jobs = jobTable();
    startJob(jobs, owner);
    const h = harness(owner, {jobs: jobs.entries, ownsBrowser: () => true, browserState: async () => state(),
        terminals: () => [{exited: false, target: {kind: 'term', id: 'term-1', root: 'd:\\WORK\\', version: 'this-run', sessionId: owner.id}}]});
    assert.deepEqual(h.providers.map(p => p.kind).sort(), ['browser', 'job', 'term']);
    for (const p of h.providers) {
        const [t] = await p.search(ctx, '');
        assert.ok(t?.version);
        const result = await h.registry.resolve(ctx, raw(t));
        assert.ok(result.text && result.revision);
        assert.equal(result.open, undefined);
        assert.doesNotMatch(JSON.stringify(result), /private-/);
        assert.deepEqual(await p.resolve(ctx, {...t, label: 'private-fake'}), result);
        for (const invalid of [{root: 'D:/work2'}, {root: ''}, {sessionId: 'another'}, {windowId: 'other'}, {windowId: ''}]) {
            const other = {...ctx, ...invalid};
            assert.deepEqual(await p.search(other, ''), []);
            assert.deepEqual(await p.resolve(other, t), {state: 'denied'});
        }
        for (const invalid of [{root: undefined}, {root: ctx.root + '/../work'}, {sessionId: undefined}, {sessionId: 'other'},
            {version: ''}, {version: undefined}, {version: 'bad\nversion'}, {id: 'a'.repeat(513)}]) {
            assert.deepEqual(await p.resolve(ctx, {...t, ...invalid}), {state: 'denied'});
        }
        assert.deepEqual(await p.resolve(ctx, {...t, version: 'other-generation'}), {state: 'expired'});
    }
    for (const patch of [{noWorkspace: true}, {archivedAt: 1}, {sideOf: 'other', sideChatMode: 'ask'}, {workspace: 'D:/foreign'}]) {
        h.deps.sessionById = () => ({...owner, ...patch});
        for (const p of h.providers) assert.deepEqual(await p.search(ctx, ''), []);
    }
});

test('后台作业：真实登记、退出、重启回读和同号重建；始终不消费游标或泄漏日志/参数', async () => {
    const owner = session();
    let jobs = jobTable();
    const msg = startJob(jobs, owner);
    jobs.setCursor('bg-1', 462);
    const {provider, registry} = harness(owner, {jobs: () => jobs.entries()});
    const p = provider('job');
    const [old] = await p.search(ctx, 'BG-1');
    assert.equal((await p.search(ctx, '')).length, 1, '同一条工具消息不重复列成历史');
    assert.equal((await p.search(ctx, 'private')).length, 0);
    const running = await registry.resolve(ctx, raw(old));
    assert.equal(running.state, 'running');
    jobs.finish('bg-1', 7);
    const done = await registry.resolve(ctx, raw(old));
    assert.equal(done.state, 'done');
    assert.match(done.text!, /退出码 7/);
    assert.notEqual(done.revision, running.revision);
    assert.equal(jobs.cursorOf('bg-1'), 462);
    const saved = JSON.parse(JSON.stringify(serializeSessionMessage(msg)));
    owner.messages = [normalizeMessage(saved)];
    assert.equal(owner.messages[0].bg.instance, old.version);
    jobs = jobTable();
    startJob(jobs, owner);
    const candidates = await p.search(ctx, '');
    assert.equal(candidates.length, 2);
    assert.notEqual(candidates[0].version, old.version);
    assert.equal((await p.resolve(ctx, candidates[0])).state, 'running');
    const restored = await registry.resolve(ctx, raw(old));
    assert.equal(restored.state, 'history');
    assert.match(restored.text!, /历史记录.*退出码 7/);
    assert.doesNotMatch(JSON.stringify([running, done, restored, candidates]), /private-/);
    owner.messages.shift();
    assert.deepEqual(await p.resolve(ctx, old), {state: 'expired'});
    for (const instance of ['', undefined, 'random', old.version + '\n']) {
        const malformed = normalizeMessage({...saved, bg: {...saved.bg, instance}});
        assert.equal(malformed?.bg?.instance, undefined);
    }
});

test('任务树归属：允许真实子代理，拒绝外会话、继承消息、换根及错误作业号', async () => {
    const owner = session(), jobs = jobTable();
    const sub = {...session(), id: 'sub-1', rootSessionId: owner.id, parentSessionId: owner.id};
    startJob(jobs, sub, 'bg-sub', owner.id);
    startJob(jobs, {...session(), id: 'session-2'}, 'bg-foreign');
    startJob(jobs, {...session(), id: 'side-1'}, 'bg-fake', owner.id);
    startJob(jobs, {...sub, workspace: 'D:/work2'}, 'bg-wrong-root', owner.id);
    const p = harness(owner, {jobs: jobs.entries}).provider('job');
    assert.deepEqual((await p.search(ctx, '')).map(t => t.id), ['bg-sub']);
    const msg = startJob(jobs, owner);
    for (const changed of [{id: 'other'}, {workspace: 'D:/work2'}]) {
        const copy = {...owner, ...changed};
        const q = harness(copy).provider('job');
        assert.deepEqual(await q.search({...ctx, root: copy.workspace, sessionId: copy.id}, ''), []);
    }
    owner.messages = [{...msg, bg: {...msg.bg, jobId: 'bg-2'}}, {...msg, role: 'user'}, {...msg, name: 'other'}];
    assert.deepEqual(await harness(owner).provider('job').search(ctx, ''), []);
});

test('补全只检查最近 256 条会话消息和任务，精确代际可解析更早的历史', async () => {
    const owner = session(), jobs = jobTable();
    startJob(jobs, owner, 'bg-old');
    const live = harness(owner, {jobs: jobs.entries}).provider('job');
    const [old] = await live.search(ctx, 'old');
    for (let i = 0; i < 256; i++) startJob(jobs, owner, 'bg-fresh-' + i);
    const history = harness(owner).provider('job');
    let firstRead = 0;
    const first = owner.messages[0];
    Object.defineProperty(owner.messages, 0, {get() {firstRead++; return first;}});
    for (const p of [live, history]) {
        assert.deepEqual(await p.search(ctx, 'old'), []);
        assert.equal((await p.search(ctx, '')).length, 12);
        assert.equal((await p.search(ctx, 'bg-fresh-0')).length, 1);
    }
    assert.equal(firstRead, 0);
    assert.equal((await live.resolve(ctx, old)).state, 'running');
    assert.equal((await history.resolve(ctx, old)).state, 'history');
    assert.equal(firstRead, 1);
});

test('浏览器只取本会话现存标签的 BrowserState.pageEpoch 和 origin，导航/重建/无代际/关闭全部失效', async () => {
    const owner = session(), st = state(), calls: string[] = [];
    let local = true;
    const {provider, registry, deps} = harness(owner, {ownsBrowser: (id, sid) => local && id === st.id && sid === owner.id,
        browserState: async id => {calls.push(id); return st;}});
    const p = provider('browser');
    const [target] = await p.search(ctx, 'EXAMPLE.ORG');
    assert.equal(target.version, st.pageEpoch);
    const result = await registry.resolve(ctx, raw(target));
    assert.equal(result.state, 'ok');
    assert.match(result.text!, /https:\/\/example\.org:8443.*后台/);
    assert.doesNotMatch(JSON.stringify([target, result]), /private-/);
    assert.deepEqual(await p.search(ctx, 'private'), []);
    st.loading = true;
    const next = await p.resolve(ctx, target);
    assert.equal(next.state, 'running');
    assert.notEqual(next.revision, result.revision);
    for (const pageEpoch of ['instanceA.3', 'instanceB.2', '', undefined]) {
        deps.browserState = async () => ({...st, pageEpoch});
        assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
        if (!pageEpoch) assert.deepEqual(await p.search(ctx, ''), []);
    }
    deps.browserState = async () => ({...st, id: 'other'});
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    deps.browserState = async () => {throw Error('closed');};
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    deps.browserState = async id => {calls.push(id); return st;};
    const before = calls.length;
    owner.browserTabAdopted = true;
    assert.deepEqual(await p.search(ctx, ''), []);
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    owner.browserTabAdopted = false;
    local = false;
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    assert.equal(calls.length, before);
});

test('浏览器异步探活期间换根、换窗、改绑、被接管或丢失窗口登记，返回值不得穿透', async () => {
    for (const change of ['root', 'window', 'id', 'adopt', 'local', 'session']) {
        const owner = session();
        const {provider, deps} = harness(owner, {ownsBrowser: () => true, browserState: async () => state()});
        const p = provider('browser');
        const [target] = await p.search(ctx, '');
        let release: () => void;
        deps.browserState = () => new Promise(resolve => { release = () => resolve(state()); });
        const pending = p.resolve(ctx, target);
        if (change === 'root') owner.workspace = 'D:/different';
        if (change === 'window') deps.windowId = () => 'window-2';
        if (change === 'id') owner.browserTabId = 'browser-2';
        if (change === 'adopt') owner.browserTabAdopted = true;
        if (change === 'local') deps.ownsBrowser = () => false;
        if (change === 'session') deps.sessionById = () => ({...owner});
        release!();
        assert.deepEqual(await pending, {state: 'expired'}, change);
    }
});

class FakeEl {
    dataset: Record<string, string> = {};
    style = {};
    classList = {toggle() {}, add() {}, remove() {}};
    children: FakeEl[] = [];
    listeners = new Map<string, Function[]>();
    draggable = false;
    appendChild(e: FakeEl) {this.children.push(e); return e;}
    append(...es: FakeEl[]) {this.children.push(...es);}
    addEventListener(type: string, fn: Function) {this.listeners.set(type, [...this.listeners.get(type) || [], fn]);}
    emit(type: string, event: any) {for (const f of this.listeners.get(type) || []) f(event);}
    querySelector() {return null;}
    remove() {}
    setAttribute() {}
}
function fakeDom(t: any) {
    class Terminal {
        cols = 80; rows = 24;
        loadAddon() {} open() {} onData() {} attachCustomKeyEventHandler() {} focus() {} dispose() {} write() {}
    }
    const values = {document: {getElementById: () => new FakeEl(), createElement: () => new FakeEl()},
        window: {addEventListener() {}, Terminal, FitAddon: {FitAddon: class {fit() {}}}}};
    for (const [k, value] of Object.entries(values)) {
        const saved = Object.getOwnPropertyDescriptor(globalThis, k);
        Object.defineProperty(globalThis, k, {value, configurable: true});
        t.after(() => saved ? Object.defineProperty(globalThis, k, saved) : Reflect.deleteProperty(globalThis, k));
    }
}
function drag(el: FakeEl) {
    assert.equal(el.draggable, true);
    const payload = new Map<string, string>();
    const dataTransfer = {setData: (k: string, v: string) => payload.set(k, v), getData: (k: string) => payload.get(k),
        get types() {return [...payload.keys()];}};
    el.emit('dragstart', {isTrusted: true, dataTransfer});
    assert.deepEqual(dataTransfer.types, ['application/x-cadt-reference']);
    assert.doesNotMatch([...payload.values()].join(''), /private-|cadt-ref|D:\//);
    const event: any = {type: 'drop', isTrusted: true, dataTransfer, preventDefault() {}, stopImmediatePropagation() {}};
    const target = objectSourceDrag(event, ctx.sessionId);
    assert.ok(target);
    assert.equal(objectSourceDrag(event, ctx.sessionId), undefined);
    return target;
}

test('真实终端页签：创建期间换根不漂移，既有菜单和拖放同代；弹出、接回、同号复用不串联', async t => {
    fakeDom(t);
    const ui = {sessions: new Map(), order: [], activeId: ''};
    let root = ctx.root, menu: any[] = [];
    const go = async () => {};
    const terminal = createTerminalSessions({terminalUI: ui, get workspaceFolder() {return root;}, termCwd: () => root,
        rt: {}, els: {}, settings: {}, TERM_SHELL_LABELS: {pwsh: 'PowerShell 7'}, termTheme: () => ({}),
        ctxMenu: {open: items => {menu = items;}}, copyText: nope, flash: nope, toggleTerminalPanel() {},
        backend: {TermCreate: async () => ({id: 'term-1', shell: 'pwsh'}), RegisterEventOwner: go, TermResize: go,
            TermShells: async () => [], PopOutTerminal: go, TermRead: async () => ({text: '', shell: 'pwsh', bytes: 0}),
            TermWrite: nope, TermClose: nope, GetClipboardText: nope}});
    const host = terminal.terminalHostApi();
    const h = harness(session(), {terminals: host.composerTerminals});
    t.after(installComposerObjects(h.registry));
    const pending = terminal.createTermSession('', {sessionId: ctx.sessionId});
    root = 'D:/other';
    await pending;
    const s = ui.sessions.get('term-1');
    s.customName = 'private-name';
    const p = h.provider('term');
    const [target] = await p.search(ctx, 'powershell');
    assert.equal(target.sessionId, ctx.sessionId);
    assert.equal(target.root, ctx.root);
    assert.deepEqual(drag(s.tab), target);
    await terminal.showTermTabMenu(s.id, 1, 2);
    const close = menu.find(r => r.label === '关闭');
    assert.equal(close.defaultSub, 'current');
    assert.deepEqual(close.submenu.filter(r => r.subId).map(r => r.subId), ['current']);
    assert.deepEqual(close.submenu.filter(r => r.danger).map(r => r.label), ['关闭其他标签页', '关闭所有标签页']);
    assert.equal(menu.find(r => r.label === '引用到 AI 输入框').icon, 'quote');
    menu.find(r => r.label === '引用到 AI 输入框').action();
    assert.deepEqual(h.inserted, [target]);
    assert.doesNotMatch(JSON.stringify(target), /private-/);
    assert.equal((await p.resolve(ctx, target)).state, 'running');
    const out = terminal.popOutTermSession(s.id);
    assert.equal(host.composerTerminals().length, 0);
    await out;
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    await terminal.attachResumedTermSession('term-1', 'pwsh');
    const [returned] = await p.search(ctx, '');
    assert.notEqual(returned.version, target.version);
    assert.equal(returned.root, ctx.root);
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    terminal.noteTermExit('term-1', 42, 0, false);
    const done = await p.resolve(ctx, returned);
    assert.equal(done.state, 'done');
    assert.match(done.text!, /退出码 42/);
    terminal.removeTermSession('term-1');
    root = ctx.root;
    await terminal.createTermSession();
    assert.equal((await p.search(ctx, ''))[0].sessionId, undefined);
    assert.deepEqual(await p.resolve(ctx, returned), {state: 'expired'});
    terminal.removeTermSession('term-1');
});

test('窗口浏览器宿主只承认本窗 AI 文档或匹配 sessionId 的后台登记，不接管个人标签', async t => {
    fakeDom(t);
    const docs: any[] = [];
    const controller = createSessionBrowserController({backend: {BrowserOpen: async () => ({})},
        isFloat: () => false, hasFile: () => false, isEditorCollapsed: () => false, findDoc: () => undefined,
        activateDoc: nope, reveal: nope, materialize: nope, closeDoc: nope, flash: nope});
    const host = buildAIPanelDeps({els: {aiPanel: new FakeEl()}, pluginHostWiring: {}, mockScenario: new URLSearchParams(),
        hasWails: true, docSvc: {docs}, ownsBackgroundBrowser: controller.ownsBackgroundBrowser} as any)!;
    const tab = controller.openBackgroundBrowserTab('about:blank', 'sess-' + ctx.sessionId);
    await tab.browserOpenPromise;
    assert.ok(host.ownsComposerBrowser(tab.id, ctx.sessionId));
    assert.equal(host.ownsComposerBrowser(tab.id, 'other'), false);
    controller.forgetBackgroundBrowser(tab.id);
    assert.equal(host.ownsComposerBrowser(tab.id, ctx.sessionId), false);
    const doc: any = {browser: true, id: tab.id, aiSessionId: ctx.sessionId};
    docs.push(doc);
    assert.ok(host.ownsComposerBrowser(tab.id, ctx.sessionId));
    for (const patch of [{browserAITakenOver: true}, {browserPersist: true}, {aiSessionId: 'other'}, {browser: false}]) {
        docs[0] = {...doc, ...patch};
        assert.equal(host.ownsComposerBrowser(tab.id, ctx.sessionId), false);
    }
});

test('真实 HUD 后台任务与浏览器主按钮：右键和拖放不触发停止、接管或打开', async t => {
    fakeDom(t);
    const owner = session(), jobs = jobTable(), st = state();
    startJob(jobs, owner);
    const h = harness(owner, {jobs: jobs.entries, ownsBrowser: () => true, browserState: async () => st});
    t.after(installComposerObjects(h.registry));
    const pop = new FakeEl();
    const hud = createAIHeadHud({ui: {}, agentRegistry: new Map(), bgJobEntries: jobs.entries,
        currentSession: () => owner, el: {chipsPop: pop}, flash: nope, getChipsPopKind: () => '',
        getSessions: () => [owner], sessionById: h.deps.sessionById, panel: new FakeEl(), browserState: h.deps.browserState,
        openTermTab: nope, stopBgJob: nope, activateBrowserTab: nope, closeBrowserTab: nope, openBrowserUrl: nope} as any,
        {subAgents: new Map(), subAgentRecords: new Map(), unseenInboxCount: () => 0});
    hud.fetchAIBrowserStatus();
    await new Promise(resolve => setImmediate(resolve));
    hud.renderChipsPop('terms', {showTitle: false});
    for (const kind of ['browser', 'job']) {
        const btn = pop.children.map(row => row.children[0]).find(el => el?.dataset.rowKey === (kind === 'browser' ? 'ai-browser' : 'job:bg-1'))!;
        assert.ok(btn, kind);
        const [target] = await h.provider(kind).search(ctx, '');
        assert.deepEqual(drag(btn), target);
        btn.emit('contextmenu', {preventDefault() {}, stopPropagation() {}});
        assert.deepEqual(h.menu.map(row => [row.label, row.icon]), [['引用到 AI 输入框', 'quote'], ['复制对象定位点', 'copy']]);
        h.menu.find(row => row.label === '引用到 AI 输入框')!.action();
        assert.deepEqual(h.inserted.at(-1), target);
    }
});
