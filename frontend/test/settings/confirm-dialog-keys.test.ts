// 通用确认框的可选触发键（options.keys）护栏。
// 场景：AI 消息原地编辑点「重新发送」时弹出的二次确认框，焦点仍在编辑区 textarea 上，
// 用户按 Enter 期望等同点「重新发送」。为此给 openConfirmDialog 加第 6 参 options.keys，
// 在 window 捕获阶段绑定触发键。Esc 仍归 overlay-stack，不在此列。
// 依赖真实 DOM 与 Wails 后端，按项目惯例用源码断言钉住接线点。
import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {0,2}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

const writing = read('editor/writing/writing-mode.ts');

test('openConfirmDialog 接受第 6 参 options，解析 keys 为数组', () => {
    const open = sliceFunction(writing, 'const openConfirmDialog: ConfirmDialogFn = (');
    // 6 个位置参数 + 整体标注跨域契约类型（types/dialogs.d.ts 的 ConfirmDialogFn）：
    // 标注而不是写 `message: any`，改实现忘了改契约时这里/各域 deps 会直接报红。
    assert.match(open, /const openConfirmDialog: ConfirmDialogFn = \(message, action, okLabel, title, variant, options\) =>/);
    assert.match(open, /const rawKeys = options && options\.keys;/);
    assert.match(open, /Array\.isArray\(rawKeys\) \? rawKeys\.slice\(\) : \[rawKeys\]/,
        '字符串和数组都支持，且对数组做拷贝避免外部改动影响');
    assert.match(open, /confirmKeys = rawKeys \?/);
});

test('触发键监听在 window 捕获阶段，守卫齐全', () => {
    // 必须 window + capture：弹框时焦点仍在触发它的输入框，冒泡会被它自己的 handler 截断
    assert.match(writing, /window\.addEventListener\('keydown', \(e: any\) => \{[\s\S]*?\}, \{capture: true\}\);/);
    const listener = sliceFunction(writing, "window.addEventListener('keydown', (e: any) => {");
    assert.match(listener, /confirmKeys\.length/);
    assert.match(listener, /e\.defaultPrevented \|\| e\.isComposing \|\| e\.keyCode === 229/, '输入法组词态放行');
    assert.match(listener, /e\.shiftKey \|\| e\.altKey \|\| e\.ctrlKey \|\| e\.metaKey/, '带修饰键不触发');
    assert.match(listener, /elsDialogs\.confirm\.classList\.contains\('hidden'\)/, '框不可见时不触发');
    assert.match(listener, /confirmKeys\.includes\(e\.key\)/);
    assert.match(listener, /e\.stopImmediatePropagation\(\)/);
    assert.match(listener, /submitConfirm\(\)/);
});

test('确认提交后清空本次绑定键，避免残留', () => {
    const submit = sliceFunction(writing, 'function submitConfirm() {');
    assert.match(submit, /confirmKeys = \[\];/);
});

test('重新发送确认框显式绑定 Enter', () => {
    // 提交 5：保存流程搬进 chat/ai-inline-edit-controller.ts
    const controller = read('ai/chat/ai-inline-edit-controller.ts');
    const save = sliceFunction(controller, 'function saveInlineEdit(skipConfirm?: boolean) {');
    assert.match(save, /deps\.askConfirm\('重新发送这条消息？将丢弃它之后的 ' \+ tail \+ ' 条对话。',[\s\S]*?'重新发送', undefined, undefined, \{keys: \['Enter'\]\}\)/);
});

test('透传链完整：包装转发的都带第 6 参，直接引用不截断参数', () => {
    // 群聊装配自 起在 ai/group/ai-group-wiring.ts，第 6 参透传点跟着搬；
    // 2026-12 窗口装配瘦身后多处改为直接传 openConfirmDialog / deps.openConfirmDialog
    // （直接引用天然保留 6 参），守卫改为：箭头包装不得吞掉 options，且接线点数量不缩水。
    const main = readImpls(['main', 'ai-group-wiring']);
    const forwards = [...main.matchAll(/(?:confirm|openConfirmDialog|confirmAction)\s*:\s*(?:\(([^)]*)\)\s*=>\s*openConfirmDialog\(([^)]*)\)|(deps\.openConfirmDialog|openConfirmDialog)\b)/g)];
    const dropping = forwards
        .filter((m) => m[1] !== undefined)
        .filter((m) => !/\boptions\b/.test(m[1]) || !/\boptions\b/.test(m[2]))
        .map((m) => m[0].replace(/\s+/g, ' '));
    assert.deepEqual(dropping, [], '这些包装没有转发第 6 参 options，会吞掉触发键');
    assert.ok(forwards.length >= 4, `main.js 的确认框接线应全部保留第 6 参通道（实际 ${forwards.length} 处）`);
    const groups = read('editor/editor-groups.ts');
    assert.match(groups, /openConfirmDialog: \(message: any, action: any, okLabel: any, title: any, variant: any, options: any\) => deps\.openConfirmDialog\(message, action, okLabel, title, variant, options\)/);
});
