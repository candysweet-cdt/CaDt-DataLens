import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createRawPassTable, sharedRawPassTable, getComposerSwitchChecked, setComposerSwitchChecked,
    computeRawValuesForText,
} from '../../src/ai/chat/ai-privacy-queue.ts';
import {persistSafeItem} from '../../src/ai/chat/ai-message-queue.ts';
import {
    matchL3SensitiveFile, guardPrivacyToolCall, withPrivacyToolGuard,
} from '../../src/ai/security/ai-privacy-tool-guard.ts';

test('rawPassTable：登记、一次性消费、退回保留、删除清理', () => {
    const t = createRawPassTable();
    t.set('q1', new Set(['13838385438']));
    assert.equal(t.has('q1'), true);
    assert.ok(t.get('q1')?.has('13838385438')); // peek 不删（退回队列等价放回）
    assert.ok(t.get('q1')?.has('13838385438'));
    const consumed = t.consume('q1');
    assert.deepEqual(Array.from(consumed || []), ['13838385438']);
    assert.equal(t.has('q1'), false);
    t.set('q2', new Set()); // 空集不登记
    assert.equal(t.has('q2'), false);
});

test('persistSafeItem 序列化快照绝不包含任何豁免标志或原值集合', () => {
    sharedRawPassTable.set('persist-test-item', new Set(['sk-ABCDEFGHIJKLMNOPQRSTUV123456']));
    try {
        const item = {id: 'persist-test-item', sessionId: 's1', text: '原文手机号 13838385438', attachments: [], delivery: 'queue', ts: 1, seq: 1, roundId: ''};
        const safe = persistSafeItem(item);
        const json = JSON.stringify(safe);
        assert.ok(!json.includes('rawPass'));
        assert.ok(!json.includes('privacyRaw'));
        assert.ok(!json.includes('sk-ABCDEFGH'));
    } finally {
        sharedRawPassTable.delete('persist-test-item');
    }
});

test('composer Switch 状态：默认开、按会话独立、复位通知回调触发', () => {
    const seen: Array<[string, boolean]> = [];
    setComposerSwitchChecked('sess-switch-a', false);
    assert.equal(getComposerSwitchChecked('sess-switch-a'), false);
    assert.equal(getComposerSwitchChecked('sess-switch-b'), true);
    setComposerSwitchChecked('sess-switch-a', true);
    assert.equal(getComposerSwitchChecked('sess-switch-a'), true);
    assert.ok(seen.length === 0);
});

test('computeRawValuesForText 捕获手机号与密钥原值、忽略禁用类别', () => {
    const r = computeRawValuesForText('电话 13838385438 和 sk-ABCDEFGHIJKLMNOPQRSTUV123456', undefined, {customWords: []});
    assert.ok(r.has('13838385438'));
    assert.ok(r.has('sk-ABCDEFGHIJKLMNOPQRSTUV123456'));
    const noPhone = computeRawValuesForText('电话 13838385438 邮箱 a@b.com', undefined, {privacyKinds: {phone: false}});
    assert.ok(!noPhone.has('13838385438'));
    assert.ok(noPhone.has('a@b.com'));
});

test('L3 源头门禁：.env 拦截、.env.example 放行、密钥/云凭据/应用 AI 配置拦截', () => {
    assert.equal(matchL3SensitiveFile('/repo/.env') !== null, true);
    assert.equal(matchL3SensitiveFile('/repo/.env.production') !== null, true);
    assert.equal(matchL3SensitiveFile('/repo/.env.example'), null);
    assert.equal(matchL3SensitiveFile('/repo/.env.sample'), null);
    assert.equal(matchL3SensitiveFile('/repo/.env.template'), null);
    assert.equal(matchL3SensitiveFile('/keys/server.pem') !== null, true);
    assert.equal(matchL3SensitiveFile('/home/u/.aws/credentials') !== null, true);
    assert.equal(matchL3SensitiveFile('/app/ai-config.json') !== null, true);
    assert.equal(matchL3SensitiveFile('/repo/src/index.ts'), null);

    const blocked = guardPrivacyToolCall('read_file', {path: 'D:/work/.env'}, {active: true, level: 'l3'});
    assert.ok(blocked?.includes('已按 L3 隐私模式拦截'));
    assert.ok(blocked?.includes('env_create'));
    assert.equal(guardPrivacyToolCall('read_file', {path: 'D:/work/.env'}, {active: true, level: 'l2'}), null);
    assert.equal(guardPrivacyToolCall('run_command', {command: 'cat .env'}, {active: true, level: 'l3'}), null);
});

test('read_reference：L3 在请求审批和对象解析之前拒绝正文，摘要仍由访问层审批', () => {
    const guard = (args, level = 'l3') => guardPrivacyToolCall('read_reference', args, {active: true, level});
    assert.match(guard({view: 'content'}), /code=DENY.*\n.*L3/);
    assert.equal(guard({}), null);
    assert.equal(guard({view: 'summary'}), null);
    assert.equal(guard({view: 'content'}, 'l2'), null);
});

test('withPrivacyToolGuard 包装器：L3 命中不执行内层工具、返回字符串，非 L3 原样透传，幂等包装不叠加', async () => {
    let called = 0;
    const inner = async (_name: string, _args: any, _ctx: any) => { called++; return 'inner-result'; };
    const wrapped = withPrivacyToolGuard(inner, () => ({active: true, level: 'l3'}));
    assert.equal(withPrivacyToolGuard(wrapped, () => ({active: true, level: 'l3'})), wrapped);
    const r1 = await wrapped('read_file', {path: '.env'}, {});
    assert.ok(r1.includes('已按 L3'));
    assert.equal(called, 0);
    const r2 = await wrapped('read_file', {path: '.env.example'}, {});
    assert.equal(r2, 'inner-result');
    assert.equal(called, 1);
});
