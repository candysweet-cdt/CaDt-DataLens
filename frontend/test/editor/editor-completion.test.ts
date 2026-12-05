// editor-completion.test.ts —— 文件编辑器侧补全（frontend/src/editor/editor-completion.js）。
// 覆盖：模式路由（结构感知只认数据格式）、启用判定（设置开关 + 只读判定）、mode 关键词
// 提取、词表节流、按格式组装候选、completer 回调、幂等挂载（node 无 window → 静默不挂）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    routeForMode, shouldEnableFileCompletion, modeKeywords,
    wordsForSession, itemsForSession, createFileCompleter, setupEditorCompletion,
    refreshCompletionSettings, decoratePopupRows,
    beforeEditorRebuild, reopenCompletionAfterRebuild,
} from '../../src/editor/engine/editor-completion.ts';

// ── 路由 ──

test('routeForMode：数据格式进结构感知，其余词法兜底', () => {
    assert.equal(routeForMode('ace/mode/json'), 'json');
    assert.equal(routeForMode('ace/mode/yaml'), 'yaml');
    assert.equal(routeForMode('ace/mode/xml'), 'xml');
    assert.equal(routeForMode('ace/mode/ini'), 'ini');
    assert.equal(routeForMode('ace/mode/properties'), 'ini');
    assert.equal(routeForMode('ace/mode/toml'), 'ini', 'vendored 有 mode-toml，同走 ini 形态提取');
    assert.equal(routeForMode('ace/mode/python'), 'lexical');
    assert.equal(routeForMode('ace/mode/golang'), 'lexical');
    assert.equal(routeForMode('ace/mode/text'), 'lexical');
    assert.equal(routeForMode(''), 'lexical');
    assert.equal(routeForMode(null), 'lexical');
});

// ── 启用判定 ──

test('shouldEnableFileCompletion：设置开关 + 非只读 + doc 必须存在', () => {
    const doc = {name: 'a.json', format: {id: 'json'}};
    assert.equal(shouldEnableFileCompletion({}, doc), true, '缺省开启');
    assert.equal(shouldEnableFileCompletion({completion: {files: false}}, doc), false, '总开关关');
    assert.equal(shouldEnableFileCompletion({}, null), false, '无 doc 不挂');
    assert.equal(shouldEnableFileCompletion({}, {name: 'a.json', readOnlyFixed: true}), false, '标签只读锁');
    assert.equal(shouldEnableFileCompletion({readOnlyMode: true}, doc), false, '全局只读锁');
    assert.equal(shouldEnableFileCompletion({}, {name: 'big.json', large: true}), false, '大文件只读档');
});

// ── mode 关键词（零成本顺带层）──

test('modeKeywords：$keywordList 存在则按 | 拆分并缓存；不存在回空数组', () => {
    const session = {$mode: {$highlightRules: {$keywordList: ['foo|bar', 'baz']}}};
    const list = modeKeywords(session);
    assert.deepEqual(list, ['foo', 'bar', 'baz']);
    assert.equal(modeKeywords(session), list, '缓存复用');
    const bare = {};
    assert.deepEqual(modeKeywords(bare), [], 'vendored 多数 mode 无 $keywordList（实测），回空');
    assert.deepEqual(modeKeywords(null), []);
});

// ── 词表缓存与节流 ──

test('wordsForSession：缓存 + 脏标记节流 + 到期重建', async () => {
    // session 是鸭子类型桩：测试要就地置 $cadtWordsDirty 脏标记，故放宽类型。
    const session: any = {getValue: () => 'alpha beta gamma delta alpha'};
    const first = wordsForSession(session, {row: 0});
    assert.ok(first.includes('alpha') && first.includes('delta'));
    assert.equal(wordsForSession(session, {row: 0}), first, '未脏直接复用');
    session.$cadtWordsDirty = true;
    assert.equal(wordsForSession(session, {row: 0}), first, '脏了但 300ms 节流窗口内：复用旧表');
    await new Promise((r) => setTimeout(r, 330));
    const rebuilt = wordsForSession(session, {row: 0});
    assert.notEqual(rebuilt, first, '节流窗口过后重建');
    assert.deepEqual(rebuilt, first, '内容不变时重建结果一致');
});

// ── 候选组装 ──

function fakeSession(modeId, text) {
    return {getValue: () => text, getMode: () => ({$id: modeId})};
}

