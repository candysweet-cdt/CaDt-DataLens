// test/smoke/app-smoke.test.ts：CaDt-DataLens 的第一条「真跑一遍」测试。
//
// 与 test/ 下另外 240+ 个文件的区别：那些是**静态对账**（扫源码文本、比清单、锚定签名），
// 擅长防「漏接线」，但一个模块跑到一半抛异常、某个 deps 少一个键、启动顺序发懵——
// 它们全绿。本文件的做法是：真的起 Vite dev server（用 src/dev/mock-backend.ts 的 mock
// 后端）、真的开一个 Chromium、真的点按钮打字，然后读 DOM 断言。
//
// 为什么值得有它（docs/reports/architecture-benchmark-.md §2.6）：
// 「Verify the world, not the self-report」。main.js / ai-panel.ts 正在拆模块 + 迁 .ts，
// 期间大量「源码切片」型断言会让路——只有真跑一遍能当迁移的安全网。
//
// 怎么跑：`npm run -s test:smoke`（不在 `npm test` 里，理由见 package.json 该脚本上方的注释）。
// 需要：本机有 Edge / Chrome（或给 CADT_SMOKE_BROWSER 一个 Chromium 系可执行文件路径），
// 且 frontend/ 跑过 npm install。**零新增 npm 依赖**：驱动走 CDP，WebSocket 是 Node 内置。
//
// 覆盖的链路（全部走真实用户路径，不做内部函数调用）：
// 1) 启动：mock 后端装配 → 恢复启动文件 → 闪屏收起 → 全程无未捕获异常
// 2) 渲染：JSONL 树视图 + 状态栏元数据（视图/大小/换行/编码）
// 3) 视图切换：树视图 → 代码视图，Ace 里是原始 JSONL 文本
// 4) 查找：Ctrl+F 打开查找条 → 输入 → 命中计数（Ace 会话 + 查找条联动）
// 5) 另一种格式：整页重载 ?csv → 数据表（表头 + 行数）
// 6) AI 面板：从空列表创建初始会话、恢复旧版会话，并检查启动异常日志
//
// 已知测不到的东西（别指望它）：真实模型对话、终端 ConPTY、插件加载、
// 多窗口/跨窗事件、WebView2 与 Wails 绑定（浏览器里走的是 mock 后端，Go 侧一行都不跑）、
// 视觉与布局（只断言 DOM 文本与结构，不做像素比对）。

import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {
    FRONTEND_ROOT, attachPage, findBrowserExecutable, launchBrowser, startDevServer, tempProfileDir,
} from './smoke-harness.mjs';

// 默认跑当前工作树；CADT_SMOKE_ROOT 可指向另一份 frontend/（在隔离区 / 快照上验证同一套断言）。
const FRONTEND_DIR = process.env.CADT_SMOKE_ROOT || FRONTEND_ROOT;
// ?jsonl 的 mock 场景：GetStartupFiles 返回 mock://samples/sample.jsonl（src/dev/mock-backend.ts）。
const START_SCENARIO = '?jsonl';

const state = {server: null, browser: null, page: null, profile: null};

