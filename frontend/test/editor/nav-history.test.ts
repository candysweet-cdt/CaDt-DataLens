// nav-history.test.ts：editor/nav-history.js 双栈语义 + 接线对账（node:test，无 DOM）。
// dwell 用 dwellMs 注入缩短（生产 2s 不进测试等待）。
import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {createNavHistory} from '../../src/editor/nav-history.ts';
import {KEY_BINDINGS, findStyleConflicts, keyBindingsForStyle} from '../../src/core/keybindings.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 构造一个可记录跳转目标的 nav-history：deps.getCurrent 直接给函数（照 main.js 接线形状）。 */
function makeNav(options: any = {}) {
    const state = {
        cur: options.cur || null,
        jumps: [],
        failPaths: new Set(options.failPaths || []),
    };
    const getCurrent = () => state.cur;
    const jumpTo = async (entry) => {
        if (state.failPaths.has(entry.path || String(entry.docId))) return false;
        state.jumps.push({...entry});
        state.cur = {...entry};
        return true;
    };
    const nav = createNavHistory({
        get getCurrent() { return getCurrent; },
        get jumpTo() { return jumpTo; },
        dwellMs: options.dwellMs ?? 20,
    });
    return {nav, state};
}

const spot = (docId, line, col, path = 'p' + docId) => ({docId, path, line, col});

// ── 双栈语义 ─────────────────────────────────────────────────────────────

test('recordJump：跳转来源入 back 栈、forward 清空；原地跳转不记', () => {
    const {nav, state} = makeNav({cur: spot(1, 10, 1)});
    state.cur = spot(1, 10, 1);
    nav.recordJump(state.cur, spot(1, 50, 1));
    state.cur = spot(1, 50, 1);
    nav.recordJump(state.cur, spot(1, 80, 1));
    // back 栈 = [{10}, {50}]（list 倒序返回：最近在前）
    assert.deepEqual(nav.list().map((e) => e.line), [50, 10]);
    // 原地「跳转」（from === to）不记
    state.cur = spot(1, 80, 1);
    nav.recordJump(spot(1, 80, 1), spot(1, 80, 1));
    assert.equal(nav.list().length, 2);
});

test('back / forward：往返与栈方向', async () => {
    const {nav, state} = makeNav({cur: spot(1, 10, 1)});
    nav.recordJump(spot(1, 10, 1), spot(2, 1, 1));
    state.cur = spot(2, 1, 1);
    nav.recordJump(spot(2, 1, 1), spot(3, 1, 1));
    state.cur = spot(3, 1, 1);

    assert.equal(await nav.back(), true);
    assert.deepEqual(state.jumps[0], {docId: 2, path: 'p2', line: 1, col: 1});
    assert.equal(await nav.back(), true);
    assert.deepEqual(state.jumps[1], {docId: 1, path: 'p1', line: 10, col: 1});
    assert.equal(nav.canForward(), true);
    assert.equal(await nav.forward(), true);
    assert.deepEqual(state.jumps[2], {docId: 2, path: 'p2', line: 1, col: 1});
    // 前进后 back 栈还留着原始起点：再 back 落回 doc1，然后才空
    assert.equal(await nav.back(), true);
    assert.deepEqual(state.jumps[3], {docId: 1, path: 'p1', line: 10, col: 1});
    assert.equal(await nav.back(), false);
    assert.equal(state.jumps.length, 4);
});

test('navigating 短路：back 的跳转执行体内再 recordJump 不入栈（防回环）', async () => {
    const state = {cur: spot(1, 10, 1)};
    const getCurrent = () => state.cur;
    const nav = createNavHistory({
        get getCurrent() { return getCurrent; },
        get jumpTo() {
            return async (entry) => {
                // 模拟真实漏斗：selectLineInDoc 在返回跳转内部也会调 recordJump
                nav.recordJump(state.cur, entry);
                state.cur = {...entry};
                return true;
            };
        },
        dwellMs: 20,
    });
    nav.recordJump(spot(1, 10, 1), spot(2, 1, 1));
    state.cur = spot(2, 1, 1);
    await nav.back();
    assert.equal(nav.list().length, 0); // 返回产生的移动没有回环入栈
    // 返回后再「真实跳转」，forward 应被清空
    nav.recordJump(state.cur, spot(9, 1, 1));
    assert.equal(nav.canForward(), false);
});

test('容量裁剪 100 + 跨 doc 连跳', async () => {
    const {nav, state} = makeNav({cur: spot(0, 0, 0)});
    for (let i = 1; i <= 130; i++) {
        nav.recordJump(spot(i, 1, 1), spot(i + 1, 1, 1));
        state.cur = spot(i + 1, 1, 1);
    }
    assert.equal(nav.list(1000).length, 100);
    assert.equal(nav.list(1000)[0].docId, 130); // 最老的被 shift 掉
});

test('dwell：停留 ≥2s（测试注入 20ms）记锚点，光标不动不重复记', async () => {
    const {nav, state} = makeNav({cur: spot(5, 100, 1)});
    nav.noteCursorActivity();
    await sleep(50);
    assert.equal(nav.list().length, 1);
    assert.deepEqual(nav.list()[0], spot(5, 100, 1));
    // 同位置再 dwell：与 back 栈顶同位去重
    nav.noteCursorActivity();
    await sleep(50);
    assert.equal(nav.list().length, 1);
    // dwell 不清 forward
    nav.recordJump(spot(5, 100, 1), spot(6, 1, 1));
    await nav.back();
    nav.noteCursorActivity();
    await sleep(50);
});

