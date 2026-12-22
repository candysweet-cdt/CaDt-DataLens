// memo-jump 接线守卫：面板 footer 搜索框替换旧跳转菜单、结果浮层进 overlay-stack、
// 点击统一走 jumpToLocator；协议与 CLI / AI 入口（cadt-memo://）保持不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.ts';
import {createMemoExportCoordinator} from '../../src/state/memo/export-coordinator.ts';

const view = readFileSync(new URL('../../src/bridge/memo/bridge-memo-view.ts', import.meta.url), 'utf8');

test('bridge-memo-view：footer 搜索框替换旧跳转平铺菜单', () => {
    assert.ok(!/\bopenJumpMenu\s*\(/.test(view), '不应再有 openJumpMenu 调用/定义');
    assert.ok(!/jumpBtn/.test(view), '旧 jumpBtn 应删除');
    assert.ok(/filterMemoForJump/.test(view), '搜索应调 filterMemoForJump 纯函数');
    assert.ok(/createInput\(/.test(view) && /memo-jump-input/.test(view), '搜索框应走 createInput（禁裸 input）');
    // Esc 归 overlay-stack 的 window 捕获层：不自挂 data-esc-local / Esc handler，
    // 由 onClose → closeJumpPanel 统一清词（捕获层会 stopImmediatePropagation，输入框收不到 Esc）。
    assert.ok(!/setAttribute\(\s*['"]data-esc-local/.test(view), '不应打 data-esc-local（输入框不在浮层子树内，机制无效）');
    // 只看 bindJumpSearch 函数块内（别处有既有的行内编辑 Esc handler）
    const bindBlock = view.match(/function bindJumpSearch\([\s\S]*?\n\}/);
    assert.ok(bindBlock && !/e\.key === 'Escape'/.test(bindBlock[0]), '跳转搜索不应自挂 Esc handler');
    assert.ok(/jumpInputEl\.value = ''/.test(view), '关浮层时统一清空输入');
});

test('bridge-memo-view：结果浮层进 overlay-stack，点击走 jumpToLocator', () => {
    assert.ok(/overlayStack\.open\(/.test(view), '结果浮层应注册进 overlay-stack');
    assert.ok(/id:\s*'memo-jump'/.test(view), '浮层 id 应为 memo-jump');
    assert.ok(/closeOnOutsideClick:\s*true/.test(view), '外点关闭走同一栈');
    assert.ok(/placePopover\(/.test(view), '锚点定位走 placePopover');
    assert.ok(/handle\.dispose|jumpHandle\.dispose/.test(view), '关闭路径收口 dispose');
    assert.ok(/closeJumpPanel\(\); \/\/ 浮层挂 body，关标签时程序化收口/.test(view), 'tabUnmount 收口浮层');
    assert.ok(/if \(view\.disposed\) return; \/\/ 关标签后防抖回调不再建浮层/.test(view), '防抖有 disposed 守卫');
    assert.ok(/jumpToLocator\(memoLocator\(view\.scope,\s*row\.kind,\s*row\.id\)\)/.test(view),
        '结果点击统一走 jumpToLocator');
    // 不自挂 document/window 的 Esc / 外点监听（护栏会卡裸监听）
    assert.ok(!/document\.addEventListener\(\s*['"]keydown/.test(view));
    assert.ok(!/document\.addEventListener\(\s*['"]pointerdown/.test(view));
});

test('bridge-memo-view：cadt-memo:// 协议与 jumpToLocator 内核保留', () => {
    assert.ok(/function memoLocator\(/.test(view), 'memoLocator 应保留');
    assert.ok(/cadt-memo:\/\//.test(view), '定位点协议格式应保留');
    assert.ok(/async function jumpToLocator\(/.test(view), 'jumpToLocator 内核应保留');
    assert.ok(/jumpToLocator,/.test(view), 'memoApi 应继续导出 jumpToLocator');
});

test('style.css：搜索框与结果浮层样式存在，不手写 z-index', () => {
    const css = readAllStyles();
    assert.ok(/\.memo-jump-input\s*\{/.test(css));
    assert.ok(/\.memo-jump-panel\s*\{/.test(css));
    assert.ok(/\.memo-jump-row\s*\{/.test(css));
    const panelBlock = css.match(/\.memo-jump-panel\s*\{[^}]*\}/);
    assert.ok(panelBlock && !/z-index/.test(panelBlock[0]), '浮层 z-index 由 overlay-stack 分配，不手写');
});

test('memo export navigation gates each direction and releases it after failure', async () => {
    const firstWindow = createMemoExportCoordinator();
    const secondWindow = createMemoExportCoordinator();
    let end!: () => void;
    const gate = new Promise<void>(resolve => { end = resolve; });
    let deliveries = 0;
    const first = firstWindow.run('request', async () => { deliveries++; await gate; return true; });
    assert.equal(await firstWindow.run('request', async () => { deliveries++; }), undefined);
    assert.equal(await secondWindow.run('request', async () => 'other window'), 'other window');
    assert.equal(await firstWindow.run('show', async () => 'local show'), 'local show');
    end();
    assert.equal(await first, true);
    assert.equal(deliveries, 1);
    await assert.rejects(firstWindow.run('show', async () => { throw new Error('synthetic'); }), /synthetic/);
    assert.equal(await firstWindow.run('show', async () => 'recovered'), 'recovered');
});