before(async () => {
    const exe = findBrowserExecutable();
    assert.ok(exe, '没找到 Chromium 系浏览器（Edge / Chrome）。'
        + '这条 smoke 要真浏览器，但没有引入 npm 依赖（不用 Playwright）：装个 Edge/Chrome，'
        + '或用 CADT_SMOKE_BROWSER 指定一个 Chromium 系可执行文件路径');
    state.server = await startDevServer({cwd: FRONTEND_DIR});
    state.profile = tempProfileDir('cadt-smoke');
    state.browser = await launchBrowser({
        exe: exe.path,
        url: state.server.url + START_SCENARIO,
        profileDir: state.profile.path,
    });
    state.page = await attachPage(state.browser.target);
    // 页面目标可能是被复用出来的 about:blank，统一导航到目标地址。
    const href = await state.page.evaluate('location.href');
    if (!String(href).startsWith(state.server.url + START_SCENARIO)) {
        await state.page.navigate(state.server.url + START_SCENARIO);
    }
    // 启动完成的定义：闪屏的 app-booting 被摘掉（index.html 有 5s 兜底，所以要在兜底之前等到，
    // 否则「卡死」也会被误判成启动成功）。
    await state.page.waitFor('!document.documentElement.classList.contains("app-booting")', {timeoutMs: 15000});
    // 摘闪屏早于「启动文件打开」（GetStartupTargets → OpenFile → 建标签页是异步的），
    // 必须再等一步，否则后续断言是在文件还没打开时跑的（实测会偶发点不到视图按钮）。
    // 等不到时把启动期异常一起抛出来——「应用没起来」本身就是要报的结论，别只留一句 timeout。
    try {
        await state.page.waitFor(`document.getElementById('st-mode').textContent === 'JSONL · 树视图'`, {timeoutMs: 20000});
    } catch (e) {
        const early = await state.page.evaluate('JSON.stringify(window.__early || [])').catch(() => '[]');
        const modErr = await state.page.evaluate('window.__modErr || null').catch(() => null);
        const title = await state.page.evaluate('document.title').catch(() => '');
        const filename = await state.page.evaluate(`document.getElementById('filename-text').textContent`).catch(() => '');
        throw new Error('应用启动后没打开启动文件（多半是启动期抛了异常，这正是本测试要抓的东西）。\n'
            + `  title=${title}  filename=${filename}\n`
            + `  window.__early=${early}\n`
            + `  window.__modErr=${modErr}\n`
            + `  原始错误：${e.message}`);
    }
});

after(async () => {
    if (state.page) state.page.close();
    if (state.browser) {
        await state.browser.stop();
        state.browser.offSignal();
    }
    if (state.profile) state.profile.cleanup();
    if (state.server) await state.server.stop();
});

// 每一条都用同一个已启动的页面；node --test 在文件内按声明顺序串行执行。

test('首次启动：跳过引导后露出已恢复的工作区', async () => {
    const page = state.page;
    await page.waitFor("!!document.querySelector('#onboarding-view:not(.hidden) [data-ob-skip]')", {timeoutMs: 10000});
    assert.equal(await page.evaluate("document.getElementById('tabs-host').classList.contains('hidden')"), true);
    await page.click('#onboarding-view [data-ob-skip]');
    await page.waitFor("document.getElementById('onboarding-view').classList.contains('hidden')");
    await page.waitFor("document.getElementById('tabs-host').getBoundingClientRect().width > 0");
});

test('启动：启动文件被打开，全程无未捕获异常', async () => {
    const page = state.page;
    // 这一条是整条 smoke 的当家断言：applySettings / terminalMod / pluginToolsMod 一类
    // TDZ、未定义标识符、启动顺序错位都会在这里现形（__early 由 index.html 的 error /
    // unhandledrejection 监听累积，__modErr 是 main.js 的 window.onerror 记录）。
    const early = await page.evaluate('JSON.stringify(window.__early || [])');
    assert.deepEqual(JSON.parse(early), [], '启动期有未捕获异常，应用是半残的（下面会说明是哪类）');
    assert.equal(await page.evaluate('window.__modErr || null'), null);

    assert.equal(await page.evaluate('document.title'), 'sample.jsonl - CaDt-DataLens');
    assert.equal(await page.textOf('#filename-text'), 'sample.jsonl');
    // 标签页：一条 doc = 一个标签页（"一切皆标签页"）
    const tabText = await page.evaluate(`(() => {
        const tab = document.querySelector('#tabs-host .tab.active'); return tab ? tab.textContent.trim() : null; })()`);
    assert.ok(tabText && tabText.includes('sample.jsonl'), '标签栏里没有打开 sample.jsonl 的活动标签，实际：' + tabText);
    // 内容区不是欢迎页
    assert.equal(await page.evaluate(`!!document.querySelector('#tabs-host:not(.hidden)')`), true);
});

test('渲染：JSONL 落到树视图，状态栏元数据正确', async () => {
    const page = state.page;
    // 状态栏是「后端返回的字节数 / 编码 / 换行」与前端视图状态的交汇处：
    // 它错了说明文件打开链（mock OpenFile → 视图分派 → 状态栏）里有环节断掉。
    assert.equal(await page.textOf('#st-mode'), 'JSONL · 树视图');
    assert.equal(await page.textOf('#st-size'), '232 B');
    assert.equal(await page.textOf('#st-eol'), 'LF');
    assert.equal(await page.textOf('#st-enc'), 'UTF-8');

    const body = await page.evaluate(`document.getElementById('tabs-host').innerText`);
    // 三行 JSONL 都要在树里（值渲染出来，不是占位/空树）
    for (const id of ['spacetime:cable', 'spacetime:machine', 'spacetime:tank']) {
        assert.ok(String(body).includes(id), `树视图里没有 ${id}，实际内容：\n${String(body).slice(0, 600)}`);
    }
});

