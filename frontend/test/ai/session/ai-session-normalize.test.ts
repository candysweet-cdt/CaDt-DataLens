// ai-session-normalize：会话记录的读回归一化（N2 自 ai-panel 迁出）。
//
// 这张字段表最典型的 bug 是「写了落盘、忘了读回」：功能说没启用、开关自动关掉。
// 所以这里除了默认值，还专门钉住那几对**必须成对出现**的字段。
import test from 'node:test';
import assert from 'node:assert/strict';
import type {AIDomRefs} from '../../../src/ai/panel/ai-dom-refs.ts';
import type {SessionTranscriptMessage} from '../../../src/ai/chat/ai-message-normalize.ts';
import {normalizeSession, type SessionLike} from '../../../src/ai/session/ai-session-normalize.ts';
import {APPROVAL_LOST_TEXT} from '../../../src/ai/core/ai-constants.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

export type SessionAndPanelTypeRegression = [
    Assert<Equal<Parameters<typeof normalizeSession>[0], unknown>>,
    Assert<Equal<SessionLike['messages'][number], SessionTranscriptMessage>>,
    Assert<Equal<SessionTranscriptMessage['role'], 'user' | 'assistant' | 'tool'>>,
    Assert<Equal<NonNullable<SessionTranscriptMessage['toolCalls']>[number]['arguments'], string>>,
    Assert<Equal<NonNullable<SessionTranscriptMessage['images']>[number]['width'], number>>,
    Assert<Equal<SessionLike['approvedPaths'], string[]>>,
    Assert<Equal<AIDomRefs['input'], HTMLElement>>,
    Assert<Equal<AIDomRefs['messages'], HTMLDivElement>>,
    Assert<Equal<AIDomRefs['modelChip'], HTMLButtonElement | null>>,
];

const base = (extra) => Object.assign({id: 's1', title: 'T', createdAt: 1000}, extra || {});

test('非对象丢弃；缺 id / title 时兜底（标题带序号）', () => {
    for (const bad of [null, undefined, 'x', 7]) assert.equal(normalizeSession(bad, 0), null);
    const s = normalizeSession({}, 2);
    assert.ok(s.id, '没有 id 要生成，否则列表 key 撞车');
    assert.equal(s.title, '会话 3', '序号按 0 起算，展示要 +1');
    assert.equal(s.scope, 'read', '未知 scope 收敛为最保守的 read');
    assert.equal(normalizeSession({})?.title, '会话 1', '磁盘按单条读回、不传 index 时也有正确的标题');
});

test('scope 白名单：非法值不放过（=不授予写权限）', () => {
    for (const bad of ['root', 'admin', '', null, {scope: 'full'}]) {
        assert.equal(normalizeSession(base({scope: bad}), 0).scope, 'read', String(bad));
    }
    assert.equal(normalizeSession(base({scope: 'full'}), 0).scope, 'full');
});

test('消息归一化后 _recovered 冒泡到会话级（横幅靠它）', () => {
    const clean = normalizeSession(base({messages: [{role: 'user', content: 'hi'}]}), 0);
    assert.equal(clean._recovered, false);

    const crashed = normalizeSession(base({messages: [
        {role: 'tool', content: '等待用户审批…', name: 'write_file', status: 'running',
            approval: {state: 'pending', kind: 'file'}},
    ]}), 0);
    assert.equal(crashed._recovered, true, '会话级必须能看出「这次是恢复的」');
    assert.equal(crashed.messages[0].content, APPROVAL_LOST_TEXT);
});

test('坏消息条目被过滤掉，不占位（否则渲染时冒空气泡）', () => {
    const s = normalizeSession(base({messages: [null, 'x', {role: 'system'}, {role: 'user', content: 'ok'}]}), 0);
    assert.equal(s.messages.length, 1);
    assert.equal(s.messages[0].content, 'ok');
});

test('unread 三态映射：error 优先，done/true 等价，其余为空串', () => {
    assert.equal(normalizeSession(base({unread: 'error'}), 0).unread, 'error');
    assert.equal(normalizeSession(base({unread: 'done'}), 0).unread, 'done');
    assert.equal(normalizeSession(base({unread: true}), 0).unread, 'done');
    assert.equal(normalizeSession(base({unread: 'weird'}), 0).unread, '');
    assert.equal(normalizeSession(base({}), 0).unread, '');
});

test('成对字段：desktopEnabled / browserTabAdopted / planMode 必须能读回', () => {
    // 这三个丢了的表现分别是「开关开了但工具说没启用」「重启后 AI 能关掉用户的标签」
    // 「计划模式的限制失效」。所以必须是严格的 true 判定 + 必须存在。
    const on = normalizeSession(base({desktopEnabled: true, browserTabAdopted: true, planMode: true}), 0);
    assert.equal(on.desktopEnabled, true);
    assert.equal(on.browserTabAdopted, true);
    assert.equal(on.planMode, true);

    const off = normalizeSession(base({desktopEnabled: 'yes', browserTabAdopted: 1, planMode: 'true'}), 0);
    assert.equal(off.desktopEnabled, false, '脏值不授予能力');
    assert.equal(off.browserTabAdopted, false);
    assert.equal(off.planMode, false);
});

