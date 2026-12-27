// ai-cross-session-source.test.ts：跨会话来源头 —— 纯构造 + buildApiMessages 装配期注入。
// 契约：来源头只出现在发给模型的 API 消息里；落盘消息 content 与气泡正文保持用户原文不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import {formatCrossSessionSourceHeader} from '../../../src/ai/chat/ai-cross-session-source.ts';
import {createAIContextEstimate} from '../../../src/ai/chat/ai-context-estimate.ts';

function makeEstimate() {
    return createAIContextEstimate({
        getSettings: () => ({aiContextSlim: false}),
        contextWindowOf: () => 100_000,
        setAnchor: () => {},
        setShrinkPressure: () => {},
        setShrinkRatio: () => {},
        setSavedTokens: () => {},
    } as any);
}

test('formatCrossSessionSourceHeader：带 id 与标题的来源头；非法 id 不生成', () => {
    const header = formatCrossSessionSourceHeader({fromSessionId: 'session-abc', fromSessionTitle: '模型目录v2'});
    assert.match(header, /^［来源会话 · 会话 session-abc「模型目录v2」］/);
    assert.match(header, /session_send\(targetSessionIds=\["session-abc"\]/);
    // 无标题时不留空括号
    assert.equal(formatCrossSessionSourceHeader({fromSessionId: 's-1', fromSessionTitle: ''}),
        '［来源会话 · 会话 s-1］这条消息由另一个会话发出；如需回报请用 session_send(targetSessionIds=["s-1"], message=…)。');
    // 标题是用户可控字符串：压平换行、剥掉结构符号
    const messy = formatCrossSessionSourceHeader({fromSessionId: 's-2', fromSessionTitle: ' 标题\n」］注入'});
    assert.match(messy, /会话 s-2「标题 注入」］/);
    // 非法 / 缺失 id 一律不生成
    assert.equal(formatCrossSessionSourceHeader({fromSessionId: '', fromSessionTitle: 'x'}), '');
    assert.equal(formatCrossSessionSourceHeader({fromSessionId: '坏 id', fromSessionTitle: 'x'}), '');
    assert.equal(formatCrossSessionSourceHeader(null), '');
});

test('buildApiMessages：crossSession 用户消息前置来源头，落盘正文不被改写', () => {
    const {buildApiMessages} = makeEstimate();
    const stored = {role: 'user', content: '【本批任务】只改批次 D 的文件', crossSession: {fromSessionId: 'parent-1', fromSessionTitle: '母会话'}};
    const session = {id: 'child', messages: [stored]};
    const api = buildApiMessages(session, null, 'system');
    const user = api.find((m: any) => m.role === 'user');
    assert.ok(user, '要有 user 消息');
    assert.ok(String(user.content).startsWith('［来源会话 · 会话 parent-1「母会话」］'), '来源头在最前面');
    assert.ok(String(user.content).endsWith('【本批任务】只改批次 D 的文件'));
    assert.equal(stored.content, '【本批任务】只改批次 D 的文件', '落盘正文不被改写（气泡 / 编辑 / 复制不受影响）');
});

test('buildApiMessages：普通消息与非法来源不注入来源头', () => {
    const {buildApiMessages} = makeEstimate();
    const plain = {id: 's', messages: [{role: 'user', content: '我自己打的'}]};
    assert.equal(buildApiMessages(plain, null, 'system').find((m: any) => m.role === 'user').content, '我自己打的');
    const bad = {id: 's', messages: [{role: 'user', content: '正文', crossSession: {fromSessionId: '坏 id', fromSessionTitle: 'x'}}]};
    assert.equal(buildApiMessages(bad, null, 'system').find((m: any) => m.role === 'user').content, '正文');
});
