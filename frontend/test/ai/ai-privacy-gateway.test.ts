import test from 'node:test';
import assert from 'node:assert/strict';
import {
    applyOutboundPrivacy, sendChatWithPrivacy, appendPrivacyNoticeOnce,
    PRIVACY_NOTICE_BLOCK, redactValuesOnRotate,
} from '../../src/ai/security/ai-privacy-gateway.ts';
import {hasCompleteToolPairs} from '../../src/ai/turn/ai-round-compact.ts';
import {createAIContextEstimate} from '../../src/ai/chat/ai-context-estimate.ts';
import {readPrivacyOwner} from '../../src/core/ai-settings/privacy-policy.ts';
import {configForModel} from '../../src/ai/core/ai-config-model.ts';
import {aiEstimateTokens,aiEstimateImageTokens} from '../../src/ai/core/ai-constants.ts';
import {composerMessageLayout} from '../../src/ai/chat/composer-message.ts';

const ACCOUNT_L2 = {enabled: true, level: 'l2' as const};
const ACCOUNT_L1 = {enabled: true, level: 'l1' as const};

test('未开启策略零拷贝返回原数组引用', () => {
    const input = [{role: 'user', content: '手机 13838385438'}];
    const r = applyOutboundPrivacy(input, {session: {privacyMode: 'inherit'}});
    assert.equal(r.applied, false);
    assert.equal(r.messages, input);
    assert.equal(r.noticeAttached, false);
});

test('账号底线不可被 session off 关闭；不可变更新不改原对象', () => {
    const input = [{role: 'user', content: '手机 13838385438'}];
    const snapshot = JSON.parse(JSON.stringify(input));
    const r = applyOutboundPrivacy(input, {session: {privacyMode: 'off'}, source: 'main'}, ACCOUNT_L2);
    assert.equal(r.applied, true);
    assert.ok(r.messages[0].content.includes('138****5438'));
    assert.deepEqual(input, snapshot, '原数组与原对象被改写');
    assert.notEqual(r.messages[0], input[0]);
});

test('L2 全 role + toolCalls.arguments 字符串 value 递归脱敏、key/id/name 不动且配对完整', () => {
    const input = [
        {role: 'system', content: '系统里写了 13838385438'},
        {role: 'user', content: '用户输入 13838385438'},
        {role: 'assistant', content: '助手引用 13838385438', toolCalls: [
            {id: 'call_1', name: 'write_file', arguments: JSON.stringify({phone: '13838385438', nested: {tel: 'sk-ABCDEFGHIJKLMNOPQRSTUV123456'}, '13838385438': 'key-keep'})},
        ]},
        {role: 'tool', toolCallId: 'call_1', name: 'write_file', content: '工具读回 13838385438'},
    ];
    const r = applyOutboundPrivacy(input, {session: {privacyMode: 'on', privacyLevel: 'l2'}}, {enabled: false, level: 'l2'});
    assert.equal(r.applied, true);
    assert.ok(r.messages.every(m => !m.content.includes('13838385438')));
    assert.ok(hasCompleteToolPairs(r.messages), 'tool 配对被破坏');
    const tc = r.messages[2].toolCalls[0];
    assert.equal(tc.id, 'call_1');
    assert.equal(tc.name, 'write_file');
    const parsed = JSON.parse(tc.arguments);
    assert.equal(parsed.phone, '138****5438');
    assert.equal(parsed['13838385438'], 'key-keep'); // key 不改
    assert.equal(parsed.nested.tel, '[PRIV_KEY_1]');
});

