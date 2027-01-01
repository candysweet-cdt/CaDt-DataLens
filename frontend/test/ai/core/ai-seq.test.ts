// ai-seq：面板级序号 / 世代令牌（S0-3 从 ai-panel 闭包迁出）。
// 这里钉的是**字符串形态**——id 会写进日志与 Go 侧取消注册表，形态变了等于破坏取消匹配。
import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTitleJobId, nextCompactId, nextClassifierId, nextShellRunSeq, nextNoteSeq, nextCtxPopGeneration, isCurrentCtxPopGeneration} from '../../../src/ai/core/ai-seq.ts';

test('标题 id：ai-title-<n>，每次递增，且不含 #（# 是 AIStop 的前缀分隔符）', () => {
    const first = nextTitleJobId();
    assert.match(first, /^ai-title-\d+$/);
    assert.equal(first.includes('#'), false, '带 # 会被 AIStop(sessionId) 的前缀匹配误杀');
    const second = nextTitleJobId();
    assert.equal(Number(second.slice('ai-title-'.length)), Number(first.slice('ai-title-'.length)) + 1);
    // 真正要保的是唯一性：两个并发标题请求撞 id 会让 AIStop 取消错流 / 事件串台
    const ids = new Set([first, second, nextTitleJobId(), nextTitleJobId()]);
    assert.equal(ids.size, 4, '连续调用必须产出互不相同的 id');
});

test('压缩 id：<sessionId>#compact-<时间戳>-<n>，同会话连续两次不重复', () => {
    const a = nextCompactId({id: 's-compact'});
    assert.match(a, /^s-compact#compact-\d+-\d+$/);
    assert.notEqual(nextCompactId({id: 's-compact'}), a, '同毫秒内也要靠序号区分');
});

test('分类器 id：<sessionId>#classifier-<n>；会话 id 缺失时用 session 占位', () => {
    assert.match(nextClassifierId('s-cls'), /^s-cls#classifier-\d+$/);
    assert.match(nextClassifierId(''), /^session#classifier-\d+$/);
    assert.match(nextClassifierId(undefined), /^session#classifier-\d+$/);
});

test('shell run 序号：每次调用 +1（toolCallId 存在时宿主不会消耗它）', () => {
    const a = nextShellRunSeq();
    assert.equal(nextShellRunSeq(), a + 1);
});

test('提示条序号：每次调用 +1', () => {
    const a = nextNoteSeq();
    assert.equal(nextNoteSeq(), a + 1);
});

test('ctx 弹层世代：新一代产生后，旧回调的结果必须被判为过期', () => {
    const panel={},tab={};
    const gen = nextCtxPopGeneration(panel);
    const other = nextCtxPopGeneration(tab);
    assert.equal(isCurrentCtxPopGeneration(panel,gen), true, '自己这一代是当前的');
    const next = nextCtxPopGeneration(panel);
    assert.equal(isCurrentCtxPopGeneration(tab,other),true,"面板重绘不影响其他弹层");
    assert.equal(isCurrentCtxPopGeneration(panel,gen), false, '被更新的请求取代后，旧结果不能覆盖新画面');
    assert.equal(isCurrentCtxPopGeneration(panel,next), true);
});
