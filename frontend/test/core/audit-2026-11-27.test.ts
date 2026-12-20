// 全面审查发现的缺陷守卫。
//
// 这批问题来自 4 个只读子代理的分领域普查，共同特点是「不会报错、只是功能静默不对」：
// · tooltip 提示写进了没人读的属性 → 提示从来没显示过
// · 手写路径包含漏分隔符 → D:/a/bc 被当成 D:/a/b 的子路径
// · 清空会话后裸建会话 → 落到「未关联工作区」，用户找不到
// · 跨窗口复用会话拿窗口根硬比 → 多工作区下永远 mismatch
// · 深链 read.data.size → 缺 data 时抛 TypeError（与项目历史 .size 事故同类）
// · 空 catch 吞掉用户显式操作失败（恢复生成 / CLI 参数）
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {stripTypes} from '../_helpers/source-normalize.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

/**
 * 从签名起按花括号配对取出完整函数体（含大括号）。
 *
 * 为什么不用「indexOf + N 字符窗口」：那个写法把断言的正确性绑在**文件长度**上。
 * 注释被精简或扩写、前面的代码被搬走，同一个窗口就会滑到相邻函数里，于是
 * 要么误报（把别人的问题算成这个函数的），要么漏报（窗口没覆盖到真正的 catch）。
 * 2026-12-03 精简 ai-panel.ts 注释时实测撞过一次。
 */
function fnBodyFrom(text, signature) {
    const at = text.indexOf(signature);
    if (at < 0) return '';
    const from = text.indexOf('{', at);
    if (from < 0) return '';
    let depth = 0;
    for (let i = from; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(from, i + 1);
        }
    }
    return text.slice(from);
}

test('tooltip 必须写进 data-tip（tooltip.js 只读这个属性）', () => {
    // MB3 后 renderWorkspaceCrumbs 拆到 shell/workspace-crumbs.ts，断言改读新模块源码。
    const crumbs = read('src/shell/workspace/workspace-crumbs.ts');
    const html = read('index.html');
    // 提示写到 dataset.tip2 时没有消费者 —— 这个功能等于没做（实测踩过）。
    // 只看代码行：注释里解释「为什么不用 tip2」是正常的。
    const codeLines = crumbs.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.ok(!/dataset\.tip2/.test(codeLines),
        'dataset.tip2 没有消费者（core/tooltip.js 只读 data-tip），提示不会显示');
    assert.match(crumbs, /deps\.els\.wsProject\.dataset\.tip\s*=\s*orphan/,
        '「借来的根」提示必须写进 data-tip');
    // 原有 tooltip 不能被顺手删掉
    assert.match(html, /id="ws-project"[^>]*data-tip="工作区"/,
        '#ws-project 的 data-tip 不该被删（它提供「工作区」提示）');
    assert.match(html, /id="ws-branch"[^>]*data-tip="当前 Git 分支"/,
        '#ws-branch 的 data-tip 不该被删');
});

test('阅读模式的图片路径判定必须带目录段边界', () => {
    const src = read('src/reading/reading.ts');
    assert.match(src, /fsPathContains\(rootSlash, p\)/,
        '必须用 fsPathContains：手写 startsWith(root) 漏分隔符，'
        + '书根 D:/a/b 会把 D:/a/bc/x.png 误判为根内');
    assert.ok(!/p\.toLowerCase\(\)\.startsWith\(rootSlash\.toLowerCase\(\)\)/.test(src),
        '不能退回手写 startsWith');
});

test('无全窗维护锁：清空按钮从首帧禁用，设置装配不持有删除端口', () => {
    const html = read('index.html');
    for (const [id, reason] of [['ai-opt-clear-sessions', 'ai-clear-sessions-reason'], ['ai-opt-perm-session-clear', 'ai-opt-perm-session']]) {
        const groups = [...html.matchAll(/<fieldset\b([^>]*)>\s*(<button\b[^>]*>[^<]*<\/button>)\s*<\/fieldset>/g)];
        const field = groups.find(([, , button]) => button.includes('id="' + id + '"'));
        assert.ok(field && /\bdisabled\b/.test(field[1]) && field[1].includes('aria-describedby="' + reason + '"'), id);
    }
    assert.match(html, /id="ai-clear-sessions-reason"[^>]*>[^<]+跨窗口[^<]+/);
    assert.doesNotMatch(read('src/ai/panel/ai-dom-refs.ts'), /clearSessions:|ai-opt-clear-session/);
    assert.doesNotMatch(read('src/ai/settings/ai-settings-dialog.ts'), /opt\.clearSessions|sessionStore\.removeAll|已清空全部会话/);
    assert.doesNotMatch(read('src/ai/compose/settings-factory.ts'), /sessionStore: ports\.persist\.sessionStore/);
});

test('正常新建会话依然使用显式工作区或上游会话根，而不是丢进未关联工作区', () => {
    const panel = read('src/ai/ai-panel.ts');
    const make = fnBodyFrom(panel, 'function makeSessionWithRoot(');
    assert.ok(make.includes('isNoWorkspaceSession(session) || sessionWorkspacePath(session)'));
    assert.ok(make.includes('sessionWorkspacePath(baseSession) || viewRoot()'));
    assert.ok(make.includes('if (ws) session.workspace = ws'));
    assert.ok(panel.includes('makeSession: () => makeSessionWithRoot()'));
});

