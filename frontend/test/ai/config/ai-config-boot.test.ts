// ai-config-boot.test.ts —— 配置首次读取与热重读的分支（B43）。
//
// 两条数据风险路径原先只有一条「用 new Function 执行切片源码」的竞态测试能碰。搬进
// ai/config/ai-config-boot.ts 后可以逐支跑：密文解不开要先对齐「去插件账号」的基线，
// 文件损坏要先对齐损坏原文，热重读的四道闸各自拦住什么。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIConfigBoot} from '../../../src/ai/config/ai-config-boot.ts';

function makeWriter(state, calls, overrides = {}) {
    Object.assign(state, {
        useDisk: true,
        fresh: false,
        readCurrent: true,
        mutationVersion: 1,
        sealed: null,
        damagedBase: null,
        noteLoadedArgs: null,
        noteReloadedArgs: null,
        saved: 0,
    }, overrides);
    return {
        useDisk: () => state.useDisk,
        markLoaded: () => calls.push('markLoaded'),
        markLoadAt: () => calls.push('markLoadAt'),
        markFallback: () => calls.push('markFallback'),
        isFresh: () => state.fresh,
        beginRead: () => 1,
        isReadCurrent: () => state.readCurrent,
        mutationVersion: () => state.mutationVersion,
        waitForWrites: async () => {},
        noteLoaded: (config, text) => { state.noteLoadedArgs = {config, text}; },
        noteReloaded: (config, text) => { state.noteReloadedArgs = {config, text}; },
        noteDamagedBaseline: (text) => { state.damagedBase = text; },
        noteSealedBaseline: (text, snapshot) => { state.sealed = {text, snapshot}; },
        setSealedBroken: (value) => calls.push('setSealedBroken:' + value),
        notifyStoreError: (error) => calls.push('notifyStoreError:' + ((error && error.message) || error)),
        save: () => { state.saved += 1; calls.push('save'); },
    };
}

// overrides 是 duck-typed 覆盖袋（writer / config / readText / readThrows / lastRendered …）
function makeEnv(overrides: any = {}) {
    const calls = [];
    // state 是被测逻辑与桩共享的可变事实袋，运行时会被补写很多字段（normalized / noteLoadedArgs …），
    // 字面量推断出的形状不够用，故整体按 any
    const state: any = {
        config: {profiles: [{id: 'p1', models: []}], activeProfileId: 'p1', marker: 'mem'},
        readText: '{"disk":true}',
        readThrows: null,
        listLoaded: true,
        isOpen: true,
        viewing: {id: 's1'},
        lastRendered: 's1',
        activeId: 's1',
        list: [{id: 's1'}],
        adoptReturns: false,
    };
    const writerOverrides = overrides.writer || {};
    Object.assign(state, overrides);
    delete state.writer;
    const writer = makeWriter(state, calls, writerOverrides);

    const boot = createAIConfigBoot({
        // writer 桩只实现被测分支用到的端口（isLoaded / isFallback / isSealedBroken 等由宿主维护），
        // 形状对不上完整配置存储接口，故断为 any
        writer: writer as any,
        config: {
            get: () => state.config,
            replace: (next) => { state.config = next; calls.push('replace'); },
            normalize: (raw) => ({...raw, normalized: true}),
            snapshotForSave: () => (state.config.profiles || []).some((p) => p.pluginAI)
                ? {...state.config, profiles: state.config.profiles.filter((p) => !p.pluginAI)}
                : state.config,
        },
        backend: {
            readConfig: async () => {
                calls.push('read');
                if (state.readThrows) throw state.readThrows;
                return state.readText;
            },
        },
        sessions: {
            listLoaded: () => state.listLoaded,
            isOpen: () => state.isOpen,
            current: () => state.viewing,
            list: () => state.list,
            activeId: () => state.activeId,
            lastRenderedId: () => state.lastRendered,
            workspaceKey: () => 'wk',
            rememberActive: (config, key, id) => calls.push('rememberActive:' + key + ':' + id),
        },
        ui: {
            applyLoaded: () => calls.push('applyLoaded'),
            adopt: () => { calls.push('adopt'); return state.adoptReturns; },
            refreshSessionUI: () => calls.push('refreshSessionUI'),
            renderMessages: (keep) => calls.push('renderMessages:' + !!keep),
            composer: () => calls.push('composer'),
            stickBottom: (on) => calls.push('stickBottom:' + !!on),
            flash: (text, isError) => calls.push('flash:' + (isError ? 'err' : 'ok') + ':' + text),
        },
    });
    return {boot, calls, state, writer};
}

