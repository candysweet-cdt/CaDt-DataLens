// AI 输入框 Ctrl+Z / Ctrl+Y 护栏。
// 背景：main.js 的全局快捷键无条件把 Ctrl+Z/Y 抢去做编辑器 undo/redo，
// 结果在 AI 会话输入框（原生 textarea）里按 Ctrl+Z 撤销的是代码文件，不是刚打的字。
// 修复分三层：输入框挡冒泡、全局冒泡层豁免普通输入控件、捕获层同样豁免。
// 这些接线无法在 node 里直接派发键盘事件验证，按项目惯例用源码断言钉住。
import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ').trim();

test('AI 输入框：Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z 只挡冒泡，不 preventDefault', () => {
    const src = read('ai/chat/ai-composer.ts');
    const guard = `(e.ctrlKey || e.metaKey) && !e.altKey && e.key &&
            (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
            e.stopPropagation();
            return;
        }`;
    assert.ok(norm(src).includes(norm(guard)), 'handleComposerKey 里必须有撤销/重做的冒泡拦截');
    const at = src.indexOf('if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key &&');
    assert.ok(at >= 0, '拦截块应存在');
    const block = src.slice(at, at + 320);
    assert.match(block, /e\.stopPropagation\(\);/);
    assert.ok(!/preventDefault/.test(block), '不能 preventDefault，否则 textarea 的原生撤销栈不生效');
});

test('全局豁免只放行普通输入控件，Ace / jsoneditor 仍走编辑器撤销', () => {
    // 判定函数已搬 shell/shortcut-router.ts（P），仍要求单一来源
    const router = read('shell/palette/shortcut-router.ts');
    const helper = router.match(/function isPlainTextUndoTarget\(\) \{[\s\S]*?\n    \}/);
    assert.ok(helper, '应有 isPlainTextUndoTarget 判定（单一来源）');
    assert.match(helper[0], /isTypingTarget\(\)/);
    assert.match(helper[0], /closest\('\.ace_editor'\)/, 'Ace 仍走 doUndo/doRedo');
    assert.match(helper[0], /matches\('textarea\.jsoneditor-text'\)/, 'jsoneditor 仍走 doUndo/doRedo');
});

test('全局冒泡层与捕获层都要调用豁免判定', () => {
    const main = readImpls(['main', 'global-keydown']) + read('editor/undo-guard.ts');
    // 撤销 / 重做走快捷键风格查表（core/keymap.js），条件是「keymap.is(kb, 'edit.undo')」
    assert.match(main, /deps\.keymap\.is\(kb, 'edit\.undo'\)\)\s*return handleUndo\(e, true\)/);
    assert.match(main, /deps\.keymap\.is\(kb, 'edit\.redo'\)\)\s*return handleUndo\(e, false\)/);
    assert.match(main, /function handleUndo\(e: any, undo: boolean\)[\s\S]{0,200}?isPlainTextUndoTarget\(\)\) return 'consumed';/);
    // 捕获层：代码模式空撤销栈回退保存态的拦截器，同样不能在输入框里触发
    const capture = main.match(/window\.addEventListener\('keydown', \(e\) => \{\s*if \(!e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey\) return;[\s\S]*?\}, true\);/);
    assert.ok(capture, 'Ctrl+Z 捕获拦截器应存在');
    assert.match(capture[0], /isPlainTextUndoTarget\(\)/, '捕获层也要豁免输入控件，否则在 AI 输入框撤销会回退代码文件');
});

test('右键菜单不放撤销/重做（2026-11-29 定：菜单只留操作，撤销走 Ctrl+Z/Y）', () => {
    // 菜单结构在 shell/edit-menu.js（全局输入面兜底共用同一份），composer 经
    // openEditMenu 委托并覆盖粘贴（图片 / 折叠分支）。
    // 撤销/重做已移出右键菜单：输入控件原生 Ctrl+Z/Y 照常可用（冒泡拦截断言见上一条）。
    const src = read('core/ui/edit-menu.ts');
    assert.doesNotMatch(src, /label: '撤销'/, '右键菜单不应有撤销');
    assert.doesNotMatch(src, /label: '重做'/, '右键菜单不应有重做');
    const composer = read('ai/chat/ai-composer.ts');
    const menu = composer.slice(composer.indexOf('function showAIEditMenu('),composer.indexOf('return {\n        renderAttachments,'));
    assert.match(menu,/openEditMenu\(\(items,x,y,options\)=>\{/);
    assert.match(menu,/showContextMenu\(submenu\.length\?[\s\S]*引用已附图片/);
    assert.match(menu,/event, target, \{paste: \(\) => pasteIntoEditable\(target, isCurrent\)\}\)/);
    assert.doesNotMatch(menu,/label:\s*['"](?:撤销|重做)/);
});
