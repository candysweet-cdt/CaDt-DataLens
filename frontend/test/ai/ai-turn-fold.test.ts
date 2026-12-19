// 轮次过程折叠的结构护栏：一轮只能有一条折叠条（一个头 + 一个折叠状态）。
//
// 背景：过程内容曾按「已回答的提问卡」切成多段以守住时间序，先把折叠头
// 收到轮级（否则同一轮里「已完成 · 用时 13 分 9 秒」重复出现三次，看起来像跑了三轮）；
// 提问卡不再切段——「body｜卡｜body」展开时过程被打断，改由
// 「含已答提问的轮完成后默认展开」兜住问答记录的可见性（turn-fold-redesign.md §5）。
//
// **提交 6 改造**：renderTurn 搬进 `chat/ai-transcript-blocks.ts`，
// 于是本文件按两层重新分工：
// · **行为**（key 只到轮 / 折叠头只出一个 / 插话整条渲染 / 点头同步各段 / 锚定补偿）
// 由 `test/ai/chat/ai-transcript-blocks.test.ts` 的 13 例在最小假 DOM 上真跑；
// · **结构不变量**（本文件的源码断言）继续钉住几条「一旦回退就静默出错」的写法，
// 断言对象换成模块。
// 判据与前几批一致：问「这条断言在实现搬走后还红不红」。
//
// R1 折叠状态 key 不带段号（带段号就等于每段一个开关）
// R2 折叠头只在 isFoldHead 段创建，续段只出无头 body 容器
// R3 点头后同一轮所有段同步开合
// R4 续段收起时不占位（否则空容器把卡片间距翻倍）
// R5 已答提问卡不切段，留在过程流里按时间序渲染
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

function read(rel) {
    return readFileSync(join(SRC, rel), 'utf8');
}

// 提交 6：轮次块的实现在模块里；宿主只留一行转发
const blocks = () => read('ai/chat/ai-transcript-blocks.ts');

