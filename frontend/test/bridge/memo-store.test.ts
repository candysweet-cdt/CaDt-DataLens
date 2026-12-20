// memo-store 自动保存语义护栏：mutate → 防抖落盘、flush 立即落盘、CAS 冲突重载不覆盖、
// 切工作区先按旧根落盘再清缓存（不丢字）、flushAll 全量冲盘、保存失败保持 dirty 并提示。
// 视图与 AI 动作都经这套 store，任何一条被改坏都是丢用户数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createMemoStore} from '../../src/bridge/memo/memo-store.ts';
import {addBlock, addItem, attachImage, removeById, removeImageById, updateById} from '../../src/bridge/memo/memo-model.ts';

const SAVE_DEBOUNCE_MS = 1100; // store 里 1000ms + 余量

// makeBackend：内存版 Go 引擎——mtime CAS 等值比较，文件按「作用域|工作区」键存放。
// 鸭子类型桩：只实现被测路径用到的 Backend 方法，且测试会就地替换 MemoSave/追加字段，
// 因此返回类型放宽为 any（真实 Backend 接口有 460+ 成员，测试不该照抄）。
function makeBackend(): any {
    const files = new Map();
    let seq = 1;
    const calls = {save: [], load: []};
    const deleteCalls = [];
    const keyOf = (scope, ws) => scope + '|' + (ws || '');
    return {
        files, calls, keyOf, deleteCalls,
        async MemoLoad(scope, workspace) {
            calls.load.push({scope, workspace});
            const cur = files.get(keyOf(scope, workspace));
            const data = cur ? cur.data : '{"version":1,"updatedAt":0,"blocks":[]}';
            return JSON.stringify({data, mtimeMs: cur ? cur.mtimeMs : 0});
        },
        async MemoSave(scope, workspace, doc, baseMtimeMs) {
            calls.save.push({scope, workspace, baseMtimeMs});
            const key = keyOf(scope, workspace);
            const cur = files.get(key);
            if (baseMtimeMs > 0 && (!cur || cur.mtimeMs !== baseMtimeMs)) {
                files.set('conflict-copy|' + key, {data: doc});
                return {ok: false, conflict: true, recoveryFile:'synthetic-conflict.json', error: 'conflict: 快捷便签已在其他窗口修改'};
            }
            if (baseMtimeMs === 0 && cur && cur.mtimeMs > 0) {
                files.set('conflict-copy|' + key, {data: doc});
                return {ok: false, conflict: true, recoveryFile:'synthetic-conflict.json', error: 'conflict: 快捷便签已在其他窗口创建'};
            }
            const mtimeMs = seq++ * 1000;
            files.set(key, {data: doc, mtimeMs});
            return {ok: true, mtimeMs};
        },
        async MemoSaveImage() { return 'img/img-test.png'; },
        async DeleteEntry(path) { deleteCalls.push(path); },
    };
}

