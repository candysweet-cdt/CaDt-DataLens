// ai-token-estimate.test.ts —— 请求体积估算（R1 从 settings/ai-manage-dialogs.ts 下沉）。
//
// 为什么要单独测：这个口径同时喂给「百分比环 / 上下文弹层 / 发送门禁 / auto-compact /
// 回合末超窗判断」。锚点语义（实测值 + 其后增量）里每个边界都曾经是 bug 源：
// index 越界、measured=0、anchor 缺失。
import test from 'node:test';
import assert from 'node:assert/strict';
import {anchorUsagePlausible, estimateApiMessagesContext, estimateApiMessagesTokens, estimateMessageTokens, estimateUsageFromPrompt, usageContextTokens} from '../../../src/ai/chat/ai-token-estimate.ts';
import {aiEstimateVideoTokens} from '../../../src/ai/core/ai-constants.ts';

test('estimateMessageTokens：正文按 ascii/4 计（CJK 另有权重）', () => {
    assert.equal(estimateMessageTokens({content: 'abcd'}), 1);
    assert.equal(estimateMessageTokens({content: 'abcdefgh'}), 2);
    assert.equal(estimateMessageTokens({content: ''}), 0);
    assert.equal(estimateMessageTokens({}), 0);
    // 中文按 0.75/字：4 个字 = 3 token，同样字符数的 ASCII 只要 1 token
    assert.equal(estimateMessageTokens({content: '上下文估'}), 3);
});

test('estimateMessageTokens：思考链与工具调用参数都算体积（漏掉会系统性低估 1/3）', () => {
    const base = estimateMessageTokens({content: 'abcd'});
    const withThinking = estimateMessageTokens({content: 'abcd', thinking: 'abcdefgh'});
    assert.ok(withThinking > base, '思考链必须计入');
    const withToolCalls = estimateMessageTokens({
        content: 'abcd',
        toolCalls: [{name: 'write_file', arguments: '{"path":"a.txt","content":"xxxxxxxx"}'}],
    });
    assert.ok(withToolCalls > base, '工具名与参数必须计入');
});

test('estimateMessageTokens：图片与视频各按固定口径计入', () => {
    const plain = estimateMessageTokens({content: ''});
    const withImage = estimateMessageTokens({content: '', images: [{data: 'AAAA'}]});
    assert.equal(withImage, plain + 800, '无尺寸信息的图片按 800 估');
    // 宽高已知时按 面积/750（下限 85、上限 1600）
    const withSize = estimateMessageTokens({content: '', images: [{data: 'AAAA', width: 1000, height: 1000}]});
    assert.equal(withSize, plain + 1334, '1000x1000 = 1000000/750 ≈ 1334');
    const huge = estimateMessageTokens({content: '', images: [{data: 'AAAA', width: 4000, height: 4000}]});
    assert.equal(huge, plain + 1600, '超大图命中 1600 上限');
    const withVideo = estimateMessageTokens({content: '', videos: [{data: 'AAAA'}]});
    assert.equal(withVideo, plain + aiEstimateVideoTokens());
    // 已归档（无 data）的视频不随请求发，不计
    assert.equal(estimateMessageTokens({content: '', videos: [{src: 'a.mp4'}]}), plain);
});

test('estimateApiMessagesTokens：逐条累加，空项跳过', () => {
    assert.equal(estimateApiMessagesTokens([]), 0);
    assert.equal(estimateApiMessagesTokens([null, {content: 'abcd'}, {content: 'abcdefgh'}]), 3);
});

test('usageContextTokens：优先 totalTokens，缺失时 prompt+completion，负值归零', () => {
    assert.equal(usageContextTokens(null), 0);
    assert.equal(usageContextTokens({totalTokens: 123}), 123);
    // totalTokens 为 0 时回落分项（Anthropic 只给 prompt/completion）
    assert.equal(usageContextTokens({totalTokens: 0, promptTokens: 10, completionTokens: 5}), 15);
    assert.equal(usageContextTokens({promptTokens: -3, completionTokens: 5}), 5);
    // 缓存读写已含在 promptTokens 里，不再额外相加
    assert.equal(usageContextTokens({promptTokens: 100, completionTokens: 10, cachedTokens: 90}), 110);
});

