// ai-usage-turn-refresh.test.mjs —— 轮次完成后自动补查用量的接线护栏。
// 行为依赖 Wails 后端与 DOM，node 里跑不了，只能锁源码接线点：
// 插在 finishStream（每轮收尾汇聚点），fire-and-forget、走节流、失败静默、只刷当前会话。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.mjs';

const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
const runner = readFileSync(new URL('../../../src/ai/turn/ai-round-runner.ts', import.meta.url), 'utf8');

function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const end = source.indexOf('\n    function ', start + marker.length);
    return source.slice(start, end < 0 ? undefined : end);
}

test('清空会话也抹掉压缩累计用量（审查 M1：否则统计行残留旧 token）', () => {
    const clear = sliceFunction(panel, 'const doClear = () => {');
    assert.match(clear, /session\.messages = \[\]/);
    assert.match(clear, /session\.archived = \[\]/);
    assert.match(clear, /session\.archivedUsage = null/, '清空必须清累加器');
    assert.match(clear, /persistSessions\(\)/, '清完要落盘');
});

test('finishStream：轮次完成后自动补查当前会话账号用量，静默且走节流', () => {
    // TE2：finishStream 在 ai/turn/ai-round-runner.ts
    const finish = sliceFunction(runner, 'function finishStream(target: any) {');
    const start = finish.indexOf('// 轮次完成后自动补查');
    assert.notEqual(start, -1, 'finishStream 里找不到轮末自动补查接线');
    const block = finish.slice(start);

    // 只在「正在查看 + 面板打开 + 自然完成（非停止/报错）」时触发
    assert.match(block, /session && wasViewed && (?:deps\.)?isOpen\(\) && !current\.stopped && current\.assistant\.status === 'done'/);
    // 只补查当前会话绑定的账号，且账号开启了用量查询
    // （R1 起 modelRef 解析走纯函数 + getConfig 活引用，不再把 sessionModelRef 当依赖传）
    assert.match(block, /resolveSessionModelRef\(session, (?:deps\.)?getConfig\(\)\)\.profile/);
    assert.match(block, /quotaUsage\.enabled/);
    // 走 queryAccountUsage 的节流路径（不传 force），不是每轮真发请求
    assert.match(block, /(?:deps\.)?usage\.queryAccount\(quotaProfile\)/);
    assert.doesNotMatch(block, /queryAccountUsage\(quotaProfile,\s*\{\s*force:\s*true/);
    // fire-and-forget：void + then/catch，不 await、不 flash、不弹用量层
    assert.match(block, /void (?:deps\.)?usage\.queryAccount\(quotaProfile\)\.then\(/);
    assert.match(block, /\.catch\(\(\) => \{/);
    assert.doesNotMatch(block, /flash\(/);
    assert.doesNotMatch(block, /showUsagePopover\(/);
    // 补查期间可能切会话：只刷新仍属于该会话的胶囊
    // （R2 起 UI 通知走 deps.ui.notify(event)，宿主分派表把 quota-pill-dirty 落到 renderQuotaPill）
    assert.match(block, /(?:deps\.)?currentSession\(\) === session/);
    assert.match(block, /deps\.ui\.notify\(\{type: 'quota-pill-dirty'\}\)/);
});