// hooks 是可选注入的鸭子类型桩（缺省即空对象），故形参放宽为 any。
function makeStore(backend, hooks: any = {}) {
    return createMemoStore({
        backend,
        flash: hooks.flash || (() => {}),
        workspaceRoot: hooks.workspaceRoot || (() => '/ws/a'),
        onPendingChange: hooks.onPendingChange || (() => {}),
        // 贴图 GC 定位：mock 根 = <workspace|/appdata>/memo-root
        resolveRoot: hooks.resolveRoot || (async (scope, ws) => (ws || '/appdata') + '/memo-root'),
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('mutate → 防抖窗口内 pending=true，到期自动落盘', async () => {
    const backend = makeBackend();
    const pendingFlips = [];
    const store = makeStore(backend, {onPendingChange: () => pendingFlips.push(store.hasPending())});

    const res = await store.mutate('workspace', (doc) => addItem(doc, '', '第一条'));
    assert.ok(res.ok);
    assert.equal(store.hasPending(), true, 'mutate 后应立即视为 pending');
    assert.equal(backend.calls.save.length, 0, '防抖窗口内不应写盘');
    assert.ok(pendingFlips.includes(true), 'pending 翻转应通知（关窗脏标记）');

    await sleep(SAVE_DEBOUNCE_MS);
    assert.equal(backend.calls.save.length, 1, '防抖到期应自动保存');
    assert.equal(store.hasPending(), false);
    assert.ok(backend.files.get(backend.keyOf('workspace', '/ws/a')).data.includes('第一条'));
});

test('flush 立即落盘，不用等防抖', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    await store.mutate('workspace', (doc) => addItem(doc, '', '马上存'));
    const res = await store.flush('workspace');
    assert.ok(res.ok);
    assert.equal(backend.calls.save.length, 1);
    assert.equal(store.hasPending(), false);
});

test('CAS 冲突：重载磁盘版本并广播，不覆盖别人的修改', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    const seen = [];
    store.onChange((scope) => seen.push(scope));

    await store.mutate('workspace', (doc) => addItem(doc, '', '我的改动'));
    // 模拟另一个窗口先写了：直接改后端文件（store 的缓存 mtime 已过期）
    const key = backend.keyOf('workspace', '/ws/a');
    backend.files.set(key, {data: '{"version":1,"updatedAt":9,"blocks":[{"id":"blk-x","title":"别人的","items":[]}]}', mtimeMs: 999999});

    const res = await store.flush('workspace');
    assert.equal(res.conflict, true);
    assert.deepEqual(seen, ['workspace', 'workspace'], 'mutate 与冲突重载各广播一次');
    // 缓存已换成磁盘版本
    const doc = store.cached('workspace');
    assert.equal(doc.blocks[0].title, '别人的');
    assert.equal(store.hasPending(), false);
    // 后端文件仍是别人的内容（没有被覆盖）
    assert.ok(backend.files.get(key).data.includes('别人的'));
});

test('切工作区：未落盘修改按旧工作区根落盘，不丢字', async () => {
    const backend = makeBackend();
    let root = '/ws/a';
    const store = makeStore(backend, {workspaceRoot: () => root});

    await store.mutate('workspace', (doc) => addItem(doc, '', '切走前写的'));
    root = '/ws/b'; // 组合根已切到新工作区（workspaceFolder 已重新赋值）
    await store.forgetWorkspace();

    const saves = backend.calls.save.filter((c) => c.scope === 'workspace');
    assert.equal(saves.length, 1);
    assert.equal(saves[0].workspace, '/ws/a', '必须写到旧的捕获根，不能写到新工作区');
    assert.ok(backend.files.get(backend.keyOf('workspace', '/ws/a')).data.includes('切走前写的'));
    assert.equal(store.cached('workspace'), null, '旧工作区缓存应清掉');
    assert.equal(store.hasPending(), false);
});

test('flushAll：冲掉所有作用域挂着的修改（关窗兜底）', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    await store.mutate('workspace', (doc) => addItem(doc, '', '工作区的'));
    await store.mutate('global', (doc) => addItem(doc, '', '全局的'));
    assert.equal(store.hasPending(), true);

    await store.flushAll();
    assert.equal(store.hasPending(), false);
    assert.ok(backend.files.get(backend.keyOf('workspace', '/ws/a')).data.includes('工作区的'));
    assert.ok(backend.files.get(backend.keyOf('global', '')).data.includes('全局的'));
});

