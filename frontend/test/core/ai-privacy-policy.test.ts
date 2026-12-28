import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeAccountPrivacy,
    normalizeSessionPrivacyMode,
    normalizePrivacyLevel,
    normalizePrivacyKinds,
    isPrivacyKindEnabled,
    setPrivacyKindEnabled,
    disabledKindsFromMap,
    inspectCustomWords,
    normalizeCustomWords,
    resolveEffectivePrivacy,
    attachPrivacyOwner,
    readPrivacyOwner,
    PRIVACY_OWNER,
} from '../../src/core/ai-settings/privacy-policy.ts';

test('normalizeAccountPrivacy 脏值兜底', () => {
    assert.deepEqual(normalizeAccountPrivacy(undefined), {enabled: false, level: 'l2'});
    assert.deepEqual(normalizeAccountPrivacy('yes'), {enabled: false, level: 'l2'});
    assert.deepEqual(normalizeAccountPrivacy({enabled: 1, level: -3}), {enabled: false, level: 'l2'});
    assert.deepEqual(normalizeAccountPrivacy({enabled: true, level: 'l1'}), {enabled: true, level: 'l1'});
    assert.equal(normalizeSessionPrivacyMode('weird'), 'inherit');
    assert.equal(normalizePrivacyLevel('l3'), 'l3');
});

test('resolveEffectivePrivacy 覆盖 §5.1 全部组合', () => {
    // 未开启 + inherit / on / off
    assert.equal(resolveEffectivePrivacy({accountPrivacy: {enabled: false, level: 'l2'}, sessionMode: 'inherit'}).active, false);
    assert.deepEqual(resolveEffectivePrivacy({accountPrivacy: {enabled: false, level: 'l2'}, sessionMode: 'on', sessionLevel: 'l1'}), {active: true, level: 'l1', source: 'session', mediaOmit: false});
    assert.equal(resolveEffectivePrivacy({sessionMode: 'off'}).active, false);
    // 账号开 + inherit
    assert.deepEqual(resolveEffectivePrivacy({accountPrivacy: {enabled: true, level: 'l2'}, sessionMode: 'inherit'}), {active: true, level: 'l2', source: 'account', mediaOmit: false});
    // 账号开 L1 + 会话 on L2 取严
    const both = resolveEffectivePrivacy({accountPrivacy: {enabled: true, level: 'l1'}, sessionMode: 'on', sessionLevel: 'l2'});
    assert.equal(both.level, 'l2');
    assert.equal(both.source, 'both');
    // 账号开 + 会话 off 不可关底线
    const forced = resolveEffectivePrivacy({accountPrivacy: {enabled: true, level: 'l2'}, sessionMode: 'off'});
    assert.equal(forced.active, true);
    assert.equal(forced.accountForced, true);
});

test('privacyKinds 归一与 isPrivacyKindEnabled / disabledKindsFromMap', () => {
    const raw = {phone: false, bank_card: true, unknown_kind: false, email: 'no'};
    const norm = normalizePrivacyKinds(raw);
    assert.deepEqual(norm, {phone: false}); // bank_card 默认 true 收敛删除
    assert.equal(isPrivacyKindEnabled('phone', norm), false);
    assert.equal(isPrivacyKindEnabled('bank_card', norm), true);
    assert.deepEqual([...disabledKindsFromMap(norm)], ['phone']);
    assert.equal(setPrivacyKindEnabled({phone: false}, 'phone', true).phone, undefined);
});

test('自定义词归一与忽略计数', () => {
    const {words, ignored} = inspectCustomWords('张三\n\n张\n张三\n短\n');
    assert.deepEqual(words, ['张三']);
    assert.equal(ignored, 3);
    assert.deepEqual(normalizeCustomWords(['机密代号X']), ['机密代号X']);
});

test('attachPrivacyOwner：Symbol 可枚举浅拷贝保留、JSON.stringify 忽略', () => {
    const cfg = attachPrivacyOwner({model: 'gpt'}, {privacy: {enabled: true, level: 'l1'}});
    assert.deepEqual(readPrivacyOwner({...cfg}), {enabled: true, level: 'l1'});
    assert.equal(JSON.stringify(cfg).includes(PRIVACY_OWNER.description || 'cadt'), false);
    assert.equal(JSON.stringify(cfg), '{"model":"gpt"}');
    assert.deepEqual(readPrivacyOwner({model: 'x'}), {enabled: false, level: 'l2'});
});