test('dwell 与打字噪音：密集变化只留最后一个位置', t => {
    // A busy CI event loop can pause a wall-clock sleep past the dwell deadline.
    // Advance the actual timer on purpose, not by whichever delay the host gets.
    t.mock.timers.enable({apis: ['setTimeout']});
    const {nav, state} = makeNav({cur: spot(1, 1, 1)});
    for (let line = 1; line <= 5; line++) {
        state.cur = spot(1, line, 1);
        nav.noteCursorActivity();
        t.mock.timers.tick(8);
    }
    t.mock.timers.tick(11); // 19 ms since the latest edit, still below 20 ms.
    assert.deepEqual(nav.list(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(nav.list(), [spot(1, 5, 1)]);
});

test('doc 重开失败：跳过该条继续翻更早的（plan §3.1 降级路径）', async () => {
    const {nav, state} = makeNav({cur: spot(1, 1, 1), failPaths: new Set(['p2'])});
    nav.recordJump(spot(1, 1, 1), spot(2, 1, 1)); // 来源 doc1
    state.cur = spot(2, 1, 1);
    nav.recordJump(spot(2, 1, 1), spot(3, 1, 1)); // 来源 doc2（重开会失败）
    state.cur = spot(3, 1, 1);
    assert.equal(await nav.back(), true);
    // doc2 失败被跳过，直接落到 doc1
    assert.deepEqual(state.jumps, [{docId: 1, path: 'p1', line: 1, col: 1}]);
    // 失败条目不再占栈：再 back 空栈 false
    assert.equal(await nav.back(), false);
});

test('dispose：清 dwell 定时器与栈', async () => {
    const {nav} = makeNav({cur: spot(1, 1, 1)});
    nav.recordJump(spot(1, 1, 1), spot(2, 1, 1));
    nav.noteCursorActivity();
    nav.dispose();
    await sleep(50);
    assert.equal(nav.list().length, 0);
    assert.equal(nav.canBack(), false);
});

// ── 接线对账 ─────────────────────────────────────────────────────────────

test('键表登记：三风格键位 + 风格内无冲突', () => {
    for (const id of ['edit.copyJsonPath', 'edit.navBack', 'edit.navForward']) {
        const binding = KEY_BINDINGS.find((b) => b.id === id);
        assert.ok(binding, `keybindings.js 缺 ${id}`);
        assert.equal(binding.group, '编辑');
        assert.ok(keyBindingsForStyle('candysweet').some((k) => k.id === id));
    }
    assert.deepEqual(findStyleConflicts('candysweet'), []);
    assert.deepEqual(findStyleConflicts('jetbrains'), []);
    assert.deepEqual(findStyleConflicts('vscode'), []);
});

test('main.js 接线：工厂 + 漏斗埋点 + 键分发 case 三件齐', () => {
    const main = readImpls(['main', 'global-keydown']);
    assert.match(main, /import \{createNavHistory, createNavCapture\} from '\.\/editor\/nav-history\.ts';/);
    assert.match(main, /const navHistory = createNavHistory\(/);
    // 漏斗埋点（MB3 后 selectLineInDoc 拆到 shell/doc-open.ts）：开头 captureOrigin，两个落点 recordJump
    const docOpen = read('src/shell/workspace/doc-open.ts');
    assert.match(docOpen, /const navFrom = opts\?\.navFrom \?\? deps\.navHistory\.captureOrigin\(\);/);
    assert.match(docOpen, /deps\.navHistory\.recordJump\(navFrom, \{docId: doc\.id, path: doc\.path \|\| ''/);
    // 键分发：三个 case 都在主键链上
    assert.match(main, /keymap\.is\(kb, 'edit\.copyJsonPath'\)/);
    assert.match(main, /keymap\.is\(kb, 'edit\.navBack'\)/);
    assert.match(main, /keymap\.is\(kb, 'edit\.navForward'\)/);
    // dwell 锚点：editor-groups updateStatus 两处 + ace-hooks changeCursor
    const groups = read('src/editor/editor-groups.ts');
    assert.match(groups, /deps\.noteNavCursorActivity\(\)/);
    const aceHooks = read('src/editor/engine/editor-ace-hooks.ts');
    assert.match(aceHooks, /deps\.noteNavCursorActivity\(\)/);
    // writing-mode 跳转埋点
    const wm = read('src/editor/writing/writing-mode.ts');
    assert.match(wm, /deps\.navCaptureOrigin\(\)/);
    assert.match(wm, /deps\.navRecordJump\(/);
});

test('JSON 路径复制接线：菜单项 + 状态栏 + 主线程不建 RegExp', () => {
    const main = readImpls(['main', 'global-keydown']);
    assert.match(main, /import \{createJsonPathCopy\} from '\.\/editor\/tools\/json-path-copy\.ts';/);
    assert.match(main, /get cursorPathForDoc\(\) \{ return jsonPathCopy\.statusPathForDoc; \}/);
    const menus = read('src/editor/menus/editor-menus.ts');
    assert.match(menus, /label: '复制 JSON 路径'/);
    assert.match(menus, /deps\.canCopyJsonPath\?\.\(\) \? \[\{/);
    const wm = read('src/editor/writing/writing-mode.ts');
    assert.match(wm, /deps\.cursorPathForDoc/);
    // 路径计算收口在 editor/json-path-copy.js + core/jsonpath.js，writing-mode 不碰扫描器
    assert.doesNotMatch(wm, /jsonPathAt|createJsonPathCopy/);
});