test('视图切换：树视图 → 代码视图，Ace 里是原始 JSONL 文本', async () => {
    const page = state.page;
    await page.click('.tb-view[role="tab"][data-mode="code"][aria-label="代码视图"]');
    await page.waitFor(`document.getElementById('st-mode').textContent === 'JSONL · 代码视图'`);
    await page.waitFor(`!!document.querySelector('.ace_content')`);

    assert.equal(await page.textOf('#st-mode'), 'JSONL · 代码视图');
    const aceText = await page.evaluate(`document.querySelector('.ace_content').innerText`);
    for (const id of ['spacetime:cable', 'spacetime:machine', 'spacetime:tank']) {
        assert.ok(String(aceText).includes(id), `代码视图里没有 ${id}，实际内容：\n${String(aceText).slice(0, 600)}`);
    }
    // 光标归位：切视图后编辑器拿到了文档（没拿到时位置栏是空的）
    assert.equal(await page.textOf('#st-pos'), '1:1');
});

test('查找：Ctrl+F 打开查找条，输入后命中 3 处', async () => {
    const page = state.page;
    // 查找只对代码视图 / 文本视图生效（editor/find-bar.ts 的 findTarget），上一条已经把视图切过来了。
    assert.equal(await page.evaluate(`document.getElementById('find-bar').classList.contains('hidden')`), true);
    // 先把焦点移出输入态：上条点完「代码视图」后焦点可能留在 AI 输入框（AI 面板
    // 启动恢复会话时会异步 focus 输入框），而 global-keydown.ts 的 handleFind 会把
    // 输入态的 Ctrl+F 判为 consumed（有意为之，免得打字误触全局查找）。这里主动 blur，
    // 让 Ctrl+F 走全局查找分支；不能靠点击 Ace 抢焦点——AI 面板的异步 focus 会盖回来。
    await page.evaluate(`document.activeElement?.blur && document.activeElement.blur()`);
    await page.waitFor(`!document.activeElement?.matches?.('input, textarea, [contenteditable]')`, {timeoutMs: 5000});
    await page.pressKey('f', {modifiers: 2, code: 'KeyF', virtualKeyCode: 70}); // 2 = Ctrl
    await page.waitFor(`!document.getElementById('find-bar').classList.contains('hidden')`, {timeoutMs: 5000});

    // 查找条打开后焦点在输入框；用受信任的输入事件打字（不是直接改 value）
    await page.click('#find-input');
    await page.insertText('spacetime');
    // sampleJsonl 里三行各出现一次；计数显示「当前/总数」
    await page.waitFor(`document.getElementById('find-count').textContent === '1/3'`, {timeoutMs: 5000});
    assert.equal(await page.textOf('#find-count'), '1/3');

    // Enter = 下一个匹配项：光标会被带走（位置栏从 1:1 移动），序号随之推进
    await page.pressKey('Enter', {code: 'Enter', virtualKeyCode: 13});
    await page.waitFor(`document.getElementById('st-pos').textContent !== '1:1'`, {timeoutMs: 5000});
    assert.equal(await page.textOf('#find-count'), '2/3');
});

test('另一格式：整页重载 ?csv 后渲染数据表', async () => {
    const page = state.page;
    await page.navigate(state.server.url + '?csv');
    await page.waitFor(`document.getElementById('st-mode').textContent === 'CSV · 表格视图'`, {timeoutMs: 20000});

    assert.equal(await page.evaluate('document.title'), 'sample.csv - CaDt-DataLens');
    assert.equal(await page.textOf('#st-size'), '59 B');
    // 表头三列 + 两行数据 + 行号列
    const head = await page.evaluate(`[...document.querySelectorAll('#tabs-host table.csv-table thead th')]
        .map((th) => th.textContent.trim())`);
    assert.deepEqual(head, ['#', 'id', 'name', 'count']);
    assert.equal(await page.evaluate(`document.querySelectorAll('#tabs-host table.csv-table tbody tr').length`), 2);
    const tableText = await page.evaluate(`document.querySelector('#tabs-host table.csv-table').innerText`);
    assert.ok(String(tableText).includes('线缆') && String(tableText).includes('机器'), 'CSV 单元格没渲染出来：\n' + String(tableText));
    // 重载后仍然没有未捕获异常
    assert.deepEqual(JSON.parse(await page.evaluate('JSON.stringify(window.__early || [])')), []);
});

