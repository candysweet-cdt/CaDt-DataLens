// global-search.js 的搜索范围回归测试。
//
// 分类拆分时 openGlobalSearch 误写成 `const root = globalSearch.root`
// （自赋值，字段初始为 ''），导致：面板顶部范围为空、runGlobalSearch 恒不调用
// SearchWorkspace、默认又没勾 AI 会话 → 全局搜索永远「0 个结果」。
// 这里用最小 DOM 桩锁住「打开时重新解析根目录」和实际发起后端搜索。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createGlobalSearch} from '../../src/explorer/global-search.ts';

// 手写 DOM 桩：只实现被测逻辑用到的子集（createElement/appendChild/classList/事件），
// 与完整 Element 形状刻意不同，故返回 any。
function makeEl(tag = 'div'): any {
    const children = [];
    const handlers = new Map();
    const el = {
        tagName: String(tag).toUpperCase(),
        className: '',
        id: '',
        title: '',
        value: '',
        checked: false,
        disabled: false,
        innerHTML: '',
        dataset: {},
        children,
        classList: {
            add() {},
            remove() {},
            toggle() {},
            contains() { return false; },
        },
        setAttribute() {},
        getAttribute() { return null; },
        get options() { return children; },
        get selectedIndex() { return children.findIndex((option) => option.selected); },
        scrollIntoView() {},
        focus() {},
        select() {},
        addEventListener(type, fn) {
            if (!handlers.has(type)) handlers.set(type, []);
            handlers.get(type).push(fn);
        },
        fire(type, event = {}) {
            for (const fn of handlers.get(type) || []) fn(event);
        },
        append(...items) {
            for (const item of items) this.appendChild(item);
        },
        appendChild(item) {
            // 真实 DOM 插入 fragment 时会把子节点平铺进宿主，这里照做
            if (item && item.tagName === 'FRAGMENT' && Array.isArray(item.children)) {
                for (const child of item.children) children.push(child);
                return item;
            }
            children.push(item);
            return item;
        },
        insertBefore() {},
        // 让 ensureAISearchControls 早退：控件行注入不是本文件要测的部分
        closest() { return null; },
        parentElement: null,
        querySelectorAll(selector) {
            if (selector === '.gs-row') return children.filter((c) => c.className === 'gs-row');
            return [];
        },
    };
    let text = '';
    Object.defineProperty(el, 'textContent', {
        get() { return text; },
        set(v) {
            text = String(v);
            if (!v) children.length = 0;
        },
    });
    return el;
}

function installDom() {
    // document 桩只实现被测逻辑用到的子集（缺 URL/anchors 等 253 项），
    // 与完整 Document 形状刻意不同，故经 any 落到全局上。
    const g = globalThis as any;
    g.HTMLSelectElement = class {};
    g.MutationObserver = class { observe() {} };
    g.document = {
        createElement: (tag) => makeEl(tag),
        createDocumentFragment: () => makeEl('fragment'),
        // 文本节点桩只有 textContent（真实 Text 有 wholeText/splitText 等），断言到 any 上
        createTextNode: (value) => ({textContent: String(value)} as any),
        getElementById: () => null,
        head: makeEl('head'),
        activeElement: null,
    };
}

function setup({workspaceFolder = null, file = null, hits = [], fuzzyHits = [], controls = false, openCalls = [], findDocCalls = []} = {}) {
    installDom();
    const els = {
        gsInput: makeEl('input'),
        gsRoot: makeEl('span'),
        gsCount: makeEl('span'),
        gsList: makeEl('div'),
        gsMask: makeEl('div'),
    };
    // controls=true 时补出 #gs-panel 链，让 ensureAISearchControls 真正注入范围控件行
    const panel = makeEl('div');
    if (controls) {
        const row = makeEl('div');
        row.parentElement = panel;
        els.gsInput.parentElement = row;
        els.gsInput.closest = (sel) => (sel === '#gs-panel' ? panel : null);
        panel.insertBefore = (node) => { panel.controlsRow = node; };
    }
    const calls = {workspace: [], fuzzy: [], sessions: []};
    const backend = {
        async SearchWorkspace(...args) {
            calls.workspace.push(args);
            return {hits, truncated: false};
        },
        async SearchWorkspaceFuzzy(...args) {
            calls.fuzzy.push(args);
            return {hits: fuzzyHits, truncated: false};
        },
        async AISessionSearchScoped(...args) {
            calls.sessions.push(args);
            return {hits: [], truncated: false};
        },
    };
    const state = {workspaceFolder, file};
    // 宿主接线的鸭子类型桩：getter 形式 + 假 backend 只实现三个搜索方法（真 Backend 有
    // 十几个），且刻意不提供 selectLineInDoc（本文件不测跳转定位），故整体标 any。
    const deps: any = {
        get els() { return els; },
        get backend() { return backend; },
        get workspaceFolder() { return state.workspaceFolder; },
        get file() { return state.file; },
        get flash() { return () => {}; },
        get focusFindEditor() { return () => {}; },
        get openPaths() { return async (paths) => { openCalls.push(paths); }; },
        get findDocByPath() { return (p) => { findDocCalls.push(p); return null; }; },
        get activateDoc() { return async () => {}; },
        get openAISessionHit() { return async () => {}; },
        get currentMode() { return 'code'; },
        get switchMode() { return () => {}; },
        get waitUntil() { return async () => true; },
    };
    return {els, panel, calls, state, deps, openCalls, findDocCalls};
}

