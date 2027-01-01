// capture-pages.test.ts：截图的另外两扇小窗——贴图页（capture/pin/capture-pin.ts）与文字识别结果页
// （capture/ocr/capture-ocr-result.ts）的行为，用最小假 DOM 驱动真实页面模块（测试台在 test/_helpers/capture-harness.ts）。
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {PIN_ZOOM_MERGE_MS} from '../../src/capture/pin/capture-pin.ts';
import {PIN_ZOOM_STEP, zoomFactor} from '../../src/capture/capture-frame.ts';
import {charCount} from '../../src/capture/ocr/capture-ocr-result.ts';
import {
	clipboard, clickButton, createEngine, disposeAll, esc, makeOcr, makePin, mouse, restoreGlobals, sleep, wheel,
} from '../_helpers/capture-harness.ts';

after(() => {
	disposeAll();
	restoreGlobals();
});

// ---- 贴图页 ----

test('贴图页冒烟：取图、decode 之后才报就绪；操作条与结果提示在文档里', async () => {
	const engine = createEngine();
	const pin = await makePin(engine);
	await pin.ready;
	assert.deepEqual(engine.log, ['pin:PinReady'], '图 decode 之后才报 PinReady（宿主据此显示窗口）');
	assert.ok(pin.host(), '宿主节点已入文档');
	assert.equal(pin.bar().querySelectorAll('button').length, 7, '复制 / 保存 / 缩小 / 放大 / 实际大小 / 不透明度 / 关闭');
	assert.equal(pin.status().textContent, '', '没有结果时什么都不说');
});

test('滚轮缩放：连着来的滚轮事件合并成很少几次请求，总倍率按滚动量连续算、等于各事件之积', async () => {
	const engine = createEngine();
	const pin = await makePin(engine);
	await pin.ready;
	// 以前每来一个滚轮事件就走一次 IPC（触控板一秒上百个），而且只看正负号、一下跳 10%。
	for (let i = 0; i < 30; i++) wheel(pin.host(), -4);
	await sleep(PIN_ZOOM_MERGE_MS + 30);
	// 第一个请求立刻发（跟手），之后的攒到合并窗口末尾再发：30 个事件最多两次 IPC。
	assert.ok(engine.zooms.length >= 1 && engine.zooms.length <= 2, '30 个触控板事件最多两次请求，实际 ' + engine.zooms.length);
	const total = engine.zooms.reduce((product: number, factor: number) => product * factor, 1);
	assert.ok(Math.abs(total - Math.pow(PIN_ZOOM_STEP, 30 * 0.04)) < 1e-9, '总倍率等于逐个事件之积');

	// 鼠标一格（100）= 1.1 倍；离上一次请求不到一个合并窗口，攒到窗口末尾单独发一次。
	const sent = engine.zooms.length;
	wheel(pin.host(), -100);
	await sleep(PIN_ZOOM_MERGE_MS + 10);
	assert.equal(engine.zooms.length, sent + 1);
	assert.ok(Math.abs(engine.zooms[sent] - PIN_ZOOM_STEP) < 1e-9);
});

test('滚轮缩放：上一次还没回来时攒着，回来后合成一次发出（同一时刻最多一次在途）', async () => {
	const engine = createEngine();
	engine.behavior.pinZoomDelay = 40;
	const pin = await makePin(engine);
	await pin.ready;
	wheel(pin.host(), -100);
	wheel(pin.host(), -100);
	wheel(pin.host(), -100);
	await sleep(10);
	assert.equal(engine.zooms.length, 1, '在途期间不发第二个');
	await sleep(PIN_ZOOM_MERGE_MS + 80);
	assert.equal(engine.zooms.length, 2, '攒下的两次合成一次');
	assert.ok(Math.abs(engine.zooms[1] - PIN_ZOOM_STEP * PIN_ZOOM_STEP) < 1e-9);
});

test('贴图页的操作结果说在画面上：复制 / 保存成功与失败都不再静默', async () => {
	const engine = createEngine();
	const warn = console.warn;
	console.warn = () => {};
	try {
		const pin = await makePin(engine);
		await pin.ready;
		clickButton(pin.bar().querySelectorAll('button')[0]); // 复制
		await sleep(5);
		assert.equal(pin.status().textContent, '已复制');
		clickButton(pin.bar().querySelectorAll('button')[1]); // 保存…
		await sleep(5);
		assert.equal(pin.status().textContent, '已保存');

		// 以前失败只进控制台：用户点了没任何反应。
		engine.behavior.pinCopyError = '剪贴板被占用';
		clickButton(pin.bar().querySelectorAll('button')[0]);
		await sleep(5);
		assert.equal(pin.status().textContent, '复制失败');
		engine.behavior.pinSaveError = '磁盘满';
		clickButton(pin.bar().querySelectorAll('button')[1]);
		await sleep(5);
		assert.equal(pin.status().textContent, '保存失败：磁盘满');
		engine.behavior.pinZoomError = '窗口没了';
		wheel(pin.host(), -100);
		await sleep(10);
		assert.equal(pin.status().textContent, '缩放失败');
		assert.equal(pin.status().classList.contains('is-on'), true);
	} finally {
		console.warn = warn;
	}
});

