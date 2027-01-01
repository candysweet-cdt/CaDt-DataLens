// composer-persistent-objects.test.ts：真实注册表和四个只读 provider，宿主为内存桩。
// 未列入白名单的调用也要记账，否则抛错被 provider 收敛为 expired 后可能误判为正常拒绝。
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {bindAgentObjectSource, bindPlanObjectSource, persistentObjects, type PersistentObjectDeps} from '../../../src/ai/chat/composer-persistent-objects.ts';
import {installComposerObjects, ObjectRegistry, objectLocator, objectSourceDrag, type ObjectTarget} from '../../../src/core/ai-settings/composer-objects.ts';

const ctx = {root: 'D:/work', sessionId: '会话/1~a', windowId: 'window-A'};
const a = 'a'.repeat(40), b = 'b'.repeat(40);
const diff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n';
function fixture(t: TestContext, external = false) {
    const dataRoot = external ? 'C:/app/workspaces/ws-1/.cadt' : ctx.root + '/.cadt';
    const store = dataRoot + '/patches';
    const patch = {v: 1, id: 'patch/1:~', root: ctx.root, fileName: 'fix.patch', patchPath: store + '/fix.patch', summary: 'Fix ABC', status: 'proposed'};
    const plan = {title: '迁移计划', ts: 100, markdown: '# V1', status: 'approved', fileRel: 'PRIVATE', declaredCommands: ['PRIVATE']};
    const agent = {subId: 'sub/1', name: '审查', rootSessionId: ctx.sessionId, parentSessionId: 'sub-parent', depth: 2,
        rounds: 3, state: 'running', startedAt: 4, task: 'PRIVATE', summary: 'PRIVATE', sessionTitle: 'PRIVATE', tokens: 98765};
    const env = {
        owner: {id: ctx.sessionId, workspace: ctx.root, activePlan: plan, noWorkspace: false}, agents: [agent] as any[],
        at: 0, index: [patch] as any[], body: diff, root: ctx.root, store, dataRoot,
        refs: {root: ctx.root, available: true, local: [{name: 'feature/一', sha: a}], remote: [{name: 'feature/一', sha: b}],
            tags: [{name: 'PRIVATE', sha: a}], worktrees: [{name: 'PRIVATE', sha: a}]},
        page: {root: ctx.root, available: true, commits: [{sha: a, subject: '历史提交', author: 'PRIVATE', email: 'PRIVATE'}]},
        calls: [] as string[], paths: [] as string[], checks: [] as string[], commits: [] as unknown[][],
        inserted: [] as ObjectTarget[], menu: [] as {label: string; action: () => void}[],
    };
    const forbidden: string[] = [];
    t.after(() => { assert.deepEqual(forbidden, [], '只能调用列出的只读端口'); });
    const read: PersistentObjectDeps['backend'] = {
        async PatchStoreDir() { return env.store; },
        async WorkspaceDataRoots() { return {projectRoot: env.root, workspaceDataRoot: env.dataRoot, location: external ? 'app' : 'project', workspaceId: 'ws-1'}; },
        async WriteBoundaryCheck(roots, path) {
            if (roots !== JSON.stringify([store])) forbidden.push('boundary:' + roots);
            env.checks.push(path);
            return path;
        },
        async PatchReadText(path) {
            env.paths.push(path);
            if (path === store + '/index.jsonl') return env.index.map(e => JSON.stringify(e)).join('\n');
            if (path !== patch.patchPath) forbidden.push('path:' + path);
            return env.body;
        },
        async AISessionPlanClearedAt(id) {
            if (id !== ctx.sessionId) forbidden.push('plan:' + id);
            return env.at;
        },
        async GitGraphRefs(root) {
            if (root !== ctx.root) forbidden.push('git:' + root);
            return env.refs;
        },
        async GitGraphCommits(...args) { env.commits.push(args); return env.page; },
    };
    const backend = new Proxy(read, {get(obj, key) {
        if (!Object.hasOwn(obj, key)) forbidden.push(String(key));
        env.calls.push(String(key));
        return Reflect.get(obj, key);
    }});
    const providers = persistentObjects({backend, sessionById: id => id === env.owner?.id ? env.owner : null,
        listAgentsForHud: id => {
            if (id !== ctx.sessionId) forbidden.push('agent:' + id);
            return env.agents;
        }});
    const hub = new ObjectRegistry({context: () => ctx, enabled: () => true, sessions: () => [],
        menu: items => { env.menu = items; }, insert: target => { env.inserted.push(target); return true; },
        flash: msg => { forbidden.push(msg); }}, providers);
    const get = (kind: ObjectTarget['kind']) => providers.find(p => p.kind === kind)!;
    return {env, read, hub, patch, plan, agent, providers, get};
}