async function readBootedAISessions(page) {
    const bootError = `(window.__mockLogs || []).find((line) => line.includes('AI 面板启动失败'))`;
    // bridge-ui 会记录面板启动异常，然后继续恢复主窗口。等待面板本身完成装配。
    await page.waitFor(`!!window.__lens?.aiPanel || !!${bootError}`);
    const failure = await page.evaluate(`${bootError} || null`);
    assert.equal(failure, null, failure || 'AI 面板启动未完成');
    return page.evaluate(`(async () => {
        const panel = window.__lens.aiPanel;
        await panel.whenReady();
        return panel.bridgeListSessions();
    })()`);
}

test('启动：新会话默认开启桌面控制时，无会话兜底不炸（TDZ 回归）', async () => {
    const page = state.page;
    // 首次启动要走空列表兜底，配置和会话均在页面脚本执行前写入。
    const init = await page.addInitScript(`
        localStorage.setItem('datalens-ai', JSON.stringify({defaultDesktopControl: true}));
        localStorage.setItem('datalens-ai-sessions', '[]');
    `);
    try {
        await page.navigate(state.server.url + '?jsonl&tdz=1');
        await page.waitFor(`document.getElementById('st-mode').textContent === 'JSONL · 树视图'`, {timeoutMs: 20000});

        // 先确认注入真的生效——否则下面「没有异常」可能只是没走到那条分支的假绿
        const injected = await page.evaluate(`(() => {
            try {
                return JSON.parse(localStorage.getItem('datalens-ai') || '{}').defaultDesktopControl === true;
            } catch (e) { return false; }
        })()`);
        assert.equal(injected, true,
            '注入的 defaultDesktopControl 没生效：本用例会变成假绿，先修注入方式');

        const early = JSON.parse(await page.evaluate('JSON.stringify(window.__early || [])'));
        assert.deepEqual(early, [], '启动期有未捕获异常（多为 TDZ）：\n' + early.join('\n'));
        assert.equal(await page.evaluate('document.title'), 'sample.jsonl - CaDt-DataLens');
        const sessions = await readBootedAISessions(page);
        assert.equal(sessions.length, 1, '空列表应创建一个初始会话');
        assert.equal(sessions[0].active, true);
    } finally {
        await init.dispose();
    }
});

test('命令面板：可搜索工具菜单的子项并打开操作记录标签页', async () => {
    const page = state.page;
    await page.pressKey('P', {modifiers: 10, code: 'KeyP', virtualKeyCode: 80});
    await page.waitFor(`document.activeElement.id === 'palette-input'`);
    await page.insertText('操作记录');
    await page.waitFor(`document.querySelectorAll('#palette-list .palette-item').length === 1`);
    assert.equal(await page.textOf('#palette-list .quick-switch-label'), '操作记录');
    assert.equal(await page.evaluate(`!!document.querySelector('#palette-list .palette-item-icon svg')`), true);
    await page.pressKey('Enter', {code: 'Enter', virtualKeyCode: 13});
    await page.waitFor(`document.querySelector('#tabs-host .tab.active')?.textContent.includes('操作记录')`);
});

test('标题栏：窗口按钮通过运行时执行最小化、最大化和关闭', async () => {
    const page = state.page;
    await page.navigate(state.server.url + '?jsonl&winctl');
    await page.waitFor(`document.getElementById('st-mode').textContent === 'JSONL · 树视图'`, {timeoutMs: 20000});
    assert.equal(await page.evaluate(`document.getElementById('wc-max').dataset.tip`), '最大化');

    await page.click('#wc-min');
    await page.click('#wc-max');
    await page.waitFor(`document.getElementById('wc-max').dataset.tip === '还原'`);
    await page.click('#wc-close');
    assert.deepEqual(await page.evaluate(`window.__mockRt._calls.filter((call) => /^(min|toggle:.*|close|quit)$/.test(call))`),
        ['min', 'toggle:true', 'close']);
    assert.deepEqual(await page.evaluate(`window.__early || []`), []);
});

