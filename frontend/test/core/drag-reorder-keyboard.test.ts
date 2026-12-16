// drag-reorder-keyboard.test.ts —— 拖拽排序内核键盘交互的纯逻辑与源码守卫。
// 纯函数覆盖方向键步进 / canDrop 跳过 / 边界；源码守卫钉住默认关闭、互斥与清理。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {keyboardCommandFor, nextKeyboardTarget} from '../../src/core/ui/drag-reorder-keyboard.ts';

const kbSrc = readFileSync(fileURLToPath(new URL('../../src/core/ui/drag-reorder-keyboard.ts', import.meta.url)), 'utf8');
const coreSrc = readFileSync(fileURLToPath(new URL('../../src/core/ui/drag-reorder.ts', import.meta.url)), 'utf8');

const row = (id: string, start: number, size = 10) => ({id, start, size});

test('键盘步进：未移动时按原槽位向前 / 向后一步', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    // b 原位 = rest [a, c, d] 的槽位 1（a 之后）
    assert.deepEqual(nextKeyboardTarget(rects, 'b', null, 'next'), {targetId: 'd', before: true});
    assert.deepEqual(nextKeyboardTarget(rects, 'b', null, 'prev'), {targetId: 'a', before: true});
    assert.deepEqual(nextKeyboardTarget(rects, 'b', null, 'first'), {targetId: 'a', before: true});
    assert.deepEqual(nextKeyboardTarget(rects, 'b', null, 'last'), {targetId: 'd', before: false});
});

test('键盘步进：从已记录的落点继续移动', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    // 当前落点 = c 之前（slot 1 = 原位），再 next → d 之前（slot 2）
    assert.deepEqual(nextKeyboardTarget(rects, 'b', {targetId: 'c', before: true}, 'next'), {targetId: 'd', before: true});
    // 当前落点 = c 之后（slot 2），prev → c 之前（slot 1）
    assert.deepEqual(nextKeyboardTarget(rects, 'b', {targetId: 'c', before: false}, 'prev'), {targetId: 'c', before: true});
});

test('键盘步进：边界不越界，端点无移动返回 null', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20)];
    assert.equal(nextKeyboardTarget(rects, 'a', null, 'prev'), null);
    assert.equal(nextKeyboardTarget(rects, 'a', null, 'first'), null);
    assert.equal(nextKeyboardTarget(rects, 'c', null, 'next'), null);
    assert.equal(nextKeyboardTarget(rects, 'c', null, 'last'), null);
    assert.equal(nextKeyboardTarget([row('a', 0)], 'a', null, 'next'), null);
    assert.equal(nextKeyboardTarget([], 'a', null, 'next'), null);
});

test('键盘步进：跳过被 canDrop 拒绝的落点', () => {
    const rects = [row('a', 0), row('b', 10), row('c', 20), row('d', 30)];
    // 拒绝「d 之前」（slot 2）→ next 落到「d 之后」（slot 3）
    const canDrop = (_dragged: string, targetId: string, before: boolean) => !(targetId === 'd' && before);
    assert.deepEqual(nextKeyboardTarget(rects, 'b', null, 'next', canDrop), {targetId: 'd', before: false});
    // 拒绝「a 之前」→ prev 落到「c 之前」（仍在 b 原位之前一格? b 原位 slot 1，prev 先试 slot 0 被拒 → 没有更前 → null）
    const rejectFirst = (_dragged: string, targetId: string, before: boolean) => !(targetId === 'a' && before);
    assert.equal(nextKeyboardTarget(rects, 'b', null, 'prev', rejectFirst), null);
    // 全部拒绝 → null
    assert.equal(nextKeyboardTarget(rects, 'b', null, 'next', () => false), null);
});

test('键盘步进：横向列表（标签条）语义与纵向一致', () => {
    const tabs = [row('t1', 0, 100), row('t2', 100, 60), row('t3', 160, 80)];
    assert.deepEqual(nextKeyboardTarget(tabs, 't1', null, 'next'), {targetId: 't3', before: true});
    assert.deepEqual(nextKeyboardTarget(tabs, 't3', null, 'prev'), {targetId: 't2', before: true});
});

test('键位命令：未拾起只认拾取键，拾起后按轴映射', () => {
    for (const axis of ['x', 'y'] as const) {
        assert.equal(keyboardCommandFor(' ', axis, false), 'pick');
        assert.equal(keyboardCommandFor('Enter', axis, false), 'pick');
        assert.equal(keyboardCommandFor('ArrowDown', axis, false), null);
        assert.equal(keyboardCommandFor('Tab', axis, false), null);
        assert.equal(keyboardCommandFor('Escape', axis, false), null);
    }
    assert.equal(keyboardCommandFor(' ', 'y', true), 'drop');
    assert.equal(keyboardCommandFor('Enter', 'y', true), 'drop');
    assert.equal(keyboardCommandFor('Escape', 'y', true), 'cancel');
    assert.equal(keyboardCommandFor('Tab', 'y', true), 'tab');
    assert.equal(keyboardCommandFor('Home', 'y', true), 'first');
    assert.equal(keyboardCommandFor('End', 'y', true), 'last');
    assert.equal(keyboardCommandFor('ArrowUp', 'y', true), 'prev');
    assert.equal(keyboardCommandFor('ArrowDown', 'y', true), 'next');
    assert.equal(keyboardCommandFor('ArrowUp', 'x', true), null);
    assert.equal(keyboardCommandFor('ArrowLeft', 'x', true), 'prev');
    assert.equal(keyboardCommandFor('ArrowRight', 'x', true), 'next');
    assert.equal(keyboardCommandFor('ArrowLeft', 'y', true), null);
});