test('轮次折叠：key 只到轮，段号不进折叠状态', () => {
    const mod = blocks();
    assert.ok(!/\+\s*':s'\s*\+\s*segIndex/.test(mod),
        '折叠状态 key 不许再拼段号——那一轮就会按段数长出多个独立开关');
    assert.match(mod, /const turnFoldKey = session\.id \+ ':' \+ \(group\.user \? 'u' \+ group\.user\.ts : 'g' \+ group\.startIndex\)/);
    // 同一个 key 同时用于状态记忆、DOM 标记与点击同步
    assert.match(mod, /const key = turnFoldKey;/);
    // B14：转录视图与上滑分页都在 chat-factory 内部直调模块，主文件不再留 renderTurn 转发
    const panel = stripTypes(read('ai/ai-panel.ts'));
    const factory = read('ai/compose/chat-factory.ts');
    assert.doesNotMatch(panel, /const renderTurn = \(\.\.\.args\) => transcriptBlocksMod\.renderTurn/);
    assert.match(factory, /transcriptBlocks\.renderTurn\(group, session/,
        'chat-factory 必须直调轮次块模块，不许把实现写回来');
    assert.doesNotMatch(panel, /const turnFoldKey = session\.id \+ ':'/);
});

test('轮次折叠：折叠头只在首个可渲染段创建', () => {
    const mod = blocks();
    assert.match(mod, /const foldHeadIndex = segments\.findIndex\(\(seg, idx\) => !seg\.steer && !seg\.note && segRenderable\(seg, idx\)\)/,
        '留痕段（模型切换 / 应急收缩）与插话段一样不参与折叠头归属');
    // head 的创建必须在 isFoldHead 分支里，续段只挂 body
    const headBlock = mod.match(/if \(isFoldHead\) \{[\s\S]*?fold\.appendChild\(head\);\s*\}/);
    assert.ok(headBlock, '折叠头应当被 isFoldHead 包住');
    assert.match(headBlock[0], /className = 'ai-process-head'/);
    // 续段靠 cont 类区分：无头、共享同一个开合状态
    assert.match(mod, /\(isFoldHead \? '' : ' cont'\)/);
});

test('轮次折叠：已答提问卡不切段，留在过程流里', () => {
    const mod = blocks();
    assert.ok(!/segments\.push\(\{ask:/.test(mod),
        '已答提问卡不许再把过程流切成 body｜卡｜body（2026-11-19 作者裁定）');
    assert.ok(!/hasSettledAsk/.test(mod),
        '提问卡不参与默认展开判定——与其他过程条目同一条开合规则');
});

test('轮次折叠：用户插话整条渲染在折叠区外', () => {
    const mod = blocks();
    assert.match(mod, /segments\.push\(\{steer: item\}\)/);
    assert.match(mod, /if \(seg\.steer\) \{[\s\S]*?deps\.blocks\.message\(seg\.steer\.message, seg\.steer\.index, session, host, turnOptions\);[\s\S]*?return;/);
    // 插话段不参与折叠判定，避免把用户消息塞进过程 body
    assert.match(mod, /const segHasBody = \(seg: any, segIndex: number\) => !seg\.steer &&/);
    assert.match(mod, /const segRenderable = \(seg: any, segIndex: number\) => !seg\.steer &&/);
});

test('轮次折叠：点头同步同一轮所有段', () => {
    const mod = blocks();
    // M1：fragment 只承载绘制，续段查找指向真实宿主（foldScope）
    assert.match(mod, /const foldScope: Element = turnOptions\.foldScope \|\| host;/);
    assert.match(mod, /for \(const node of foldScope\.querySelectorAll\('\.ai-process'\)\) \{/);
    assert.match(mod, /dataset\.processKey === key\) node\.classList\.toggle\('collapsed', !next\)/);
    // 展开时每个段各自的懒建 body 都要补上（各段 ensureBody 是独立闭包）；
    // 流式中点收起也先补建：之后到达的工具卡要挂进这个折叠体里，否则落回顶层。
    assert.match(mod, /segEnsureBody\.push\(ensureBody\)/);
    assert.match(mod, /if \(next \|\| turnRunning\) segEnsureBody\.forEach\(\(fn\) => fn\(\)\)/);
});

test('轮次折叠：续段收起不占位，展开与首段同缩进', () => {
    const css = readAllStyles();
    assert.match(css, /\.ai-process\.cont\.collapsed \{ display: none; \}/);
    assert.match(css, /\.ai-process\.cont > \.ai-process-body \{ margin-top: 0; \}/);
});

test('分支会话：标题派生自母会话，不留成「新会话」', () => {
    // B33：branchSessionAt 迁 session/ai-session-lifecycle.ts，断言随实现走
    const block = read('ai/session/ai-session-lifecycle.ts');
    // 派生标题必须真的传给 createSessionData，而不是再调一次空的
    assert.match(block, /createData\(sourceTitle \? '分支 · ' \+ sourceTitle : '分支'\)/,
        '分支标题须带上母会话标题，母会话无标题时退化为「分支」');
    // 占位标题（新会话 / 会话）不能派生出「分支 - 新会话」这种无意义标题
    assert.match(block, /source\.title !== '新会话' && source\.title !== '会话'/);
});

test('轮次折叠：点头开合后以折叠头为锚补偿 scrollTop，视图不跳', () => {
    const mod = blocks();
    const start = mod.indexOf("head.addEventListener('click'");
    const end = mod.indexOf('fold.appendChild(head)', start);
    const click = mod.slice(start, end);
    assert.ok(click.length > 100, '折叠头 click 源码切片失效');
    // 开合前量锚点、开合后按锚点位移补偿 scrollTop（同一轮续段同步开合会顶走视口）
    assert.match(click, /head\.getBoundingClientRect\(\)\.top/, '点击前要量折叠头的视口位置');
    assert.match(click, /anchorScrollDelta\(/, '要用锚定纯函数算补偿量');
    // M1：补偿量写回实际滚动容器（scrollHost），不是绘制目标（fragment / 归档列表）
    assert.match(mod, /const scrollHost: Element = turnOptions\.scrollHost \|\| \(turnOptions\.archived \? deps\.msgHost\(\) : host\) \|\| host;/);
    assert.match(click, /scrollHost\.scrollTop = scrollBefore \+ delta/, '要把补偿量写回实际滚动容器');
    // 补偿后同步滚动基准，避免程序位移被滚动监听当成用户上滚、误解除贴底
    assert.match(click, /deps\.noteProgrammaticScroll\(scrollHost, scrollHost\.scrollTop\)/);
    // 只从单一来源导入锚定函数，不许就地重写
    assert.match(mod, /anchorScrollDelta[^\n]*from '\.\/ai-scroll-follow\.ts'/);
});

test('消息操作栏：纯图标按钮必须挂 data-tip，否则悬停无气泡', () => {
    // appendActions 搬进 chat/ai-message-actions.ts（实现唯一）
    const panel = read('ai/chat/ai-message-actions.ts');
    const append = panel.slice(panel.indexOf('function appendActions'));
    assert.ok(append.length > 100, 'appendActions 源码切片失效');
    const addFn = append.match(/const add = \(act: string, label: string, disabled\?: boolean\) => \{[\s\S]*?\n        \};/);
    assert.ok(addFn, '找不到 appendActions 里的 add() 按钮工厂');
    // tooltip 运行时只认 data-tip；只设 aria-label 不会弹气泡（用户反馈「分不清按钮干啥的」）
    assert.match(addFn[0], /button\.dataset\.tip = label/, 'add() 必须把 label 同时写进 data-tip');
    // 文案与无障碍名同源：两处都还留着，别顾此失彼
    assert.match(addFn[0], /setAttribute\('aria-label', label\)/, '无障碍名不能因为加了 tooltip 就丢');
});