const locator = (target: ObjectTarget) => objectLocator(target, ctx.windowId)!;

test('四类对象：拒绝不完整或错位归属、越界 id 与空根；失败不触及宿主', async t => {
    const {providers, env} = fixture(t);
    assert.deepEqual(providers.map(p => p.kind).sort(), ['agent', 'git', 'patch', 'plan']);
    for (const p of providers) {
        const base = {kind: p.kind, id: ctx.sessionId, root: ctx.root, sessionId: ctx.sessionId};
        for (const invalid of [{root: undefined}, {root: 'D:/work2'}, {root: 'D:/other/../work'}, {id: 'a\n'},
            {id: 'x'.repeat(513)}, {sessionId: 'other'}, {version: ''}]) {
            assert.deepEqual(await p.resolve(ctx, {...base, ...invalid}), {state: 'denied'});
        }
        if (p.kind === 'plan' || p.kind === 'agent') {
            assert.deepEqual(await p.resolve(ctx, {...base, sessionId: undefined}), {state: 'denied'});
        }
        assert.deepEqual(await p.search({...ctx, root: ''}, ''), []);
        assert.deepEqual(await p.search(ctx, 'x'.repeat(513)), []);
    }
    assert.deepEqual(env.calls, []);
});

test('补丁：只读索引合并状态，外置库与项目内库均支持；不传路径、备份或审批能力', async t => {
    for (const external of [false, true]) {
        const {env, get, patch, hub} = fixture(t, external);
        const p = get('patch');
        const [target] = await p.search(ctx, 'abc');
        assert.deepEqual(target, {kind: 'patch', root: ctx.root, id: patch.id, label: patch.summary});
        assert.deepEqual(env.paths, [env.store + '/index.jsonl']);
        const result = await hub.resolve(ctx, locator(target));
        assert.equal(result.state, 'ok');
        assert.equal(result.text, 'Fix ABC · 未应用\n\n' + diff);
        assert.equal(result.open, undefined);
        env.index.push({v: 1, root: ctx.root, id: patch.id, status: 'reverted', fileName: ''});
        const changed = await hub.resolve(ctx, locator(target));
        assert.equal(changed.state, 'updated');
        assert.match(changed.text, /已撤销/);
        assert.deepEqual(await p.resolve(ctx, {...target, version: result.revision}), {state: 'expired'});
        env.body = diff + 'x'.repeat(70000) + 'PRIVATE';
        const long = await p.resolve(ctx, target);
        assert.ok(long.text.length < 66000 && !long.text.includes('PRIVATE'));
        assert.notEqual(long.revision, changed.revision);
        assert.deepEqual(env.checks, env.paths);
        assert.ok(!env.calls.includes('PatchList'));
    }
});

test('补丁：拒绝伪造根、库外路径、设备、ADS、歧义映射、链接和清理竞态', async t => {
    const {get, env, patch, read} = fixture(t);
    const p = get('patch');
    const [target] = await p.search(ctx, '');
    for (const bad of [{root: 'D:/other'}, {patchPath: 'D:/other/fix.patch'}, {patchPath: env.store + '/a.patch'},
        ...['../x.patch', 'sub\\a.patch', 'NUL.patch', 'a:stream.patch', 'fix.txt'].map(fileName => ({fileName, patchPath: env.store + '/' + fileName}))]) {
        env.index = [{...patch, ...bad}];
        assert.deepEqual(await p.search(ctx, ''), []);
        assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    }
    env.index = [patch, {...patch, fileName: 'other.patch', patchPath: env.store + '/other.patch'}];
    assert.deepEqual(await p.search(ctx, ''), []);
    env.index = [patch];
    env.root = 'D:/other';
    assert.deepEqual(await p.resolve(ctx, target), {state: 'denied'});
    env.root = ctx.root;
    const check = read.WriteBoundaryCheck;
    read.WriteBoundaryCheck = async (roots, path) => {
        if (path === patch.patchPath) throw Error('junction');
        return check(roots, path);
    };
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    assert.ok(env.paths.every(path => path === env.store + '/index.jsonl'));
    read.WriteBoundaryCheck = check;
    const readText = read.PatchReadText;
    read.PatchReadText = async path => {
        if (path === patch.patchPath) env.index = [];
        return readText(path);
    };
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    assert.ok(env.paths.includes(patch.patchPath));
});

