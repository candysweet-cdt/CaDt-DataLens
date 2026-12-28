// ai-tool-cards 纯函数测试：流式工具卡的增量摘要（liveToolSummary）、占位行顺序对齐、spinner CSS 接线、
// 「已停止但还在转」的运行态口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {liveToolSummary, liveToolParts, liveToolStateText, planLiveRowOrder, toolIsLive, toolShowsFileLink, toolFileOpenTarget} from '../../../src/ai/tools/ai-tool-cards.ts';
import {readAllStyles} from '../../_helpers/css.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';
import {inBrowser} from '../../_helpers/ui-browser.ts';

test('liveToolSummary：能从未闭合的参数 JSON 里捞出 path 与已接收体积', () => {
    // write_file 流式中途：content 字符串尚未闭合，path 已完整
    const partial = '{"path":"docs/笔记.md","content":"# 标题\\n正文第一段';
    const text = liveToolSummary(partial);
    assert.match(text, /^docs\/笔记\.md · 参数接收中 \d+(\.\d+)? (B|KB)$/);
    // 完整 JSON 也能取 path
    assert.match(liveToolSummary('{"path":"a/b.json","content":"{}"}'), /^a\/b\.json · /);
});

test('liveToolSummary：无 path 时只报体积；空参数报 0 B', () => {
    assert.equal(liveToolSummary('{"command":"git status"}'), '参数接收中 24 B');
    assert.equal(liveToolSummary(''), '参数接收中 0 B');
    assert.equal(liveToolSummary(null), '参数接收中 0 B');
    // 超过 1 KB 换算成 KB 显示
    const big = 'x'.repeat(2048);
    assert.match(liveToolSummary(big), /参数接收中 2\.0 KB$/);
});

test('liveToolSummary：path 含转义字符且未闭合时退回原文显示', () => {
    // \" 被截断在反斜杠处：JSON.parse 会失败，退回原文（不抛异常）
    const tricky = '{"path":"a\\\\b\\';
    const text = liveToolSummary(tricky);
    assert.match(text, /参数接收中 \d+ B$/);
});

test('liveToolParts：拆出文件名 / 目录 / 已接收体积与 content-so-far', () => {
    const partial = '{"path":"frontend/src/ai/ai-classifier-verdict.ts","content":"// 注释\nexport function foo() {\n  return 1;';
    const parts = liveToolParts(partial);
    assert.equal(parts.name, 'ai-classifier-verdict.ts');
    assert.equal(parts.dir, 'frontend/src/ai');
    assert.equal(parts.path, 'frontend/src/ai/ai-classifier-verdict.ts');
    assert.match(parts.size, /^(\d+(\.\d+)? (B|KB))$/);
    // 未闭合的 content 字面量解码：\n 换行可用，截断处原文保留
    assert.equal(parts.content, '// 注释\nexport function foo() {\n  return 1;');
});

test('liveToolParts：Windows 反斜杠路径与无 path 场景', () => {
    const win = liveToolParts('{"path":"D:\\data\\样本.json","content":"{}"}');
    assert.equal(win.name, '样本.json');
    assert.equal(win.dir, 'D:\\data');
    const none = liveToolParts('{"command":"git status"}');
    assert.equal(none.path, '');
    assert.equal(none.name, '');
    assert.equal(none.content, null);
    assert.match(none.size, /^\d+ B$/);
});

test('liveToolParts：content 中途截断在转义序列上不抛异常', () => {
    // content 值以 \u 截断：decode 截掉悬空反斜杠后仍可能 parse 失败 → 退回手写替换
    const tricky = liveToolParts('{"path":"a.md","content":"x\\u00e9\\u0');
    assert.ok(typeof tricky.content === 'string');
});

test('liveToolStateText：零字节显示「等待参数…」，收到首块才报体积', () => {
    // 工具调用头（name）先到、参数还在路上：显示「接收中 0 B」像计数器坏了
    assert.equal(liveToolStateText(liveToolParts('')), '等待参数…');
    assert.equal(liveToolStateText(liveToolParts(null)), '等待参数…');
    // 有字节后按已接收体积上报（1 字节也要报，不能因为没 path 就退回等待态）
    assert.equal(liveToolStateText(liveToolParts('{"path"')), '接收中 7 B');
    assert.equal(liveToolStateText(liveToolParts('{"command":"git status"}')), '接收中 24 B');
    assert.equal(liveToolStateText(liveToolParts('x'.repeat(2048))), '接收中 2.0 KB');
    // chars 是原始长度：格式化后仍要能判定「是不是一字未到」
    assert.equal(liveToolParts('').chars, 0);
    assert.equal(liveToolParts('{"path":"a.md"}').chars, '{"path":"a.md"}'.length);
});

test('planLiveRowOrder：顺序不变时零 DOM 操作（spinner 不会每帧回弹）', () => {
    const a = {id: 'a'}, b = {id: 'b'}, c = {id: 'c'};
    const same = planLiveRowOrder([a, b], [a, b]);
    assert.deepEqual(same.moves, [], '顺序没变却要移动节点 → 会重启 ::before 动画');
    assert.equal(same.trim, 0);
    assert.deepEqual(same.final, [a, b]);
    // 追加新行：只动新位置，已有行保持原位
    const add = planLiveRowOrder([a], [a, b]);
    assert.deepEqual(add.moves, [1]);
    assert.equal(add.trim, 0);
    assert.deepEqual(add.final, [a, b]);
    // 删除行：只裁尾部，不移动保留下来的行
    const del = planLiveRowOrder([a, b], [b]);
    assert.deepEqual(del.final, [b]);
    assert.equal(del.trim, 1);
    // 换序 / 反序：最小移动且最终顺序正确
    const swap = planLiveRowOrder([a, b], [b, a]);
    assert.deepEqual(swap.final, [b, a]);
    assert.ok(swap.moves.length <= 1);
    const rev = planLiveRowOrder([a, b, c], [c, b, a]);
    assert.deepEqual(rev.final, [c, b, a]);
    assert.equal(rev.trim, 0);
});

test('spinner 相位接线：CSS 周期与 JS 常量一致，且接受 --ai-spin-phase', () => {
    const css = readAllStyles();
    const rule = css.match(/\.ai-tool-spinner::before\s*\{[^}]*\}/);
    assert.ok(rule, '找不到 .ai-tool-spinner::before 规则');
    assert.match(rule[0], /animation:\s*ai-spin\s+0\.9s/, '周期须与 AI_SPIN_MS = 900 同步');
    assert.match(rule[0], /animation-delay:\s*var\(--ai-spin-phase/, '负 delay 变量不能丢，否则重建仍会回弹');
});