function findById(node, id) {
    if (!node) return null;
    if (node.id === id) return node;
    for (const child of node.children || []) {
        const hit = findById(child, id);
        if (hit) return hit;
    }
    return null;
}

async function waitFor(condition, timeout = 2000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('等待搜索结果超时');
}

test('打开面板时搜索范围显示当前工作区目录', () => {
    const {els, deps} = setup({workspaceFolder: 'D:\\ws\\demo'});
    const {openGlobalSearch} = createGlobalSearch(deps);
    openGlobalSearch();
    assert.equal(els.gsRoot.textContent, 'D:\\ws\\demo');
});

test('输入查询后按工作区根目录调用 SearchWorkspace 并渲染命中', async () => {
    const hit = {
        path: 'D:\\ws\\demo\\a.txt',
        name: 'a.txt',
        dir: 'demo',
        line: 3,
        column: 5,
        length: 6,
        preview: 'before needle after',
        matchStart: 7,
        matchEnd: 13,
    };
    const {els, calls, deps} = setup({workspaceFolder: 'D:\\ws\\demo', hits: [hit]});
    const {openGlobalSearch} = createGlobalSearch(deps);
    openGlobalSearch();
    els.gsInput.value = 'needle';
    els.gsInput.fire('input');
    await waitFor(() => els.gsCount.textContent === '1 个文件结果');
    assert.equal(calls.workspace.length, 1);
    assert.deepEqual(calls.workspace[0], ['D:\\ws\\demo', 'needle', false, 400]);
    assert.equal(els.gsList.querySelectorAll('.gs-row').length, 1);
});

test('未打开工作区时回退到单文件父目录；切换工作区后重新打开会刷新范围', () => {
    const {els, state, deps} = setup({file: {path: 'D:\\ws\\demo\\a.txt'}});
    const gs = createGlobalSearch(deps);
    gs.openGlobalSearch();
    assert.equal(els.gsRoot.textContent, 'D:/ws/demo');
    // 关闭面板 → 打开另一个工作区 → 再打开面板，范围不能是上一次的旧值
    els.gsMask.fire('mousedown', {target: els.gsMask});
    state.workspaceFolder = 'D:\\other\\project';
    gs.openGlobalSearch();
    assert.equal(els.gsRoot.textContent, 'D:\\other\\project');
});

test('aiOnly 打开时只搜会话，不发起工作区文件搜索', async () => {
    const {els, calls, deps} = setup({workspaceFolder: 'D:\\ws\\demo'});
    const {openGlobalSearch} = createGlobalSearch(deps);
    openGlobalSearch({aiOnly: true});
    els.gsInput.value = 'needle';
    els.gsInput.fire('input');
    await waitFor(() => calls.sessions.length === 1);
    assert.equal(calls.workspace.length, 0);
    assert.equal(calls.sessions[0][0], 'needle');
    assert.equal(els.gsCount.textContent, '0 个结果');
});

