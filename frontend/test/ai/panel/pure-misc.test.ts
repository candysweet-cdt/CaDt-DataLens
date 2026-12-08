// pure-misc.test.ts —— panel/pure-misc.ts 里的纯工具函数。
//
// 当前只覆盖 autoGrowInline：它是用户消息原地编辑区的自适应高度，2026-12-09 报
// 「长文本一打字编辑框被撑满 / 上下抖动」——根因是每次 input 都先把 height 置成 auto，
// 长文本下布局会瞬时变成内容全高，浏览器为保持光标可见会滚掉外层消息区。
// 这里把「只有内容完全可见时才放开高度」这条固定下来。
import test from 'node:test';
import assert from 'node:assert/strict';

import {autoGrowInline} from '../../../src/ai/panel/pure-misc.ts';

type InputState = {clientHeight: number; contentHeight: number};

/**
 * 假 textarea：`scrollHeight = max(内容高, clientHeight)`（真实浏览器的口径），
 * 写 height 时同步 clientHeight —— 'auto' 变成内容全高，'Npx' 变成 N（含 border 的误差忽略）。
 */
function makeInput(state: InputState) {
    const writes: string[] = [];
    const style: any = {};
    Object.defineProperty(style, 'height', {
        get: () => writes[writes.length - 1] || '',
        set: (value: string) => {
            writes.push(value);
            state.clientHeight = value === 'auto' ? state.contentHeight : Number.parseFloat(value) || 0;
        },
    });
    const input: any = {
        style,
        get clientHeight() {
            return state.clientHeight;
        },
        get scrollHeight() {
            return Math.max(state.contentHeight, state.clientHeight);
        },
    };
    return {input, writes};
}

test('长文本已顶到上限：不再放开高度（auto 会让布局瞬时变成内容全高）', () => {
    const state = {clientHeight: 520, contentHeight: 3000};
    const {input, writes} = makeInput(state);
    autoGrowInline(input);
    assert.ok(!writes.includes('auto'), '内容已溢出时不许把 height 置成 auto');
    assert.equal(writes[writes.length - 1], '520px');
});

test('长文本从不足到溢出：按 scrollHeight 直接增高，不经过 auto', () => {
    const state = {clientHeight: 110, contentHeight: 3000};
    const {input, writes} = makeInput(state);
    autoGrowInline(input);
    assert.ok(!writes.includes('auto'));
    assert.equal(writes[writes.length - 1], '520px', '超过上限钳到 520 与 CSS max-height 同口径');
});

test('中间高度：内容变长直接增高', () => {
    const state = {clientHeight: 100, contentHeight: 240};
    const {input, writes} = makeInput(state);
    autoGrowInline(input);
    assert.ok(!writes.includes('auto'), '内容溢出时 scrollHeight 已是全高，不需要放开');
    assert.equal(writes[writes.length - 1], '240px');
});

test('内容删短：放开高度才能量出真实内容高（这一瞬只会变小，安全）', () => {
    const state = {clientHeight: 520, contentHeight: 200};
    const {input, writes} = makeInput(state);
    autoGrowInline(input);
    assert.ok(writes.includes('auto'));
    assert.equal(writes[writes.length - 1], '200px');
});

test('短内容：保持下限 88px', () => {
    const state = {clientHeight: 88, contentHeight: 50};
    const {input, writes} = makeInput(state);
    autoGrowInline(input);
    assert.equal(writes[writes.length - 1], '88px');
    // 内容仍完全可见 → 会放开高度再量一次（安全方向），结果仍在下限
    autoGrowInline(input);
    assert.equal(writes[writes.length - 1], '88px');
});

test('未布局（clientHeight 为 0）：按 auto 量一次，最小值兜底', () => {
    const state = {clientHeight: 0, contentHeight: 0};
    const {input, writes} = makeInput(state);
    autoGrowInline(input);
    assert.equal(writes[writes.length - 1], '88px');
});

test('空输入不抛错', () => {
    assert.doesNotThrow(() => autoGrowInline(null));
});
