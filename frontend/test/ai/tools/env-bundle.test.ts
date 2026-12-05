// env-bundle：环境变量两工具（T1 抽出）。值永不出现在对话里是这一族的硬约束。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createEnvToolHandlers} from '../../../src/ai/tools/bundles/env-bundle.ts';

function make(opts) {
    const o = opts || {};
    const log = {set: [], asked: []};
    const handlers = createEnvToolHandlers({
        listEnvVarsForAI: async () => o.vars || [],
        requestEnvCreation: async (session, msg, info) => {
            log.asked.push(info);
            return o.decision || {approved: false, cancelled: false};
        },
        backend: {
            GetEnvVars: o.snap === undefined ? async () => ({vars: []}) : async () => o.snap,
            SetEnvVars: async (list) => { if (o.saveFails) throw new Error('disk full'); log.set.push(list); },
        },
    });
    return {handlers, log};
}

test('list：空列表给出可行下一步；有值只显示名称/描述/启用态', async () => {
    const empty = await make({vars: []}).handlers.env_list({}, {});
    assert.match(empty, /尚未配置任何环境变量/);
    const {handlers} = make({vars: [{name: 'A', description: '甲', enabled: false}, {name: 'B', enabled: true}]});
    const out = await handlers.env_list({}, {});
    assert.match(out, /- A — 甲（未启用，不注入）/);
    assert.match(out, /- B\n|^- B$/m);
    assert.equal(/secret/i.test(out), false, '值不该出现在输出里');
});

test('create：变量名非法直接拒绝（POSIX 标识符）', async () => {
    const {handlers} = make({});
    await assert.rejects(() => handlers.env_create({name: '1 bad'}, {session: {}, toolMessage: {}}), /变量名无效/);
});

test('create：重名按大小写不敏感判重，返回已存在而不是覆盖', async () => {
    const {handlers, log} = make({vars: [{name: 'Path', enabled: false}]});
    const out = await handlers.env_create({name: 'path', description: 'd'}, {session: {}, toolMessage: {}});
    assert.match(out, /已存在（当前未启用）/);
    assert.equal(log.asked.length, 0, '已存在就不该弹审批');
});

test('create：用户放弃 / 没填值 / 取消三种出口各有文案', async () => {
    const give = await make({decision: {approved: false, cancelled: false}}).handlers.env_create({name: 'A'}, {session: {}, toolMessage: {}});
    assert.match(give, /放弃了变量创建/);
    const cancel = await make({decision: {approved: false, cancelled: true}}).handlers.env_create({name: 'A'}, {session: {}, toolMessage: {}});
    assert.match(cancel, /已停止生成/);
    const blank = await make({decision: {approved: true, value: ''}}).handlers.env_create({name: 'A'}, {session: {}, toolMessage: {}});
    assert.match(blank, /没有填写变量值/);
});

test('create：保存时追加到现有列表末尾，失败把审批卡置 failed', async () => {
    const {handlers, log} = make({decision: {approved: true, value: 'v1'}, snap: {vars: [{name: 'X', value: '1', enabled: true}]}});
    const out = await handlers.env_create({name: 'Y', description: 'd'}, {session: {}, toolMessage: {}});
    assert.equal(log.set[0].length, 2);
    assert.deepEqual(log.set[0][1], {name: 'Y', value: 'v1', description: 'd', enabled: true});
    assert.match(out, /已创建环境变量 Y（d）/);

    const msg: any = {};
    const failing = make({decision: {approved: true, value: 'v'}, saveFails: true});
    await assert.rejects(() => failing.handlers.env_create({name: 'Z'}, {session: {}, toolMessage: msg}), /保存环境变量失败/);
    assert.equal(msg.envAsk, undefined, '没有 envAsk 时不该抛别的错');
});
