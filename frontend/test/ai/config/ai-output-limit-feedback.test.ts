// ai-output-limit-feedback.test.ts：服务端输出上限回写 + 会话级思考覆盖收口。
// 只回写流持有且仍在配置内的条目；覆盖预算越过收紧后的输出窗口时清掉覆盖，避免下一轮再抬回去。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createOutputLimitFeedback} from '../../../src/ai/config/ai-output-limit-feedback.ts';

function harness(entryInConfig = true) {
    const entry: any = {model: 'claude-sonnet-4-6', outputWindow: 65536, thinkingBudget: 8000};
    const profile: any = {models: [entry]};
    const flashes: string[] = [];
    const notes: string[] = [];
    const calls = {save: 0, reconciled: [] as any[]};
    const feedback = createOutputLimitFeedback({
        profiles: () => (entryInConfig ? [profile] : []),
        editorOpen: () => false,
        saveAndRefresh: () => { calls.save += 1; },
        flash: (text: string) => flashes.push(text),
        showNote: (text: string) => notes.push(text),
        reconcileSessionOverride: (stream: any, linkedEntry: any) => {
            calls.reconciled.push([stream, linkedEntry]);
            return '本会话的思考强度已恢复为跟随模型设置';
        },
    });
    return {entry, profile, flashes, notes, calls, feedback};
}

test('输出上限回写：同步条目窗口并把会话覆盖收口说明拼进提示', () => {
    const {entry, flashes, notes, calls, feedback} = harness();
    feedback({sessionId: 's1', modelEntry: entry}, {model: 'claude-sonnet-4-6', value: 8192}, true);
    assert.equal(entry.outputWindow, 8192, '条目输出窗口收敛到服务端上限');
    assert.equal(calls.save, 1);
    assert.equal(calls.reconciled.length, 1, '同时触发会话覆盖收口');
    assert.equal(calls.reconciled[0][1], entry);
    assert.equal(flashes.length, 1);
    assert.match(flashes[0], /已更新/);
    assert.match(flashes[0], /跟随模型设置/);
    assert.equal(notes[0], flashes[0], '屏上注释与状态栏提示一致');
});

test('流持有的条目已不在配置里时不回写、不碰会话覆盖', () => {
    const {entry, flashes, calls, feedback} = harness(false);
    feedback({sessionId: 's1', modelEntry: entry}, {model: 'claude-sonnet-4-6', value: 8192}, false);
    assert.equal(entry.outputWindow, 65536, '不是当前配置的条目不动');
    assert.equal(calls.save, 0);
    assert.equal(calls.reconciled.length, 0, '未关联的流不触发会话收口');
    assert.match(flashes[0], /设置未改动/);
});

test('没有注入收口端口时行为照旧（提示不带会话说明）', () => {
    const entry: any = {model: 'x', outputWindow: 65536};
    const flashes: string[] = [];
    const feedback = createOutputLimitFeedback({
        profiles: () => [{models: [entry]}],
        editorOpen: () => true,
        saveAndRefresh: () => assert.fail('编辑器打开时不写配置'),
        flash: (text: string) => flashes.push(text),
        showNote: () => {},
    });
    feedback({sessionId: 's1', modelEntry: entry}, {model: 'x', value: 8192}, false);
    assert.equal(entry.outputWindow, 65536);
    assert.equal(flashes.length, 1);
    assert.match(flashes[0], /设置未改动/);
});