test('可视化 loading 相位接线：三条动画周期与 JS 常量一致，接受负 delay 变量', () => {
    const css = readAllStyles();
    // toolMeta / renderReadLinesInto 已搬 ai-tool-card-parts.ts（P2）
    const cards = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/tools/ai-tool-card-parts.ts', import.meta.url), 'utf8');
    // 三条动画各自的周期（扫光 1.9s / 转环 0.9s / 呼吸 1.7s）与负 delay 变量必须接线。
    // P3c 只把 keyframes 名字收敛（ai-todo-spin → ai-spin、ai-widget-sweep → ai-shimmer），
    // **周期一个字都没动**——它们与 JS 的 WIDGET_*_MS 常量严格对齐，改了负 delay 相位就会回弹。
    const before = css.match(/\.ai-widget:not\(\[data-widget-ready\]\):not\(\.ai-widget-oversize\)::before\s*\{[^}]*\}/);
    const after = css.match(/\.ai-widget:not\(\[data-widget-ready\]\):not\(\.ai-widget-oversize\)::after\s*\{[^}]*\}/);
    const base = css.match(/\.ai-widget:not\(\[data-widget-ready\]\):not\(\.ai-widget-oversize\)\s*\{[^}]*\}/);
    assert.ok(before && after && base, '找不到 widget loading 的三条 CSS 规则');
    assert.match(before[0], /animation:\s*ai-spin\s+\.9s/, '转环周期须与 WIDGET_SPIN_MS = 900 同步');
    assert.match(before[0], /animation-delay:\s*var\(--ai-widget-spin-phase/, '转环负 delay 不能丢');
    assert.match(base[0], /animation:\s*ai-shimmer\s+1\.9s/, '扫光周期须与 WIDGET_SWEEP_MS = 1900 同步');
    assert.match(base[0], /animation-delay:\s*var\(--ai-widget-sweep-phase/);
    assert.match(after[0], /animation:\s*ai-widget-breathe\s+1\.7s/, '呼吸周期须与 WIDGET_BREATHE_MS = 1700 同步');
    assert.match(after[0], /animation-delay:\s*var\(--ai-widget-breathe-phase/);
    // JS 侧常量与每帧调用接线
    assert.match(cards, /const WIDGET_SPIN_MS = 900/);
    assert.match(cards, /const WIDGET_SWEEP_MS = 1900/);
    assert.match(cards, /const WIDGET_BREATHE_MS = 1700/);
    assert.match(cards, /if \(streaming\) syncWidgetLoadingPhase\(md, message\)/, 'restore 后必须补相位');
});

test('工具卡折叠态懒渲染：默认折叠的卡不先填 body，展开时按同一分支现填', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('function renderToolMessage'), src.indexOf('function enhanceAnswerBody'));
    assert.ok(fn.length > 100, 'renderToolMessage 源码切片失效');
    // 默认折叠判定必须在 fillBody 定义之前（先建完再折起等于没省）
    const collapseAt = fn.indexOf("card.classList.add('collapsed')");
    const fillAt = fn.indexOf('const fillBody = () => {');
    assert.ok(collapseAt > 0 && fillAt > 0 && collapseAt < fillAt,
        '默认折叠判定必须先于 body 填充');
    // 正文填充收进 fillBody 闭包，由幂等的 ensureBody 只跑一次
    assert.match(fn, /const fillBody = \(\) => \{[\s\S]*?renderReadLinesInto\(body, bodyText\);[\s\S]*?\n\s*\};/,
        '行号行等正文填充应集中在 fillBody 闭包里');
    assert.match(fn, /const ensureBody = \(\) => \{\s*\n?\s*if \(bodyFilled\) return;\s*\n?\s*bodyFilled = true;\s*\n?\s*fillBody\(\);[\s\S]{0,80}\};/,
        'ensureBody 必须幂等');
    // 只有默认展开的卡才立即填；点击展开后按需补填
    assert.match(fn, /else \{\s*\n?\s*card\.append\(head, body\);[\s\S]{0,260}?if \(!card\.classList\.contains\('collapsed'\)\) ensureBody\(\);[\s\S]{0,80}?\}/,
        '初始展开的卡才立即填 body，折叠卡留给展开时填');
    assert.match(fn, /card\.classList\.toggle\('collapsed'\);[\s\S]{0,200}?if \(!card\.classList\.contains\('collapsed'\)\) ensureBody\(\);/,
        '卡头点击展开后要按需补填 body');
});

test('折叠态懒渲染（真实 DOM）：思考块与按行读取卡默认不建正文，点开才填', t => {
    inBrowser(t, ['src/ai/tools/ai-tool-cards.ts'], async ({createAIToolCards}, check) => {
        let thinkRenders = 0;
        const folds = new Map<string, boolean>();
        const session = {id: 's1'};
        const settings: any = {};
        const tools = createAIToolCards({
            settings, toolStateText: () => '完成', currentSession: () => session,
            getScopeRoot: () => '', appendActions: () => {},
            assistantName: () => 'AI',
            aiThinkKey: (m: any, i: any) => 's1:' + (m.ts || i),
            aiThinkLabel: (_m: any, streaming: boolean) => streaming ? '正在思考…' : '已深度思考',
            thinkFoldState: folds,
            toggleThink: (think: any) => {
                const collapsed = !think.classList.contains('collapsed');
                think.classList.toggle('collapsed', collapsed);
                folds.set(think.dataset.thinkKey, collapsed);
            },
            resolveAIImages: () => {},
            ui: {
                renderThinkBody: (body: any) => { thinkRenders += 1; body.textContent = '思考正文'; },
                renderMarkdown: () => '',
            },
        } as any);

        // ① 思考块：轮次已结束 → 默认收起且不渲染正文；点卡头才按需渲染
        const wrap = document.createElement('div');
        wrap.className = 'ai-msg assistant';
        const bubble = document.createElement('div');
        bubble.className = 'ai-bubble';
        const md = document.createElement('div');
        md.className = 'ai-md';
        bubble.appendChild(md);
        wrap.appendChild(bubble);
        const msg: any = {role: 'assistant', content: '', reasoning: '想了很久', ts: 100, status: 'done'};
        tools.updateAssistantElement(wrap, msg, false, {session});
        const think = wrap.querySelector('.ai-think')!;
        check(!!think && think.classList.contains('collapsed'), '思考结束默认收起');
        check(thinkRenders === 0, '收起的思考块不渲染正文');
        (think.querySelector('.ai-think-head') as HTMLElement).click();
        check(!think.classList.contains('collapsed') && thinkRenders === 1, '点开折叠头才按需渲染思考正文');
        check(think.querySelector('.ai-think-body')!.textContent === '思考正文', '展开后正文已填');
        (think.querySelector('.ai-think-head') as HTMLElement).click();
        check(think.classList.contains('collapsed') && thinkRenders === 1, '再次收起不重复渲染');

        // ② 按行读取卡：默认折叠且不建行号行 DOM；点开后现填
        const host = document.createElement('div');
        const lines = '文件：a.rs\n\n 1\tfn a() {}\n 2\tfn b() {}\n 3\tfn c() {}';
        tools.renderToolMessage(host, {name: 'read_file', toolCallId: 'c1', status: 'done',
            arguments: JSON.stringify({path: 'a.rs', startLine: 1, endLine: 3}), content: lines}, {}, session);
        const card = host.querySelector('.ai-tool-card')!;
        check(card.classList.contains('collapsed'), '按行读取卡默认收起');
        check(!host.querySelector('.ai-read-line'), '折叠态未建行号行 DOM');
        (card.querySelector('.ai-tool-head-toggle') as HTMLElement).click();
        check(!card.classList.contains('collapsed'), '点开卡头后展开');
        check(host.querySelectorAll('.ai-read-line').length === 3, '展开时按需建出行号行');

        // ③ 失败卡：引用块样式（一行一步）也默认收起；胶囊卡片保持默认展开看失败原因
        settings.aiToolChainStyle = 'quote';
        const errHost = document.createElement('div');
        tools.renderToolMessage(errHost, {role: 'tool', name: 'search_text', toolCallId: 'e1', status: 'error',
            arguments: JSON.stringify({query: 'foo'}), content: '工具执行失败：boom'}, {}, session);
        const errCard = errHost.querySelector('.ai-tool-card')!;
        check(errCard.classList.contains('collapsed'), '引用块样式下失败卡默认收起');
        settings.aiToolChainStyle = 'card';
        const errHost2 = document.createElement('div');
        tools.renderToolMessage(errHost2, {role: 'tool', name: 'search_text', toolCallId: 'e2', status: 'error',
            arguments: JSON.stringify({query: 'foo'}), content: '工具执行失败：boom'}, {}, session);
        const errCard2 = errHost2.querySelector('.ai-tool-card')!;
        check(!errCard2.classList.contains('collapsed'), '胶囊卡片下失败卡仍默认展开');
    });
});