test('保存失败：保持 dirty 并 flash 提示，下次 mutate/flush 还会重试', async () => {
    const backend = makeBackend();
    const flashes = [];
    const store = makeStore(backend, {flash: (msg, isErr) => flashes.push({msg, isErr})});
    backend.MemoSave = async () => ({ok: false, error: '磁盘不可写'});

    await store.mutate('workspace', (doc) => addItem(doc, '', 'x'));
    await sleep(SAVE_DEBOUNCE_MS);
    assert.equal(store.hasPending(), true, '失败后应保持 dirty');
    assert.ok(flashes.some((f) => f.isErr && f.msg.includes('磁盘不可写')), '防抖保存失败应 flash');

    backend.MemoSave = makeBackend().MemoSave; // 恢复可写
    const res = await store.flush('workspace');
    assert.ok(res.ok);
});

test('外部变更重载：有未保存修改时跳过（不丢正要写的内容）', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    await store.mutate('workspace', (doc) => addItem(doc, '', '正要写的'));
    assert.equal(store.hasPending(), true);

    const changed = await store.reloadExternal('workspace');
    assert.equal(changed, false, 'dirty 时不重读');
    assert.equal(store.hasPending(), true);
});

test('删贴图引用 → 保存成功 → img 文件走 DeleteEntry（回收站）', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    const add: any = await store.mutate('workspace', (doc) => addItem(doc, '', '带图'));
    await store.mutate('workspace', (doc) => attachImage(doc, add.id, 'img/x1.png'));
    await store.flush('workspace'); // 带图状态先落盘（磁盘上才有这个文件，GC 才有可删对象）
    await store.mutate('workspace', (doc) => removeImageById(doc, add.id, 'img/x1.png'));
    assert.equal(backend.deleteCalls.length, 0, '删除引用后要等保存成功才删文件');

    await store.flush('workspace');
    assert.deepEqual(backend.deleteCalls, ['/ws/a/memo-root/img/x1.png'],
        '保存成功后按缓存捕获的工作区根删文件');
});

test('删块连带条目贴图 → 保存后全部进回收站', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    const blk: any = await store.mutate('workspace', (doc) => {
        const r: any = addBlock(doc, '带图块');
        let d = r.doc;
        // addItem 返回判别联合 MemoMutationResult（只有 ok:true 分支才带 doc），链式取值故局部放宽
        d = (addItem(d, r.id, '一') as any).doc;
        return {ok: true, doc: d, removedImages: [], id: r.id};
    });
    const firstId = () => {
        const doc = store.cached('workspace');
        const block = doc.blocks.find((b) => b.id === blk.id);
        return block.items[0].id;
    };
    await store.mutate('workspace', (doc) => attachImage(doc, firstId(), 'img/b1.png'));
    await store.mutate('workspace', (doc) => attachImage(doc, firstId(), 'img/b2.png'));
    await store.flush('workspace');
    assert.equal(backend.deleteCalls.length, 0, '首次保存无删除');

    await store.mutate('workspace', (doc) => removeById(doc, blk.id));
    await store.flush('workspace');
    const deleted = backend.deleteCalls.map((p) => p.split('/').pop()).sort();
    assert.deepEqual(deleted, ['b1.png', 'b2.png'], '删块连带两张贴图一起回收');
});

test('CAS 冲突重载把引用带回来 → 保存成功后不删文件', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    const add: any = await store.mutate('workspace', (doc) => addItem(doc, '', '带图3'));
    await store.mutate('workspace', (doc) => attachImage(doc, add.id, 'img/x2.png'));
    await store.flush('workspace');

    // 别的窗口写入的版本仍含该图引用（mtime 过期 → 我方保存必冲突）
    const key = backend.keyOf('workspace', '/ws/a');
    backend.files.set(key, {
        data: JSON.stringify({version: 1, updatedAt: 9, blocks: [{id: 'blk-o', title: '别人的', collapsed: false,
            items: [{id: add.id, text: '带图3', kind: 'text', status: 'pending', createdAt: 1, updatedAt: 1, images: ['img/x2.png']}]}]}),
        mtimeMs: 999999,
    });

    await store.mutate('workspace', (doc) => removeImageById(doc, add.id, 'img/x2.png'));
    const res = await store.flush('workspace');
    assert.equal(res.conflict, true, '过期 mtime 应冲突重载');
    assert.equal(backend.deleteCalls.length, 0, '冲突未保存成功，不删');

    // 重载回来的文档引用还在：再随便改一笔并保存成功 → 该图绝不能删
    await store.mutate('workspace', (doc) => updateById(doc, add.id, {text: '改一下'}));
    await store.flush('workspace');
    assert.equal(backend.deleteCalls.filter((p) => p.includes('x2.png')).length, 0,
        '引用还在文档里，文件必须保留');
});