test('勾选「模糊」后改走 SearchWorkspaceFuzzy；取消工作区文件时模糊框禁用', async () => {
    const {els, panel, calls, deps} = setup({workspaceFolder: 'D:\\ws\\demo', controls: true});
    const {openGlobalSearch} = createGlobalSearch(deps);
    openGlobalSearch();
    const row = panel.controlsRow;
    assert.ok(row, '搜索范围控件行应已注入');
    const filesBox = findById(row, 'gs-files-enabled');
    const fuzzyBox = findById(row, 'gs-fuzzy-enabled');
    assert.ok(filesBox && fuzzyBox, '应有工作区文件与模糊两个勾选框');
    // 默认关闭、工作区文件勾选时可用
    assert.equal(fuzzyBox.checked, false);
    assert.equal(fuzzyBox.disabled, false);
    fuzzyBox.checked = true;
    fuzzyBox.fire('change');
    els.gsInput.value = 'gsrch';
    els.gsInput.fire('input');
    await waitFor(() => calls.fuzzy.length === 1);
    assert.equal(calls.workspace.length, 0, '模糊模式下不应走字面搜索');
    assert.deepEqual(calls.fuzzy[0], ['D:\\ws\\demo', 'gsrch', false, 400]);
    // 取消「工作区文件」：模糊框禁用，也不再发起工作区搜索
    filesBox.checked = false;
    filesBox.fire('change');
    assert.equal(fuzzyBox.disabled, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(calls.fuzzy.length, 1);
    assert.equal(calls.workspace.length, 0);
});

// 文件名兜底命中（nameOnly）：行号槽显示「文件名」，点击只打开文件、不进行号跳转
test('nameOnly 命中渲染「文件名」标签，点击只打开文件不跳行', async () => {
    const hit = {
        path: 'D:\\ws\\demo\\src\\core\\icons.ts',
        name: 'icons.ts',
        dir: 'core',
        preview: 'icons.ts',
        matchStart: 0,
        matchEnd: 8,
        nameOnly: true,
    };
    const openCalls = [];
    const findDocCalls = [];
    const {els, deps} = setup({workspaceFolder: 'D:\\ws\\demo', hits: [hit], openCalls, findDocCalls});
    const {openGlobalSearch} = createGlobalSearch(deps);
    openGlobalSearch();
    els.gsInput.value = 'icons.ts';
    els.gsInput.fire('input');
    await waitFor(() => els.gsCount.textContent === '1 个文件结果');
    const rows = els.gsList.querySelectorAll('.gs-row');
    assert.equal(rows.length, 1);
    // 行号槽（gs-ln）应显示「文件名」而不是空串或 0
    const ln = findDeep(rows[0], (n) => n.className === 'gs-ln');
    assert.ok(ln, '行内应有行号槽');
    assert.equal(ln.textContent, '文件名');
    // 点击：打开文件本身；nameOnly 不应触碰 findDocByPath（无可跳的行）
    rows[0].fire('click');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(openCalls, [['D:\\ws\\demo\\src\\core\\icons.ts']]);
    assert.deepEqual(findDocCalls, [], 'nameOnly 命中不应进入跳转定位逻辑');
});

function findDeep(node, predicate) {
    if (predicate(node)) return node;
    for (const child of node.children || []) {
        const found = findDeep(child, predicate);
        if (found) return found;
    }
    return null;
}

// 搜索栏输入框是无边框设计（边框由 .gs-panel 容器承担），聚焦时不画外圈。
// 2026-12 的「统一输入控件焦点」把 #gs-input / .gs-search .dlg-input 加进
// app.css 尾部的表单焦点环名单，聚焦就多出一格蓝色方框（用户截图反馈）。
// 这里锁住三件事：① 尾部统一外圈名单里不再出现搜索栏选择器；
// ② .gs-search 内的输入框有显式 outline:none 豁免（压过 settings.css 的
// .dlg-input:focus-visible，命令面板同样适用）；③ 三个搜索框（全局搜索 /
// JSONPath / 命令面板）都在 .gs-search 内且共用无边框外观规则。
test('搜索栏输入框无边框且不画焦点外圈', () => {
    const frontendRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const appCss = readFileSync(join(frontendRoot, 'src', 'styles', 'app.css'), 'utf8');
    const settingsCss = readFileSync(join(frontendRoot, 'src', 'styles', 'settings.css'), 'utf8');
    // 样式拆分后表单控件规则位于 components/inputs.css（settings.css 仍保留同目录兼容层）。
    const inputsCss = readFileSync(join(frontendRoot, 'src', 'styles', 'components', 'inputs.css'), 'utf8');
    const indexHtml = readFileSync(join(frontendRoot, 'index.html'), 'utf8');

    // ① 尾部「表单焦点只画外圈」名单不得再包含搜索栏选择器
    const formFocusBlock = appCss.slice(appCss.indexOf('表单焦点只画外圈'));
    const formFocusList = formFocusBlock.slice(0, formFocusBlock.indexOf('{'));
    assert.doesNotMatch(formFocusList, /#gs-input:focus-visible/, '全局搜索框不应进统一焦点环名单');
    assert.doesNotMatch(formFocusList, /\.gs-search[^\n]*:focus-visible/, '搜索栏输入框不应进统一焦点环名单');

    // ② 豁免规则存在且压过 settings.css 的 .dlg-input:focus-visible（命令面板封装）
    assert.match(appCss, /\.gs-search input:focus-visible,\s*\.gs-search \.dlg-input:focus-visible\s*\{\s*outline:\s*none;\s*\}/,
        '应有 .gs-search 输入框焦点环豁免');
    // 样式拆分后外圈规则迁到 components/inputs.css；豁免必须仍能压过它。
    assert.match(settingsCss + '\n' + inputsCss, /\.dlg-input:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/,
        '前置条件：样式里仍有 .dlg-input:focus-visible 外圈（豁免必须能压过它）');

    // ③ 三个搜索框共用无边框外观：都在 .gs-search 内，且外观规则覆盖裸控件与封装
    for (const id of ['gs-input', 'jp-input', 'palette-input']) {
        assert.match(indexHtml, new RegExp(`<div class="gs-search">[\\s\\S]{0,600}?id="${id}"`),
            `#${id} 应位于 .gs-search 内`);
    }
    assert.match(appCss, /\.gs-search input,\s*\.gs-search \.dlg-input\s*\{[^}]*border:\s*none;/,
        '搜索栏输入框应共用无边框外观规则');
});
