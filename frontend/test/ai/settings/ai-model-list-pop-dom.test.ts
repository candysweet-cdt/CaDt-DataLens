// ai-model-list-pop-dom.test.ts —— 模型列表多选弹层的「真 DOM」回归守卫。
//
// 为什么另起一条（而不是并进 ai-settings-menus.test.ts）：那份测试用手写 fakeEl 桩，
// 而 fakeEl 的 `children` 是**普通数组**——可写、可 push、可 `length = 0`。真实浏览器里
// `children` 是只读的 HTMLCollection，于是 2026-12-09（9cbab37f，模型列表过滤改渲染匹配项）
// 混进来的 `listBox.children.length = 0` 在桩里静默通过、在 WebView2 里抛
// `Cannot set property length of #<HTMLCollection> which has only a getter`，
// 被设置页的 catch 显示成「拉取模型列表失败」——列表其实已经拉到了，只是渲染炸了。
// 桩测不出「桩比真 DOM 宽松」这类错，所以这里用真 Chromium（_helpers/ui-browser.ts）跑。
//
// 注意 inBrowser 的 `{strict: true}`：esbuild 的 IIFE 默认非严格，而「给只读 getter 赋值」
// 在非严格模式下静默失败——不开严格模式，这条守卫对原 bug 是**无效**的（实测加回那行仍全绿）。
//
// 覆盖面：搜索过滤（>20 条才出搜索框）、过滤切换不丢勾选、勾选新增落盘 + 三处刷新 + 回调、
// 已添加项回显与「新增 N 个」计数、分组落点写分组清单、Esc 走弹层栈关闭并收口句柄。
//
// 桩与断言都在 _helpers/ai-model-list-fixture.ts：inBrowser 只把回调函数体序列化进页面，
// 回调里引用的外部 helper 在页面里是 undefined，所以必须随 bundle 一起带进去。
import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const MODULES = ['./test/_helpers/ai-model-list-fixture.ts'];
const STRICT = {strict: true};

test('模型列表多选（真 DOM）：长列表搜索过滤不抛错，只渲染匹配项', t => {
    inBrowser(t, MODULES, async ({verifyFilterRendering}, check) => {
        await verifyFilterRendering(check);
    }, '', '', STRICT);
});

test('模型列表多选（真 DOM）：过滤切换不丢勾选，添加取到被过滤掉的项', t => {
    inBrowser(t, MODULES, async ({verifyCheckSurvivesFilter}, check) => {
        await verifyCheckSurvivesFilter(check);
    }, '', '', STRICT);
});

test('模型列表多选（真 DOM）：已添加项回显为勾选但不计入新增', t => {
    inBrowser(t, MODULES, async ({verifyExistingEcho}, check) => {
        await verifyExistingEcho(check);
    }, '', '', STRICT);
});

test('模型列表多选（真 DOM）：分组落点写分组清单，回调收到新增数', t => {
    inBrowser(t, MODULES, async ({verifyGroupTarget}, check) => {
        await verifyGroupTarget(check);
    }, '', '', STRICT);
});

test('模型列表多选（真 DOM）：Esc 走弹层栈关闭并收口句柄', t => {
    inBrowser(t, MODULES, async ({verifyEscapeClose}, check) => {
        await verifyEscapeClose(check);
    }, '', '', STRICT);
});
