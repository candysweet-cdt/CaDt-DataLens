// ai-scroll-runtime：消息区滚动运行时缓存（S0-5 从 ai-panel 闭包迁出）。
// 两条边界要钉住：槽宽相同就不写（否则流式帧反复触发样式重算）；
// 平滑期「恰好到点」算解除（原实现是 now > until 才认为动画结束）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';

const {gutterIfChanged,noteSmoothScroll,smoothScrollActive,stickBottomOn,setStickBottom}=conversationScrollState({});
test('同屏视图各自持有滚动状态，释放后重新挂载不继承旧状态',()=>{
    const host={},a=conversationScrollState(host),b=conversationScrollState({});
    a.setScrollHeld(true);a.setStickBottom(false);a.noteSmoothScroll(500);
    assert.equal(conversationScrollState(host),a);
    assert.ok(!b.scrollHeld() && b.stickBottomOn() && !b.smoothScrollActive(1));
    a.lifetime.abort();
    assert.ok(conversationScrollState(host).stickBottomOn());
});

test('槽宽相同返回 false：值没变不写 CSS 变量', () => {
    assert.equal(gutterIfChanged(14), true, '首次写');
    assert.equal(gutterIfChanged(14), false, '同值必须短路，否则流式帧里每帧一次样式重算');
    assert.equal(gutterIfChanged(16), true, '变了才写');
    assert.equal(gutterIfChanged(16), false);
});

test('平滑期：截止前算在动画中，恰好到点即解除', () => {
    noteSmoothScroll(1000);
    assert.equal(smoothScrollActive(0), true);
    assert.equal(smoothScrollActive(999), true);
    assert.equal(smoothScrollActive(1000), false, '恰好到点就该允许补一次贴底（原实现是 > 才放行）');
    assert.equal(smoothScrollActive(1500), false);
});

test('瞬时贴底清零：noteSmoothScroll(0) 后不再处于平滑期', () => {
    noteSmoothScroll(5000);
    assert.equal(smoothScrollActive(100), true);
    noteSmoothScroll(0);
    assert.equal(smoothScrollActive(100), false);
});

// S4a：贴底意图随滚动运行时一起住这里（原为宿主闭包 let）。
test('贴底意图：默认开、可关、原样保存', () => {
    assert.equal(stickBottomOn(), true, '默认贴底');
    setStickBottom(false);
    assert.equal(stickBottomOn(), false, '用户上滑后停跟随');
    setStickBottom(true);
    assert.equal(stickBottomOn(), true, '回到底部后恢复');
});