test('AI 面板启动时恢复已有的本地会话（旧版存储）', async () => {
    const page = state.page;
    const saved = {id: 'startup-legacy', title: '已保存的会话', messages: [{role: 'user', content: '保留正文'}]};
    const init = await page.addInitScript(`
        localStorage.setItem('datalens-ai-storage', 'legacy');
        localStorage.setItem('datalens-ai-sessions', JSON.stringify([${JSON.stringify(saved)}]));
    `);
    try {
        await page.navigate(state.server.url + '?jsonl&legacyStartup');
        const sessions = await readBootedAISessions(page);
        assert.deepEqual(sessions.map(({id, title, messages, active}) => ({id, title, messages, active})), [
            {id: saved.id, title: saved.title, messages: 1, active: true},
        ]);
    } finally {
        await init.dispose();
    }
});

test('会话侧栏：原生 Tab、Shift+F10、Esc 和空格打开操作菜单', async () => {
    const page = state.page;
    await page.navigate(state.server.url + '?jsonl&sessionKeyboard');
    await readBootedAISessions(page);
    await page.click('#ab-chats');
    await page.waitFor("document.querySelector('#ai-session-list .ai-session-open')?.getBoundingClientRect().width > 0");
    await page.evaluate("document.querySelector('#ai-session-list .ai-session-open').focus()");
    await page.pressKey('Tab', {code: 'Tab', virtualKeyCode: 9});
    await page.waitFor("document.activeElement.matches('#ai-session-list .ai-session-more')");
    await page.pressKey('F10', {code: 'F10', modifiers: 8, virtualKeyCode: 121});
    await page.waitFor("document.activeElement.matches('.ctx-menu:not(.hidden) button')");
    await page.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
    await page.waitFor("document.activeElement.matches('#ai-session-list .ai-session-more') && !document.querySelector('.ctx-menu:not(.hidden)')");
    await page.pressKey(' ', {code: 'Space', virtualKeyCode: 32});
    await page.waitFor("document.activeElement.matches('.ctx-menu:not(.hidden) button')");
    await page.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
    await page.waitFor("document.activeElement.matches('#ai-session-list .ai-session-more')");
    assert.deepEqual(await page.evaluate('window.__early || []'), []);
});

test('设置搜索：输入 JSON 可检索到动态格式设置', async () => {
    const page = state.page;
    await page.evaluate("document.querySelector('#ab-settings').click()");
    await page.waitFor("document.querySelector('#settings-search').getBoundingClientRect().width > 0");
    await page.evaluate("document.querySelector('#settings-search').focus()");
    await page.insertText('JSON');
    await page.waitFor(`Array.from(document.querySelectorAll('#settings-search-results .settings-search-text'))
        .some(el => el.textContent.includes('JSON 文件'))`);
    assert.deepEqual(await page.evaluate('window.__early || []'), []);
});

test('设置：环境变量编辑器键盘打开、Tab 移动、Esc 关闭并交还焦点', async () => {
    const page = state.page;
    await page.navigate(state.server.url + '?jsonl&envEditor');
    await page.waitFor("document.getElementById('st-mode').textContent === 'JSONL · 树视图'", {timeoutMs: 20000});
    await page.click('#ab-settings');
    await page.waitFor("document.querySelector('#settings-search').getBoundingClientRect().width > 0");
    await page.click('.snav-item[data-pane="envvars"]');
    await page.waitFor("document.getElementById('envvar-add')?.getBoundingClientRect().width > 0");
    await page.evaluate("document.getElementById('envvar-add').focus()");
    await page.pressKey(' ', {code: 'Space', virtualKeyCode: 32});
    await page.waitFor("document.activeElement.matches('#env-opt-name-slot input')");
    await page.pressKey('Tab', {code: 'Tab', virtualKeyCode: 9});
    assert.equal(await page.evaluate("document.activeElement.matches('#env-opt-desc-slot input')"), true);
    await page.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
    await page.waitFor("document.activeElement.id === 'envvar-add' && document.getElementById('dlg-env-editor').classList.contains('hidden')");
    assert.deepEqual(await page.evaluate('window.__early || []'), []);
});