test('正文占位符删除 → 保存成功 → 文件同样回收（GC 口径含正文）', async () => {
    const backend = makeBackend();
    const store = makeStore(backend);
    const add: any = await store.mutate('workspace', (doc) => addItem(doc, '', '看 ![图](img/x3.png) 图'));
    await store.flush('workspace');
    await store.mutate('workspace', (doc) => updateById(doc, add.id, {text: '图删了'}));
    await store.flush('workspace');
    assert.deepEqual(
        backend.deleteCalls.filter((p) => p.includes('x3.png')),
        ['/ws/a/memo-root/img/x3.png'], '正文里删掉占位符即回收文件');
});

// withLease：给内存后端加 refcount 版 MemoLease*，用于覆盖多实例租约路径。
// backend 是 makeBackend 的鸭子类型桩（就地追加字段/方法），放宽为 any。
function withLease(backend: any) {
    backend.leaseRefs = 0;
    backend.leaseAcquireCalls = 0;
    backend.leaseReleaseCalls = 0;
    backend.MemoLeaseAcquire = async () => {
        backend.leaseAcquireCalls++;
        backend.leaseRefs++;
        return {acquired: true, busy: false, owner: {pid: 1, label: 'test'}};
    };
    backend.MemoLeaseRelease = async () => {
        backend.leaseReleaseCalls++;
        backend.leaseRefs = Math.max(0, backend.leaseRefs - 1);
        return null;
    };
    return backend;
}

test('长租约：重开可再拿、CAS 冲突保留 writer、release 只释放一次', async () => {
    const backend = withLease(makeBackend());
    const store = makeStore(backend);
    await store.load('workspace', {acquire: true});
    assert.equal(store.state('workspace').writer, true);
    assert.equal(backend.leaseRefs, 1);

    const rel = await store.releaseLease('workspace');
    assert.equal(rel.ok, true);
    assert.equal(store.state('workspace').writer, false);
    assert.equal(backend.leaseRefs, 0);

    // 重开面板：缓存还在，但必须重新 acquire
    await store.load('workspace', {acquire: true, force: true});
    assert.equal(store.state('workspace').writer, true);
    assert.equal(backend.leaseRefs, 1);

    await store.mutate('workspace', (doc) => addItem(doc, '', '我的改动'));
    const key = backend.keyOf('workspace', '/ws/a');
    backend.files.set(key, {data: '{"version":1,"updatedAt":9,"blocks":[{"id":"blk-x","title":"别人的","items":[]}]}', mtimeMs: 999999});
    const res = await store.flush('workspace');
    assert.equal(res.conflict, true);
    assert.equal(store.state('workspace').writer, true);
    assert.equal(backend.leaseRefs, 1);

    await store.releaseLease('workspace');
    assert.equal(backend.leaseRefs, 0);
});

test('AI 临时租约：写成功清 dirty、release 成对', async () => {
    const backend = withLease(makeBackend());
    const store = makeStore(backend);
    await store.load('workspace', {acquire: false});
    const res = await store.mutate('workspace', (doc) => addItem(doc, '', 'AI 写入'), {temporary: true});
    assert.equal(res.ok, true);
    assert.equal(backend.leaseRefs, 0);
    assert.equal(store.hasPending(), false);
    assert.equal(store.state('workspace').writer, false);
});

