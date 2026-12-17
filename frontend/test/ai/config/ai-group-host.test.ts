// ai-group-host.test.ts —— 账号分组宿主装配测试（docs/unfinished-plans/ai-api-key-rotation.md §3.2）。
// 覆盖 rotationFallbackCfg 的完整链路：401 换人重发、429 连击阈值、全失效明确报错、成功清连击。
import test from 'node:test';
import assert from 'node:assert/strict';

import {configForModel} from '../../../src/ai/core/ai-config-model.ts';
import {resolveSessionModelRef} from '../../../src/ai/session/ai-session-model-ref.ts';
import {normalizeProfile} from '../../../src/ai/config/ai-config-normalize.ts';
import {createAIAccountGroupHost} from '../../../src/ai/config/ai-group-host.ts';

// 两成员组 + 一条 401 错误文案（与 Go http.go 的 aiStatusErrorBodyText 同款措辞）
const makeConfig = () => ({
    profiles: [
        {id: 'p-a', name: '账号A', groupId: 'g1', apiKey: 'ok', models: [{id: 'm1', model: 'x'}], lastModelId: 'm1'},
        {id: 'p-b', name: '账号B', groupId: 'g1', apiKey: 'bad', models: [{id: 'm1', model: 'x'}], lastModelId: 'm1'},
    ].map((raw, index) => {
        const profile = normalizeProfile(raw, index);
        assert.ok(profile);
        return profile;
    }),
    profileGroups: [{id: 'g1', name: '池'}],
});

function makeHost() {
    const flashes: string[] = [];
    const notes: any[] = [];
    let cfgSource = makeConfig();
    const host = createAIAccountGroupHost({
        config: () => cfgSource,
        currentSession: () => ({id: 's1', accountGroupId: 'g1', modelId: 'm1'}),
        sessionById: () => ({id: 's1', accountGroupId: 'g1', modelId: 'm1'}),
        resolveRef: resolveSessionModelRef,
        configForProfile: (profile, entry) => configForModel(profile, entry),
        appendSwitchNote: (_session, note) => notes.push(note),
        flash: (text: string, isError?: boolean) => flashes.push((isError ? '[err] ' : '') + text),
        persistSessions: () => {},
    });
    return {host, flashes, notes, configRef: () => cfgSource, setConfig: (next: any) => { cfgSource = next; }};
}

const stream = () => ({sessionId: 's1', accountGroupId: 'g1', profileCfg: {accountId: 'p-a', apiKey: 'ok', model: 'x'}});

test('纯分类组（rotation=false）：401/429 都不自动切换，也不标记失效', () => {
    const {host, setConfig, notes} = makeHost();
    const cfg: any = makeConfig();
    cfg.profileGroups = [{id: 'g1', name: '池', rotation: false}];
    setConfig(cfg);
    assert.equal(host.rotationFallbackCfg(stream(), 'AI 接口返回 HTTP 401：invalid api key'), null, '分类组不切成员');
    assert.deepEqual(notes, [], '不写切换留痕');
    // 失效名单也没被写（selectMember 仍给第一个成员）
    assert.equal(host.sessionMemberRef({accountGroupId: 'g1', modelId: 'm1'}).profile.id, 'p-a');
});

test('401：标记失效成员、换下一成员重发，返回新 profileCfg 并留痕提示', () => {
    const {host, flashes, notes} = makeHost();
    const next = host.rotationFallbackCfg(stream(), 'AI 接口返回 HTTP 401：invalid api key');
    assert.ok(next, '应返回新配置供重发');
    assert.equal(next.accountId, 'p-b', '应切到成员 B');
    assert.deepEqual(notes.map((n: any) => n.to), ['账号B'], '对话区留痕');
    assert.ok(flashes.some((f: string) => f.includes('账号A') && f.includes('账号B')));
    // 切过去后粘住：selectMember 不再回到 A
    assert.equal(host.sessionMemberRef({accountGroupId: 'g1', modelId: 'm1'}).profile.id, 'p-b');
});

test('无关错误：原样放行（返回 null，不触发任何标记）', () => {
    const {host} = makeHost();
    assert.equal(host.rotationFallbackCfg(stream(), 'AI 接口返回 HTTP 500：boom'), null);
    assert.equal(host.sessionMemberRef({accountGroupId: 'g1', modelId: 'm1'}).profile.id, 'p-a', 'A 仍可用');
});

test('429 连击：第一次不切，第二次切；成功清零后重新计', () => {
    const {host} = makeHost();
    const s = stream();
    assert.equal(host.rotationFallbackCfg(s, 'AI 接口返回 HTTP 429：rate limited'), null, '第一次 429 不切');
    const next = host.rotationFallbackCfg(s, 'AI 接口返回 HTTP 429：rate limited');
    assert.ok(next && next.accountId === 'p-b', '连续第二次切到 B');
    // 成功后清连击：B 首次 429 不切
    host.onRoundSuccess({accountGroupId: 'g1', profileCfg: {accountId: 'p-b'}});
    assert.equal(host.rotationFallbackCfg({...s, profileCfg: {accountId: 'p-b'}}, 'AI 接口返回 HTTP 429：x'), null);
});

test('全失效：返回 null 并给出明确报错（检查组内账号），不静默', () => {
    const {host, flashes} = makeHost();
    host.rotationFallbackCfg(stream(), 'AI 接口返回 HTTP 401：bad');
    const second = host.rotationFallbackCfg({...stream(), profileCfg: {accountId: 'p-b'}}, 'AI 接口返回 HTTP 401：bad');
    assert.equal(second, null);
    assert.ok(flashes.some((f: string) => f.includes('全部成员') && f.includes('检查组内')), '全失效要有明确文案');
});

test('无组流 / 缺 accountId：一律返回 null（与分组无关的错误不进轮换）', () => {
    const {host} = makeHost();
    assert.equal(host.rotationFallbackCfg({sessionId: 's1', accountGroupId: '', profileCfg: {accountId: 'p-a'}}, 'HTTP 401'), null);
    assert.equal(host.rotationFallbackCfg({sessionId: 's1', accountGroupId: 'g1', profileCfg: {}}, 'HTTP 401'), null);
});

test('成员选择是会话级的：会话自己 pin 的成员优先，两个会话可各用同组不同子账号', () => {
    const {host} = makeHost();
    // 组默认当前成员是 p-a（未设置 currentMemberId → 第一个成员）
    assert.equal(host.sessionMemberRef({accountGroupId: 'g1', modelId: 'm1'}).profile.id, 'p-a');
    // 会话 A pin 了 p-b：解析必须用它，不跟组默认走
    assert.equal(host.sessionMemberRef({accountGroupId: 'g1', modelId: 'm1', profileId: 'p-b'}).profile.id, 'p-b');
    // 会话 B 仍 pin p-a：两个会话互不影响
    assert.equal(host.sessionMemberRef({accountGroupId: 'g1', modelId: 'm1', profileId: 'p-a'}).profile.id, 'p-a');
});

test('会话 pin 的成员本次运行失效后才回落组默认（不静默粘在失效成员上）', () => {
    const {host} = makeHost();
    const session = {id: 's1', accountGroupId: 'g1', modelId: 'm1', profileId: 'p-b'};
    assert.equal(host.sessionMemberRef(session).profile.id, 'p-b');
    // B 失效（401 换人后 p-b 在失效名单里）：解析回落组默认成员
    host.rotationFallbackCfg({sessionId: 's1', accountGroupId: 'g1', profileCfg: {accountId: 'p-b'}}, 'HTTP 401');
    assert.notEqual(host.sessionMemberRef(session).profile.id, 'p-b');
});