test('首次读取：磁盘模式关闭时只置 loaded，不读盘', async () => {
    const {boot, calls, state} = makeEnv({writer: {useDisk: false}});
    const result = await boot.bootstrap();
    assert.equal(result, state.config, '未读盘时返回内存值');
    assert.deepEqual(calls, ['markLoaded']);
});

test('首次读取：正常配置 → 归一化替换 + 基线用原文 + 刷新视图', async () => {
    const {boot, calls, state, writer} = makeEnv();
    const before = state.config;
    await boot.bootstrap();
    assert.notEqual(state.config, before, 'config 必须被整体替换（归一化后的新对象）');
    assert.equal(state.config.normalized, true);
    assert.deepEqual(state.noteLoadedArgs, {config: state.config, text: '{"disk":true}'},
        '比较-交换的 base 必须是磁盘原文，不能是归一化序列化');
    for (const step of ['markLoaded', 'markLoadAt', 'applyLoaded', 'adopt']) {
        assert.ok(calls.includes(step), '缺少步骤 ' + step);
    }
});

test('首次读取：内容损坏 → 对齐损坏原文的基线并立即回写修复', async () => {
    const {boot, calls, state, writer} = makeEnv({readText: 'not json'});
    await boot.bootstrap();
    assert.match(calls.find((c) => c.startsWith('notifyStoreError:')) || '', /内容损坏/);
    assert.equal(state.damagedBase, 'not json', '不先对齐 base，修复写回会永远判冲突');
    assert.equal(state.saved, 1);
});

test('首次读取：文件为空 → 首次升级，把镜像写成文件', async () => {
    const {boot, calls, state} = makeEnv({readText: '   '});
    await boot.bootstrap();
    assert.equal(state.saved, 1);
    assert.equal(state.damagedBase, null, '空文件不是损坏');
    assert.ok(!calls.some((c) => c.startsWith('notifyStoreError')));
});

test('首次读取：密文解不开 → 置 sealed 标记，基线按去插件账号的快照对齐', async () => {
    const plugin = {profiles: [{id: 'u1'}, {id: 'plug', pluginAI: true}]};
    const {boot, calls, state} = makeEnv({
        config: plugin,
        readThrows: new Error('AI_CONFIG_SEALED: cannot decrypt'),
    });
    await boot.bootstrap();
    assert.ok(calls.includes('setSealedBroken:true'));
    assert.deepEqual(state.sealed.snapshot.profiles.map((p) => p.id), ['u1'],
        '插件虚拟账号不进基线，也不该进落盘');
    assert.match(calls.find((c) => c.startsWith('flash:err:')), /无法解密/);
    assert.ok(calls.includes('markLoaded'));
});

test('首次读取：其他错误 → 回退本地缓存并提示', async () => {
    const {boot, calls} = makeEnv({readThrows: new Error('EACCES')});
    await boot.bootstrap();
    assert.ok(calls.includes('markFallback'));
    assert.ok(calls.some((c) => c.startsWith('notifyStoreError:EACCES')));
    assert.match(calls.find((c) => c.startsWith('flash:err:')), /已回退到本地缓存/);
    assert.ok(!calls.includes('setSealedBroken:true'));
});

test('首次读取：配置后到、视图还停在旧会话 → 对齐视图', async () => {
    const {boot, calls} = makeEnv({lastRendered: 'other'});
    await boot.bootstrap();
    assert.ok(calls.includes('stickBottom:true'));
    assert.ok(calls.includes('renderMessages:true'));
    assert.ok(calls.includes('composer'));
});

test('首次读取：视图已经在正确会话上 → 不打扰（不重绘）', async () => {
    const {boot, calls} = makeEnv();
    await boot.bootstrap();
    assert.ok(!calls.includes('renderMessages:true'));
    assert.ok(!calls.includes('stickBottom:true'));
});

