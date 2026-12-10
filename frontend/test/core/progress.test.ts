// test/core/progress.test.ts：core/ui/progress.ts 的百分比钳制与同值跳过语义。
// 组件是「流式回调里反复写 width」的热点，同值不重排与越界钳制是它唯一的两条行为契约。
import test from 'node:test';
import assert from 'node:assert/strict';

// 最小 DOM 桩：只用 createElement / setAttribute / appendChild / style（不引 jsdom，体积预算 0）
function fakeNode(tag: string): any {
    return {
        tagName: tag,
        className: '',
        style: {} as any,
        attrs: {} as Record<string, string>,
        children: [] as any[],
        setAttribute(k: string, v: any) { this.attrs[k] = String(v); },
        appendChild(child: any) { this.children.push(child); return child; },
    };
}
globalThis.document = {createElement: (tag: string) => fakeNode(tag)} as any;

// 桩节点带自定义字段（attrs / style 计数），按 any 取用；组件本体的真实契约由 src 侧类型把关。
const createProgressBar: (o?: any) => any = (await import('../../src/core/ui/progress.ts')).createProgressBar;

test('建出来的结构是「轨道含填充」，类名走 app-progress', () => {
    const bar = createProgressBar();
    assert.equal(bar.element.className, 'app-progress');
    assert.equal(bar.fill.className, 'app-progress-fill');
    assert.deepEqual(bar.element.children, [bar.fill]);
});

test('初始 0%，并把 aria 三件套配齐', () => {
    const bar = createProgressBar();
    assert.equal(bar.fill.style.width, '0%');
    assert.equal(bar.element.attrs.role, 'progressbar');
    assert.equal(bar.element.attrs['aria-valuemin'], '0');
    assert.equal(bar.element.attrs['aria-valuemax'], '100');
    assert.equal(bar.element.attrs['aria-valuenow'], '0');
});

test('setPercent：写填充宽度并同步 aria-valuenow（四舍五入）', () => {
    const bar = createProgressBar();
    bar.setPercent(33.6);
    assert.equal(bar.fill.style.width, '33.6%');
    assert.equal(bar.element.attrs['aria-valuenow'], '34');
});

test('setPercent：越界钳到 0–100，不把负数或超量直接写进 width', () => {
    const bar = createProgressBar();
    bar.setPercent(-20);
    assert.equal(bar.fill.style.width, '0%');
    bar.setPercent(140);
    assert.equal(bar.fill.style.width, '100%');
});

test('setPercent：同值重复写入跳过（流式进度每帧回调不该反复改 style）', () => {
    const bar = createProgressBar();
    bar.setPercent(50);
    let writes = 0;
    bar.fill.style = new Proxy({}, {
        set(target, prop, value) { writes += 1; target[prop] = value; return true; },
    });
    bar.setPercent(50);
    assert.equal(writes, 0);
    bar.setPercent(60);
    assert.equal(writes, 1);
});

test('setPercent：Infinity 钉在满格，NaN / undefined / null / 空串这类「没有数」归 0', () => {
    const bar = createProgressBar();
    bar.setPercent(60);
    // 分母为 0 算出的 x/0 = Infinity 表示超额完成，不该让条从 60% 掉回 0%
    bar.setPercent(Number.POSITIVE_INFINITY);
    assert.equal(bar.fill.style.width, '100%');
    bar.setPercent(40);
    bar.setPercent(Number.NaN);
    assert.equal(bar.fill.style.width, '0%');
    bar.setPercent(undefined);
    assert.equal(bar.fill.style.width, '0%');
    bar.setPercent(null);
    assert.equal(bar.fill.style.width, '0%');
    bar.setPercent('');
    assert.equal(bar.fill.style.width, '0%');
    bar.setPercent('75');
    assert.equal(bar.fill.style.width, '75%');
    bar.setPercent(Number.NEGATIVE_INFINITY);
    assert.equal(bar.fill.style.width, '0%');
});

test('setPercent：钳制后 aria-valuenow 与 width 同源（不是只断言 width）', () => {
    const bar = createProgressBar();
    bar.setPercent(140);
    assert.equal(bar.fill.style.width, '100%');
    assert.equal(bar.element.attrs['aria-valuenow'], '100');
    bar.setPercent(-20);
    assert.equal(bar.element.attrs['aria-valuenow'], '0');
});

test('构造期就钳制：createProgressBar 的 percent 越界 / NaN 不会写进 DOM', () => {
    assert.equal(createProgressBar({percent: 140}).fill.style.width, '100%');
    assert.equal(createProgressBar({percent: Number.NaN}).fill.style.width, '0%');
    assert.equal(createProgressBar({percent: -5}).element.attrs['aria-valuenow'], '0');
});

test('className 为空串时不产生尾随空格（尾随空格会污染 classList 断言）', () => {
    assert.equal(createProgressBar({className: ''}).element.className, 'app-progress');
    assert.equal(createProgressBar({}).element.className, 'app-progress');
});

test('同值跳过同时省掉 setAttribute（不只省 style.width）', () => {
    const bar = createProgressBar();
    bar.setPercent(70);
    let calls = 0;
    const original = bar.element.setAttribute;
    bar.element.setAttribute = function (k: string, v: any) { calls += 1; return original.call(this, k, v); };
    bar.setPercent(70);
    bar.setPercent(70);
    assert.equal(calls, 0);
    bar.setPercent(80);
    assert.equal(calls, 1);
});

test('入参 percent 与 className 生效（调用方挂自己的尺寸覆盖类）', () => {
    const bar = createProgressBar({percent: 40, className: 'extcap-progress'});
    assert.equal(bar.element.className, 'app-progress extcap-progress');
    assert.equal(bar.fill.style.width, '40%');
});