test('opencodeSessionId：已有就保留，没有就补生成（下次保存即持久化）', () => {
    const kept = normalizeSession(base({opencodeSessionId: 'oc-1'}), 0);
    assert.equal(kept.opencodeSessionId, 'oc-1');
    const made = normalizeSession(base({}), 0);
    assert.ok(made.opencodeSessionId, '必须补一个，否则每次读盘都换身份');
    assert.notEqual(normalizeSession(base({}), 0).opencodeSessionId, made.opencodeSessionId,
        '每次调用生成新的（落盘后即固定）');
});

test('changes 只留最近 N 条（旧记录超长时不拖慢渲染）', () => {
    const many = Array.from({length: 300}, (_, i) => ({path: 'f' + i, added: 1, removed: 0}));
    const s = normalizeSession(base({changes: many}), 0);
    assert.ok(s.changes.length <= 200, '要按 AI_CHANGES_LIMIT 截断，保留尾部（最近的）');
    assert.equal(s.changes[s.changes.length - 1].path, 'f299', '截的是头部，留最近的');
});

test('approvedPaths / browserScriptAllow 过滤非字符串与空串', () => {
    const s = normalizeSession(base({
        approvedPaths: ['a', '', 3, null, 'b'],
        browserScriptAllow: ['bs-12345678', '', 9],
        browserActAllowOrigins: ['https://a.com', ''],
    }), 0);
    assert.deepEqual(s.approvedPaths, ['a', 'b']);
    assert.deepEqual(s.browserScriptAllow, ['bs-12345678']);
    assert.deepEqual(s.browserActAllowOrigins, ['https://a.com']);
});

test('pendingCompact：形状不完整一律当没有（避免半截意图被消费）', () => {
    assert.equal(normalizeSession(base({pendingCompact: {instruction: 'x'}}), 0).pendingCompact, null,
        '缺 requestedAt 就是半截数据');
    assert.equal(normalizeSession(base({pendingCompact: 'yes'}), 0).pendingCompact, null);
    const ok = normalizeSession(base({pendingCompact: {instruction: '压一下', reason: 'r', requestedAt: 123}}), 0);
    assert.deepEqual(ok.pendingCompact, {instruction: '压一下', reason: 'r', requestedAt: 123, trigger: 'ai', waitingForSlot: undefined, needsConfirmation: true});
    assert.equal(ok.pendingCompact.trigger, 'ai', '旧数据没有 trigger：当时只有 AI 能登记，认作 ai');
    const manual = normalizeSession(base({pendingCompact: {instruction: '压一下', reason: 'r', requestedAt: 123, trigger: 'manual'}}), 0);
    assert.equal(manual.pendingCompact.trigger, 'manual', '手动排队（按钮 / /compact）的 trigger 要保留，轮末据此不标成 AI 发起');
});

test('时间与计数：缺 createdAt 补当前、round/archivedAt 归零', (t) => {
    let now = 10_000;
    t.mock.method(Date, 'now', () => now++);
    const s = normalizeSession({id: 'x'}, 0);
    assert.ok(s.createdAt > 0);
    assert.equal(s.updatedAt, s.createdAt, '没有 updatedAt 时跟随 createdAt，否则列表排序乱');
    assert.equal(s.round, 0);
    assert.equal(s.archivedAt, 0);
});

test('归档已提交而元数据仍保留旧意图时，按日志消费版本', () => {
    const pendingCompact = {intentId:'i',version:2,requestedAt:123,trigger:'manual'};
    const summary = {trigger:{intentId:'i',version:2}};
    assert.equal(normalizeSession(base({pendingCompact,summary}),0).pendingCompact,null);
    const later = normalizeSession(base({pendingCompact:{...pendingCompact,version:3},summary}),0).pendingCompact;
    assert.equal(later.version,3);
    assert.equal(later.needsConfirmation,true);
});


test('旧执行和审查会话按只读历史载入，发起者仍是普通会话', () => {
    for (const role of ['work', 'review', 'arbiter']) {
        const s = normalizeSession({id: 'old', scope: 'full', createdAt: 42, orchestration: {id: 'a', role}});
        assert.equal(s.scope, role === 'arbiter' ? 'full' : 'read');
        assert.equal(s.archivedAt, role === 'arbiter' ? 0 : 42);
        assert.equal(Object.hasOwn(s, 'orchestration'), false);
    }
});