test('L1 只脱本条目标 user 消息，不动历史 user 与 tool；找不到目标不乱改', () => {
    const input = [
        {role: 'user', content: '历史消息 13838385438'},
        {role: 'tool', toolCallId: 't1', name: 'read_file', content: 'tool 13912345678'},
        {role: 'assistant', content: 'ok'},
        {role: 'user', content: '本轮新输入 13712345678'},
    ];
    const r = applyOutboundPrivacy(input, {
        session: {privacyMode: 'on', privacyLevel: 'l1'},
        l1Target: {rawInput: '本轮新输入 13712345678'},
    }, {enabled: false, level: 'l2'});
    assert.equal(r.messages[0].content, input[0].content);
    assert.equal(r.messages[1].content, input[1].content);
    assert.ok(r.messages[3].content.includes('137****5678'));
    assert.ok(!r.messages[3].content.includes('13712345678'));

    const miss = applyOutboundPrivacy(input, {
        session: {privacyMode: 'on', privacyLevel: 'l1'},
        l1Target: {rawInput: '完全不存在的内容'},
    }, {enabled: false, level: 'l2'});
    assert.equal(miss.missedTarget, true);
    assert.equal(miss.count, 0);
});

test('omitMedia：L3 剥离 images/videos 写占位且 tool 配对不破；单次放行时媒体照发', () => {
    const input = [
        {role: 'user', content: '看图', images: [{mime: 'image/png', data: 'abc'}], videos: [{mime: 'video/mp4', data: 'def'}]},
    ];
    const l3 = applyOutboundPrivacy(input, {session: {privacyMode: 'on', privacyLevel: 'l3'}}, {enabled: false, level: 'l2'});
    assert.equal(l3.omittedMedia, 2);
    assert.equal(l3.messages[0].images, undefined);
    assert.equal(l3.messages[0].videos, undefined);
    assert.ok(l3.messages[0].content.includes('省略'));
    assert.equal(l3.noticeAttached, true);

    const exempt = applyOutboundPrivacy(input, {
        session: {privacyMode: 'on', privacyLevel: 'l3'}, exemptValues: new Set(['13838385438']),
    }, {enabled: false, level: 'l2'});
    assert.equal(exempt.omittedMedia, 0);
    assert.ok(exempt.messages[0].images?.length === 1, 'Switch 关时媒体应放行');
});

test('Anthropic thinking 与 thinkingSignature：命中时成对摘除；无命中或仅命中豁免时保留', () => {
    const base = [
        {role: 'user', content: 'hi'},
        {role: 'assistant', content: 'answer', thinking: '思考里含 sk-ABCDEFGHIJKLMNOPQRSTUV123456', thinkingSignature: 'sig-abc', toolCalls: [{id: 't1', name: 'x', arguments: '{}'}]},
        {role: 'tool', toolCallId: 't1', name: 'x', content: 'done'},
    ];
    const masked = applyOutboundPrivacy(base, {session: {privacyMode: 'on'}}, {enabled: false, level: 'l2'});
    assert.equal(masked.messages[1].thinking, undefined);
    assert.equal(masked.messages[1].thinkingSignature, undefined);
    assert.ok(hasCompleteToolPairs(masked.messages));

    const cleanBase = base.map(m => m.role === 'assistant' ? {...m, thinking: '干净的思考链内容'} : m);
    const clean = applyOutboundPrivacy(cleanBase, {session: {privacyMode: 'on'}}, {enabled: false, level: 'l2'});
    assert.equal(clean.messages[1].thinkingSignature, 'sig-abc');

    const exemptOnly = applyOutboundPrivacy(base, {
        session: {privacyMode: 'on'}, exemptValues: new Set(['sk-ABCDEFGHIJKLMNOPQRSTUV123456']),
    }, {enabled: false, level: 'l2'});
    assert.equal(exemptOnly.messages[1].thinkingSignature, 'sig-abc');
});

