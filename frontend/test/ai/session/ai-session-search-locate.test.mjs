// ai-session-search-locate.test.mjs：全局搜索跳转的真实入口回归（第一批）。
//
// 入口是 main.ts 的 openAISessionHit —— 搜索实际调用的就是它，不是某个复刻的辅助函数。
// 这里从源码取出该函数体，在最小桩上执行；定位动作直接用生产模块
// createAISessionWorkspaceNav.locateMessage，才能证明「另一会话也有相同下标」时不会跨会话高亮。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createAISessionWorkspaceNav} from '../../../src/ai/session/ai-session-workspace-nav.ts';

const mainSource = readFileSync(new URL('../../../src/main.ts', import.meta.url), 'utf8');
const start = mainSource.indexOf('async function openAISessionHit(');
const end = mainSource.indexOf('\nconst jsonQuery = createJsonQuery(', start);
assert.ok(start >= 0 && end > start, '找不到 openAISessionHit');
// Node 原生类型剥离不适用于 new Function 的字符串，签名上的 : any 就地去掉。
const entrySource = mainSource.slice(start, end).replace('hit: any', 'hit');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return {promise, resolve, reject};
}

function makeEnv() {
    const current = {id: 'A', messages: [{_mid: 'mA0'}, {}, {_mid: 'tail'}]};
    const target = {id: 'B', messages: [{_mid: 'mB0'}, {_mid: 'mB1'}, {}]};
    const byId = new Map([[current.id, current], [target.id, target], ['owner', {id: 'owner', messages: []}]]);
    const jumps = [];
    const flashes = [];
    const opened = [];
    const workspaceNav = createAISessionWorkspaceNav({
        el: {input: null},
        open: () => {},
        sessions: {
            list: () => [...byId.values()],
            activeId: () => current.id,
            current: () => current,
            visible: () => [...byId.values()],
        },
        workspacePath: () => '',
        windowWorkspace: () => '',
        isMultiWorkspace: () => false,
        actions: {
            jumpToMessage: (index) => { jumps.push(index); return true; },
            switchTo: () => {},
            reveal: () => {},
            setActive: () => {},
            invalidatePendingSwitch: () => {},
            saveConfig: () => {},
            renderList: () => {},
            syncActiveUi: () => {},
            newNoWorkspace: () => {},
        },
    });
    const state = {detail: null, switchCalls: []};
    const aiPanel = {
        open(force) { opened.push(force); },
        // 保留公共桥，兼容老入口的桩场景
        async bridgeSwitchSession(id) {
            state.switchCalls.push(id);
            return {id: 'A', title: 'A'};
        },
        // 搜索实际使用的判别桥
        async bridgeSwitchSessionDetailed(id) {
            state.switchCalls.push(id);
            if (typeof state.detail === 'function') return state.detail(id);
            return state.detail;
        },
        bridgeLocateMessage(mid, liveIndex, sessionId) {
            return workspaceNav.locateMessage(mid, liveIndex, sessionId);
        },
    };
    const openAISessionHit = new Function('aiPanel', 'flash', entrySource + '\nreturn openAISessionHit;')(
        aiPanel,
        (message, isError) => flashes.push([message, !!isError]),
    );
    return {openAISessionHit, aiPanel, state, byId, current, target, jumps, flashes, opened, workspaceNav};
}

const hit = {sessionId: 'B', mid: 'mB1', liveIndex: 1, title: 'B 会话'};

test('A → 未加载 B：等待桥时才定位，mid 命中的是 B 的下标 1（A 的同一槽是空的）', async () => {
    const env = makeEnv();
    const gate = deferred();
    env.state.detail = async () => {
        await gate.promise;
        env.current.id = 'B'; // 导航落地后 currentSession 跟着变
        return {outcome: 'local', id: 'B', title: 'B 会话'};
    };
    let settled = false;
    const pending = env.openAISessionHit(hit).then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settled, false, '桥还在等补水，搜索入口不能提前返回');
    assert.deepEqual(env.jumps, [], '等待期间不许按当下的 A 定位');
    gate.resolve();
    await pending;
    assert.deepEqual(env.jumps, [1], '补水完成后定位 B 的下标 1');
    assert.deepEqual(env.flashes, [], '真正打开不需要「未能定位」提示');
    assert.deepEqual(env.opened, [true]);
});

test('被抢占 / 外窗交接 / 支线母会话 / 补水失败：一律不跨会话高亮，也不虚报已打开', async () => {
    const outcomes = [
        {outcome: 'stale', id: 'B'},
        {outcome: 'window', id: 'A'},
        {outcome: 'missing', id: 'B'},
        {outcome: 'hydrate', id: 'B', reason: '磁盘坏了'},
        {outcome: 'local', id: 'owner'}, // 支线重定向，实际落到母会话
    ];
    for (const outcome of outcomes) {
        const env = makeEnv();
        env.state.detail = async () => outcome;
        await env.openAISessionHit(hit);
        assert.deepEqual(env.jumps, [], outcome.outcome + ' 不应定位');
        assert.deepEqual(env.flashes, [], outcome.outcome + ' 不应报「已打开」');
    }
});

test('本次确实打开 B 但 mid 找不到：沿用原有「未能定位」反馈', async () => {
    const env = makeEnv();
    env.state.detail = async () => {
        env.current.id = 'B';
        return {outcome: 'local', id: 'B', title: 'B 会话'};
    };
    await env.openAISessionHit({...hit, mid: 'gone', liveIndex: 99});
    assert.deepEqual(env.jumps, []);
    assert.equal(env.flashes.length, 1);
    assert.match(env.flashes[0][0], /已打开会话「B 会话」，未能定位到该消息/);
});

test('公共桥兼容：没有 detailed 时按实际落点比对，落到别的会话就不定位', async () => {
    const env = makeEnv();
    delete env.aiPanel.bridgeSwitchSessionDetailed;
    await env.openAISessionHit(hit);
    assert.deepEqual(env.state.switchCalls, ['B'], '仍走 bridgeSwitchSession');
    assert.deepEqual(env.jumps, [], '公共桥返回 A，不能当成打开了 B');
    assert.deepEqual(env.flashes, []);
});