test('itemsForSession：JSON 文档给键候选（结构层）+ 词法兜底 + 同名去重', () => {
    const session = fakeSession('ace/mode/json', '{"name": 1, "user_name": 2}');
    const items = itemsForSession(session, {row: 0});
    const keys = items.filter((i) => i.meta === '键').map((i) => i.caption);
    assert.deepEqual(keys, ['name', 'user_name']);
    // 键与文档词重名只出一行（结构层先到先得）
    assert.equal(items.filter((i) => i.caption === 'name').length, 1, '同名候选去重');
    const words = items.filter((i) => i.meta === '文档').map((i) => i.caption);
    assert.ok(!words.includes('name') && !words.includes('user_name'), '重名词不再以文档 meta 重复');
});

test('itemsForSession：INI/TOML 给段与键；XML 给标签与属性；其余模式只有词法', () => {
    const ini = itemsForSession(fakeSession('ace/mode/toml', '[server]\nport = 8080'), {row: 0});
    assert.ok(ini.some((i) => i.caption === 'server' && i.meta === '段'));
    assert.ok(ini.some((i) => i.caption === 'port' && i.meta === '键'));

    const xml = itemsForSession(fakeSession('ace/mode/xml', '<rect width="10"/>'), {row: 0});
    assert.ok(xml.some((i) => i.caption === 'rect' && i.meta === '标签'));
    assert.ok(xml.some((i) => i.caption === 'width' && i.meta === '属性'));

    const py = itemsForSession(fakeSession('ace/mode/python', 'import os.path'), {row: 0});
    assert.ok(py.every((i) => i.meta === '文档'), '无 $keywordList 的 mode 只剩词法兜底');
});

test('createFileCompleter：回调按前缀过滤', () => {
    const completer = createFileCompleter();
    const session = fakeSession('ace/mode/json', '{"name": 1, "nickname": 2, "age": 3}');
    // 回调里 resolve 的是无类型的候选数组（外部按 ace 回调约定传入），故显式给 any。
    const items = new Promise<any>((resolve) => {
        completer.getCompletions(null, session, {row: 0}, 'na', (err, list) => resolve(list || []));
    });
    return items.then((list) => {
        const captions = list.map((i) => i.caption);
        assert.ok(captions.includes('name'));
        assert.ok(captions.includes('nickname'));
        assert.ok(!captions.includes('age'), '前缀过滤');
    });
});

// ── 挂载 ──

test('setupEditorCompletion：node 环境（无 window.ace）静默不挂、不抛错', () => {
    // aceEditor 桩：测试要读被测代码动态挂上的 _cadtCompletionSetup 标记，故放宽类型。
    const fakeEditor: any = {session: {on() {}}};
    assert.equal(setupEditorCompletion(fakeEditor, {name: 'a.json'}, {}), false);
    assert.equal(fakeEditor._cadtCompletionSetup, undefined, '早期 return 不置标记，可重入重试');
    // 设置关闭时同样不挂
    assert.equal(setupEditorCompletion(fakeEditor, {name: 'a.json'}, {completion: {files: false}}), false);
});

test('refreshCompletionSettings：已挂载编辑器热更新 live，未挂载的按需补挂', () => {
    // attached 桩：setOption 走 this[k]=v 动态写属性，测试随后读 enableLiveAutocompletion，故放宽类型。
    const attached: any = {_cadtCompletionSetup: true, setOption(k, v) { this[k] = v; }};
    const plain: any = {session: {on() {}}};
    refreshCompletionSettings(
        [{aceEditor: attached, doc: {name: 'a.json'}}, {aceEditor: plain, doc: {name: 'b.json'}}],
        {completion: {live: true}},
    );
    assert.equal(attached.enableLiveAutocompletion, true, '已挂载：live 即时翻上');
    assert.equal(plain._cadtCompletionSetup, undefined, 'node 无 window.ace：补挂静默失败（浏览器内会成功）');
    refreshCompletionSettings([{aceEditor: attached, doc: null}], {completion: {live: false}});
    assert.equal(attached.enableLiveAutocompletion, false, '显式关闭才关');
    refreshCompletionSettings([], {}), // 空集合不抛
    assert.equal(refreshCompletionSettings([{aceEditor: null}], {}), undefined, '缺 aceEditor 的条目跳过');
});

