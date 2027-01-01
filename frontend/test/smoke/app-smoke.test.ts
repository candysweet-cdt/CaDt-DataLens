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

test('分屏：双击标签或 AI 标题空白开合另一侧，双击关闭设置优先', async () => {
    const {evaluate, waitFor, click, cdp} = state.page;
    await readBootedAISessions(state.page);
    await evaluate("window.__lens.openPaths(['mock://samples/sample.yaml'])");
    await waitFor("window.__lens.file?.name === 'sample.yaml'");
    if (await evaluate("document.querySelector('#ai-panel').classList.contains('hidden')")) await click('#tb-ai');
    const visible = (selector: string) => `document.querySelector('${selector}').getBoundingClientRect().width > 0`;
    const tab = '#tabs-host .tab.active .tab-name';
    await waitFor(visible('#ai-head') + ' && ' + visible(tab));
    // 发送完整的两次按下、松开。第一次会激活非当前标签，期间标签 DOM 可能被重建。
    const doubleClick = async (selector: string) => {
        const xy = await evaluate(`(() => {
            const r = document.querySelector('${selector}').getBoundingClientRect();
            return {x: r.left + r.width / 2, y: r.top + ${selector === '#ai-head' ? '2' : 'r.height / 2'}};
        })()`);
        for (const clickCount of [1, 2]) {
            const mouse = {...xy, button: 'left', clickCount};
            await cdp.send('Input.dispatchMouseEvent', {...mouse, type: 'mousePressed', buttons: 1});
            await cdp.send('Input.dispatchMouseEvent', {...mouse, type: 'mouseReleased', buttons: 0});
        }
    };
    const count = await evaluate('window.__lens.docs.length');
    await doubleClick('#tabs-host .tab:not(.active) .tab-name');
    assert.notEqual(await evaluate('window.__lens.file.name'), 'sample.yaml');
    assert.equal(await evaluate(visible('#ai-head')), false);
    await doubleClick(tab);
    await waitFor(visible('#ai-head'));
    await doubleClick('#ai-head');
    assert.equal(await evaluate(visible(tab)), false);
    await doubleClick('#ai-head');
    await waitFor(visible(tab));
    assert.equal(await evaluate('window.__lens.docs.length'), count);
    assert.equal(await evaluate('window.__lens.aiPanel.getMode()'), 'dock');
    await click('#opt-dblclick-close');
    try {
        await doubleClick(tab);
        await waitFor('window.__lens.docs.length === ' + (count - 1));
        assert.equal(await evaluate(visible('#ai-head')), true);
    } finally {
        await click('#opt-dblclick-close');
        await click('#ai-close');
    }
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

test('主窗最窄时菜单仍单行，窗控、活动栏、状态栏互不遮挡，键盘可逐层退出', async () => {
    const {cdp, evaluate, click, pressKey, waitFor} = state.page;
    const key = (name: string, virtualKeyCode: number) => pressKey(name, {code: name, virtualKeyCode});
    const esc = () => key('Escape', 27);
    // mock 默认无窗口运行时，会隐藏三个窗控；winctl 走桌面版的真实接线。
    await state.page.navigate(state.server.url + '?jsonl&winctl');
    await waitFor("document.getElementById('st-mode').textContent === 'JSONL · 树视图' && document.getElementById('wc-max').dataset.tip === '最大化'");
    await click('.tb-view[role="tab"][data-mode="code"][aria-label="代码视图"]');
    await waitFor("document.getElementById('st-mode').textContent === 'JSONL · 代码视图'");
    await evaluate('document.activeElement?.blur()');
    await pressKey('f', {code: 'KeyF', virtualKeyCode: 70, modifiers: 2});
    await waitFor("!!document.querySelector('#find-bar:not(.hidden)')", {timeoutMs: 5000});
    try {
        const originalHeight = await evaluate('document.querySelector("#toolbar").getBoundingClientRect().height');
        await click('#tb-menu');
        await click('[data-menu="file"] .menu-label');
        // 下拉打开时连续缩窄，再拉宽，不能只在首次打开时算一次高度。
        for (const [width, height] of [[1040, 720], [880, 660], [800, 600], [720, 480], [880, 660], [720, 480]]) {
            await cdp.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1.5, mobile: false});
            await waitFor('innerWidth === ' + width + ' && innerHeight === ' + height);
            const layout = await evaluate(`(() => {
                const get = selector => document.querySelector(selector);
                const rect = selector => get(selector).getBoundingClientRect();
                const hit = el => {
                    const r = el.getBoundingClientRect();
                    const btn = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2)?.closest('button');
                    return el === btn && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
                };
                const targets = document.querySelectorAll('#win-controls button, #ws-mode, #tb-ai, #editor-collapse-strip, .menu-label, #ab-about, #ab-settings, #btn-sidebar');
                return {
                    misses: [...targets].filter(el => !hit(el)).map(el => el.id || el.textContent),
                    height: rect('#toolbar').height, dropdown: rect('.menu.open .dropdown').bottom,
                    run: rect('#tb-run-widget').width > 0, name: rect('#ws-mode-name').width > 0,
                    accessible: get('#ws-mode').getAttribute('aria-label'),
                    gap: rect('#statusbar').top - rect('#ab-about').bottom,
                };
            })()`);
            assert.deepEqual(layout.misses, [], '真实命中 ' + width);
            assert.ok(Math.abs(layout.height - originalHeight) <= 1 && layout.dropdown <= height && layout.gap >= 0);
            assert.equal(layout.run, width >= 880);
            assert.equal(layout.name, width > 720);
            assert.match(layout.accessible, /窗口模式/);
        }
        await evaluate('document.querySelector(".menu.open .menu-label").focus()');
        await key('ArrowDown', 40);
        await key('ArrowRight', 39);
        await waitFor('document.activeElement.matches("body > .ctx-menu:not(.hidden) button")');
        await esc();
        assert.equal(await evaluate('document.activeElement.matches(".menu.open .menu-item:not(:disabled)")'), true);
        await esc();
        assert.equal(await evaluate('document.activeElement.matches("#menubar .menu-label")'), true);
        await esc();
        assert.equal(await evaluate('document.activeElement.id'), 'tb-menu');
        assert.equal(await evaluate('!!document.querySelector("#find-bar:not(.hidden)")'), true);
        assert.equal(await evaluate('document.querySelector("#tb-run-widget").offsetWidth > 0 && document.querySelector("#ws-mode-name").offsetWidth > 0'), true);
    } finally {
        await click('#toolbar .spacer');
        await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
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


test('终端→后台浏览器：空编辑区立即显示；再点复用实例，关掉最后一页后仍可看', async () => {
    const {navigate, evaluate, waitFor, click, addInitScript} = state.page;
    const saved = {id:'hud-smoke', title:'后台浏览器测试', browserTabId:'qa-browser', messages:[]};
    const init = await addInitScript(`localStorage.setItem('datalens-ai-storage','legacy');
        localStorage.setItem('datalens-ai-sessions',${JSON.stringify(JSON.stringify([saved]))});
        localStorage.setItem('datalens-settings',JSON.stringify({...JSON.parse(localStorage.getItem('datalens-settings') || '{}'),editorExpandOnNewTab:false}));`);
    const row = async (key: string) => {
        await click('#ai-chip-terms');
        const button = '[data-row-key="' + key + '"]';
        await waitFor(`!!document.querySelector('${button}')?.getBoundingClientRect().width`);
        await click(button);
    };
    // 不仅检查 active：全屏遮盖时 doc 也已是 active，但原生控件仍然 stowed。
    const attached = `window.__lens.file?.browserApplied?.visible === true
        && window.__mockBrowserPlace.get(window.__lens.file.id)?.place === 'attached'
        && document.querySelector('#tabs-host .tab.active')?.getBoundingClientRect().width > 0`;
    try {
        await navigate(state.server.url + '?empty&hudBrowser');
        await readBootedAISessions(state.page);
        await evaluate("document.querySelector('#onboarding-view [data-ob-skip]')?.click(); window.__lens.aiPanel.open(true)");
        await waitFor("!document.documentElement.classList.contains('app-booting')");
        // 文件内共用 browser profile；先复刻用户实际关掉最后一个标签的路径。
        for (let n = 0; n < 8 && await evaluate('window.__lens.docs.length'); n++) {
            await click('#tabs-host .tab.active .tab-close');
        }
        await waitFor('window.__lens.docs.length === 0');
        await evaluate("window.__lens.aiPanel.setMode('fullscreen')");
        await evaluate("window.__backend.BrowserOpen('qa-browser','about:blank','sess-hud-smoke')");
        await evaluate("window.__backend.BrowserReadHidden('hud-smoke','about:blank',1,200)");
        assert.equal(await evaluate('window.__lens.docs.length'), 0, '后台实例不抢标签');
        await row('ai-browser');
        await waitFor(attached);
        assert.equal(await evaluate("window.__lens.file.id"), 'qa-browser');
        assert.equal(await evaluate("window.__lens.aiPanel.getMode()"), 'fullscreen', '保留打开 AI 时的形态偏好');

        await evaluate("window.__lens.aiPanel.open(true); window.__lens.aiPanel.setMode('dock')");
        await row('ai-browser');
        await waitFor(attached);
        assert.equal(await evaluate('window.__lens.docs.length'), 1, '反复点击不复制实例');
        await click('#tabs-host .tab.active .tab-close');
        await waitFor("!window.__lens.docs.length && window.__mockBrowserPlace.get('qa-browser')?.place === 'stowed'");
        await row('ai-browser');
        await waitFor(attached);

        await click('#editor-collapse-strip');
        await waitFor("document.querySelector('#top-row').classList.contains('ai-editor-collapsed')");
        await row('hidden-browser');
        await waitFor(attached);
        assert.notEqual(await evaluate('window.__lens.file.id'), 'qa-browser', '读取器独立打开预览，并非夺取未展示的原生读取器');
        assert.equal(await evaluate("JSON.parse(localStorage.getItem('datalens-settings')).editorExpandOnNewTab"), false);
        await evaluate("window.__lens.runAppAction('split_editor', {side:'right'}, 'full', 'hud-smoke')");
        await waitFor("document.querySelectorAll('#tabs-host .egroup').length === 2");
        await row('ai-browser');
        await waitFor(attached);
        assert.equal(await evaluate('window.__lens.file.id'), 'qa-browser', '分栏时聚焦原实例所属的栏');
        assert.equal(await evaluate("document.querySelectorAll('#tabs-host .egroup').length"), 2);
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

test('会话侧栏：最近按运行显示、点击不刷新最近时间、标题可折叠并记住，窄窗和键盘可用', async () => {
    const {navigate, evaluate, waitFor, click, cdp, pressKey, addInitScript} = state.page;
    const saved = [
        {id:'rail-a', title:'第一轮',  pinned:true, messages:[{role:'user',content:'A',ts:1740000000010}]},
        {id:'rail-b', title:'第二轮',  messages:[{role:'user',content:'B',ts:1740000000020}]},
        {id:'rail-d', title:'归档记录', archivedAt:1740000000100, messages:[{role:'user',content:'D',ts:1740000000060}]},
        {id:'rail-c', title:'空白',  updatedAt:1900000000000, messages:[]},
    ];
    const init = await addInitScript(`localStorage.setItem('datalens-ai-storage','legacy');localStorage.setItem('datalens-ai-sessions',${JSON.stringify(JSON.stringify(saved))});`);
    const selector = (name: string) => '#ai-session-list [data-ai-list-focus="section:' + name + '"]';
    const recentRows = () => evaluate(`Array.from(document.querySelectorAll('#ai-session-list [data-ai-list-section="recent"]'), el => el.dataset.aiSessionId)`);
    const activeRow = () => evaluate(`Array.from(document.querySelectorAll('#ai-session-list [aria-current="true"]'), button => {
        const row = button.closest('.ai-session-item');
        return [row.dataset.aiSessionId, row.dataset.aiListSection];
    })`);
    const layout = () => evaluate(`(() => {
        const sections = [...document.querySelectorAll('#ai-session-list > [data-ai-session-section]')];
        return sections.map(section => {
            const button = section.querySelector('.ai-session-section-toggle');
            const body = document.getElementById(button.getAttribute('aria-controls'));
            const title = button.querySelector('span').getBoundingClientRect();
            return {key: section.dataset.aiSessionSection, text: button.textContent.trim(),
                contains: body.parentElement === section, labelled: section.getAttribute('aria-labelledby') === button.id,
                hidden: body.hidden, top: title.top, left: title.left, height: title.height,
                rowLeft: body.querySelector('.ai-session-open')?.getBoundingClientRect().left,
                metaLeft: body.querySelector('.ai-session-meta')?.getBoundingClientRect().left};
        });
    })()`);
    async function verifyLayout(): Promise<void> {
        const sections = await layout();
        assert.deepEqual(sections.map(s => [s.key, s.text, s.contains, s.labelled, s.hidden]), [
            ['pinned','置顶',true,true,false], ['workspace','工作区',true,true,false],
            ['recent','最近',true,true,false], ['archive','已归档 1',true,true,true],
        ]);
        assert.ok(sections.every(s => s.left === sections[0].left && s.height === sections[0].height));
        assert.ok(sections.every((s, i) => i === 0 || s.top > sections[i - 1].top));
        assert.ok(sections.slice(0, 3).every(s => s.rowLeft > s.left && s.metaLeft === s.rowLeft));
        assert.ok(sections.slice(0, 3).every(s => s.rowLeft === sections[0].rowLeft));
    }
    try {
        await navigate(state.server.url + '?jsonl&recentSections');
        const available = await readBootedAISessions(state.page);
        assert.deepEqual(available.map(s => s.id).sort(), ['rail-a','rail-b','rail-c','rail-d']);
        if (!await evaluate(`document.querySelector('${selector('recent')}')?.offsetWidth > 0`)) await click('#ab-chats');
        await waitFor(`document.querySelector('${selector('recent')}')?.offsetWidth > 0`);
        assert.deepEqual(await recentRows(), ['rail-b','rail-a']);
        await verifyLayout();
        assert.deepEqual(await activeRow(), [['rail-a','canonical']]);
        assert.equal(await evaluate("document.querySelector('#ai-session-list .current-reference')?.dataset.aiSessionId"), 'rail-a');
        // 两套主题均能辨认最近引用，切换时不改变列表几何或正式选中语义。
        const rows = await evaluate(`(() => {
            const root = document.documentElement, prev = root.dataset.theme;
            const row = document.querySelector('#ai-session-list .current-reference');
            const active = document.querySelector('#ai-session-list .ai-session-item.active');
            try {
                return ['dark', 'light'].map(theme => {
                    root.dataset.theme = theme;
                    return [getComputedStyle(row).backgroundColor, getComputedStyle(active).backgroundColor, row.offsetHeight];
                });
            } finally {
                if (prev == null) delete root.dataset.theme;
                else root.dataset.theme = prev;
            }
        })()`);
        for (const [ref, active] of rows) {
            assert.notEqual(ref, 'rgba(0, 0, 0, 0)');
            assert.notEqual(ref, active);
        }
        assert.notEqual(rows[0][0], rows[1][0]);
        assert.equal(rows[0][2], rows[1][2]);
        assert.equal(await evaluate("document.querySelectorAll('[data-ai-list-section=recent] .ai-session-pin').length"), 0);
        await click('#ai-session-list [data-ai-list-focus="archive"]');
        let archived = (await layout()).at(-1);
        assert.ok(archived && !archived.hidden && archived.rowLeft > archived.left);
        await click('#ai-session-list [data-ai-list-focus="archive"]');
        archived = (await layout()).at(-1);
        assert.equal(archived?.hidden, true);
        await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
        const initialTheme = await evaluate('document.documentElement.dataset.theme');
        for (const theme of ['light','dark']) {
            await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
            const sel = selector('recent');
            assert.equal(await evaluate(`getComputedStyle(document.querySelector('${sel} svg')).opacity`),'0');
            const mid = await evaluate(`(() => {const r=document.querySelector('${sel}').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
            await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...mid});
            assert.equal(await evaluate(`getComputedStyle(document.querySelector('${sel} svg')).opacity`),'1');
            await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
        }
        await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(initialTheme || 'dark')}`);
        // 可选验收截图只使用本用例合成数据，不访问真实用户配置。
        if (process.env.CADT_RECENT_FIXTURE_SHOT) {
            await cdp.send('Emulation.setDeviceMetricsOverride',{width:1250,height:804,deviceScaleFactor:1,mobile:false});
            const shot = await cdp.send('Page.captureScreenshot', {format: 'png'});
            const {writeFile} = await import('node:fs/promises');
            await writeFile(process.env.CADT_RECENT_FIXTURE_SHOT, Buffer.from(shot.data,'base64'));
        }
        await click('#ai-session-list [data-ai-list-section="recent"][data-ai-session-id="rail-b"] .ai-session-open');
        await waitFor("document.querySelector('#ai-session-list [data-ai-session-id=rail-b].active')");
        assert.deepEqual(await activeRow(), [['rail-b','canonical']]);
        assert.equal(await evaluate("document.querySelectorAll('#ai-session-list .active').length"), 1);
        await click('#ai-session-list [data-ai-list-section="recent"][data-ai-session-id="rail-a"] .ai-session-open');
        await waitFor("document.querySelector('#ai-session-list [data-ai-session-id=rail-a].active')");
        assert.deepEqual(await recentRows(), ['rail-b','rail-a']);
        await cdp.send('Emulation.setDeviceMetricsOverride',{width:600,height:820,deviceScaleFactor:1,mobile:false});
        await verifyLayout();
        for (const section of ['pinned','workspace','recent']) {
            const target = selector(section);
            await evaluate(`document.querySelector('${target}').focus()`);
            assert.equal(await evaluate(`document.activeElement.matches('${target}')`), true, '聚焦 ' + section);
            if (section !== 'workspace') await pressKey(' ',{code:'Space',virtualKeyCode:32});
            else {
                // Chromium 的 native button Enter 激活需包含 keypress 字符，rawKeyDown 单独不产生它。
                await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',windowsVirtualKeyCode:13});
                await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
            }
            assert.deepEqual(await evaluate(`[document.activeElement.dataset.aiListFocus, document.querySelector('${target}').getAttribute('aria-expanded')]`),
                ['section:'+section,'false'], '键盘收起并保留焦点 ' + section);
            assert.equal(await evaluate(`getComputedStyle(document.querySelector('${target} svg')).opacity`),'1');
            if (section !== 'recent') assert.deepEqual(await activeRow(), [['rail-a','recent']], '收起正本后最近项接手选中态');
        }
        assert.deepEqual(await recentRows(), []);
        assert.deepEqual(await activeRow(), []);
        await navigate(state.server.url+'?jsonl&recentSectionsReload');
        await readBootedAISessions(state.page);
        if (!await evaluate(`document.querySelector('${selector('recent')}')?.offsetWidth > 0`)) await click('#ab-chats');
        await waitFor(`document.querySelector('${selector('recent')}')?.getAttribute('aria-expanded') === 'false'`);
        await click(selector('recent'));
        assert.deepEqual(await recentRows(), ['rail-b','rail-a']);
    } finally {
        await init.dispose();
        await evaluate("for (const k of ['pinned','workspace','recent']) localStorage.removeItem('cadt.sessionSectionFold.v1:'+k)");
        await cdp.send('Emulation.clearDeviceMetricsOverride');
    }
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

test('独立设置：冷直达沙箱与审阅时装配轮次审阅，采集默认开启', async () => {
    const page = state.page;
    const init = await page.addInitScript("window.__mockStartupSettings = 'permissions-advanced'");
    try {
        // Native settings boots this HTML entry; the index.html mock-mode flag arrives too late.
        await page.navigate(new URL('/settings.html?turnReviewSettingsCold', state.server.url).href);
        await page.waitFor(`document.body.classList.contains('settings-window')
            && document.querySelector('#turn-review-capture-slot')?.getBoundingClientRect().width > 0
            && !!document.getElementById('ai-opt-turn-review-capture')`, {timeoutMs: 15000});
        assert.deepEqual(await page.evaluate(`[
            'capture', 'history', 'max', 'days', 'clear',
        ].map(name => !!document.getElementById('ai-opt-turn-review-' + name))`), [true, true, true, true, true]);
        assert.equal(await page.evaluate("document.getElementById('ai-opt-turn-review-capture').checked"), true);
        await page.evaluate("document.getElementById('ai-opt-turn-review-capture').click()");
        assert.equal(await page.evaluate("document.getElementById('ai-opt-turn-review-capture').checked"), false);
        await page.evaluate("document.getElementById('ai-opt-turn-review-capture').click()");
        assert.equal(await page.evaluate("document.getElementById('ai-opt-turn-review-capture').checked"), true);
        assert.equal(await page.evaluate("window.__mockSessionWatched?.size || 0"), 0);
        assert.deepEqual(await page.evaluate('window.__early || []'), []);
    } finally {
        await init.dispose();
    }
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
        const memoHit = await page.evaluate(`(() => {
            const label = document.querySelector('.memo-item strong');
            const r = label.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {ok: r.width > 0 && r.height > 0 && label.contains(hit), top: r.top,
                height: r.height, viewport: innerHeight, hit: hit?.className, tag: hit?.tagName};
        })()`);
        assert.equal(memoHit.ok, true, '便签正文必须在视口内并可点击 ' + JSON.stringify(memoHit));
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

test('活动栏：单击/微抖只开面板，拖影跟手，Esc/越界不落盘', async () => {
    const page = state.page;
    await page.navigate(state.server.url + '?jsonl&activityReorder');
    await page.waitFor('!document.documentElement.classList.contains("app-booting")');
    if (await page.evaluate("!!document.querySelector('#onboarding-view:not(.hidden) [data-ob-skip]')")) {
        await page.click('#onboarding-view [data-ob-skip]');
    }
    await page.waitFor("document.querySelector('#activity-bar').clientWidth > 0");
    const ghost = '.drag-reorder-pointer-ghost';
    const slot = '#activity-bar .drag-reorder-slot';
    const noDrag = `!document.querySelector('${ghost}, ${slot}')`;
    const pressed = () => page.evaluate("document.querySelector('#ab-chats').getAttribute('aria-pressed')");
    const order = () => page.evaluate("[...document.querySelectorAll('#activity-bar .ab-top .ab-btn')].map(n=>n.id)");
    const center = (selector: string) => page.evaluate(`(() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};
    })()`);
    const readGhost = () => page.evaluate(`(() => {
        const el = document.querySelector('${ghost}');
        const svg = el.querySelector('svg').getBoundingClientRect();
        const dot = el.querySelector('.ab-dot');
        const box = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
            x: box.x, y: box.y, svgWidth: svg.width, svgHeight: svg.height,
            dotVisible: !!dot?.getBoundingClientRect().width && getComputedStyle(dot).visibility === 'visible',
            visible: !!box.width && cs.display !== 'none' && cs.visibility === 'visible' && Number(cs.opacity) > 0,
            pointerEvents: cs.pointerEvents, inert: el.inert, hidden: el.getAttribute('aria-hidden'),
            ids: Number(!!el.id) + el.querySelectorAll('[id]').length,
            sourceIds: document.querySelectorAll('#ab-chats').length,
            sourceVisible: Number(getComputedStyle(document.querySelector('#ab-chats')).opacity) > 0,
            slotVisible: !!document.querySelector('${slot}')?.getBoundingClientRect().width,
        };
    })()`);
    const mouse = (type: string, xy: {x: number; y: number}, down = false) =>
        page.cdp.send('Input.dispatchMouseEvent', {
            ...xy, type, button: type === 'mouseMoved' && !down ? 'none' : 'left',
            buttons: down ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse',
        });
    const pressCenter = async () => {
        const start = await center('#ab-chats');
        await mouse('mouseMoved', start);
        await mouse('mousePressed', start, true);
        return start;
    };
    const waitFrame = () => page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    const original = await order();
    const prior = await pressed();
    const saved = () => page.evaluate("JSON.parse(localStorage.getItem('datalens-settings') || '{}').activityBarTop || []");
    const originalSaved = await saved();

    // Don't give the browser .click(): native pointerdown/pointerup must produce the click.
    const first = await pressCenter();
    await waitFrame();
    assert.equal(await page.evaluate(noDrag), true, '按下但没移动不显示拖影和占位');
    await mouse('mouseReleased', first);
    assert.notEqual(await pressed(), prior, '单击会切换 AI 会话侧栏');
    assert.equal(await page.evaluate("document.activeElement.id"), 'ab-chats', '单击保留按键焦点');
    const second = await pressCenter();
    const jitter = {x: second.x + 2, y: second.y + 2};
    await mouse('mouseMoved', jitter, true);
    await waitFrame();
    assert.equal(await page.evaluate(noDrag), true, '微抖动仍属于单击');
    await mouse('mouseReleased', jitter);
    assert.equal(await pressed(), prior);
    assert.deepEqual(await order(), original);

    // 开关会话侧栏会刷新状态点。等单击断言结束再布置拖影要复制的状态。
    await page.evaluate("document.querySelector('#ab-chats').classList.add('dot-pending')");
    const firstDrag = await pressCenter();
    const p1 = {x: firstDrag.x, y: firstDrag.y - 11};
    await mouse('mouseMoved', p1, true);
    await page.waitFor(`!!document.querySelector('${ghost}') && getComputedStyle(document.querySelector('#ab-chats')).position === 'absolute'`);
    const g1 = await readGhost();
    assert.ok(g1.visible && g1.dotVisible && g1.svgWidth > 0 && g1.svgHeight > 0 && g1.slotVisible);
    assert.deepEqual([g1.pointerEvents, g1.inert, g1.hidden, g1.ids, g1.sourceIds, g1.sourceVisible], ['none', true, 'true', 0, 1, false]);
    const p2 = {x: p1.x + 3, y: p1.y - 17};
    await mouse('mouseMoved', p2, true);
    const g2 = await readGhost();
    assert.ok(Math.abs(g2.x - g1.x - 3) < 1 && Math.abs(g2.y - g1.y + 17) < 1, '拖影随鼠标移动');
    await page.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
    await page.waitFor(noDrag);
    await mouse('mouseReleased', p2);
    assert.deepEqual(await order(), original, '取消不改顺序');
    assert.equal(await pressed(), prior, '松手不额外触发打开');
    assert.deepEqual(await saved(), originalSaved, 'Esc 不改保存的顺序');

    const outsideStart = await pressCenter();
    const outside = {x: outsideStart.x + 115, y: outsideStart.y - 21};
    await mouse('mouseMoved', outside, true);
    await page.waitFor(`!!document.querySelector('${ghost}')`);
    await mouse('mouseReleased', outside);
    await page.waitFor(noDrag);
    assert.deepEqual(await order(), original, '拖出活动栏松手不改顺序');
    assert.equal(await pressed(), prior);

    // 拖到本分区第一个按钮上沿并松手，列表视图不应被激活。
    const target = await center('#ab-files');
    await pressCenter();
    const destination = {x: target.x, y: target.y - 7};
    await mouse('mouseMoved', destination, true);
    await page.waitFor(`!!document.querySelector('${ghost}')`);
    await mouse('mouseReleased', destination);
    await page.waitFor(noDrag);
    assert.equal((await order())[0], 'ab-chats');
    assert.equal((await saved())[0], 'ab-chats', '有效拖动只持久化新顺序');
    assert.equal(await pressed(), prior);
    await page.navigate(state.server.url + '?jsonl&activityReorderReload');
    await page.waitFor('!document.documentElement.classList.contains("app-booting")');
    assert.equal((await order())[0], 'ab-chats', '重启页面仍按保存的顺序显示');
});

test('活动栏：触屏长按才起拖，轻滑不变成拖动', async () => {
    const page = state.page;
    const ghost = '.drag-reorder-pointer-ghost';
    const noDrag = `!document.querySelector('${ghost}, #activity-bar .drag-reorder-slot')`;
    const order = () => page.evaluate("[...document.querySelectorAll('#activity-bar .ab-top .ab-btn')].map(n=>n.id)");
    const center = (selector: string) => page.evaluate(`(() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};
    })()`);
    const touch = (type: string, xy: {x: number; y: number}) => page.cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: type === 'touchEnd' ? [] : [{x: xy.x, y: xy.y, id: 1}],
    });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    await page.navigate(state.server.url + '?jsonl&touchReorder');
    await page.waitFor('!document.documentElement.classList.contains("app-booting")');
    if (await page.evaluate("!!document.querySelector('#onboarding-view:not(.hidden) [data-ob-skip]')")) {
        await page.click('#onboarding-view [data-ob-skip]');
    }
    await page.waitFor("document.querySelector('#activity-bar').clientWidth > 0");
    await page.cdp.send('Emulation.setTouchEmulationEnabled', {enabled: true, maxTouchPoints: 1});
    assert.equal(await page.evaluate("document.querySelector('#ab-chats').getAttribute('data-drag-pointer')"), 'y',
        '手柄标记值是拖动主轴');
    assert.equal(await page.evaluate("getComputedStyle(document.querySelector('#ab-chats')).touchAction"), 'pan-y',
        '触屏上沿主轴放开原生滚动，不能是 none');

    // 轻滑（没长按）：不起拖、不改顺序——手势留给浏览器
    const original = await order();
    const start = await center('#ab-chats');
    await touch('touchStart', start);
    for (const dy of [6, 12, 25, 45]) { await sleep(14); await touch('touchMove', {x: start.x, y: start.y + dy}); }
    await sleep(60);
    assert.equal(await page.evaluate(noDrag), true, '轻滑不显示拖影和占位');
    await touch('touchEnd', start);
    await sleep(200);
    assert.deepEqual(await order(), original, '轻滑不改顺序');

    // 长按 ≥450ms 后再移动：进入拖动，把末尾的「更多」拖到最上，顺序真实变化
    const source = await center('#ab-more');
    // 上一项会持久化活动栏顺序，首个图标可能已经从文件切换成会话。
    const top = await center('#activity-bar .ab-top .ab-btn');
    await touch('touchStart', source);
    await sleep(650);
    await page.waitFor(`!!document.querySelector('${ghost}')`, {timeoutMs: 3000});
    const ghostBox = await page.evaluate(`(() => {
        const g = document.querySelector(${JSON.stringify(ghost)});
        const r = g.getBoundingClientRect();
        return {x: r.x, y: r.y, w: r.width, h: r.height, pos: getComputedStyle(g).position};
    })()`);
    assert.equal(ghostBox.pos, 'fixed', '拖影 fixed（不被克隆项的 position 类压掉）');
    assert.ok(ghostBox.x <= source.x && source.x <= ghostBox.x + ghostBox.w
        && ghostBox.y <= source.y && source.y <= ghostBox.y + ghostBox.h, '拖影压在手指位置上');
    for (const y of [source.y - 10, source.y - 30, top.y - 7]) {
        await sleep(24);
        await touch('touchMove', {x: source.x, y});
    }
    await sleep(80);
    assert.equal(await page.evaluate(`!!document.querySelector('${ghost}')`), true, '长按拖动中拖影不被 pointercancel 打断');
    await touch('touchEnd', {x: source.x, y: top.y - 7});
    await page.waitFor(noDrag);
    assert.equal((await order())[0], 'ab-more', '长按拖动可落到新位置');
    await page.cdp.send('Emulation.setTouchEmulationEnabled', {enabled: false});
});