test('便签浮窗：启动作用域与本地偏好不同时仍显示已加载的内容', async () => {
    const page = state.page;
    const data = {version: 1, blocks: [{id: 'review-block', title: '全局便签', items: [
        {id: 'review-item', kind: 'md', text: '**便签加载正常**'},
    ]}]};
    const memo = {'global|': {data: JSON.stringify(data), mtimeMs: 1}};
    const init = await page.addInitScript(`
        localStorage.setItem('cadt-memo-scope', 'workspace');
        window.__mockAuxWindowKind = 'memo';
        window.__mockMemo = ${JSON.stringify(memo)};
    `);
    try {
        await page.navigate(state.server.url + '?memoScope');
        await page.waitFor(`document.body.classList.contains('memo-only')
            && document.querySelector('.memo-item strong')?.textContent === '便签加载正常'`);
        assert.equal(await page.evaluate("localStorage.getItem('cadt-memo-scope')"), 'workspace');
        assert.deepEqual(await page.evaluate('window.__early || []'), []);
    } finally {
        await init.dispose();
    }
});

test('Git 图谱：三个筛选器共用浮层，分支回填静默，选中和 Esc 生效', async () => {
    const page = state.page;
    await page.navigate(state.server.url + '?wsdir&gitmock');
    await page.waitFor('!document.documentElement.classList.contains("app-booting")');
    assert.equal(await page.evaluate(
        '[...document.querySelectorAll("select[data-app-select]")].every(el => el.classList.contains("set-select-native"))',
    ), true);
    await page.click('#ab-git-graph');

    const branch = '[role="combobox"][aria-label="按分支查看历史"]';
    const author = '[role="combobox"][aria-label="按作者筛选"]';
    const date = '[role="combobox"][aria-label="按日期筛选"]';
    const portal = '#set-select-pop';
    await page.waitFor('!!document.querySelector(".gg-row")');
    assert.equal(await page.evaluate('document.querySelectorAll(".gg-filter-bar .set-select-btn").length'), 3);
    assert.equal(await page.evaluate('document.querySelector(".gg-filter-bar .set-select-btn").getBoundingClientRect().height'), 22);
    assert.equal(await page.evaluate(
        '[...document.querySelectorAll(".gg-filter-bar select")].every(el => getComputedStyle(el).display === "none")',
    ), true);

    // 点左侧引用触发加载。下拉回填标签，但不能再通过 change 启动第二次加载。
    await page.evaluate('window.graphBranchChanges = 0; document.querySelector(".gg-filter-bar select").addEventListener("change", () => window.graphBranchChanges++)');
    await page.evaluate('[...document.querySelectorAll(".gg-ref-row")].find(row => row.querySelector(".gg-ref-name")?.textContent === "mock/feature").click()');
    await page.waitFor('document.querySelector(' + JSON.stringify(branch + ' .ss-label') + ').textContent === "mock/feature"');
    assert.equal(await page.evaluate('window.graphBranchChanges'), 0);

    await page.click(branch);
    await page.waitFor('!!document.querySelector("#set-select-pop.open")');
    await page.evaluate('[...document.querySelectorAll("#set-select-pop .ss-opt")].find(option => option.textContent.trim() === "mock/main").click()');
    await page.waitFor('document.querySelector(' + JSON.stringify(branch + ' .ss-label') + ').textContent === "mock/main"');
    assert.equal(await page.evaluate('window.graphBranchChanges'), 1);

    await page.click(author);
    await page.waitFor('!!document.querySelector("#set-select-pop.open")');
    await page.click(portal + ' .ss-opt:nth-of-type(2)');
    assert.equal(await page.textOf(author + ' .ss-label'), 'CandySweet');

    await page.click(date);
    await page.waitFor('!!document.querySelector("#set-select-pop.open")');
    await page.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
    assert.equal(await page.evaluate('!!document.querySelector("#set-select-pop.open")'), false);
    assert.equal(await page.evaluate('document.activeElement.matches(' + JSON.stringify(date) + ')'), true);
    assert.equal(await page.textOf(date + ' .ss-label'), '日期');
    await page.click(date);
    await page.click(portal + ' .ss-opt:nth-of-type(3)');
    assert.equal(await page.textOf(date + ' .ss-label'), '最近 7 天');
    assert.equal(await page.evaluate('!!document.querySelector("#set-select-pop.open")'), false);
});