test('estimateApiMessagesContext：无锚点 = 全量字符估算', () => {
    const messages = [{content: 'abcd'}, {content: 'abcdefgh'}];
    assert.deepEqual(estimateApiMessagesContext(messages, null), {tokens: 3, measured: 0, estimated: 3});
});

test('estimateApiMessagesContext：锚点命中 = 实测值 + 其后的增量（不重复计锚点本身）', () => {
    const messages = [{content: '不计'}, {content: 'abcd'}, {content: 'abcdefgh'}];
    const out = estimateApiMessagesContext(messages, {index: 1, usage: {totalTokens: 500}});
    assert.equal(out.measured, 500);
    assert.equal(out.estimated, 2, '只算锚点之后那条');
    assert.equal(out.tokens, 502);
});

test('estimateApiMessagesContext：锚点越界 / 无 usage / 非整数 index 都退回全量估算', () => {
    const messages = [{content: 'abcd'}, {content: 'abcdefgh'}];
    const expect = {tokens: 3, measured: 0, estimated: 3};
    assert.deepEqual(estimateApiMessagesContext(messages, {index: 9, usage: {totalTokens: 500}}), expect);
    assert.deepEqual(estimateApiMessagesContext(messages, {index: -1, usage: {totalTokens: 500}}), expect);
    assert.deepEqual(estimateApiMessagesContext(messages, {index: 0.5, usage: {totalTokens: 500}}), expect);
    // index 合法但 usage 无有效数字：measured=0 → from 仍是 0，全量重算
    assert.deepEqual(estimateApiMessagesContext(messages, {index: 0, usage: {}}), expect);
});

test('estimateApiMessagesContext：非数组入参按空列表处理（模块边界防御）', () => {
    assert.deepEqual(estimateApiMessagesContext(null, null), {tokens: 0, measured: 0, estimated: 0});
    assert.deepEqual(estimateApiMessagesContext('nope', {index: 0, usage: {totalTokens: 1}}), {tokens: 0, measured: 0, estimated: 0});
});

test('anchorUsagePlausible：离谱实测锚点判不可信，正常偏差保留', () => {
    // 实测为 0 / 非数字 → 视为可信（是否采信由调用方决定）
    assert.equal(anchorUsagePlausible(0, 0), true);
    assert.equal(anchorUsagePlausible(Number.NaN, 1000), true);
    // 正常：实测约为本地估算的 1.2 倍（CJK 口径差）→ 可信
    assert.equal(anchorUsagePlausible(470000, 393000), true);
    // 事故复现：本地全量估算 ~39 万，上游回报 81.7 万 / 121.8 万 → 不可信
    assert.equal(anchorUsagePlausible(816774, 393000), false);
    assert.equal(anchorUsagePlausible(1217960, 400000), false);
    // 小会话不误伤：短消息 + 几千 token 的 usage 落在 32K 松弛量内
    assert.equal(anchorUsagePlausible(7500, 20), true);
    // 边界：est*1.6 + 32K 以内放行，超一即拒
    assert.equal(anchorUsagePlausible(100000 * 1.6 + 32768, 100000), true);
    assert.equal(anchorUsagePlausible(100000 * 1.6 + 32769, 100000), false);
});

test('estimateUsageFromPrompt：输入取给定估算，输出含正文+思考+工具参数且缓存记 0（仅供直写统计库）', () => {
    const usage = estimateUsageFromPrompt(1200.4, {
        content: 'abcd', reasoning: 'efgh',
        toolCalls: [{name: 'read_file', arguments: '{"path":"a"}'}],
    });
    assert.equal(usage.promptTokens, 1200);
    assert.ok(usage.completionTokens > 5 && usage.completionTokens < 50, `completion=${usage.completionTokens}`);
    assert.equal(usage.totalTokens, usage.promptTokens + usage.completionTokens);
    assert.equal(usage.cachedTokens, 0);
    assert.equal(usage.cacheWriteTokens, 0);
    assert.equal(usage.reasoningTokens, 0);
    const fromMap = estimateUsageFromPrompt(100, {content: '', reasoning: ''}, new Map([[0, {name: 'x', arguments: '{}'}]]));
    assert.ok(fromMap.completionTokens > 0);
});