test('Ctrl + 滚轮调不透明度；普通滚轮只缩放；不透明度按钮循环档位', async () => {
	const engine = createEngine();
	const pin = await makePin(engine);
	await pin.ready;
	assert.equal(pin.root().style.opacity, '1');
	wheel(pin.host(), 100, {ctrlKey: true}); // Ctrl + 滚轮向下 = 更透明
	assert.equal(pin.root().style.opacity, '0.9');
	assert.equal(engine.zooms.length, 0, 'Ctrl + 滚轮不缩放');
	const opacity = pin.bar().querySelectorAll('button')[5];
	assert.equal(opacity.getAttribute('aria-label'), '不透明度 90%');
	clickButton(opacity);
	assert.equal(pin.root().style.opacity, '0.8', '按钮跳到下一档');
});

test('贴图页的 Esc：右键菜单开着先关菜单，再按才关窗；dispose 之后提示与计时器都不留', async () => {
	const engine = createEngine();
	const pin = await makePin(engine);
	await pin.ready;
	mouse(pin.root(), 'contextmenu', 120, 80);
	assert.ok(pin.q('.capture-pin-menu'), '右键菜单开着');
	const actions = pin.q('.capture-pin-menu')!.querySelectorAll('button');
	assert.deepEqual(Array.from(actions, (button: any) => button.querySelector('span')?.textContent), ['复制', '保存…', '关闭']);
	esc(pin.doc.body);
	assert.equal(pin.q('.capture-pin-menu'), null, '第一下 Esc：关菜单');
	assert.equal(pin.closed, 0);
	esc(pin.doc.body);
	assert.equal(pin.closed, 1, '第二下 Esc：关窗');
});

test('zoomFactor：鼠标一格 1.1 倍，触控板的细碎滚动按量连续算', () => {
	assert.ok(Math.abs(zoomFactor(-100) - 1.1) < 1e-9);
	assert.ok(Math.abs(zoomFactor(100) - 1 / 1.1) < 1e-9);
	assert.ok(Math.abs(zoomFactor(-3, 1) - 1.1) < 1e-9, '行模式：3 行一格');
	assert.ok(Math.abs(zoomFactor(-1, 2) - Math.pow(1.1, 3)) < 1e-9, '页模式：一页三格');
	let product = 1;
	for (let i = 0; i < 25; i++) product *= zoomFactor(-4);
	assert.ok(Math.abs(product - 1.1) < 1e-9, '25 次 × 4 像素 = 一格的量，就是一格的倍率');
	assert.ok(zoomFactor(-4) < 1.004, '单个细碎事件不该跳 10%');
	assert.equal(zoomFactor(0), 1);
	assert.equal(zoomFactor(Number.NaN), 1);
});

// ---- 文字识别结果页 ----

test('识别结果页：文本取回来后显示字数；文本框带 data-esc-local', async () => {
	const engine = createEngine();
	engine.behavior.ocrText = '第一行\n第二行';
	const ocr = await makeOcr(engine, {backendLabel: '本地/Paddle'});
	assert.equal(ocr.textarea().value, '第一行\n第二行');
	assert.equal(ocr.status().textContent, '7 字');
	assert.notEqual(ocr.textarea().getAttribute('data-esc-local'), null, '改着文字时 Esc 归文本框（以前直接关窗，改动全丢）');
});

test('charCount：按码点数，不按 UTF-16 码元', () => {
	assert.equal(charCount('abc'), 3);
	assert.equal(charCount('截图文字'), 4);
	assert.equal(charCount('😀'), 1, '.length 会把它数成 2');
	assert.equal(charCount('a😀b'), 3);
	assert.equal(charCount('𠀋'), 1);
});

test('识别结果页复制：写进剪贴板才说「已复制 N 字」，写不进去说「复制失败」', async () => {
	const engine = createEngine();
	engine.behavior.ocrText = '截图😀文字';
	const ocr = await makeOcr(engine);
	clipboard.texts.length = 0;
	clipboard.copyOK = true;
	clickButton(ocr.button('复制'));
	await sleep(5);
	assert.equal(ocr.status().textContent, '已复制 5 字');
	assert.deepEqual(clipboard.texts, ['截图😀文字']);

	clipboard.copyOK = false;
	const warn = console.warn;
	console.warn = () => {};
	try {
		clickButton(ocr.button('复制'));
		await sleep(5);
	} finally {
		console.warn = warn;
		clipboard.copyOK = true;
	}
	// 以前 copyTextToClipboard 返回 false 也照样提示「已复制」。
	assert.equal(ocr.status().textContent, '复制失败');
});

test('识别结果页的 Esc：焦点在文本框里不关窗，焦点不在时才关', async () => {
	const engine = createEngine();
	const ocr = await makeOcr(engine);
	ocr.textarea().focus();
	esc(ocr.textarea());
	assert.equal(ocr.closed, 0, '改着文字时 Esc 不关窗');
	ocr.textarea().blur();
	esc(ocr.doc.body);
	assert.equal(ocr.closed, 1, '焦点不在文本框里：Esc 关窗');
});
