// P3：用真实 app_control、读权限解析、起轮块组装，仅将原生窗口与审批对象替成内存夹具。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createToolsFunctionsDomain} from '../../../src/ai/compose/tools-functions-factory.ts';
import {createAppControlToolHandlers} from '../../../src/ai/tools/bundles/app-bundle.ts';
import {createAISystemContext} from '../../../src/ai/core/ai-system-context.ts';
import {normalizePath} from '../../../src/ai/session/ai-session-scope.ts';
import {readRootCovers} from '../../../src/ai/security/ai-read-roots.ts';

const id = 'light-edit-1';
const id2 = 'light-edit-2';
const first = {windowId: id, path: 'D:\\repo\\a.md', document: 4, revision: 12, dirty: true, readOnly: false,
    encoding: 'UTF-8', eol: 'CRLF', line: 12, column: 5, firstVisibleLine: 7, lastVisibleLine: 21, focusedAt: 13,
    selection: {fromLine: 2, fromColumn: 4, toLine: 12, toColumn: 5, text: 'DRAFT_SECRET'},
    content: 'DRAFT_SECRET', draft: 'DRAFT_SECRET'};
const second = {...first, windowId: id2, path: 'D:/other/b.md', focusedAt: 12};
const here = {windowId: id};
const there = {windowId: id2};
const setup = () => {
    const a = {id: 'a', workspace: 'D:/repo', scope: 'edit', readRoots: [] as string[], planMode: false};
    const b = {...a, id: 'b', workspace: 'D:/other'};
    const live = new Map([[a.id, a], [b.id, b]]);
    const ctx = {session: a, stream: {stopped: false}, toolMessage: {}};
    const options = {
        enabled: true, appDir: 'D:/appdata', approvedRoots: [] as string[], approvals: [] as string[],
        grant: () => false, rules: null as any, calls: [] as any[][], windows: [first, second] as any[],
        native: null as null | ((...args: any[]) => any),
    };
    const backend = {
        async ManageLightEditor(action: string, target: string, path: string, line: number, col: number, doc: number) {
            options.calls.push([action, target, path, line, col, doc]);
            if (options.native) return options.native(action, target, path, doc);
            if (action === 'list_light_windows') return {status: 'listed', windows: [...options.windows], text: 'DRAFT_SECRET'};
            if (action === 'open_light_window') {
                const existing = options.windows.find(w => normalizePath(w.path) === path);
                return existing ? {status: 'reused', window: existing} :
                    {status: 'opened', window: {...first, windowId: 'light-edit-8', path, document: 1}};
            }
            const current = options.windows.find(w => w.windowId === target);
            if (!current) return {status: 'already_closed'};
            if (action === 'get_light_window') return {status: 'ready', window: current};
            if (doc !== current.document) return {status: 'conflict'};
            if (action === 'focus_light_window') return {status: 'focused', window: current};
            if (action === 'switch_light_window_file') {
                const open = options.windows.find(w => w.path === path);
                if (open) return {status: 'conflict', window: open};
                if (current.dirty) return {status: 'needs_user'};
                current.path = path;
                current.document++;
                return {status: 'switched', window: current};
            }
            if (action === 'close_light_window') {
                if (current.dirty) return {status: 'needs_user'};
                options.windows = options.windows.filter(w => w !== current);
                return {status: 'closed'};
            }
            throw new Error('unexpected host action');
        },
    };
    const domain = createToolsFunctionsDomain({
        backend, sessionById: id => live.get(id),
        currentScopeOf: s => s.scope, sessionScopeRoot: s => s.workspace,
        getAIAppDir: async () => options.appDir,
        aiResolveScopePath: (value, s) => {
            const abs = normalizePath(/^[a-z]:\//i.test(value) ? value : s.workspace + '/' + value);
            if (s.scope === 'full' || readRootCovers(s.workspace, abs)) return abs;
            throw Object.assign(new Error('external'), {absPath: abs, outOfWorkspace: true});
        },
        readAccess: {
            appControlOn: () => options.enabled, approvedReadRoots: () => options.approvedRoots,
            aiDisplayPath: (value, root) => readRootCovers(root, value)
                ? value.slice(root.length + 1) : '(outside scope)' + value.split('/').at(-1),
        },
        ensureProjectRules: async () => options.rules, logPermission: () => {},
        registerPendingApproval: async (_session, _message, request) => {
            options.approvals.push(request.path);
            return {approved: options.grant()};
        },
    } as any);
    const tools = createAppControlToolHandlers({
        appControlOn: () => options.enabled,
        host: {lightWindows: domain.lightWindows, run: () => assert.fail('light-window action escaped into the generic host bridge')},
    } as any);
    const run = async (action: string, params?: any, caller = ctx) => {
        const raw = await tools.app_control({action, params}, caller);
        assert.doesNotMatch(raw as string, /DRAFT_SECRET|D:|untouched_secret|user-account/);
        return JSON.parse(raw as string);
    };
    return {options, a, b, ctx, live, run, snapshot: domain.lightWindows.snapshot};
};

test('轻量窗：按调用会话隔离列表和查询；多窗、错误归属、撤权、拒绝均不产生被动审批', async () => {
    const {options, a, b, run, ctx} = setup();
    const result = await run('list_light_windows');
    assert.deepEqual(result.windows.map(w => w.path), ['a.md']);
    assert.deepEqual((await run('list_light_windows', {}, {...ctx, session: b})).windows.map(w => w.path), ['b.md']);
    assert.deepEqual((await run('get_light_window', here)).window.selection,
        {fromLine: 2, fromColumn: 4, toLine: 12, toColumn: 5});
    for (const action of ['get_light_window', 'focus_light_window', 'close_light_window', 'switch_light_window_file']) {
        await assert.rejects(run(action, action === 'switch_light_window_file' ? {...there, path: 'new.md'} : there), /无权访问/);
    }
    assert.equal(options.calls.filter(([op]) => !['list_light_windows', 'get_light_window'].includes(op)).length, 0);
    a.readRoots = ['D:/other'];
    assert.equal((await run('get_light_window', there)).window.path, '(outside scope)b.md');
    a.readRoots = [];
    await assert.rejects(run('get_light_window', there), /无权访问/);
    assert.deepEqual(options.approvals, []);
});

test('轻量窗：动作行列只发绝对路径，自动绑定查询得到的版本，重用、脏窗、换文档、关闭幂等', async () => {
    const {run, options} = setup();
    assert.equal((await run('open_light_window', {path: 'a.md', line: 4, column: 3})).status, 'reused');
    assert.deepEqual(options.calls.at(-1), ['open_light_window', '', 'D:/repo/a.md', 4, 3, 0]);
    assert.equal((await run('focus_light_window', {...here, line: 8})).status, 'focused');
    assert.deepEqual(options.calls.at(-1), ['focus_light_window', id, '', 8, 0, 4]);
    assert.equal((await run('switch_light_window_file', {...here, path: 'c.md'})).status, 'needs_user');
    assert.equal((await run('close_light_window', here)).status, 'needs_user');
    assert.deepEqual(options.calls.at(-1), ['close_light_window', id, '', 0, 0, 4]);
    options.windows[0] = {...first, dirty: false};
    assert.equal((await run('switch_light_window_file', {...here, path: 'c.md', expectedDocument: 4})).window.document, 5);
    assert.equal((await run('close_light_window', {...here, expectedDocument: 4})).status, 'conflict');
    assert.equal(options.calls.at(-1)[0], 'get_light_window');
    assert.equal((await run('close_light_window', {...here, expectedDocument: 5})).status, 'closed');
    assert.equal((await run('close_light_window', here)).status, 'already_closed');
});

test('轻量窗：显式目标跨根继承原审批，脏窗目标冲突和旧文档竞态都不改写', async () => {
    const {options, run} = setup();
    await assert.rejects(run('open_light_window', {path: '../other/new.md'}), /未获授权/);
    assert.deepEqual(options.calls, []);
    options.grant = () => true;
    assert.equal((await run('open_light_window', {path: '../other/new.md'})).status, 'opened');
    const result = await run('switch_light_window_file', {...here, path: '../other/b.md'});
    assert.equal(result.status, 'conflict');
    assert.equal(result.window.windowId, id2);
    assert.deepEqual(options.approvals, ['D:/other/new.md', 'D:/other/new.md', 'D:/other/b.md']);
    options.grant = () => { options.windows[0] = {...first, document: 6}; return true; };
    assert.equal((await run('switch_light_window_file', {...here, path: 'D:/other/c.md'})).status, 'conflict');
    assert.equal(options.calls.at(-1)[5], 4);
    options.grant = () => { options.windows = []; return true; };
    assert.equal((await run('switch_light_window_file', {...here, path: 'D:/other/c.md'})).status, 'already_closed');
});

test('轻量窗：计划模式只许列表和单窗；所有档拒绝伪造控制字段/非法位置；禁用总开关断路', async () => {
    const {options, run, a} = setup();
    a.planMode = true;
    for (const [op, params] of [['open_light_window', {path: 'a.md'}], ['switch_light_window_file', {...here, path: 'b.md'}],
        ['focus_light_window', here], ['close_light_window', here]] as const) {
        await assert.rejects(run(op, params), /计划模式/);
    }
    assert.equal(options.calls.length, 0);
    assert.equal((await run('list_light_windows')).windows.length, 1);
    assert.equal((await run('get_light_window', here)).window.document, 4);
    a.planMode = false;
    a.scope = 'full';
    for (const params of [{...here, force: true}, {...here, discard: true}, {...here, expectedDocument: 0},
        {windowId: 'main-1'}, {windowId: '../light-edit-1'}, {...here, save: true}, {...here, owner: 'other'}]) {
        await assert.rejects(run('close_light_window', params));
    }
    for (const bad of [{line: -1}, {column: 1}, {line: 1.25}, {line: '10'}, {line: 1, column: 0}, {line: Infinity}]) {
        await assert.rejects(run('open_light_window', {path: 'a.md', ...bad}));
    }
    options.enabled = false;
    await assert.rejects(run('list_light_windows'), /已被禁用/);
    assert.equal(options.calls.length, 2);
});

test('轻量窗：审批期间撤销授权、取消流、切换作用域、模式变更和会话替换均拒绝派发', async () => {
    for (const change of [
        ({a}) => { a.workspace = 'D:/other'; },
        ({a}) => { a.scope = 'read'; },
        ({a}) => { a.planMode = true; },
        ({a}) => { a.readRoots = []; },
        ({options}) => { options.enabled = false; },
        ({ctx}) => { ctx.stream.stopped = true; },
        ({live, a}) => { live.set(a.id, {...a}); },
        ({live, a}) => { live.delete(a.id); },
    ]) {
        const f = setup();
        f.a.readRoots = ['D:/prev'];
        f.options.grant = () => { change(f); return true; };
        await assert.rejects(f.run('switch_light_window_file', {...here, path: 'D:/other/c.md'}));
        assert.deepEqual(f.options.calls.map(c => c[0]), ['get_light_window']);
    }
});

test('轻量窗：拦截敏感目录，保留 full 口径，auto 仍需审批，失去应用数据根时保守拒绝', async () => {
    const {options, a, run, snapshot} = setup();
    a.workspace = 'D:/appdata';
    a.scope = 'read';
    options.windows = [{...first, path: 'D:/appdata/untouched_secret.json'}];
    assert.equal(await snapshot(a, {}), '');
    assert.deepEqual((await run('list_light_windows')).windows, []);
    await assert.rejects(run('open_light_window', {path: 'ai-config.json'}), /未获授权/);
    assert.deepEqual(options.approvals, []);
    a.scope = 'auto';
    await assert.rejects(run('open_light_window', {path: 'ai-config.json'}), /未获授权/);
    assert.deepEqual(options.approvals, ['D:/appdata/ai-config.json']);
    a.scope = 'full';
    assert.equal((await run('open_light_window', {path: 'ai-config.json'})).status, 'opened');
    a.scope = 'edit';
    options.appDir = '';
    await assert.rejects(run('open_light_window', {path: 'safe.md'}), /未获授权/);
});

test('轻量窗：未知状态、异常和错窗回包不泄露错误细节，不把未确认报作成功', async () => {
    const {run, options, a, snapshot} = setup();
    for (const status of ['declined', 'unconfirmed', 'already_closed']) {
        options.native = () => ({status, window: second, text: 'DRAFT_SECRET'});
        assert.deepEqual(await run('get_light_window', here), {status});
    }
    options.native = () => ({status: 'ready', window: second});
    await assert.rejects(run('get_light_window', here), /无权访问/);
    options.native = () => ({status: 'DRAFT_SECRET', window: first});
    await assert.rejects(run('open_light_window', {path: 'a.md'}), /无权访问/);
    options.native = () => ({status: 'opened', window: second});
    assert.deepEqual(await run('open_light_window', {path: 'a.md'}), {status: 'unconfirmed'});
    options.native = () => { throw new Error('D:/user-account/DRAFT_SECRET'); };
    await assert.rejects(run('get_light_window', here), /请求未确认/);
    assert.equal(await snapshot(a, {}), '');
});

test('轻量窗：多会话每轮独立，焦点排序限额，设置裁剪，正文、跨根路径和未就绪窗口不注入', async () => {
    const {options, a, b, snapshot} = setup();
    options.windows.push({...first, windowId: 'light-edit-12', path: 'D:/repo/notready', ready: false});
    options.windows.push({...first, windowId: 'light-edit-13', path: 'D:/repo/recovering', restoring: true});
    options.windows.push({...first, windowId: 'light-edit-14', path: 'D:/repo/closed', closed: true});
    const initial = await snapshot(a, {});
    assert.match(initial, /"selection":\{"fromLine":2/);
    assert.match(initial, /"firstVisibleLine":7/);
    assert.match(initial, /"path":"a.md"/);
    assert.doesNotMatch(initial, /notready|recovering|closed|b\.md|DRAFT_SECRET|D:|light-edit-2/);
    assert.match(await snapshot(b, {}), /"path":"b.md"/);
    assert.doesNotMatch(await snapshot(a, {aiInjectCaret: false, aiInjectViewport: false}), /"line":|selection|VisibleLine/);
    assert.equal(await snapshot(a, {aiInjectActiveFile: false, aiInjectOpenFiles: false}), '');
    assert.equal(await snapshot({...a, noWorkspace: true} as any, {}), '');
    assert.deepEqual(options.approvals, []);
    options.windows = Array.from({length: 12}, (_, i) => ({...first, path: 'D:/repo/child' + i + '.md', focusedAt: i, windowId: 'light-edit-' + (i + 1)}));
    const fresh = await snapshot(a, {});
    assert.equal(fresh.match(/"windowId"/g)?.length, 6);
    assert.equal(fresh.match(/"selection"/g)?.length, 1);
    assert.ok(fresh.indexOf('child11.md') < fresh.indexOf('child10.md'));
    assert.equal((await snapshot(a, {aiInjectOpenFiles: false})).match(/"windowId"/g)?.length, 1);
    assert.doesNotMatch(await snapshot(a, {aiInjectActiveFile: false}), /selection|VisibleLine/);
    options.windows = [];
    assert.equal(await snapshot(a, {}), '');
});

test('轻量窗：注入到本轮动态块，不替换主窗活动文件，不改变工作区根，下一轮关闭不残留', async () => {
    const {options, a, snapshot} = setup();
    const mod = createAISystemContext({
        settings: {aiInjectTimeContext: false}, scopeRootOf: s => s.workspace,
        aiDisplayPath: (path, root) => path.slice(root.length + 1),
        aiNormalizePath: normalizePath, getWorkspaceContext: () => ({activeFile: {path: 'D:/repo/main.md'}}),
    } as any);
    const turn = mod.turnContextBundle(a, [], await snapshot(a, {}));
    assert.match(turn.text, /<workspace_context>[\s\S]*main\.md[\s\S]*<\/workspace_context>[\s\S]*<light_windows>[\s\S]*a\.md/);
    assert.doesNotMatch(turn.text, /DRAFT_SECRET|D:|b\.md/);
    assert.equal(a.workspace, 'D:/repo');
    options.windows = [];
    const next = mod.turnContextBundle(a, [], await snapshot(a, {}));
    assert.match(next.text, /main\.md/);
    assert.doesNotMatch(next.text, /light_windows/);
});