test('计划：只读 activePlan，固定版本不跟随等长替换，当前版本更新，墓碑对搜索和解析同时生效', async t => {
    const {env, get, hub, plan, read} = fixture(t);
    const p = get('plan');
    const [current, fixed] = await p.search(ctx, '迁移');
    assert.equal(current.sessionId, ctx.sessionId);
    assert.ok(!current.version && fixed.version);
    const first = await hub.resolve(ctx, locator(current));
    assert.deepEqual(first, {state: 'ok', label: plan.title, text: '# V1', revision: fixed.version});
    assert.deepEqual(await hub.resolve(ctx, locator(fixed)), first);
    assert.deepEqual(await p.resolve(ctx, {...fixed, id: 'other'}), {state: 'denied'});
    plan.markdown = '# V2';
    assert.equal((await hub.resolve(ctx, locator(current))).state, 'updated');
    assert.deepEqual(await p.resolve(ctx, fixed), {state: 'expired'});
    env.at = plan.ts;
    assert.deepEqual(await p.search(ctx, ''), []);
    assert.deepEqual(await p.resolve(ctx, current), {state: 'expired'});
    plan.ts++;
    assert.equal((await p.resolve(ctx, current)).text, '# V2');
    env.at = NaN;
    assert.deepEqual(await p.resolve(ctx, current), {state: 'denied'});
    read.AISessionPlanClearedAt = async () => { throw Error('PRIVATE'); };
    assert.deepEqual(await p.search(ctx, ''), []);
    assert.deepEqual(await p.resolve(ctx, current), {state: 'expired'});
    read.AISessionPlanClearedAt = async () => { env.owner = {...env.owner, activePlan: null}; return 0; };
    assert.deepEqual(await p.resolve(ctx, current), {state: 'expired'});
    assert.ok(env.calls.every(key => key === 'AISessionPlanClearedAt'));
});

test('Git：区分本地/远程，动态追踪分支，历史只允许同仓完整 SHA，不能把表达式传给 Git', async t => {
    const {env, get, hub} = fixture(t);
    const p = get('git');
    const [local, pinned, remote, fixedRemote] = await p.search(ctx, 'FEATURE');
    assert.equal(local.id, 'refs/heads/feature/一');
    assert.equal(remote.id, 'refs/remotes/feature/一');
    assert.equal(fixedRemote.version, b);
    assert.deepEqual(await p.search(ctx, 'PRIVATE'), []);
    assert.equal((await hub.resolve(ctx, locator(local))).revision, a);
    assert.equal((await p.resolve(ctx, remote)).revision, b);
    env.refs.local[0].sha = b;
    const moved = await hub.resolve(ctx, locator(local));
    assert.equal(moved.state, 'updated');
    assert.ok(moved.text.includes(b));
    const old = await p.resolve(ctx, pinned);
    assert.equal(old.state, 'history');
    assert.equal(old.revision, a);
    assert.ok(old.text.includes(a) && old.text.includes('历史提交') && !old.text.includes(b));
    assert.doesNotMatch(old.text, /PRIVATE/);
    assert.equal(old.open, undefined);
    for (const version of ['--help', 'HEAD', 'a'.repeat(7), 'refs/heads/main', 'HEAD~1']) {
        assert.deepEqual(await p.resolve(ctx, {...pinned, version}), {state: 'expired'});
    }
    assert.deepEqual(env.commits, [[ctx.root, a, 1, 0]]);
    env.page.root = 'D:/other';
    assert.deepEqual(await p.resolve(ctx, pinned), {state: 'denied'});
    env.page.root = ctx.root;
    env.page.commits[0].sha = b;
    assert.deepEqual(await p.resolve(ctx, pinned), {state: 'expired'});
    env.refs.local = [];
    assert.deepEqual(await p.resolve(ctx, local), {state: 'expired'});
    env.refs.root = 'D:/other';
    assert.deepEqual(await p.search(ctx, ''), []);
    assert.deepEqual(await p.resolve(ctx, remote), {state: 'denied'});
});