test('工具卡折叠动画：refreshToolWrap 在整卡重建时补收缩，且尊重减少动画', () => {
    // 工具卡 run_command / search_text 等 running 展开、done 折叠；状态更新走整卡重建
    // （wrap.innerHTML=''），新节点一出生就折叠，纯 CSS transition 不会触发。试点用 Web Animations
    // 从旧高度补一段收缩，避免跑完瞬间矮一截的闪。这里断言接线没被后续重构碰掉。
    // toolHalted 已搬 ai/panel/pure-metrics.ts（P2）
    // T3 起 run_command / background_command 在 tools/bundles/command-bundle.ts，一并计入
    // B17：refreshToolWrap / sendAppMessage 迁 compose/turn-factory.ts，切片先找实现体再退回主文件
    const turn = readFileSync(new URL('../../../src/ai/compose/turn-factory.ts', import.meta.url), 'utf8');
    const panel = turn
        + stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'))
        + readFileSync(new URL('../../../src/ai/panel/pure-metrics.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/tools/bundles/command-bundle.ts', import.meta.url), 'utf8');
    const fn = panel.slice(panel.indexOf('function refreshToolWrap'), panel.indexOf('function sendAppMessage'));
    assert.ok(fn.length > 100, 'refreshToolWrap 源码切片失效');
    // 只在「旧卡展开 → 新卡折叠」的状态翻转时触发（避免每次刷新都播）
    assert.match(fn, /oldCard\.classList\.contains\('collapsed'\)/, '必须读旧卡的折叠态');
    assert.match(fn, /newCard\.classList\.contains\('collapsed'\)/, '必须读新卡的折叠态');
    // 补动画用 Web Animations（height 只改视觉、不占布局，贴底一次到位）
    assert.match(fn, /newCard\.animate\(/, '折叠收缩须走 Web Animations');
    assert.match(fn, /prefers-reduced-motion: reduce/, '必须尊重系统减少动画');
});

test('审批正文：低优先级项被 flex 压缩时不能压成「一行都看不见」', () => {
    // .ai-tool-body.ai-tool-approval-body 是 max-height + overflow:hidden 的纵向 flex，
    // 命令块与结果输出是 flex: 0 1 auto（可缩）。不设 min-height 时，长 diff 会把它们
    // 压到几 px —— 表现为卡片底部「已应用更改…」只剩半行（用户报告）。
    const css = readAllStyles();
    for (const sel of ['.ai-tool-approval-body .ai-command-line', '.ai-tool-approval-body .ai-approval-output']) {
        const rule = css.match(new RegExp(sel.replace(/\./g, '\\.') + '\\s*\\{[^}]*\\}'));
        assert.ok(rule, '找不到规则 ' + sel);
        assert.match(rule[0], /min-height:\s*[\d.]+em/, sel + ' 必须留 min-height 保底一行');
    }
});

test('toolIsLive：interrupted 是终止态最高优先级（「已停止」的卡片不许再算运行中）', () => {
    // 用户停止时先落 interrupted，status 可能被迟到的审批/分类器回调改回 running：
    // 只看 status 会让 spinner 继续转、正文继续写「执行中…」，与头部「已停止」自相矛盾。
    assert.equal(toolIsLive({status: 'running', interrupted: true}), false);
    assert.equal(toolIsLive({status: 'running'}), true);
    assert.equal(toolIsLive({status: 'pending', interrupted: true}), false);
    assert.equal(toolIsLive({status: 'done'}), false);
    assert.equal(toolIsLive({status: 'error', interrupted: true}), false);
    assert.equal(toolIsLive(null), false);
});

test('工具卡渲染统一走 toolIsLive：不再用裸 status === \'running\' 判定运行态', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('export function createAIToolCards'));
    assert.ok(body.length > 1000, 'createAIToolCards 源码切片失效');
    assert.match(body, /const live = toolIsLive\(message\)/, 'renderToolMessage 必须先算一次 live');
    assert.equal(
        /message\.status\s*===\s*'running'/.test(body),
        false,
        'spinner / 「执行中…」/ 卡片状态色都要走 toolIsLive，否则停止后仍会转圈',
    );
});

