import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeProfile, normalizeAIConfig, cloneProfileForGroup} from '../../src/ai/config/ai-config-normalize.ts';
import {
    applyAccountSave, accountEditView, readPageField, writePageField, type PageConfigView,
} from '../../src/core/ai-settings/page-fields.ts';
import {syncGroupFromAccountInConfig} from '../../src/core/ai-settings/model-list-ops.ts';
import {buildSessionMeta, messageFingerprint, serializeSessionMessage, encodeMessageEvent} from '../../src/ai/session/ai-session-store.ts';
import {normalizeSession} from '../../src/ai/session/ai-session-normalize.ts';
import {forkSettings} from '../../src/ai/session/ai-session-fork.ts';
import {normalizeMessage} from '../../src/ai/chat/ai-message-normalize.ts';
import {configForModel, withOpencodeSessionHeader} from '../../src/ai/core/ai-config-model.ts';
import {readPrivacyOwner} from '../../src/core/ai-settings/privacy-policy.ts';

test('normalizeProfile 开启保留 privacy、关闭不写 privacy 键，clone 进组继承', () => {
    const on = normalizeProfile({id: 'p1', name: 'A', models: [{model: 'm1'}], privacy: {enabled: true, level: 'l1'}}, 0);
    assert.deepEqual(on?.privacy, {enabled: true, level: 'l1'});
    const off = normalizeProfile({id: 'p2', name: 'B', privacy: {enabled: false, level: 'l3'}}, 0);
    assert.equal('privacy' in off!, false);
    const cloned = cloneProfileForGroup(on, 'g1');
    assert.deepEqual(cloned?.privacy, {enabled: true, level: 'l1'});
});

