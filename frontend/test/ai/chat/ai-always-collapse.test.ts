// 「AI 始终折叠」模式的判定与接线护栏。
//
// 判定是纯函数（src/ai/ai-always-collapse.js），接线横跨 main.js 设置项 /
// index.html 开关 / ai-settings-dialog 回填写入 / ai-panel 两处判定与菜单 /
// ai-tool-cards 思考块判定。任何一处掉了都表现为「开关点了没反应」或
// 「点开折叠头看到空白」，只靠手测很难发现，这里逐处钉住。
import {readImpls} from '../../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../../_helpers/source-normalize.ts';
import {
    turnProcessDefaultExpanded,
    answerThinkingDefaultCollapsed,
    processThinkingDefaultCollapsed,
    shouldEnsureBody,
} from '../../../src/ai/chat/ai-always-collapse.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ---- 轮级过程条默认展开 ----

test('默认模式：流式中展开、结束后按有无正文决定', () => {
    assert.equal(turnProcessDefaultExpanded(true, false, false), true);
    assert.equal(turnProcessDefaultExpanded(true, true, false), true);
    assert.equal(turnProcessDefaultExpanded(false, true, false), false);
    assert.equal(turnProcessDefaultExpanded(false, false, false), true);
});

test('始终折叠模式：四种组合全部收起', () => {
    assert.equal(turnProcessDefaultExpanded(true, false, true), false);
    assert.equal(turnProcessDefaultExpanded(true, true, true), false);
    assert.equal(turnProcessDefaultExpanded(false, true, true), false);
    assert.equal(turnProcessDefaultExpanded(false, false, true), false);
});

test('引用块样式：过程条默认展开（与默认模式同口径，不再强制收成折叠头）', () => {
    assert.equal(turnProcessDefaultExpanded(true, false, false, true), true);
    assert.equal(turnProcessDefaultExpanded(true, true, false, true), true);
    assert.equal(turnProcessDefaultExpanded(false, true, false, true), false);
    assert.equal(turnProcessDefaultExpanded(false, false, false, true), true);
    // 显式开启「始终折叠」时引用块样式同样收起（用户手动开的设置优先）
    assert.equal(turnProcessDefaultExpanded(true, false, true, true), false);
    assert.equal(turnProcessDefaultExpanded(false, false, true, true), false);
});

// ---- 回答气泡内思考块默认折叠 ----

test('默认模式思考块：思考中展开、思考结束（开始作答 / 轮次收尾）默认收起', () => {
    assert.equal(answerThinkingDefaultCollapsed(true, false), false, '思考进行中展开');
    assert.equal(answerThinkingDefaultCollapsed(false, false), true, '思考结束即收起');
});

test('始终折叠模式思考块：思考中也收起', () => {
    assert.equal(answerThinkingDefaultCollapsed(true, true), true);
    assert.equal(answerThinkingDefaultCollapsed(false, true), true);
});

// ---- 过程折叠体内思考块默认折叠 ----

test('过程区思考块：两种模式一律默认收起（思考完即折起，点开才渲染）', () => {
    assert.equal(processThinkingDefaultCollapsed(false), true);
    assert.equal(processThinkingDefaultCollapsed(true), true);
    // 边界值：undefined/null 同样收起（宁收勿摊开）
    assert.equal(processThinkingDefaultCollapsed(undefined), true);
    assert.equal(processThinkingDefaultCollapsed(null), true);
});

test('引用块样式（quote）：思考恒默认收成一行（流式中也是，单行跑马灯），点击才展开', () => {
    // 「一行一步、点击行展开详情」是设置项自己的文案：竖线里不该躺着一整段展开的思考正文。
    assert.equal(processThinkingDefaultCollapsed(false, true), true);
    assert.equal(processThinkingDefaultCollapsed(true, true), true);
    // 回答气泡里的思考：流式中也只占一行，结束后收成一行
    assert.equal(answerThinkingDefaultCollapsed(true, false, true), true);
    assert.equal(answerThinkingDefaultCollapsed(false, false, true), true);
});

test('接线：两处思考块都把 aiToolChainStyle 传进判定（否则切引用块后思考仍是展开的卡）', () => {
    const code = read('src/ai/compose/chat-factory.ts');
    assert.match(code, /processThinkingDefaultCollapsed\(ports\.settings\.aiAlwaysCollapse === true,\s*\n?\s*ports\.settings\.aiToolChainStyle === 'quote'\)/,
        'renderProcessThinking 没把引用块样式传给判定');
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards, /answerThinkingDefaultCollapsed\(stillThinking, settings\.aiAlwaysCollapse === true,\s*\n?\s*settings\.aiToolChainStyle === 'quote'\)/,
        'updateAssistantElement 没把引用块样式传给判定');
});