test('跨窗口复用会话：多工作区窗口不拿窗口根硬比', () => {
    // 实现下沉 shell/session-restore.js（第 4 批）：组合根只留工厂接线
    const src = read('src/shell/sessions/session-restore.ts');
    const start = src.indexOf('async function handleReuseSessionRequest(');
    assert.ok(start > 0, '找不到 handleReuseSessionRequest');
    const body = src.slice(start, start + 900);
    assert.match(body, /if \(!isMultiWorkspace\(\) && wantKey !== sessionPathKey\(deps\.workspaceFolder\)\)/,
        '多工作区窗口的 workspaceFolder 恒空，硬比工作区会永远 mismatch——'
        + '跨窗口复用请求永远接不了，投递方只能退化成另开窗口');
});

test('深链不得裸取 .size（缺对象时抛 TypeError）', () => {
    const panel = stripTypes(read('src/ai/ai-panel.ts'));
    assert.doesNotMatch(panel, /(^|[^&\s.])read\.data\.size/m,
        'read.data 可能是 undefined（readTextFile 的返回形状不保证），裸取 .size 会抛 '
        + 'Cannot read properties of undefined（与项目历史 .size 事故同类）');
    const grid = read('src/db/grid/db-table-grid.ts');
    assert.doesNotMatch(grid, /!u \|\| !u\.cells\.size/,
        'u.cells 也要防御');
});

test('用户显式操作的失败不许静默', () => {
    const panel = stripTypes(read('src/ai/ai-panel.ts'));
    // 取函数体要按花括号配对，不能用「起始偏移 + N 字符」——那个窗口在注释被精简/扩写后
    // 会越界到下一个函数，把别人的空 catch 算进来（精简注释时就撞过：
    // resumeInterruptedTurn 自己没问题，但窗口伸进了 settleForShutdown 的 catch (e) {}）。
    const body = fnBodyFrom(panel, 'async function resumeInterruptedTurn(');
    assert.ok(body, '找不到 resumeInterruptedTurn');
    assert.ok(!/catch \(e\) \{\s*\}/.test(body),
        '「恢复生成」的 catch 不能是空的：失败后红条已收、界面无变化，用户以为点了没反应');
    assert.match(body, /catch \(e\) \{[\s\S]*?flash\(/, '「恢复生成」的 catch 必须 flash 给用户看');

    const bridge = read('src/bridge/bridge-ui.ts');
    // CLI 显式参数（--memo / --open-settings）失败必须留痕
    assert.match(bridge, /--memo 定位失败/, '--memo 失败要留痕');
    assert.match(bridge, /--open-settings 处理失败/, '--open-settings 失败要留痕');
});

test('视图跟随必须刷新 Maven 触发判定', () => {
    // applyViewRoot 已拆到 shell/view-root.js（main.js 超线治理）
    const src = read('src/shell/windows/view-root.ts');
    const start = src.indexOf('function applyViewRoot(root: string, opts?: { logEmpty?: boolean; } | null | undefined): boolean {');
    assert.ok(start > 0, '找不到 applyViewRoot');
    const body = src.slice(start, start + 4000);
    assert.match(body, /mavenUi\.syncTrigger\(\)/,
        'Maven 的 trigger.key 是当前根：视图跟随换了仓库却不 syncTrigger，'
        + '图标显隐与依赖树缓存会停在上一个仓库（单工作区的 switchRootLight 有这一步）');
});

test('Git 图谱加载必须校验目录未变（切工作区竞态）', () => {
    const src = read('src/git-graph/git-graph.ts');
    for (const fn of ['async function loadRefs(', 'async function loadCommits(']) {
        const start = src.indexOf(fn);
        assert.ok(start > 0, '找不到 ' + fn);
        const body = src.slice(start, start + 1600);
        assert.match(body, /if \(dir !== gitDir\(\)\) return;/,
            fn + ' 在 await 之后必须校验目录未变：切工作区时旧仓响应会覆盖新仓数据');
    }
});

test('AI 面板传给通知模块的 ctx 必须自备符号（裸简写会构造期崩）', () => {
    // 实测：createAIAgentNotices 的 ctx 里写了 `logFrontend,` 简写，但 ai-panel.ts
    // 作用域内从来没有这个名字 → 面板构造时抛 ReferenceError，玩家看到的是「AI 面板打不开」，
    // 运行日志里只有一行「未捕获异常：ReferenceError: logFrontend is not defined」。
    // 单测/类型检查都看不见：它们不构造面板，也不会为自由变量报错。
    const panel = stripTypes(read('src/ai/ai-panel.ts'));
    assert.match(panel, /const logFrontend = typeof opts\.logFrontend === 'function'/,
        'ai-panel 必须自己持有 logFrontend（宿主注入 or console 兜底），不能裸引用');
    // 宿主侧接线：缺了它，通知模块的 busy 退队诊断就退化成 console.debug
    const main = read('src/main.ts');
    // 装配参数已搬 shell/ai-panel-deps.ts：createAIPanel({...}) 现在在那边。
    const deps = read('src/shell/ai-panel-deps.ts');
    const callBody = deps;
    assert.match(callBody, /logFrontend: \(\.\.\.args(?:\s*:\s*[\w\[\]]+)?\)\s*=>\s*(?:host\.)?logFrontend\(\.\.\.args\)/,
        'main.js 必须给 createAIPanel 注入 logFrontend（现由 ai-panel-deps.ts 提供）');
});