test('子代理：根会话、层级、窗口、运行/结束/历史；不展示任务、转录、摘要或其它会话的代理', async t => {
    const {env, get, agent, hub} = fixture(t);
    const p = get('agent');
    env.agents.push(...[{rootSessionId: 'other'}, {sideInherited: true}, {main: true}, {advisor: {}}, {state: 'unknown'}]
        .map((fields, i) => ({...agent, subId: 'foreign-' + i, ...fields})));
    assert.deepEqual(await p.search(ctx, 'PRIVATE'), []);
    const found = await p.search(ctx, '');
    assert.equal(found.length, 1);
    const target = found[0];
    assert.equal(target.sessionId, ctx.sessionId);
    const live = await hub.resolve(ctx, locator(target));
    assert.equal(live.state, 'running');
    assert.equal(live.text, '审查 · 运行中 · 第 2 层 · 3 轮');
    assert.doesNotMatch(JSON.stringify(live), /PRIVATE|98765/);
    assert.equal(live.open, undefined);
    assert.equal(hub.allows({...ctx, windowId: 'another'}, locator(target)), undefined);
    agent.state = 'done';
    assert.equal((await p.resolve(ctx, target)).state, 'done');
    assert.deepEqual(await p.resolve(ctx, {...target, version: live.revision}), {state: 'expired'});
    env.agents[0].historical = true;
    assert.equal((await p.resolve(ctx, target)).state, 'history');
    env.agents.push({...agent});
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    env.agents = [];
    assert.deepEqual(await p.resolve(ctx, target), {state: 'expired'});
    env.owner.workspace = 'D:/other';
    assert.deepEqual(await p.resolve(ctx, target), {state: 'denied'});
    assert.deepEqual(await get('plan').search(ctx, ''), []);
    assert.deepEqual(env.calls, []);
});

test('搜索限制：不读取补丁正文、提交详情或子代理转录', async t => {
    const {env, patch, agent, get} = fixture(t);
    for (let i = 0; i < 32; i++) {
        env.index.push({...patch, id: 'p' + i});
        env.refs.local.push({name: 'branch/' + i, sha: a});
        env.agents.push({...agent, subId: 'sub-' + i});
    }
    for (const kind of ['git', 'agent', 'patch'] as const) assert.equal((await get(kind).search(ctx, '')).length, 12);
    assert.deepEqual(env.paths, [env.store + '/index.jsonl']);
    assert.deepEqual(env.commits, []);
});

test('来源接线：计划右键可选当前或固定，子代理拖放只传票据，旧卡失效', async t => {
    const {env, hub, agent, get} = fixture(t);
    t.after(installComposerObjects(hub));
    const listeners = new Map<string, (e: any) => void>();
    const el = {addEventListener: (name, cb) => listeners.set(name, cb)} as unknown as HTMLElement;
    const event = {preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, isTrusted: true};
    bindPlanObjectSource(el, env.owner);
    listeners.get('contextmenu')!(event);
    assert.equal(env.menu.length, 4);
    env.menu[0].action();
    env.menu[2].action();
    assert.deepEqual(env.inserted, await get('plan').search(ctx, ''));
    env.owner.activePlan = null;
    env.menu = [];
    listeners.get('contextmenu')!(event);
    assert.deepEqual(env.menu, []);
    listeners.clear();
    bindAgentObjectSource(el, env.owner, agent);
    assert.ok(el.draggable);
    const payload = new Map<string, string>();
    const dataTransfer = {types: [], setData(key, value) { payload.set(key, value); }, getData(key) { return payload.get(key); }};
    listeners.get('dragstart')!({...event, dataTransfer});
    dataTransfer.types = [...payload.keys()];
    assert.equal(payload.size, 1);
    assert.doesNotMatch([...payload.values()].join(''), /PRIVATE|sub\/1|D:\/work/);
    const drop = {...event, dataTransfer, type: 'drop'} as unknown as DragEvent;
    assert.deepEqual(objectSourceDrag(drop, ctx.sessionId), (await get('agent').search(ctx, ''))[0]);
    assert.equal(objectSourceDrag(drop, ctx.sessionId), undefined);
});