test('思考完就收起：思考结束的判定以「开始作答（有正文 / 实时工具卡）」为界，不再由过程折叠联动强制展开', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    // stillThinking = 流式中且尚未开始作答；作答一开始就不再算「思考中」（即使流式还没结束）
    assert.match(cards, /const answering = !!streaming && !!message\.reasoning && \(!!message\.content \|\| hasLiveTools\);/,
        '缺少「已开始作答」判定');
    assert.match(cards, /const stillThinking = !!streaming && !answering;/,
        'stillThinking 必须由流式与作答状态共同决定');
    // 过程折叠体展开时不再给过程项传 expandThinking（否则思考链会被强制摊开）
    const blocks = read('src/ai/chat/ai-transcript-blocks.ts');
    assert.equal(/expandThinking/.test(blocks), false,
        '过程项渲染不应再传 expandThinking 强制展开思考链');
    assert.equal(/expandThinking/.test(cards), false,
        '思考块判定不再接受 expandThinking 联动展开');
});

test('折叠态懒渲染：收起的思考块不渲染正文，展开时按需补渲染', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards, /if \(!think\.classList\.contains\('collapsed'\)\) \{[\s\S]{0,160}?ctx\.ui\.renderThinkBody\(/,
        '回答气泡内思考块：收起时不应调 renderThinkBody（应只在不 collapsed 时渲染）');
    assert.match(cards, /head\.addEventListener\('click', \(\) => \{[\s\S]{0,400}?toggleThink\(think\);[\s\S]{0,400}?if \(!think\.classList\.contains\('collapsed'\)\) \{[\s\S]{0,200}?ctx\.ui\.renderThinkBody\(/,
        '回答气泡内思考块：卡头展开时要按需补渲染思考体');
    // 收起态空 body 带 data-lazy 标记（引用块样式据此区分「还没渲染」与「等待模型响应」）
    assert.match(cards, /else if \(thinkBody\) \{\s*\n?\s*thinkBody\.dataset\.lazy = '1';/, '懒渲染空 body 必须打 data-lazy 标记');
    const css = read('src/styles/ai.css');
    assert.match(css, /\.ai-tool-chain-quote \.ai-think\.thinking \.ai-think-body:empty:not\(\[data-lazy\]\),/,
        '引用块样式的等待占位隐藏规则要排除懒渲染的空 body');
    const code = read('src/ai/compose/chat-factory.ts');
    const proc = code.slice(code.indexOf('function renderProcessThinking'));
    assert.match(proc, /head\.addEventListener\('click', \(\) => \{\s*\n?\s*toggleThink\(think\);\s*\n?\s*if \(!think\.classList\.contains\('collapsed'\)\) renderThinkBody\(body, message, false\);/,
        '过程思考块：展开时要按需补渲染思考体');
    assert.match(proc, /if \(!collapsed\) renderThinkBody\(body, message, false\);/,
        '过程思考块：仅默认展开时渲染思考体');
    assert.equal(/renderThinkBody\(body, message, false\);\s*\n\s*think\.append\(head, body\)/.test(proc), false,
        '过程思考块不应在构造时无条件渲染思考体');
});

test('回归：过程区思考块的手动展开记忆优先于 alwaysCollapse（调用处接线）', () => {
    // 纯函数只给默认值；手动记忆（含 false=用户手动展开）必须在调用处优先，
    // 与回答气泡内思考块（storedThink !== undefined）同构。否则手动展开的思考块
    // 在任意 renderMessages(true) 后被强制收起。
    // B14：renderProcessThinking 的函数体已迁进 compose/chat-factory.ts
    const code = read('src/ai/compose/chat-factory.ts');
    assert.match(code, /storedThink !== undefined\s*\n?\s*\?\s*storedThink\s*\n?\s*:\s*processThinkingDefaultCollapsed\(/,
        'renderProcessThinking 未让手动记忆优先于默认折叠判定');
});

// ---- R1：流式折叠态 body 预建 ----

test('body 预建：展开时必建；始终折叠 + 流式也要建（点开才不空白）', () => {
    assert.equal(shouldEnsureBody(true, false, false), true);
    assert.equal(shouldEnsureBody(true, true, false), true);
    assert.equal(shouldEnsureBody(false, true, false), false);
    assert.equal(shouldEnsureBody(false, true, true), true);
    // 始终折叠但轮次已结束：不必预建，点开时按需懒建即可
    assert.equal(shouldEnsureBody(false, false, true), false);
    // 引用块样式：流式中同样预建（用户中途手动收起再展开不空白），轮次结束后按需懒建
    assert.equal(shouldEnsureBody(false, true, false, true), true);
    assert.equal(shouldEnsureBody(false, false, false, true), false);
});

// ---- 接线护栏 ----

test('接线：main.js 默认关 + 存量归一', () => {
    const code = readImpls(['main', 'settings-normalize']) + read('src/core/format-settings.ts');
    assert.match(code, /aiAlwaysCollapse:\s*false/, '默认值必须是关（会改变默认体验，须主动开启）');
    assert.match(code, /s\.aiAlwaysCollapse = s\.aiAlwaysCollapse === true/, '缺少存量配置归一（缺键即关）');
});

test('接线：设置页开关四处齐全', () => {
    const html = read('index.html');
    const panel = stripTypes(read('src/ai/ai-panel.ts'));
    // B30a：设置页节点表已搬进 ai/panel/ai-dom-refs.ts
    const refs = read('src/ai/panel/ai-dom-refs.ts');
    const dialog = read('src/ai/settings/ai-settings-dialog.ts');
    assert.match(html, /id="ai-opt-always-collapse"/, '设置页缺少开关 DOM');
    assert.match(refs, /alwaysCollapse:\s*document\.getElementById\('ai-opt-always-collapse'\)/, 'opt 表缺条目');
    assert.match(dialog, /opt\.alwaysCollapse\.checked = settings\.aiAlwaysCollapse === true/, '缺回填');
    assert.match(read('src/ai/settings/ai-chat-display-bindings.ts'), /toggle\(opt\.alwaysCollapse,/, '缺写入');
});

test('接线：ai-panel 两处判定走纯函数 + 显示方式菜单有开关', () => {
    // B10：showMoreMenu 搬进 settings/ai-settings-menus.ts，菜单项的断言要跟着搬（拼成一份扫）。
    const code = stripTypes(read('src/ai/ai-panel.ts')) + '\n' + read('src/ai/settings/ai-settings-menus.ts')
        + '\n' + read('src/ai/compose/chat-factory.ts');
    // 提交 6：renderTurn 搬进 chat/ai-transcript-blocks.ts，这两条判定随它走
    const blocksCode = read('src/ai/chat/ai-transcript-blocks.ts');
    assert.match(blocksCode, /turnProcessDefaultExpanded\(/, 'renderTurn 未走纯函数判定');
    assert.match(blocksCode, /shouldEnsureBody\(/, 'R1 护栏：未预建流式折叠体 body');
    // 引用块样式把样式值传给两处判定（过程条默认展开已与默认模式同口径；预建仍带上样式）
    assert.match(blocksCode, /const quoteStyle = deps\.settings\.aiToolChainStyle === 'quote';/,
        'renderTurn 没取引用块样式');
    assert.match(blocksCode, /turnProcessDefaultExpanded\(turnRunning, finalHasBody, deps\.settings\.aiAlwaysCollapse === true, quoteStyle\)/,
        '过程条默认展开判定没传引用块样式');
    assert.match(blocksCode, /shouldEnsureBody\(expanded, turnRunning, deps\.settings\.aiAlwaysCollapse === true, quoteStyle\)/,
        '流式 body 预建判定没传引用块样式（流式中途收起再点开会是空白）');
    // B14 起 renderProcessThinking 在 compose/chat-factory.ts（上面已把工厂拼进 code）
    assert.match(code, /processThinkingDefaultCollapsed\(/, 'renderProcessThinking 未走纯函数判定');
    // 精确钉住菜单项：不能只搜「始终折叠」（注释里也有这词，会自证式假阳性）。
    // 菜单项必须真的写 settings.aiAlwaysCollapse + saveSettings + 重渲染，且 checked 绑定当前值。
    assert.match(code, /label:\s*'过程区始终折叠',\s*checked:\s*settings\.aiAlwaysCollapse === true/,
        '显示方式菜单缺少带 checked 绑定的「过程区始终折叠」项');
    assert.match(code, /label:\s*'过程区始终折叠'[\s\S]{0,200}settings\.aiAlwaysCollapse = settings\.aiAlwaysCollapse !== true[\s\S]{0,100}saveSettings\(\)/,
        '菜单项未写入设置或保存');
});

test('边界值：undefined/null 输入安全回落，不抛错', () => {
    assert.equal(turnProcessDefaultExpanded(undefined, undefined, undefined), true);
    assert.equal(turnProcessDefaultExpanded(null, null, null), true);
    assert.equal(answerThinkingDefaultCollapsed(undefined, undefined, undefined), true);
    assert.equal(answerThinkingDefaultCollapsed(null, null, null), true);
    assert.equal(shouldEnsureBody(undefined, undefined, undefined), false);
});

test('接线：ai-tool-cards 思考块判定走纯函数', () => {
    const code = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(code, /answerThinkingDefaultCollapsed\(/, '回答气泡内思考块未走纯函数判定');
});