test('停止闸门接线：审批 / 分类器回调不许把已停止的卡片点回 running', () => {
    // toolHalted 已搬 ai/panel/pure-metrics.ts（P2）
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'))
        + readFileSync(new URL('../../../src/ai/panel/pure-metrics.ts', import.meta.url), 'utf8')
        // T3 起 run_command / background_command / terminal 的闸门在 tools/bundles/command-bundle.ts
        + readFileSync(new URL('../../../src/ai/tools/bundles/command-bundle.ts', import.meta.url), 'utf8');
    assert.match(panel, /function toolHalted\(toolMessage: any\)/, '缺少 toolHalted 单一判定');
    // 自动放行、人工裁定、审批弹窗、run_command、background_command、写入、补丁：每处 await 之后都要查
    const guards = panel.match(/toolHalted\(/g) || [];
    assert.ok(guards.length >= 6, '停止闸门覆盖不足（只有 ' + guards.length + ' 处）');
    // 端口形态：deps.approval.halted(ctx.toolMessage)（依赖倒置后 toolHalted 收进 approval 端口）
    assert.match(panel, /if \(deps\.approval\.halted\(ctx\.toolMessage\)\) return '用户已停止生成，命令未执行。'/, 'run_command 审批后必须停手');
    assert.match(panel, /function settleInterruptedTool\(/, '结束后仍停在 running 的卡片需要收口兜底');
});

test('liveToolParts：edit_file 的 oldString（闭合才算完整）与 newString-so-far', () => {
    // 工具 schema 的键是 camelCase（ai-tool-defs 的 oldString/newString）——
    // 这里必须用线上真实形态，否则测试会把「按 snake_case 取值」这个 bug 一起固化下来。
    // oldString 已闭合、newString 还在流式接收
    const streaming = liveToolParts('{"path":"a.js","oldString":"const a = 1;\nconst b = 2;","newString":"const a = 1;\nconst b = 2;\nconst c = 3;');
    assert.equal(streaming.oldString, 'const a = 1;\nconst b = 2;');
    assert.equal(streaming.newString, 'const a = 1;\nconst b = 2;\nconst c = 3;');
    // 两个都闭合（newString 未闭合正则照样能取完整值）
    const done = liveToolParts('{"path":"a.js","oldString":"x","newString":"y"}');
    assert.equal(done.oldString, 'x');
    assert.equal(done.newString, 'y');
    // oldString 尚未闭合 → null（不产出 ± 统计的信号）
    const oldStreaming = liveToolParts('{"path":"a.js","oldString":"const a =');
    assert.equal(oldStreaming.oldString, null);
    assert.equal(oldStreaming.newString, null);
    // 旧 snake_case 参数不再被识别（键名统一后不应留兼容分支）
    assert.equal(liveToolParts('{"path":"a.js","old_string":"x","new_string":"y"}').oldString, null);
    // 无 edit 字段的工具不受影响
    assert.equal(liveToolParts('{"command":"git status"}').oldString, null);
});

test('审批正文：读类审批（无 added/removed）不渲染 ± 统计，避免出现 +undefined', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('function renderApprovalBody'));
    assert.ok(body.length > 100, 'renderApprovalBody 源码切片失效');
    // ± 统计必须有 added/removed 门卫（与工具卡头部统计同一判定）：read 审批
    // （read_file / 列目录 / 搜索起点）没有 diff 数字，直接拼会出「+undefined −undefined」
    assert.match(
        body,
        /if \(approval\.added \|\| approval\.removed\) \{\s*const stat = document\.createElement/,
        '审批 meta 的 ± 统计缺少 added/removed 门卫',
    );
    // 读类审批收尾文案按读取措辞，不写「已应用更改」
    assert.match(body, /readKind \? '已授权读取'/, '读类审批收尾文案应按读取措辞');
});

test('生成卡正文渲染完整提示词：头部只有 60 字摘要，全文放展开正文并按命令卡模式折叠', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('} else if (message.gen) {'));
    assert.ok(body.length > 100, 'message.gen 源码切片失效');
    // 完整提示词必须渲染在展开正文里（generate_image / generate_video 共用 gen 分支）
    assert.match(body, /ai-gen-prompt/, '生成卡正文缺少完整提示词块');
    // 长提示词折叠：阈值与命令卡一致（>120 字符或含换行），按钮文案「展开/收起提示词」
    assert.match(body, /genPrompt\.length > 120/, '折叠阈值应与命令卡一致（120 字符）');
    assert.match(body, /展开提示词/, '长提示词要有展开/收起按钮');
    // 提示词块排在状态行之前（输入在上、进度在下，同命令卡「命令 → 输出」的次序）
    assert.ok(
        body.indexOf('ai-gen-prompt') < body.indexOf('ai-gen-status'),
        '提示词块应排在状态行之前',
    );
});