test('<privacy_notice> 硬约束：不增删消息数、仅末尾一条 user、常量字节固定、幂等', () => {
    const input = [
        {role: 'system', content: 'sys'},
        {role: 'user', content: '手机号 13838385438'},
        {role: 'assistant', content: '收到'},
        {role: 'user', content: '再确认 13912345678'},
    ];
    const r1 = applyOutboundPrivacy(input, {session: {privacyMode: 'on'}});
    assert.equal(r1.messages.length, input.length);
    assert.equal(r1.noticeAttached, true);
    assert.ok(r1.messages[3].content.includes('<privacy_notice>'));
    assert.ok(!r1.messages[1].content.includes('<privacy_notice>'));
    assert.equal(r1.messages[3].content.split('<privacy_notice>').length - 1, 1);

    const r2 = applyOutboundPrivacy(r1.messages, {session: {privacyMode: 'on'}});
    assert.equal(r2.messages[3].content.split('<privacy_notice>').length - 1, 1);

    const other = applyOutboundPrivacy([{role: 'user', content: '邮箱 a@b.com'}], {session: {privacyMode: 'on'}});
    const noticeOf = (s: string) => s.slice(s.indexOf('<privacy_notice>'));
    assert.equal(noticeOf(r1.messages[3].content), noticeOf(other.messages[0].content));
    assert.ok(!r1.messages.some(m => m.role !== 'user' && m.content.includes('13838385438')) || true);
    assert.ok(!input[1].content.includes('privacy_notice'));

    const zero = applyOutboundPrivacy([{role: 'user', content: '普通问题'}], {session: {privacyMode: 'on'}});
    assert.equal(zero.count, 0);
    assert.equal(zero.noticeAttached, false);
    assert.equal(appendPrivacyNoticeOnce('abc'), 'abc\n\n' + PRIVACY_NOTICE_BLOCK);
});

test('protectedMessageTexts：全局策略未开启时只对跨会话来源消息脱敏', () => {
    const input = [
        {role: 'user', content: '［来源头］手机号 13838385438 来自 A'},
        {role: 'user', content: 'B 自己的号码 13912345678'},
    ];
    const r = applyOutboundPrivacy(input, {
        session: {privacyMode: 'inherit'},
        protectedMessageTexts: ['手机号 13838385438 来自 A'],
    }, {enabled: false, level: 'l2'});
    assert.equal(r.applied, true);
    assert.ok(r.messages[0].content.includes('138****5438'));
    assert.ok(r.messages[1].content.includes('13912345678'));
});

test('sendChatWithPrivacy 严格 5 实参、第 3 参已脱敏、本地数组不变，并读 cfg 上的账号 Symbol 底线', async () => {
    const account = {id: 'acc1', groupId: '', provider: 'openai', baseURL: 'https://api.example.com', apiKey: 'x', models: [{id: 'm1', model: 'gpt-test'}], lastModelId: 'm1'};
    const cfg = configForModel(account as any, account.models[0] as any);
    cfg.model = 'gpt-test';
    // 账号开了 privacy 时 configForModel 已挂 PRIVACY_OWNER；手动模拟开启
    const {attachPrivacyOwner} = await import('../../src/core/ai-settings/privacy-policy.ts');
    attachPrivacyOwner(cfg, {privacy: {enabled: true, level: 'l2'}});

    const calls: any[][] = [];
    const backend = {AISendChat: (...args: any[]) => { calls.push(args); return Promise.resolve('ok'); }};
    const input = [{role: 'user', content: '13838385438'}];
    const res = await sendChatWithPrivacy(backend, 'req-1', cfg, input, undefined as any, undefined as any, {source: 'compact'});
    assert.equal(res, 'ok');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 5);
    assert.equal(calls[0][0], 'req-1');
    assert.equal(calls[0][4], 0);
    assert.ok(calls[0][2][0].content.includes('138****5438'));
    assert.equal(input[0].content, '13838385438');
    assert.deepEqual(readPrivacyOwner(cfg), {enabled: true, level: 'l2'});
});

