// accel.test.ts：快捷键主修饰键收口（core/platform/accel.ts）与各接入点护栏。
// 目标：① mac 上 Cmd 归一化到表内 Ctrl 位并能命中快捷键表；② 显示文案在 mac 上
// 走 ⌘（非 mac 原样）；③ Ace 绑定在 mac 上把 Ctrl- 换 Command-；④ 关键接线点不漂移。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isAccel, displayAccel, aceKeyForPlatform} from '../../src/core/platform/accel.ts';
import {comboFromEvent, createKeymap} from '../../src/core/keymap.ts';
import {getShortcut, renderShortcutsTable} from '../../src/core/keybindings.ts';
import {formatAceKey, getEditorShortcut, renderEditorShortcutsTable} from '../../src/core/editor-keybindings.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// 键盘事件最小桩：只有 code/key/四个修饰位，对不上完整 KeyboardEvent，
// 与 test/terminal/term-keys.test.ts 的 key() 同套路按 any（测试门只抓硬错）。
function ev(code, key, mods: any = {}): any {
    return {
        code, key,
        ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, metaKey: !!mods.meta,
    };
}

test('isAccel：mac 认 metaKey、其它平台认 ctrlKey', () => {
    assert.equal(isAccel({ctrlKey: true}, false), true);
    assert.equal(isAccel({metaKey: true}, false), false);
    assert.equal(isAccel({metaKey: true}, true), true);
    assert.equal(isAccel({ctrlKey: true}, true), false);
    assert.equal(isAccel(null), false);
    // 默认参数取运行平台（Node 测试环境非 mac → ctrlKey）
    assert.equal(isAccel({ctrlKey: true}), true);
    assert.equal(isAccel({metaKey: true}), false);
});

test('displayAccel：非 mac 原样；mac 上 Ctrl → ⌘，覆盖组合与说明文案', () => {
    assert.equal(displayAccel('Ctrl+Shift+P', false), 'Ctrl+Shift+P');
    assert.equal(displayAccel('Ctrl+Shift+P', true), '⌘+Shift+P');
    assert.equal(displayAccel('Ctrl+B / Alt+1', true), '⌘+B / Alt+1');
    assert.equal(displayAccel('Ctrl+滚轮', true), '⌘+滚轮');
    assert.equal(displayAccel('Ctrl+Shift+单击', true), '⌘+Shift+单击');
    assert.equal(displayAccel('Meta+P', true), '⌘+P');
    assert.equal(displayAccel('', true), '');
    assert.equal(displayAccel(null, true), '');
    // 不应误伤包含 ctrl 子串的普通单词
    assert.equal(displayAccel('Controls', true), 'Controls');
});

test('aceKeyForPlatform：mac 上 Ace 的 Ctrl- 换 Command-，非 mac 原样', () => {
    assert.equal(aceKeyForPlatform('Ctrl-D', true), 'Command-D');
    assert.equal(aceKeyForPlatform('Ctrl-Shift-Alt-Down', true), 'Command-Shift-Alt-Down');
    assert.equal(aceKeyForPlatform('Ctrl-Space', true), 'Command-Space');
    assert.equal(aceKeyForPlatform('Ctrl-D', false), 'Ctrl-D');
    assert.equal(aceKeyForPlatform('Alt-Shift-Up', true), 'Alt-Shift-Up');
    assert.equal(aceKeyForPlatform('', true), '');
});

test('comboFromEvent：mac 上 Cmd 归一化到 Ctrl 位并命中快捷键表', () => {
    const e = ev('KeyP', 'p', {meta: true, shift: true});
    assert.equal(comboFromEvent(e, true), 'Ctrl+Shift+P');
    const km = createKeymap();
    assert.equal(km.match(comboFromEvent(e, true)), 'view.palette');
    assert.equal(comboFromEvent(ev('KeyS', 's', {meta: true}), true), 'Ctrl+S');
    // mac 上物理 Control 键不参与 accel 位
    assert.equal(comboFromEvent(ev('KeyP', 'p', {ctrl: true}), true), 'P');
    // 非 mac 保持原样：ctrlKey → Ctrl，metaKey 仍是 Meta 位
    assert.equal(comboFromEvent(ev('KeyP', 'p', {ctrl: true, shift: true}), false), 'Ctrl+Shift+P');
    assert.equal(comboFromEvent(ev('KeyP', 'p', {meta: true}), false), 'Meta+P');
    assert.equal(comboFromEvent(ev('KeyP', 'p', {meta: true, ctrl: true}), true), 'Ctrl+P');
});

test('快捷键显示文案走 accel：getShortcut / 全局表 / Ace 显示 / 编辑器表', () => {
    assert.equal(getShortcut('file.save', 'candysweet', true), '⌘+S');
    assert.equal(getShortcut('view.sidebar', 'candysweet', true), '⌘+B / Alt+1');
    assert.equal(getShortcut('file.save', 'candysweet', false), 'Ctrl+S');
    assert.match(renderShortcutsTable('candysweet', true), /保存[\s\S]*?⌘\+S/);
    assert.match(renderShortcutsTable('candysweet', false), /保存[\s\S]*?Ctrl\+S/);
    assert.equal(formatAceKey('Ctrl-Shift-Alt-Down', true), '⌘+Shift+Alt+↓');
    assert.equal(formatAceKey('Ctrl-Shift-Alt-Down', false), 'Ctrl+Shift+Alt+↓');
    assert.equal(getEditorShortcut('editorKey.duplicate', 'candysweet', true), '⌘+D');
    assert.match(renderEditorShortcutsTable('candysweet', true), /复制行 \/ 选区[\s\S]*?⌘\+D/);
});

test('接线护栏：关键判定与渲染走 accel 单一来源', () => {
    const globalKeydown = read('src/shell/global-keydown.ts');
    assert.match(globalKeydown, /import \{isAccel\} from '\.\.\/core\/platform\/accel\.ts'/, '全局键分派必须用 isAccel');
    assert.ok(!/e\.ctrlKey && !e\.altKey && !e\.shiftKey && key === 'k'/.test(globalKeydown),
        'Git 快捷键判定不得回退成裸 e.ctrlKey');
    assert.match(read('src/shell/titlebar/menu-bar.ts'), /displayAccel\(it\.shortcut/, '菜单栏快捷键文案走 displayAccel');
    assert.match(read('src/core/ui/contextmenu.ts'), /displayAccel\(item\.shortcut/, '右键菜单快捷键文案走 displayAccel');
    assert.match(read('src/editor/engine/editor-keybindings.ts'), /aceKeyForPlatform\(/, 'Ace 绑定按平台转写 Ctrl- → Command-');
});