test('whenReady：多次调用只跑一次 bootstrap', async () => {
    const {boot, calls} = makeEnv();
    const first = boot.whenReady();
    const second = boot.whenReady();
    assert.equal(first, second, '必须共用同一个 Promise');
    await first;
    assert.equal(calls.filter((c) => c === 'read').length, 1);
});

test('热重读：2s 内新鲜 / legacy 模式 / 世代失效 → 都不读盘', async () => {
    for (const opts of [{writer: {fresh: true}}, {writer: {useDisk: false}}, {writer: {readCurrent: false}}]) {
        const {boot, calls} = makeEnv(opts);
        await boot.whenReady();
        calls.length = 0;
        await boot.reload();
        assert.ok(!calls.includes('read'), '闸没拦住：' + JSON.stringify(opts));
    }
});

test('热重读：写队列排空期间又有保存 → 放弃这次快照', async () => {
    const {boot, calls, state, writer} = makeEnv();
    await boot.whenReady();
    calls.length = 0;
    const replaced = state.config;
    // 第一次 mutationVersion 取 1，waitForWrites 后变成 2
    let n = 0;
    writer.mutationVersion = () => (n++ === 0 ? 1 : 2);
    await boot.reload();
    assert.ok(!calls.includes('read'), '排空期间有新保存就该整次放弃');
    assert.equal(state.noteReloadedArgs, null, '没读盘就不该重写基线');
    assert.equal(state.config, replaced, 'config 对象不许被换掉');
});

test('热重读：正常 → 替换、基线用原文、解除 sealed、刷新视图', async () => {
    const {boot, calls, state, writer} = makeEnv();
    await boot.whenReady();
    calls.length = 0;
    await boot.reload();
    assert.equal(state.config.normalized, true);
    assert.deepEqual(state.noteReloadedArgs, {config: state.config, text: '{"disk":true}'});
    assert.ok(calls.includes('setSealedBroken:false'), '读成功说明当前环境能解，解除留档待办');
    assert.ok(calls.includes('applyLoaded'));
});

test('热重读：当前视图会话仍在 → 把 active 写回本工作区条目，不跟随磁盘值', async () => {
    const {boot, calls} = makeEnv({lastRendered: 'viewing1', activeId: 'other-window', list: [{id: 'viewing1'}]});
    await boot.whenReady();
    calls.length = 0;
    await boot.reload();
    assert.ok(calls.includes('rememberActive:wk:viewing1'), '别的窗口的指向不能把本窗口视图偷走');
});

test('热重读：视图会话已被删 → 不写回，交给磁盘值走既有兜底', async () => {
    const {boot, calls} = makeEnv({lastRendered: 'gone', activeId: 'gone', list: [{id: 's1'}]});
    await boot.whenReady();
    calls.length = 0;
    await boot.reload();
    assert.ok(!calls.some((c) => c.startsWith('rememberActive')));
});

test('热重读：adopt 换了会话才重绘', async () => {
    const yes = makeEnv({adoptReturns: true});
    await yes.boot.whenReady();
    yes.calls.length = 0;
    await yes.boot.reload();
    assert.ok(yes.calls.includes('refreshSessionUI'));

    const no = makeEnv({adoptReturns: false});
    await no.boot.whenReady();
    no.calls.length = 0;
    await no.boot.reload();
    assert.ok(!no.calls.includes('refreshSessionUI'));
});

test('热重读：磁盘内容为空 → 不替换内存配置', async () => {
    const {boot, calls, state} = makeEnv({readText: ''});
    await boot.whenReady();
    calls.length = 0;
    await boot.reload();
    assert.equal(state.config.marker, 'mem');
    assert.ok(!calls.includes('replace'));
});

test('热重读：遇密文错误 → 也要置 sealed 标记（否则下次保存直接覆盖密文）', async () => {
    const {boot, calls} = makeEnv({readThrows: new Error('AI_CONFIG_SEALED: nope')});
    // 首次读盘就会失败并置标记；这里清空记录后单独验证「重读失败也要置」
    await boot.whenReady();
    calls.length = 0;
    await boot.reload();
    assert.ok(calls.includes('setSealedBroken:true'));
});