test('并发 retryAcquire 单飞，不会多占一次租约', async () => {
    const backend = withLease(makeBackend());
    const store = makeStore(backend);
    await store.load('workspace', {acquire: false});
    const [a, b] = await Promise.all([
        store.retryAcquire('workspace'),
        store.retryAcquire('workspace'),
    ]);
    assert.equal(backend.leaseRefs, 1);
    assert.equal(store.state('workspace').writer, true);
    assert.equal(a.ok || (b && b.retry), true);
    await store.releaseLease('workspace');
    assert.equal(backend.leaseRefs, 0);
});
// 源码静态守卫（2026-12-06 实机走查）：AI 的四个便签写动作必须传 {temporary: true}。
// 不传时 mutate 走「非临时」分支——面板没打开（前端缓存没有 writer）就直接判
// 「快捷便签正在另一窗口编辑」，而此时 Go 侧内核锁其实是空闲的（本进程持有、无非同伴）。
// 表现是「面板关着 AI 写不进便签、打开面板才行」，纯函数测试与 tsc 都抓不到。
test('memoApi 的 AI 写动作必须走临时短租约（temporary: true）', () => {
    const src = readFileSync(new URL('../../src/bridge/memo/bridge-memo-view.ts', import.meta.url), 'utf8');
    const start = src.indexOf('const memoApi = {');
    assert.ok(start >= 0, '找不到 memoApi 定义（改名了？同步更新本守卫）');
    const block = src.slice(start);
    const calls = block.match(/store\.mutate\([^;]*?;/g) || [];
    assert.ok(calls.length >= 4, 'memoApi 里应有 add/update/remove 等 mutate 调用，实得 ' + calls.length);
    for (const call of calls) {
        assert.match(call, /\{temporary: true\}/,
            'AI 写动作缺 {temporary: true}（面板关着时会被误判另一窗口编辑）：' + call.replace(/\s+/g, ' ').slice(0, 120));
    }
});

test('同窗关闭等待在途写及在其间产生的新版，不重入同一作用域 CAS', async () => {
    const backend = withLease(makeBackend());
    const store = makeStore(backend);
    const save = backend.MemoSave.bind(backend);
    let unblock!: () => void, started!: () => void;
    const pending = new Promise<void>(r => { unblock = r; });
    const sent = new Promise<void>(r => { started = r; });
    let writes = 0;
    backend.MemoSave = async (...args: unknown[]) => {
        if (++writes === 1) { started(); await pending; }
        return save(...args);
    };
    await store.mutate('global', doc => addItem(doc, '', 'version one'));
    const write = store.flush('global');
    await sent;
    let finished = false;
    const closing = store.flushAll().then(r => { finished = true; return r; });
    await new Promise<void>(r => setImmediate(r));
    const early = finished, wasPending = store.hasPending();
    await store.mutate('global', doc => addItem(doc, '', 'version two'));
    const other = store.flush('global');
    unblock();
    await Promise.all([write, other, closing]);
    assert.equal(early, false, 'in-flight saves cannot be acknowledged early');
    assert.equal(wasPending, true);
    assert.deepEqual(backend.calls.save.map(c => c.baseMtimeMs), [0, 1000]);
    assert.match(backend.files.get('global|').data, /version two/);
    assert.equal(store.hasPending(), false);
});
test('flushAll 提供逐作用域失败结果，不释放失败写租约，可重试', async () => {
    const backend = withLease(makeBackend());
    const store = makeStore(backend);
    const save = backend.MemoSave.bind(backend);
    backend.MemoSave = async (s, ...args) => s === 'global' ? {ok:false,error:'test disk full'} : save(s,...args);
    await store.mutate('workspace', doc => addItem(doc, '', 'workspace'));
    await store.mutate('global', doc => addItem(doc, '', 'global'));
    const result = await store.flushAll();
    assert.deepEqual(result.map(x => [x.scope, x.ok]), [['workspace', true], ['global', false]]);
    assert.equal(result[1].error, 'test disk full');
    const rel = await store.releaseLease('global');
    assert.equal(rel.ok, false);
    assert.equal(store.state('global').writer, true);
    backend.MemoSave = save;
    assert.ok((await store.flushAll()).every(x => x.ok));
    assert.equal(store.hasPending(), false);
});

test('旧后端或恢复副本失败不可重读覆盖；写权丢失再取得也保留草稿', async () => {
    const b = withLease(makeBackend()), store = makeStore(b);
    const save = b.MemoSave.bind(b);
    await store.mutate('global', d => addItem(d, '', 'local edit'));
    b.MemoSave = async () => ({ok:false, conflict:true, error:'no recovery receipt'});
    assert.ok((await store.flush('global')).conflict);
    assert.ok(store.hasPending());
    assert.match(JSON.stringify(store.cached('global')), /local edit/);
    assert.equal(b.calls.load.length, 1);
    b.MemoSave = async () => ({ok:false,busy:true});
    assert.ok((await store.flush('global')).busy);
    assert.ok((await store.retryAcquire('global')).ok);
    assert.equal(b.calls.load.length, 1);
    b.MemoSave = save;
    assert.ok((await store.flush('global')).ok);
    assert.match(b.files.get('global|').data, /local edit/);
});

test('切工作区失败保留旧根及租约，随后可按原根重试',async()=>{
    let ws='/ws/one';
    const b=withLease(makeBackend()), store=makeStore(b,{workspaceRoot:()=>ws});
    const save=b.MemoSave.bind(b);
    await store.mutate('workspace',d=>addItem(d,'','from first root'));
    ws='/ws/two'; b.MemoSave=async()=>({ok:false,error:'busy disk'});
    await store.forgetWorkspace();
    assert.equal(b.leaseReleaseCalls,0);
    assert.equal(store.hasPending(),true);
    b.MemoSave=save;
    await store.forgetWorkspace();
    assert.ok(b.files.has('workspace|/ws/one'));
    assert.equal(b.files.has('workspace|/ws/two'),false);
    assert.equal(b.leaseReleaseCalls,1);
});

test('退出预检暂停新写，不释放已有写权，否决后可改短重试', async()=>{
    const b=withLease(makeBackend()),store=makeStore(b);
    await store.mutate('workspace',d=>addItem(d,'','before closing'));
    await store.pauseWrites();
    const blocked=await store.mutate('workspace',d=>addItem(d,'','new during review'));
    assert.equal(blocked.ok,false);
    assert.equal(b.leaseReleaseCalls,0);
    b.MemoSave = async()=>({ok:false,error:'合成落盘失败'});
    assert.equal((await store.flushAll())[0].ok,false);
    assert.equal(store.hasPending(),true);
    store.resumeWrites();
    assert.ok((await store.mutate('workspace',d=>addItem(d,'','try again'))).ok);
    assert.match(JSON.stringify(store.cached('workspace')),/before closing/);
    assert.doesNotMatch(JSON.stringify(store.cached('workspace')),/new during review/);
});

test('退出中的 CAS 冲突即使成功备份也不替换原窗草稿', async()=>{
    const b=withLease(makeBackend()),store=makeStore(b);
    await store.mutate('workspace',d=>addItem(d,'','unsaved close version'));
    b.files.set('workspace|/ws/a',{data:'{"version":1,"blocks":[]}',mtimeMs:99999});
    await store.pauseWrites();
    const [result]=await store.flushAll();
    assert.equal(result.conflict,true);
    assert.equal(result.recoveryFile,'synthetic-conflict.json');
    assert.equal(store.hasPending(),true);
    assert.equal(store.state('workspace').writer,true);
    assert.match(JSON.stringify(store.cached('workspace')),/unsaved close version/);
    assert.equal(b.calls.load.length,1);
    store.resumeWrites();
});