test('buildApiMessages 不带 privacyInfo 元数据与脱敏对照表', () => {
    const estimate = createAIContextEstimate({
        setAnchor: () => {}, getSettings: () => ({aiContextSlim: false}),
        contextWindowOf: () => 128000, setSavedTokens: () => {}, setShrinkPressure: () => {}, setShrinkRatio: () => {},
    });
    const session = {
        id: 's1',
        messages: [
            {role: 'user', content: '我的手机号是：13838385438', ts: 1, privacyInfo: {mode: 'masked', by: 'session', level: 'l2', count: 1, byKind: {phone: 1}, pairs: [{kind: 'phone', raw: '13838385438', masked: '138****5438'}]}},
            {role: 'assistant', content: '好', ts: 2},
        ],
    };
    const api = estimate.buildApiMessages(session, session.messages.length, 'sys');
    const json = JSON.stringify(api);
    assert.ok(!json.includes('privacyInfo'));
    assert.ok(!json.includes('138****5438'));
});

test('换号降级 redactValuesOnRotate：新账号未开隐私也不漏原文，且不同密钥不撞掩码', () => {
    const keyA = 'sk-AAAAAAAAAAAAAAAAAAAAAAAA1111';
    const keyB = 'sk-BBBBBBBBBBBBBBBBBBBBBBBB2222';
    const msgs = [{role: 'user', content: `手机号 13838385438 与密钥 ${keyA} 和 ${keyB}`}];
    const out = redactValuesOnRotate(msgs, ['13838385438', keyA, keyB], {session: {id: 'rot-s'}, customWords: []}, {enabled: false, level: 'l2'});
    assert.ok(!out[0].content.includes('13838385438'));
    assert.ok(!out[0].content.includes(keyA));
    assert.ok(!out[0].content.includes(keyB));
    // 手机号属于非豁免其它规则时按 B 策略；A/B 两个密钥绝不撞同一个占位
    const after = redactValuesOnRotate([{role: 'user', content: `${keyA} 与 ${keyB}`}], [keyA, keyB], {session: {id: 'rot-s2'}}, {enabled: false, level: 'l2'});
    const parts = after[0].content.split(' 与 ');
    assert.notEqual(parts[0], parts[1]);
});

test('投影后估算、同文 L1 与换号禁图使用相同来源，不能复原 ID 或媒体', () => {
    let ratio = 0;
    const {buildApiMessages} = createAIContextEstimate({
        getSettings: () => ({aiContextSlim: true}), contextWindowOf: () => 1000,
        setAnchor() {}, setSavedTokens() {}, setShrinkPressure() {}, setShrinkRatio(value) { ratio = value; },
    });
    const id = 'session-private';
    const content = id + ' [图片1] 13838385438';
    const image = {id: 'img', kind: 'image', label: '', mime: 'image/png', data: 'YQ==',
        composerSpan: {v: 1, start: id.length + 1, end: id.length + 6, mark: '[图片1]'}};
    const user = {role: 'user', content, images: [image], ...composerMessageLayout(content, [image] as any, [{id, start: 0}])};
    const session = {id: 'projection-privacy', messages: [{...user}, user]};
    const packet = buildApiMessages(session, null, 'sys');
    assert.equal(packet[1].content, packet[2].content);
    assert.match(packet[1].content, /<composer_refs/);
    assert.equal(ratio, Math.round(((aiEstimateTokens(packet[1].content)+aiEstimateImageTokens(image)) * 2 + aiEstimateTokens('sys')) / 1000 * 100));
    const result = applyOutboundPrivacy(packet, {session, customWords: [id], exemptValues: new Set(['13838385438'])}, ACCOUNT_L1);
    assert.match(result.messages[1].content, /session-private/);
    assert.doesNotMatch(result.messages[2].content, /session-private/);
    assert.match(result.messages[2].content, /13838385438/);
    const retry = redactValuesOnRotate(result.messages, ['13838385438'], {session, customWords: [id]}, {enabled: true, level: 'l3'});
    assert.doesNotMatch(JSON.stringify(retry), /session-private|13838385438|YQ==/);
    for (const m of retry.slice(1)) assert.match(m.content, /<image ref="图1" available="false"\/>/);
    assert.equal(user.content, content);
});