test('内核：键盘选项默认关闭，未传时不创建键盘外壳', () => {
    assert.ok(coreSrc.includes('keyboard?: boolean | {'), '选项类型包含 keyboard');
    assert.ok(coreSrc.includes('const keyboardOption = options.keyboard;'), '按选项决定是否绑定键盘');
    assert.ok(coreSrc.includes('if (keyboardOption) {'), 'keyboard 缺省为 falsy，不注册键盘监听');
    assert.ok(coreSrc.includes('keyboard?.syncFocusTargets()'), 'sync 只在外壳存在时补焦点属性');
    assert.ok(coreSrc.includes('keyboard?.destroy()'), 'destroy 要销毁键盘外壳');
    const cleanup = coreSrc.slice(coreSrc.indexOf('function cleanup()'), coreSrc.indexOf('// ---- 键盘排序'));
    assert.ok(cleanup.includes('keyboardDragging = false'), 'cleanup 要清掉键盘拾起标志');
});

test('内核：键盘拾起与 HTML5 拖动互斥，共用状态机', () => {
    assert.ok(coreSrc.includes('isPointerDragging: () => !!draggingId && !keyboardDragging'),
        '键盘外壳要能区分指针拖动与键盘拾起');
    assert.ok(coreSrc.includes('onDragEnd?.(id, wasDropped)'), '键盘放下 / 取消仍走 onDragEnd');
    const drop = coreSrc.slice(coreSrc.indexOf('function handleKeyboardDrop'), coreSrc.indexOf('function handleKeyboardCancel'));
    assert.ok(drop.includes('onDrop(id, hit.targetId, hit.before)'), '键盘放下复用 onDrop 契约');
    assert.ok(drop.includes('cleanup()'), '放下后收尾');
    const cancel = coreSrc.slice(coreSrc.indexOf('function handleKeyboardCancel'), coreSrc.indexOf('// ---- Pointer Capture 排序'));
    assert.equal(cancel.includes('onDrop('), false, '取消不得触发 onDrop');
    assert.ok(cancel.includes('cleanup()'), '取消后收尾');
});

test('键盘外壳：焦点补齐只在 destroy 时还原自己加的属性', () => {
    assert.ok(kbSrc.includes("node.hasAttribute('tabindex')"), '业务已有 tabindex 的不覆盖');
    assert.ok(kbSrc.includes("node.setAttribute('tabindex', '0')"), '非原生可聚焦手柄补 tabindex');
    assert.ok(kbSrc.includes('aria-keyshortcuts'), '补快捷键提示');
    assert.ok(kbSrc.includes("node.removeAttribute('tabindex')"), 'destroy 还原 tabindex');
    assert.ok(kbSrc.includes('marked.clear()'), '恢复后清空记录');
    assert.ok(kbSrc.includes("live.setAttribute('role', 'status')"), 'live region 用 role=status');
    assert.ok(kbSrc.includes('live.remove()'), 'destroy 移除播报区');
});

test('键盘外壳：事件委托与 cancel 路径齐全', () => {
    assert.ok(kbSrc.includes("host.container.addEventListener('keydown', onKeyDown)"), 'keydown 委托在容器上');
    assert.ok(kbSrc.includes("host.container.addEventListener('focusout', onFocusOut)"), '失焦取消');
    assert.ok(kbSrc.includes("window.addEventListener('blur', cancelGrabbed)"), '窗口失焦取消');
    assert.ok(kbSrc.includes("document.addEventListener('visibilitychange', onVisibility)"), '页面隐藏取消');
    assert.ok(kbSrc.includes('event.stopPropagation()'), '处理过的按键不冒泡（嵌套内核不二次处理）');
    assert.ok(kbSrc.includes('if (!grabbed && host.isPointerDragging()) return;'), '指针拖动中忽略键盘');
    assert.ok(kbSrc.includes('if (event.isComposing) return;'), '输入法组字中忽略');
    assert.ok(kbSrc.includes('if (event.repeat) return;'), '长按重复不重复拾取 / 放下');
    const destroy = kbSrc.slice(kbSrc.indexOf('destroy(): void {'));
    assert.ok(destroy.includes("removeEventListener('keydown', onKeyDown)"), 'destroy 摘监听');
    assert.ok(destroy.includes("removeEventListener('blur', cancelGrabbed)"), 'destroy 摘 window blur');
});