test('applyAccountSave 缺省保留、显式 false 删键、显式 true 落等级；accountEditView 回填', () => {
    const raw: any = {profiles: [{id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', models: [{id: 'm1', model: 'gpt'}], lastModelId: 'm1', privacy: {enabled: true, level: 'l2'}}]};
    assert.equal(applyAccountSave(raw, {id: 'a1', name: 'A2', provider: 'openai', baseURL: 'https://x'}).ok, true);
    assert.deepEqual(raw.profiles[0].privacy, {enabled: true, level: 'l2'}); // 缺省未抹掉
    assert.equal(accountEditView(raw, 'a1')?.privacyEnabled, true);
    assert.equal(accountEditView(raw, 'a1')?.privacyLevel, 'l2');

    assert.equal(applyAccountSave(raw, {id: 'a1', name: 'A2', provider: 'openai', baseURL: 'https://x', privacyEnabled: true, privacyLevel: 'l1'}).ok, true);
    assert.deepEqual(raw.profiles[0].privacy, {enabled: true, level: 'l1'});

    assert.equal(applyAccountSave(raw, {id: 'a1', name: 'A2', provider: 'openai', baseURL: 'https://x', privacyEnabled: false}).ok, true);
    assert.equal('privacy' in raw.profiles[0], false);

    const newRaw: any = {profiles: []};
    assert.equal(applyAccountSave(newRaw, {name: 'N', provider: 'openai', baseURL: '', modelIds: ['gpt'], privacyEnabled: true, privacyLevel: 'l3'}).ok, true);
    assert.deepEqual(newRaw.profiles[0].privacy, {enabled: true, level: 'l3'});
});

test('syncGroupFromAccountInConfig 不同步 privacy', () => {
    const raw: any = {
        profileGroups: [{id: 'g1', name: 'G'}],
        profiles: [
            {id: 'a', name: 'A', groupId: 'g1', provider: 'openai', baseURL: 'https://a', privacy: {enabled: true, level: 'l3'}},
            {id: 'b', name: 'B', groupId: 'g1', provider: 'openai', baseURL: 'https://b'},
        ],
    };
    syncGroupFromAccountInConfig(raw, 'a');
    assert.equal(raw.profiles[0].baseURL, 'https://a');
    assert.equal(raw.profiles[1].baseURL, 'https://a');
    assert.equal('privacy' in raw.profiles[1], false);
});

test('page-fields 四个全局隐私字段读写往返与空值删键；normalizeAIConfig 运行时一致', () => {
    const raw: Record<string, unknown> = {};
    writePageField(raw, 'privacyKinds', {phone: false, bank_card: true, bogus: false});
    assert.deepEqual(raw.privacyKinds, {phone: false});
    const view = {} as PageConfigView;
    assert.deepEqual(readPageField(view, 'privacyKinds', raw), {phone: false});
    // 返回深拷贝：外部改返回值不绕过 writePageField
    (readPageField(view, 'privacyKinds', raw) as any).phone = true;
    assert.deepEqual(readPageField(view, 'privacyKinds', raw), {phone: false});

    writePageField(raw, 'privacyKinds', {phone: true});
    assert.ok(!('privacyKinds' in raw), '回归默认应删键');

    writePageField(raw, 'privacyCustomWords', '张三\n张\n机密代号\n张三');
    assert.deepEqual(raw.privacyCustomWords, ['张三', '机密代号']);
    assert.deepEqual(readPageField(view, 'privacyCustomWords', raw), ['张三', '机密代号']);
    writePageField(raw, 'privacyCustomWords', []);
    assert.ok(!('privacyCustomWords' in raw));

    writePageField(raw, 'privacyStyle', 'placeholder');
    writePageField(raw, 'privacyMediaMode', 'omit');
    assert.equal(readPageField(view, 'privacyStyle', raw), 'placeholder');
    assert.equal(readPageField(view, 'privacyMediaMode', raw), 'omit');

    const norm = normalizeAIConfig({privacyKinds: {phone: false}, privacyCustomWords: ['张三'], privacyStyle: 'placeholder', privacyMediaMode: 'omit'});
    assert.deepEqual(norm.privacyKinds, {phone: false});
    assert.deepEqual(norm.privacyCustomWords, ['张三']);
    assert.equal(norm.privacyStyle, 'placeholder');
    assert.equal(norm.privacyMediaMode, 'omit');
});

test('会话 meta privacyMode 三态落键、读回、新建默认与 fork 继承', () => {
    const s: any = {id: 's1', title: 'T', createdAt: 1, updatedAt: 2, messages: [], privacyMode: 'on', privacyLevel: 'l1'};
    const meta = buildSessionMeta(s);
    assert.equal(meta.privacyMode, 'on');
    assert.equal(meta.privacyLevel, 'l1');
    const restored = normalizeSession({...meta, messages: []})!;
    assert.equal(restored.privacyMode, 'on');
    assert.equal(restored.privacyLevel, 'l1');
    const forked = forkSettings(restored) as any;
    assert.equal(forked.privacyMode, 'on');
    assert.equal(forked.privacyLevel, 'l1');

    s.privacyMode = 'inherit';
    const meta2: any = buildSessionMeta(s);
    assert.equal('privacyMode' in meta2, false);
    assert.equal(normalizeSession({...meta2, messages: []})!.privacyMode, 'inherit');
});

test('privacyInfo 与 crossSession.privacyOrigin 落 JSONL 读回不丢；messageFingerprint 随降级变化', () => {
    const pi = {mode: 'raw', by: 'session', level: 'l2', count: 0, byKind: {}, pairs: [], rotated: false};
    const msg = {
        role: 'user', content: '我的手机号是：13838385438', ts: 123,
        crossSession: {fromSessionId: 'src-1', fromSessionTitle: '源', privacyOrigin: true},
        privacyInfo: pi,
    };
    const ser = serializeSessionMessage(msg)!;
    const encoded = encodeMessageEvent(msg, 'mid-1', false);
    assert.ok(JSON.stringify(encoded).includes('privacyInfo'));
    const back = normalizeMessage(ser)!;
    assert.deepEqual(back.privacyInfo?.mode, 'raw');
    assert.equal(back.crossSession?.privacyOrigin, true);

    const f1 = messageFingerprint({...msg, privacyInfo: {...pi, mode: 'raw'}});
    const f2 = messageFingerprint({...msg, privacyInfo: {...pi, mode: 'masked', count: 1, rotated: true}});
    assert.notEqual(f1, f2);
});

test('configForModel 挂 PRIVACY_OWNER：浅拷贝 / withOpencodeSessionHeader 保留、JSON 忽略', () => {
    const acc: any = {id: 'p1', name: 'P', provider: 'openai', baseURL: 'https://api', apiKey: 'k', models: [{id: 'm', model: 'gpt'}], privacy: {enabled: true, level: 'l2'}};
    const cfg = configForModel(acc, acc.models[0]);
    assert.deepEqual(readPrivacyOwner(cfg), {enabled: true, level: 'l2'});
    const withHdr = withOpencodeSessionHeader(cfg, {id: 's', opencodeSessionId: 'datalens-abc'});
    assert.deepEqual(readPrivacyOwner(withHdr), {enabled: true, level: 'l2'});
    assert.equal(JSON.stringify(withHdr).includes('privacyOwner'), false);
});