test('decoratePopupRows：按 meta 注入图标 span（幂等，无 meta 行跳过）', () => {    // 轻量 DOM 桩：querySelectorAll/querySelector 按预置结构应答
    function el(metaText, withIcon) {
        return {
            _meta: metaText,
            _withIcon: withIcon,
            dataset: {},
            children: [],
            insertBefore(node, ref) { this.children.unshift(node); },
            querySelector(sel) {
                if (sel === '.cadt-cmpl-icon') return this._withIcon ? {fake: true} : null;
                if (sel === '.ace_completion-meta') return this._meta == null ? null : {textContent: this._meta};
                return null;
            },
        };
    }
    const popup = {
        container: {
            querySelectorAll(sel) {
                if (sel === '.ace_line') return rowsOf;
                return [];
            },
        },
    };
    const rowA = el('关键词', false);
    const rowB = el('INTEGER', false); // 动态列类型 → 默认 database 图标
    const rowC = el(null, false); // 无 meta → 跳过
    const rowD = el('表', true); // 已有图标 → 跳过
    const rowsOf = [rowA, rowB, rowC, rowD];
    const fakeDoc = {createElement: () => ({dataset: {}, className: '', innerHTML: '', children: []})};
    decoratePopupRows(popup, fakeDoc);
    assert.equal(rowA.children.length, 1, '注入一个图标 span');
    assert.equal(rowA.children[0].className, 'cadt-cmpl-icon');
    assert.equal(rowA.children[0].dataset.cadtType, 'keyword');
    assert.ok(String(rowA.children[0].innerHTML).includes('<svg'), 'iconSvg 内容注入');
    assert.equal(rowB.children[0].dataset.cadtType, 'column', '未知 meta（列类型串）走默认图标');
    assert.equal(rowC.children.length, 0, '无 meta 行跳过');
    assert.equal(rowD.children.length, 0, '已装饰行跳过（幂等）');
});

// ── 弹层重建存活（renderEditorLayout 重建 blur-detach 补丁）──

test('beforeEditorRebuild：按弹层 isOpen 记录，无 completer/popup 返回 false', () => {
    assert.equal(beforeEditorRebuild(null), false);
    assert.equal(beforeEditorRebuild({}), false);
    assert.equal(beforeEditorRebuild({completer: {}}), false);
    assert.equal(beforeEditorRebuild({completer: {popup: {isOpen: false}}}), false, '已关闭不记录');
    assert.equal(beforeEditorRebuild({completer: {popup: {isOpen: true}}}), true, '开着要记录');
});

test('reopenCompletionAfterRebuild：焦点归还才重开，无 completer / 未记录 / 抛错都不动', () => {
    const calls = [];
    const ed = {container: {}, completer: {}, execCommand: (c) => calls.push(c)};
    assert.equal(reopenCompletionAfterRebuild(ed, false, true), false, '重建前弹层没开不重开');
    assert.deepEqual(calls, []);
    assert.equal(reopenCompletionAfterRebuild(null, true, true), false);
    assert.equal(reopenCompletionAfterRebuild({container: {}}, true, true), false, '无 completer（补全未挂）不重开');
    assert.equal(reopenCompletionAfterRebuild(ed, true, false), false, '焦点没回到本编辑器不抢弹层');
    assert.deepEqual(calls, []);
    assert.equal(reopenCompletionAfterRebuild(ed, true, true), true, '开着 + 焦点归还 → startAutocomplete 重开');
    assert.deepEqual(calls, ['startAutocomplete']);
    const bad = {container: {}, completer: {}, execCommand: () => { throw new Error('boom'); }};
    assert.equal(reopenCompletionAfterRebuild(bad, true, true), false, '重开失败静默，不影响输入');
});

// 接线守卫（源码断言，镜像 editor-keybindings-wiring 模式）：renderEditorLayout 必须成对挂
// 「重建前记录 / 焦点归还后重开」，且重开在焦点恢复之后——漏挂 = 保存/后台重绘必关弹层。
test('renderEditorLayout 接线：重建前记录、焦点恢复后重开（editor-groups.js）', () => {
    const src = readFileSync(new URL('../../src/editor/editor-groups.ts', import.meta.url), 'utf8');
    assert.match(src, /import \{beforeEditorRebuild, reopenCompletionAfterRebuild\} from '\.\/engine\/editor-completion\.ts'/);
    const layoutStart = src.indexOf('function renderEditorLayout()');
    const layoutEnd = src.indexOf('function buildSplitNode(', layoutStart);
    const layout = src.slice(layoutStart, layoutEnd);
    assert.match(layout, /const completionWasOpen = rebuildAce \? beforeEditorRebuild\(rebuildAce\) : false;/,
        '重建前必须记录弹层开启态');
    const clearPos = layout.indexOf("textContent = ''");
    const rebuildPos = layout.indexOf('beforeEditorRebuild(rebuildAce)');
    assert.ok(rebuildPos > 0 && rebuildPos < clearPos,
        '记录必须发生在整段清空之前（焦点/弹层还在时）');
    const focusRestore = layout.indexOf('aceEditor.focus()');
    const reopen = layout.indexOf('reopenCompletionAfterRebuild(rebuildAce, completionWasOpen)');
    assert.ok(focusRestore > 0, '焦点恢复块必须在');
    assert.ok(reopen > focusRestore, '重开必须在焦点恢复之后（否则焦点还没回来，isFocused 判否）');
});