test('代码块工具条：思考链走 noBar 不建「语言 + 复制」栏，主回答区仍建', () => {

    // toolMeta / renderReadLinesInto 已搬 ai-tool-card-parts.ts（P2）
    const cards = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/tools/ai-tool-card-parts.ts', import.meta.url), 'utf8');
    const fn = cards.slice(cards.indexOf('function enhanceAICodeBlocks'));
    // noBar 开关必须真的门住 bar 的创建，而不只是加个空类
    assert.match(fn, /const noBar = !!\(\opts && opts\.noBar\)/);
    const barBlock = fn.match(/if \(!noBar\) \{[\s\S]*?card\.appendChild\(bar\);\s*\}/);
    assert.ok(barBlock, 'bar 的创建必须被 if (!noBar) 门住');
    assert.match(barBlock[0], /ai-code-bar/, '门住的应是工具栏本体');
    assert.match(barBlock[0], /ai-code-copy/, '复制按钮也要在门内');
    assert.match(barBlock[0], /createCopyButton\(\{/, '复制按钮走公共 createCopyButton');
    assert.match(barBlock[0], /iconOnly:\s*true/, '代码块复制按钮只显示图标、不显示文字');
    assert.equal(/IconButton\(\{icon: 'copy'/.test(barBlock[0]), false, '不再自写图标按钮与手切 innerHTML 反馈');
    assert.equal(/setTimeout\(/.test(barBlock[0]), false, '复位计时由组件管理，不在业务里手写');
    // noBar 卡仍带代码区（高亮/边框/滚动照旧），只是没有条
    assert.match(fn, /card\.appendChild\(body\)/);
    // 正文增强链默认不传 noBar → 主回答区/子代理详情仍有工具条可复制
    const answer = cards.slice(cards.indexOf('function enhanceAnswerBody'), cards.indexOf('function codeBlockLanguage'));
    assert.match(answer, /enhanceAICodeBlocks\(root\)\s*;/, '正文增强链必须调用默认带条版本');

    // B14：思考体渲染（renderThinkBody）已迁进 compose/chat-factory.ts
    const factory = readFileSync(new URL('../../../src/ai/compose/chat-factory.ts', import.meta.url), 'utf8');
    assert.match(factory, /enhanceAICodeBlocks\(body, \{noBar: true\}\)/,
        '思考链必须走 noBar——「js + 复制」栏在弱化的思考区里很突兀');
});

test('工具卡文件名超链接：read/write/edit/ocr/转写可点，非文件工具不挂链接', () => {
    assert.equal(toolShowsFileLink({name: 'read_file'}), true);
    assert.equal(toolShowsFileLink({name: 'read_image'}), true);
    assert.equal(toolShowsFileLink({name: 'write_file'}), true);
    assert.equal(toolShowsFileLink({name: 'edit_file'}), true);
    assert.equal(toolShowsFileLink({name: 'ocr'}), true);
    assert.equal(toolShowsFileLink({name: 'transcribe_audio'}), true);
    // list_dir 的 primary 是目录、generate_* 是提示词、watch/计划等都不是文件路径
    assert.equal(toolShowsFileLink({name: 'list_dir'}), false);
    assert.equal(toolShowsFileLink({name: 'search_text'}), false);
    assert.equal(toolShowsFileLink({name: 'generate_image'}), false);
    assert.equal(toolShowsFileLink({name: 'run_command'}), false);
    assert.equal(toolShowsFileLink(null), false);
});

test('toolFileOpenTarget：审批落盘绝对路径优先，历史卡用工作区根 + 相对路径兜底', () => {
    const info = {primary: 'graph.go', dir: 'internal/gitinfo'};
    // 写入/编辑卡：审批带落盘绝对路径（applyWorkspaceWrite 写入），直接用
    const withApproval = {name: 'write_file', approval: {path: 'D:/proj/internal/gitinfo/graph.go'},
        arguments: JSON.stringify({path: 'internal/gitinfo/graph.go'})};
    assert.equal(toolFileOpenTarget(withApproval, info, 'D:/proj'), 'D:/proj/internal/gitinfo/graph.go');
    // 历史卡：没有 approval.path，用工作区根 + 卡头相对路径
    const history = {name: 'write_file', arguments: JSON.stringify({path: 'internal/gitinfo/graph.go'})};
    assert.equal(toolFileOpenTarget(history, info, 'D:/proj/'), 'D:/proj/internal/gitinfo/graph.go');
    // 读取卡：执行时挂的 targetPath 优先（含窗口起始行由调用方另取）
    const read = {name: 'read_file', targetPath: 'D:/other/a.go', arguments: JSON.stringify({path: 'a.go'})};
    assert.equal(toolFileOpenTarget(read, info, 'D:/proj'), 'D:/other/a.go');
    // 参数里已是绝对路径（full 档）：不拼工作区根
    const absolute = {name: 'write_file', arguments: JSON.stringify({path: 'D:/abs/x.go'})};
    assert.equal(toolFileOpenTarget(absolute, {primary: 'x.go', dir: 'D:/abs'}, 'D:/proj'), 'D:/abs/x.go');
    // 网图 / 无文件名：不挂链接
    assert.equal(toolFileOpenTarget({name: 'read_image'}, {remote: true, primary: 'x', dir: ''}, 'D:/proj'), '');
    assert.equal(toolFileOpenTarget({name: 'write_file'}, {primary: '—', dir: ''}, 'D:/proj'), '');
});

test('文件名链接只加在 primary，卡头其余区域照旧展开/折叠（stopPropagation 兜底）', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('function renderToolMessage'), src.indexOf('function enhanceAnswerBody'));
    assert.ok(fn.length > 100, 'renderToolMessage 源码切片失效');
    assert.match(fn, /const target = toolShowsFileLink\(message\) && !info\.remote && openTargets/,
        '文件链接判定必须统一走 toolShowsFileLink（含 write_file / edit_file）');
    assert.match(fn, /primary = Button\(\{[^}]*className: 'ai-tool-primary ai-tool-link'/, '链接类必须加在文件名上');
    assert.match(fn, /onClick: e => \{\s*e\.stopPropagation\(\);\s*openTargets/,
        '点文件名不能触发卡头折叠');
    // 卡头折叠 toggle 仍在（对其他区域生效）
    assert.match(fn, /head\.addEventListener\('click', \(\) => \{[\s\S]*card\.classList\.toggle\('collapsed'\)/,
        '卡头其余区域必须照旧展开/折叠');
    // CSS 的 hover 下划线不能丢
    const css = readAllStyles();
    assert.match(css, /\.ai-tool-link:hover \{[^}]*text-decoration: underline/,
        '.ai-tool-link 必须有 hover 下划线');
});

// 没有可展开正文的卡（wait_agent 执行中只有一行「执行中…」）不该有折叠箭头：
// 箭头展开只有一行字，属于纯噪音（头部状态徽标已经说明结果）。
test('无正文的工具卡不摆折叠箭头与空 body', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('function renderToolMessage'), src.indexOf('function enhanceAnswerBody'));
    assert.ok(fn.length > 100, 'renderToolMessage 源码切片失效');
    assert.match(fn, /statusOnlyBody = !inlineText\.trim\(\)/,
        '通用分支必须记下「正文只有状态占位」');
    assert.match(fn, /if \(\(isRead && !isReadLines\) \|\| isBuiltinSkill \|\| statusOnlyBody\) card\.appendChild\(head\);/,
        '无正文时不要 append body（否则展开只有「执行中…」）；按行读取卡有正文，字符模式读取卡与内置技能卡无正文');
    assert.match(fn, /if \(statusOnlyBody\) chev\.remove\(\)/, '无正文时不显示折叠箭头');
    assert.match(fn, /if \(statusOnlyBody\) return; \/\/ 无正文可展开/,
        '无正文时点卡头不做折叠 toggle');
});

// 按行读取（startLine/endLine）的读取卡支持展开折叠：正文显示带行号的内容片段，
// 卡头带行范围徽标。字符模式读取卡仍不做展开。
test('按行读取卡支持展开折叠，字符模式读取卡不展开', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('function renderToolMessage'), src.indexOf('function enhanceAnswerBody'));
    assert.ok(fn.length > 100, 'renderToolMessage 源码切片失效');
    // 按行读取判定：解析 startLine
    assert.match(fn, /const isReadLines = !!readLineRange;/, '必须有按行读取判定 isReadLines');
    // 箭头：字符模式读取卡移除，按行读取卡保留
    assert.match(fn, /if \(\(isRead && !isReadLines\) \|\| isBuiltinSkill\) chev\.remove\(\)/,
        '字符模式读取卡不摆箭头，按行读取卡保留箭头');
    // 正文：按行读取卡渲染内容片段（去掉 head 元信息），走与 diff 同款背景框结构
    assert.match(fn, /if \(isReadLines\) \{[\s\S]*?renderReadLinesInto\(body, bodyText\);/,
        '按行读取卡必须把内容片段渲染进背景框');
    // 卡头行范围徽标
    assert.match(fn, /if \(info\.range\) \{[\s\S]*?range\.textContent = '行 ' \+ info\.range;/,
        '卡头必须显示行范围徽标');
});
// read_file 展开区与 edit_file diff 视觉语义统一：同款「背景框 + 行号列 + 代码列」结构，
// 行号独立成列（不是内嵌在文本里），四位数行号不折行。
test('读取展开区用 diff 同款背景框结构，行号独立成列', () => {
    // renderReadLinesInto 已搬 ai-tool-card-parts.ts（P2）
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-card-parts.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('function renderReadLinesInto'), src.indexOf('function renderToolMessage'));
    assert.ok(fn.length > 100, 'renderReadLinesInto 源码切片失效');
    assert.match(fn, /box\.className = 'ai-read-body'/, '外层必须是背景框 ai-read-body');
    assert.match(fn, /no\.className = 'ai-read-no'/, '行号独立成列 ai-read-no');
    assert.match(fn, /code\.className = 'ai-read-text'/, '代码独立成列 ai-read-text');
    assert.match(fn, /--ai-read-no-w/, '行号列宽随位数走，四位数行号不折行');
    // CSS：背景框与 diff 同款（border + radius + background: var(--bg)），行号列 nowrap
    const css = readAllStyles();
    const box = css.slice(css.indexOf('.ai-read-body {'), css.indexOf('.ai-read-line'));
    assert.match(box, /border: 1px solid var\(--border\)/, '读取框必须有边框');
    // P3c：契约从字面 4px 换成 --r-xs 令牌（值仍是 4px），护栏改成断言令牌。
    assert.match(box, /border-radius: var\(--r-xs\)/, '读取框必须有圆角');
    assert.match(box, /background: var\(--bg\)/, '读取框底色须与 diff 一致用 --bg（不是贴近卡片的 --panel2）');
    const no = css.slice(css.indexOf('.ai-read-no {'), css.indexOf('.ai-read-text'));
    assert.match(no, /white-space: nowrap/, '行号列禁止折行');
});

// diff / read_file 片段的长行必须在文本列内折行，不能撑出横向滚动条：
// 横滚会让所有行一起左移——短行的文字滚出视野后只剩空色块，行号与 ± 号也一并消失（用户截图反馈）。
test('diff 与读取片段的长行折行，不做横向滚动', () => {
    const css = readAllStyles();
    const diffLine = css.slice(css.indexOf('.ai-diff-line {'), css.indexOf('.ai-diff-line.add'));
    assert.match(diffLine, /width: 100%/, 'diff 行宽固定为容器宽');
    assert.doesNotMatch(diffLine, /max-content/, 'diff 行不得用 max-content 撑宽');
    const diffText = css.slice(css.indexOf('.ai-diff-text {'), css.indexOf('.ai-diff-text {') + 200);
    assert.match(diffText, /white-space: pre-wrap/, 'diff 长行须折行');
    assert.match(diffText, /min-width: 0/, 'diff 文本列须可收窄才能折行');
    assert.match(diffText, /flex: 1 1 auto/, 'diff 文本列占据行号 / ± 列之外的剩余宽');
    const readLine = css.slice(css.indexOf('.ai-read-line {'), css.indexOf('.ai-read-no {'));
    assert.match(readLine, /width: 100%/, '读取行宽固定为容器宽');
    assert.doesNotMatch(readLine, /max-content/, '读取行不得用 max-content 撑宽');
    const readText = css.slice(css.indexOf('.ai-read-text {'), css.indexOf('.ai-read-note {'));
    assert.match(readText, /white-space: pre-wrap/, '读取片段长行须折行');
    assert.match(readText, /min-width: 0/, '读取文本列须可收窄才能折行');
});

// （截图里就是「等待新输入 {"timeoutSec":300}」），各自给一句人话。
test('等待 / 协作 / 会话类工具卡头给人话，不摆原始参数 JSON', () => {
    // toolPrimary 已搬 ai-tool-card-parts.ts（P2）
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/tools/ai-tool-card-parts.ts', import.meta.url), 'utf8');
    assert.match(src, /case 'wait_agent': \{[\s\S]{0,200}?最多 ' \+ Math\.max\(1, Math\.round\(sec \/ 60\)\) \+ ' 分钟'/,
        'wait_agent 卡头应显示等多久，而不是 {"timeoutSec":300}');
    // A 档：等待的语义已从「等输入」扩为「等事件」（插话 / 通知 / 时限 / 指定作业）
    assert.match(src, /case 'wait_agent': return \{verb: '等待事件', icon: 'agents'\}/,
        'wait_agent 的 verb 应为「等待事件」');
    for (const name of ['agent_send', 'agent_stop', 'agent_compact', 'notify_send', 'session_send', 'start_timer']) {
        assert.match(src, new RegExp("case '" + name + "':"), name + ' 需要自己的 primary 分支');
    }
});

// 表格浮动工具条：enhanceAITables 只认带 data-md-table 的表格（渲染期注入，
// 见 core/render/markdown.ts 的 table_open 规则），包 .ai-table-wrap + 通用工具条
// （core/ui/block-toolbar.ts 纯渲染，复制/全屏动作与回调都在这里决定），
// 复制钮点击解码 base64 后走 copyText，全屏钮把表格克隆进查看层。
// 两条增强链都必须挂：enhanceAnswerBody（子代理详情 / 群聊）
// 与 updateAssistantElement（主消息区手写序列）——只挂前者主消息区就没有按钮。
// 本模块在 Node 下无法真跑 DOM（工厂依赖庞大），按仓库惯例做源码接线断言 + CSS 断言。
test('表格浮动工具条接线：enhanceAITables 定义、两处挂载、去重、解码复制与全屏', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('function enhanceAITables'), src.indexOf('// 流式 ± 行数'));
    assert.ok(fn.length > 100, 'enhanceAITables 源码切片失效');
    assert.match(fn, /querySelectorAll\('\.ai-md table\[data-md-table\]'\)/,
        '必须只认带 data-md-table 的表格（没开 aiTableCopy 的渲染面天然无属性、不长按钮）');
    assert.match(fn, /closest\('\.ai-table-wrap'\)/, '增量重渲染必须去重，已包过的不再包第二层');
    assert.match(fn, /wrap\.className = 'ai-table-wrap'/, '必须包 .ai-table-wrap 层');
    assert.match(fn, /createBlockToolbar\(\[/, '工具条必须走通用纯渲染组件（block-toolbar），不自建钮');
    assert.match(fn, /icon: 'copy',\s*\n\s*tip: '复制表格',/, '复制钮必须在动作列表里声明图标与提示');
    assert.match(fn, /icon: 'expand-diagonal',\s*\n\s*tip: '全屏查看表格',/, '全屏钮必须在动作列表里声明图标与提示');
    assert.match(fn, /decodeMermaidSource\(table\.dataset\.mdTable/,
        '复制钮点击必须解码 data-md-table（base64）再复制');
    assert.match(fn, /copyText\(src, '表格'\)/, '必须走 copyText 复制原始 Markdown');
    assert.match(fn, /onClick: \(\) => openTableFullscreen\(table\)/, '全屏钮点击必须打开表格查看层');
    assert.match(fn, /bindBlockToolbarSafeHover\(wrap, toolbar\)/,
        '浮条浮在包层外，必须绑安全三角悬停防止斜向移动途中 :hover 丢失');
    assert.match(fn, /function openTableFullscreen\(table: any\)/, '表格查看层函数必须存在');
    assert.match(fn, /overlayStack\.open\(\{[\s\S]*?id: 'ai-table-fullscreen',\s*\n\s*kind: 'lightbox',/,
        '查看层必须经弹层栈注册（lightbox 档），Esc 归栈序分发，不自挂监听');
    assert.match(fn, /table\.cloneNode\(true\)/, '查看层必须克隆原表格节点，不重建 DOM');
    // 两处挂载：enhanceAnswerBody（子代理详情 / 群聊）与 updateAssistantElement（主消息区）
    const answer = src.slice(src.indexOf('function enhanceAnswerBody'), src.indexOf('function enhanceAICodeBlocks'));
    assert.match(answer, /enhanceAITables\(root, \{streaming\}\);/,
        'enhanceAnswerBody 必须挂 enhanceAITables 并把 streaming 透传下去');
    const update = src.slice(src.indexOf('function updateAssistantElement'));
    assert.match(update, /enhanceAITables\(md, \{streaming: !!streaming\}\);/,
        '主消息区 updateAssistantElement 必须挂 enhanceAITables(md) 并把 streaming 透传下去');
    // 流式期间整段跳过：流式中正文每 80ms 全量重建，浮条随之重建 → 悬停显隐逐帧重放（按钮疯狂闪动）
    assert.match(fn, /if \(opts && opts\.streaming\) return;/,
        '流式期间必须跳过表格工具条（等收尾那次非流式重渲染再挂）');
    // 思考链不挂：enhanceAICodeBlocks 不得顺带调它（思考链的表格不该长按钮）
    const code = src.slice(src.indexOf('function enhanceAICodeBlocks'), src.indexOf('function enhanceAITables'));
    assert.ok(!/enhanceAITables/.test(code), 'enhanceAICodeBlocks 不得顺带调 enhanceAITables（思考链共用它）');
    // 对外导出供接线守卫与外部调用
    assert.match(src, /enhanceAITables,\s*\n\s*enhanceAnswerBody,/, '工厂返回值必须导出 enhanceAITables');
});

test('表格浮动工具条样式：浮在表格上方不占高度、悬停/聚焦显形、触屏常驻', () => {
    const css = readAllStyles();
    assert.match(css, /\.ai-table-wrap \{[^}]*position: relative;/,
        '包层必须是定位上下文，工具条才能浮在表格上方');
    assert.ok(!/\.ai-table-wrap \{[^}]*padding-top:/.test(css),
        '包层不得用 padding 预留间距（工具条必须浮动在文档之上，不占文档流高度）');
    assert.match(css, /\.ai-table-wrap > \.block-toolbar \{[^}]*position: absolute;[^}]*top: calc\(-1 \* \(var\(--ctl-h-sm\) \+ 2 \* var\(--sp-1\) \+ 2px\)\);[^}]*right: 0;[^}]*z-index: var\(--ai-z-base\);/,
        '工具条必须绝对定位浮在表格上边框之外的上方（负 top 整条落表外）并抬层，防内容层盖住点击');
    assert.match(css, /\.ai-table-wrap > \.block-toolbar \{[^}]*opacity: 0;[^}]*pointer-events: none;/,
        '工具条默认隐藏');
    assert.match(css, /\.ai-table-wrap:hover > \.block-toolbar,\s*\.ai-table-wrap:focus-within > \.block-toolbar \{[^}]*opacity: 1;[^}]*pointer-events: auto;/,
        '悬停整张表或键盘聚焦时必须显形（只走 :hover 会伤键盘用户）');
    assert.match(css, /\.ai-table-wrap\.block-toolbar-open > \.block-toolbar \{[^}]*opacity: 1;[^}]*pointer-events: auto;/,
        '安全三角过渡区挂 .block-toolbar-open 时必须显形且可点');
    assert.match(css, /@media \(hover: none\) \{\s*\.ai-table-wrap > \.block-toolbar \{ opacity: \.55;/,
        '触屏无 hover，工具条必须常驻低透明度显形');
    assert.match(css, /\.ai-table-wrap:first-child \{ margin-top: 0; \}/,
        '包层后表格不再是 .ai-md 直接子元素，首元素间距规则必须补');
    assert.match(css, /\.ai-table-wrap:last-child \{ margin-bottom: 0; \}/,
        '包层后表格不再是 .ai-md 直接子元素，末元素间距规则必须补');
    assert.match(css, /\.ai-table-fullscreen \{[^}]*position: absolute;/,
        '全屏查看层必须存在并铺满宿主');
});

// S0-1：工具卡折叠偏好归本模块自持（原来由宿主闭包声明、经 ctx 传入）。
test('工具卡折叠态本模块自持：不读 ctx.toolFoldState', () => {
    const src = readFileSync(new URL('../../../src/ai/tools/ai-tool-cards.ts', import.meta.url), 'utf8');
    assert.equal(/ctx\.toolFoldState/.test(src), false,
        '折叠态已迁进本模块，不能再从 ctx 注入');
    assert.match(src, /const toolFoldState = new Map\(\);/,
        '折叠态必须是实例内的 Map（跨重渲保留手动展开/收起）');
});

// 非阻塞提问（ask_user_async）：模型不等，问题整张留在消息流里，作答在底部提问卡。
test('异步提问卡（真实 DOM）：待答时列出问题并给「回答」，结算后压成引用块', t => {
    inBrowser(t, ['src/ai/tools/ai-tool-cards.ts'], async ({createAIToolCards}, check) => {
        const opened = [];
        const session = {id: 's1'};
        const tools = createAIToolCards({
            settings: {}, toolStateText: () => '完成', currentSession: () => session,
            appendActions: () => {}, assistantName: () => 'AI',
            aiThinkKey: () => 'k', aiThinkLabel: () => '',
            thinkFoldState: new Map(), toggleThink: () => {},
            resolveAIImages: () => {}, ui: {renderMarkdown: () => ''},
            openAsyncAsk: (message, owner) => { opened.push([message, owner]); },
        });
        const ask = {
            async: true, state: 'pending', key: 'c1',
            questions: [
                {id: 'db', question: '用哪个数据库？', options: [{label: 'SQLite'}, {label: 'PostgreSQL'}]},
                {id: 'migrate', question: '要不要迁移？', options: []},
            ],
            answers: [{id: 'db', selected: [], custom: ''}, {id: 'migrate', selected: [], custom: ''}],
        };
        const message = {role: 'tool', name: 'ask_user_async', toolCallId: 'c1', status: 'done', arguments: '{}',
            content: '已送达', ask};

        // ① 待答：整卡列出问题 +「回答」
        const host = document.createElement('div');
        tools.renderToolMessage(host, message, {}, session);
        const card = host.querySelector('.ai-ask-card');
        check(!!card && card.classList.contains('pending'), '待答卡带 pending 类（强调描边）');
        check(card.querySelector('.ai-ask-state').textContent === '等待回答', '状态位');
        check(!host.querySelector('.ai-ask-quote-head'), '待答不压成引用块');
        const texts = [...card.querySelectorAll('.ai-ask-question')].map((node) => node.textContent);
        check(texts.length === 2 && texts[0] === '1. 用哪个数据库？' && texts[1] === '2. 要不要迁移？',
            '问题整张列出：' + texts.join('|'));
        check(!card.textContent.includes('等待在底部输入框回答'), '不再是阻塞提问那句占位');
        check(!card.querySelector('.ai-ask-answer'), '待答时没有答案行');
        const answer = card.querySelector('.ai-approval-actions button') as HTMLElement;
        check(!!answer && answer.textContent === '回答', '有「回答」入口');
        answer.click();
        check(opened.length === 1 && opened[0][0] === message && opened[0][1] === session, '「回答」把这条消息送回接管区');

        // ② 已回答：沿用阻塞提问的引用块，入口消失
        const done = document.createElement('div');
        tools.renderToolMessage(done, {...message, ask: {...ask, state: 'answered',
            answers: [{id: 'db', selected: ['SQLite'], custom: ''}, {id: 'migrate', selected: [], custom: '先不迁移'}]}}, {}, session);
        const settled = done.querySelector('.ai-ask-card');
        check(settled.classList.contains('answered') && !!done.querySelector('.ai-ask-quote-head'), '结算后压成引用块');
        check(!done.querySelector('.ai-approval-actions'), '结算后没有「回答」入口');
        check(settled.querySelector('.ai-ask-state').textContent === '已回答', '状态位');
        check([...done.querySelectorAll('.ai-ask-answer')].map((node) => node.textContent).join('|') === '选择：SQLite|补充：先不迁移',
            '答案行照旧');

        // ③ 拒答 / 撤回：用语跟着换（用户点的是「不回答」，cancelled 是模型自己撤回的）
        const render = (patch) => {
            const box = document.createElement('div');
            tools.renderToolMessage(box, {...message, ask: {...ask, ...patch}}, {}, session);
            return box;
        };
        const declined = render({state: 'skipped'});
        check(declined.querySelector('.ai-ask-quote-tail').textContent === '已拒答', '拒答的收起行');
        check(declined.querySelector('.ai-ask-result').textContent === '用户选择不回答', '拒答的结局短句');
        const cancelled = render({state: 'cancelled'});
        check(cancelled.querySelector('.ai-ask-quote-tail').textContent === '已撤回', '撤回的收起行');
        check(cancelled.querySelector('.ai-ask-result').textContent === 'AI 已撤回这个问题', '撤回的结局短句');
        // 用户在「待处理」弹层里关掉的：source=user，区别于模型撤回
        const closed = render({state: 'cancelled', source: 'user'});
        check(closed.querySelector('.ai-ask-quote-tail').textContent === '已关闭', '关闭的收起行');
        check(closed.querySelector('.ai-ask-result').textContent === '用户已关闭这个问题', '关闭的结局短句');

        // ④ 阻塞提问的待答卡不变
        const blocking = document.createElement('div');
        tools.renderToolMessage(blocking, {...message, name: 'ask_user',
            ask: {...ask, async: false, state: 'pending'}}, {}, session);
        check(blocking.textContent.includes('等待在底部输入框回答') && !blocking.querySelector('.ai-approval-actions'),
            '阻塞提问仍是「等待在底部输入框回答…」，没有「回答」入口');
    });
});

test('禁用配图（真实 DOM）：聊天会话禁用档下，主回答的渲染请求带上 visualOff；开回来后不带', t => {
    inBrowser(t, ['src/ai/tools/ai-tool-cards.ts'], async ({createAIToolCards}, check) => {
        const renderCalls: any[] = [];
        const session: any = {id: 'c1', mode: 'chat', visualMode: 'off'};
        const tools = createAIToolCards({
            settings: {}, toolStateText: () => '完成', currentSession: () => session,
            getScopeRoot: () => '', appendActions: () => {},
            assistantName: () => 'AI',
            aiThinkKey: (m: any, i: any) => 'c1:' + (m.ts || i),
            aiThinkLabel: () => '已深度思考',
            thinkFoldState: new Map<string, boolean>(),
            toggleThink: () => {},
            resolveAIImages: () => {},
            ui: {
                renderThinkBody: () => {},
                // 思考链的渲染请求带 widgets=false；主回答的在 opts 里，逐次记下来（没传 opts 也要记一笔）
                renderMarkdown: (_text: any, opts: any) => { renderCalls.push({called: true, ...(opts || {})}); return '<p>正文</p>'; },
            },
        } as any);
        const wrap = document.createElement('div');
        wrap.className = 'ai-msg assistant';
        const bubble = document.createElement('div');
        bubble.className = 'ai-bubble';
        const md = document.createElement('div');
        md.className = 'ai-md';
        bubble.appendChild(md);
        wrap.appendChild(bubble);
        const content = '结论\n\n```svg\n<svg viewBox="0 0 10 10"></svg>\n```\n';

        tools.updateAssistantElement(wrap, {role: 'assistant', content, ts: 100, status: 'done'} as any, false, {session});
        const mainCalls = renderCalls.filter((opts) => opts && opts.widgets === undefined);
        check(mainCalls.length === 1, '主回答只渲染一次');
        check(mainCalls[0] && mainCalls[0].visualOff === true, '禁用档：主回答的渲染请求带 visualOff（围栏不出卡片）');

        // 切回较多：同一条消息重画，渲染请求不再带 visualOff
        session.visualMode = 'rich';
        tools.updateAssistantElement(wrap, {role: 'assistant', content, ts: 100, status: 'done'} as any, false, {session});
        const after = renderCalls.filter((opts) => opts && opts.widgets === undefined);
        check(after.length === 2, '归属键随档位变化，消息必须重画（否则卡片 ↔ 源码不切换）');
        check(after[1] && after[1].visualOff === undefined, '较多档不带 visualOff');
    });
});

// 错误中断的「续写」入口：error 消息不进模型上下文，点「续写」时把半截正文的尾部片段
// 包进续写消息的 <interrupted_output> 块（见 ai-truncation.ts errorContinuationPrompt）。
test('错误中断的续写入口（真实 DOM）：仅最后一条 error 有正文时出现，点击带上尾部片段', t => {
    inBrowser(t, ['src/ai/tools/ai-tool-cards.ts'], async ({createAIToolCards}, check) => {
        const submitted: any[] = [];
        const flashes: string[] = [];
        const session: any = {id: 's1', messages: []};
        const tools = createAIToolCards({
            settings: {}, toolStateText: () => '完成', currentSession: () => session,
            getScopeRoot: () => '', appendActions: () => {},
            assistantName: () => 'AI',
            aiThinkKey: (m: any, i: any) => 's1:' + (m.ts || i),
            aiThinkLabel: () => '已深度思考',
            thinkFoldState: new Map(),
            toggleThink: () => {},
            resolveAIImages: () => {},
            submitText: async (text: string, _truncateAt: any, extra: any) => {
                submitted.push({text, extra}); return true;
            },
            flash: (text: string) => { flashes.push(text); },
            ui: {
                renderThinkBody: () => {},
                renderMarkdown: (s: string) => '<p>' + s + '</p>',
            },
        } as any);
        const mkWrap = () => {
            const wrap = document.createElement('div');
            wrap.className = 'ai-msg assistant';
            const bubble = document.createElement('div');
            bubble.className = 'ai-bubble';
            const md = document.createElement('div');
            md.className = 'ai-md';
            bubble.appendChild(md);
            wrap.appendChild(bubble);
            return wrap;
        };
        // 正文 2000+ 字符：续写提示只带尾部 2000 字
        const msg: any = {role: 'assistant', content: 'HEAD_MARK_' + '前'.repeat(500) + '后'.repeat(1600) + 'INTERRUPTED_TAIL_END',
            error: 'AI 响应超时（300 秒无数据）', ts: 100, status: 'error', toolCalls: []};
        session.messages = [msg];

        const wrap = mkWrap();
        tools.updateAssistantElement(wrap, msg, false, {session});
        const btn = wrap.querySelector('.ai-error-continue-btn') as HTMLButtonElement | null;
        check(!!btn && btn.textContent === '续写', '最后一条 error 且有正文：出现续写按钮');
        btn!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        check(submitted.length === 1, '点击后提交一条续写消息');
        const sent = submitted[0] ? submitted[0].text : '';
        check(sent.includes('<interrupted_output>') && sent.includes('INTERRUPTED_TAIL_END')
            && sent.includes('继续'), '续写消息带上半截正文尾部与续写指令');
        check(!sent.includes('HEAD_MARK_'), '只带尾部片段，不整段复述开头');
        check(!!submitted[0].extra && submitted[0].extra.preserveScroll === true, '保留滚动位置');
        check(!wrap.querySelector('.ai-error-continue-btn'), '发出成功后按钮不再显示');

        // 非最后一条（用户已发过消息，例如已点过续写 / 手动继续）→ 不给入口
        session.messages = [msg, {role: 'user', content: '继续'}];
        const w2 = mkWrap();
        tools.updateAssistantElement(w2, msg, false, {session});
        check(!w2.querySelector('.ai-error-continue-btn'), '不是最后一条消息时不给续写入口');

        // 无正文 / 带工具调用的 error → 不给入口
        const emptyMsg: any = {role: 'assistant', content: '', error: '请求失败', ts: 101, status: 'error', toolCalls: []};
        session.messages = [emptyMsg];
        const w3 = mkWrap();
        tools.updateAssistantElement(w3, emptyMsg, false, {session});
        check(!w3.querySelector('.ai-error-continue-btn'), '没有正文的 error 不给续写入口');

        const toolMsg: any = {role: 'assistant', content: '我先查一下', error: '请求失败', ts: 102, status: 'error',
            toolCalls: [{id: 't1'}]};
        session.messages = [toolMsg];
        const w4 = mkWrap();
        tools.updateAssistantElement(w4, toolMsg, false, {session});
        check(!w4.querySelector('.ai-error-continue-btn'), '带工具调用的 error 不给续写入口');

        // 非当前会话（阅读态）也不给
        session.messages = [msg];
        const other: any = {id: 'other', messages: [msg]};
        const w5 = mkWrap();
        tools.updateAssistantElement(w5, msg, false, {session: other});
        check(!w5.querySelector('.ai-error-continue-btn'), '非当前会话的阅读态不给续写入口');
    });
});
