// capture-overlay.test.ts：截图遮罩页（capture-overlay.ts）的行为——用最小假 DOM 驱动**真实页面模块**，钉住
// 「事件 → 状态机 → 绑定调用」这一层接得对不对。纯逻辑（状态机 / 手势 / 几何）各有各的测试；接线对账在
// capture-wiring.test.ts；这里补的是它们都盖不到的那块：页面到底起不起得来、按下去会发生什么。
// 测试台在 test/_helpers/capture-harness.ts（真实模块 + 假 DOM + 照引擎语义写的假后端）。
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {FakeEvent} from '../_helpers/capture-fakedom.ts';
import {
	clipboard, clickButton, createEngine, disposeAll, down, engineLog, esc, framePayload, key, makeOverlay, move, overlayStack, pointer,
	readyOverlay, restoreGlobals, select, sleep, up, type PageApi,
} from '../_helpers/capture-harness.ts';

after(() => {
	disposeAll();
	restoreGlobals();
});

/** 等一拍：让在途的绑定调用（认领 / 识别 / 完成）都回来。 */
const settle = () => sleep(30);

/** 一页上好帧的遮罩页，拖出一个选区并等到认领落定。默认 (100,100) 起 500×300。 */
async function selectedPage(engine: any, box = [100, 100, 600, 400]): Promise<PageApi> {
	const page = await readyOverlay(engine);
	select(page, box[0], box[1], box[2], box[3]);
	await settle();
	return page;
}

/** 用形状工具画一个矩形标注（画完自动选中）。 */
function drawRect(page: PageApi, x1: number, y1: number, x2: number, y2: number): void {
	down(page.surface(), x1, y1);
	move(page.surface(), x2, y2);
	up(page.surface(), x2, y2);
}

/** 屏幕上另一块屏的遮罩页起手拖一个选区。 */
function otherScreenSelects(engine: any, page: PageApi): void {
	down(page.surface(), 50, 50);
	move(page.surface(), 300, 200);
	up(page.surface(), 300, 200);
}

test('冒烟：遮罩页起得来——booted 换回窗口名、上帧后报 painted、拖选后认领、Enter 复制并收起', async () => {
	// createCaptureToolbar 里曾经有一个暂时性死区：整页构造即抛，而当时 146 条截图测试与门禁全是绿的。
	const engine = createEngine();
	const page = await makeOverlay(engine, 'cap-A');
	await page.started;
	assert.ok(page.q('.capture-root'), 'booted 之后根节点已在文档里');
	engine.emitFrame(framePayload('cap-A'));
	await settle();
	assert.deepEqual(engineLog(engine, /Progress/), ['cap-A:Progress:booted', 'cap-A:Progress:painted:S1']);

	select(page, 100, 100, 600, 400);
	await settle();
	assert.equal(page.hasSelection(), true, '拖出了选区');
	assert.equal(page.size().textContent, '500 × 300');
	assert.deepEqual(engineLog(engine, /Claim|Release/), ['cap-A:Claim'], '从无选区起手 = 向引擎认领一次');
	assert.equal(page.toolbar().hidden, false, '工具条出来了');
	assert.ok(page.toolbar().querySelectorAll('button').length >= 17, '工具与动作按钮都在');

	key(page.doc.body, {key: 'Enter'});
	await settle();
	assert.deepEqual(engineLog(engine, /Remember|Finish|Dismiss/), ['cap-A:Remember:100,100,500,300', 'cap-A:Finish:copy', 'cap-A:Dismiss'],
		'Enter = 复制：记下选区、完成、收起');
	assert.equal(page.hasSelection(), false, '收起后选区隐藏');
});

test('拖框和画普通标注时不复印整块底图，最后一次松手也更新草稿，色块和方向键作用于选中的标注', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	const sel = page.selBox();
	const canvas = page.q('.capture-shapes');
	const ink = page.q('.capture-ink');
	const ctx = canvas.getContext('2d');
	assert.equal(canvas.hidden, true);
	assert.ok(page.tool('复制'));
	key(page.doc.body, {key: 's'});
	down(page.surface(), 140, 150);
	move(page.surface(), 150, 160);
	assert.equal(ink.hidden, false);
	assert.equal(canvas.hidden, true);
	up(page.surface(), 340, 200, {shiftKey: true});
	assert.equal(ink.hidden, true);
	assert.equal(canvas.hidden, false);
	const box = page.q('.capture-shape-box');
	assert.equal(box.hidden, false);
	assert.equal(box.style.width, box.style.height);
	assert.ok(parseFloat(box.style.width) >= 200, '使用松手位置和 Shift 画正方形');
	const colors = page.doc.body.querySelectorAll('.capture-quick-color');
	assert.equal(colors.length, 8);
	const swatch = colors.find((b: any) => b.getAttribute('aria-pressed') === 'false');
	clickButton(swatch);
	assert.equal(swatch.getAttribute('aria-pressed'), 'true');
	assert.equal(ctx.strokeStyle, swatch.style.background);
	const before = box.style.transform;
	key(page.doc.body, {key: 'ArrowRight'});
	assert.notEqual(box.style.transform, before);
	assert.deepEqual(page.selBox(), sel);
	assert.equal(ctx.calls.some(([action]: string[]) => action === 'drawImage'), false);
});

test('隐藏的多屏遮罩在结束时都清空图片，上一轮迟到的结束事件不影响新一轮', async () => {
	const engine = createEngine();
	const a = await selectedPage(engine);
	const b = await readyOverlay(engine, 'cap-B');
	key(a.doc.body, {key: 's'});
	down(a.surface(), 200, 200);
	up(a.surface(), 300, 240);
	assert.equal(a.q('.capture-shapes').width, 500, '按下后没有收到移动事件也能成形');
	engine.emitOwner({sessionId: 'S1', owner: '', ended: true});
	for (const page of [a, b]) {
		assert.equal(page.q('.capture-frame').getAttribute('src'), null);
		assert.equal(page.q('.capture-root').style.visibility, 'hidden');
		assert.equal(page.q('.capture-shapes').width, 0);
		assert.equal(page.q('.capture-ink').width, 0);
	}
	engine.setSession({id: 'S2', owner: ''});
	engine.emitFrame(framePayload(b.name, {sessionId: 'S2'}));
	engine.emitOwner({sessionId: 'S1', owner: '', ended: true});
	await settle();
	assert.equal(b.q('.capture-root').style.visibility, 'visible');
	assert.ok(b.q('.capture-frame').getAttribute('src'));
	assert.equal(b.hasSelection(), false);
});

test('多屏单选区：恢复选区的页先认领；另一屏加载完就是被动态，起手时拿回持有者、不替持有者释放', async () => {
	const engine = createEngine();
	const a = await makeOverlay(engine, 'cap-A');
	await a.started;
	engine.emitFrame(framePayload('cap-A', {restore: {x: 40, y: 30, width: 500, height: 320}}));
	await settle();
	assert.equal(engine.session().owner, 'cap-A', '带 restore 的帧加载完即认领');
	assert.equal(a.size().textContent, '500 × 320');

	const b = await readyOverlay(engine, 'cap-B');
	assert.equal(b.q('.capture-magnifier').hidden, true, '别的屏持有：本屏是被动态，放大镜不出现');
	otherScreenSelects(engine, b);
	await settle();
	assert.equal(engine.session().owner, 'cap-A', '先起手的屏一直持有');
	assert.equal(b.hasSelection(), false, '没抢到的屏丢弃本地选区');
	assert.deepEqual(engineLog(engine, /Release/), [], '没抢到的屏不替持有者释放');
});

test('撤销到底让出了持有权，重做把选区带回来时重新认领', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 'z', ctrlKey: true});
	await settle();
	assert.equal(page.hasSelection(), false);
	assert.equal(engine.session().owner, '', '撤销到底 = 没有选区了，让出持有权');
	key(page.doc.body, {key: 'y', ctrlKey: true});
	await settle();
	// 以前重做之后选区回来了、持有者却是空的：别的屏一起手，本页的选区就被丢掉。
	assert.equal(page.hasSelection(), true);
	assert.equal(page.size().textContent, '500 × 300');
	assert.equal(engine.session().owner, 'cap-A', '选区回来 = 重新认领');
	assert.deepEqual(engineLog(engine, /Claim|Release/), ['cap-A:Claim', 'cap-A:Release', 'cap-A:Claim']);
});

test('认领失败：不反复重试，本地选区照常能操作；别的屏起手后本页转被动', async () => {
	const engine = createEngine();
	engine.behavior.claimFail['cap-A'] = 'IPC 故障';
	const warn = console.warn;
	const warnings: string[] = [];
	console.warn = (...args: unknown[]) => {
		warnings.push(String(args[0]));
	};
	let page: PageApi;
	try {
		page = await readyOverlay(engine);
		select(page, 100, 100, 600, 400);
		await settle();
		assert.equal(page.hasSelection(), true, '认领失败不影响本地选出选区');
		key(page.doc.body, {key: 's'});
		drawRect(page, 200, 200, 300, 250);
		await settle();
		assert.equal(page.q('.capture-shape-box').hidden, false, '在选区里照常画得出标注');
		assert.equal(engineLog(engine, /^cap-A:Claim$/).length, 1, '只认领一次，不随重绘反复重试');
		assert.ok(warnings.some((text) => text.includes('认领截图选区失败')));
	} finally {
		console.warn = warn;
	}
	const b = await readyOverlay(engine, 'cap-B');
	otherScreenSelects(engine, b);
	await settle();
	assert.equal(engine.session().owner, 'cap-B');
	assert.equal(page.hasSelection(), false, '别的屏起手了：本页的选区被丢弃、转被动');
});

test('焦点落在二级菜单的滑杆上之后，截图快捷键照常有效；方向键仍然归滑杆', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 'a'}); // 箭头工具：二级菜单里有「粗细」滑杆
	await sleep(5);
	const slider = page.q('.capture-flyout').querySelector('input');
	assert.ok(slider, '二级菜单里有滑杆');
	down(slider, 120, 10);
	up(slider, 120, 10);
	assert.equal(page.doc.activeElement, slider, '拖过之后焦点留在滑杆上');

	// 以前这里一律让路：之后 Ctrl+C / Enter / Ctrl+Z / Delete 全都没反应。
	const arrows = key(slider, {key: 'ArrowLeft'});
	assert.equal(arrows.defaultPrevented, false, '方向键归滑杆：截图页不拦');
	const copy = key(slider, {key: 'c', ctrlKey: true});
	assert.equal(copy.defaultPrevented, true);
	await settle();
	assert.deepEqual(engineLog(engine, /Finish/), ['cap-A:Finish:copy'], '焦点在滑杆上时 Ctrl+C 照样复制');
});

test('调色板开着时在选区外单击：只把调色板关掉，选区与刚画的标注都还在', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 's'});
	drawRect(page, 200, 200, 300, 260);
	await sleep(5);
	assert.equal(page.q('.capture-shape-box').hidden, false, '刚画的矩形自动选中');
	clickButton(page.q('.capture-color-trigger'));
	await sleep(5);
	assert.ok(page.q('.capture-color-pop'), '调色板开着');

	// 以前：这一下既关了调色板，又顺手把选区换成了点到的那个窗口，刚画的矩形跟着没了。
	engine.behavior.region = {x: 900, y: 600, w: 300, h: 200};
	down(page.surface(), 1000, 700);
	up(page.surface(), 1000, 700);
	await settle();
	assert.equal(page.q('.capture-color-pop'), null, '调色板被外点关闭');
	assert.equal(page.size().textContent, '500 × 300', '选区没被换掉');
	assert.equal(page.q('.capture-shape-box').hidden, false, '标注还在、还选着');
	assert.deepEqual(engineLog(engine, /Remember|Finish/), [], '什么都没触发');

	// 再点一下（不是「刚关掉」的那一下）是「在选区外点一下」= 清掉选区，回到可以重新选区
	// （2026-12-27 实机反馈：以前是换成点到的那个窗口，识别不到就像被忽略）。
	await sleep(120);
	down(page.surface(), 1000, 700);
	up(page.surface(), 1000, 700);
	await settle();
	assert.equal(page.hasSelection(), false, '选区外单击 = 清掉选区');
	assert.deepEqual(engineLog(engine, /Remember|Finish/), [], '清掉选区不是一次截图');
	// 清掉之后自动识别恢复：有选区时不识别，指针没动就没有悬停框——所以为当前位置补发一次，框出点到的那个窗口。
	await sleep(60);
	assert.equal(page.q('.capture-hover').hidden, false, '清掉之后悬停框框出指针下的窗口（再点一下就是选它）');
	// 手滑点到了外面：Ctrl+Z 把选区连标注一起带回来（撤销 / 重做之后标注不再处于选中态，与别处一致）。
	const strokes = (): number => page.q('.capture-shapes').getContext('2d').calls.filter((c: any[]) => c[0] === 'stroke').length;
	const before = strokes();
	key(page.doc.body, {key: 'z', ctrlKey: true});
	await settle();
	assert.equal(page.size().textContent, '500 × 300', '撤销清掉选区');
	assert.ok(strokes() > before, '标注也回来了（画布上重新描出那个矩形）');
});

test('调色板开着时右键：只关调色板，不接着往下退；之后触发器能重新打开', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 's'});
	drawRect(page, 200, 200, 300, 260);
	await sleep(5);
	const trigger = page.q('.capture-color-trigger');
	clickButton(trigger);
	await sleep(5);
	assert.equal(trigger.getAttribute('aria-expanded'), 'true');
	down(page.surface(), 400, 350, {button: 2});
	up(page.surface(), 400, 350, {button: 2});
	await settle();
	assert.equal(page.q('.capture-color-pop'), null, '调色板关了');
	assert.equal(page.q('.capture-shape-box').hidden, false, '右键的逐级回退没有接着往下退：标注还选着');
	// 弹层栈关菜单时直接调到句柄的 close：宿主的账也要平（以前触发器状态不复位，再点一下只是「切换关闭」）。
	assert.equal(trigger.getAttribute('aria-expanded'), 'false');
	clickButton(trigger);
	await sleep(5);
	assert.ok(page.q('.capture-color-pop'), '再点一下触发器重新打开');
});

test('选区外双击另一扇窗口：第一下清掉选区、第二下选中那扇窗口，不会被当成「选区里双击」复制并收起', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	engine.behavior.region = {x: 900, y: 600, w: 300, h: 200};
	move(page.surface(), 1000, 700);
	await sleep(60);
	down(page.surface(), 1000, 700);
	up(page.surface(), 1000, 700);
	await settle();
	assert.equal(page.hasSelection(), false, '第一下：在选区外点一下 = 清掉');
	down(page.surface(), 1000, 700);
	up(page.surface(), 1000, 700);
	pointer(page.surface(), 'dblclick', 1000, 700);
	await settle();
	// 第二下落进了刚选中的「新选区」——浏览器照样判成双击。以前兜底路径只看「落点在当前选区里」，于是复制并收起。
	assert.deepEqual(engineLog(engine, /Remember|Finish|Dismiss/), [], '不复制、不收起');
	assert.equal(page.size().textContent, '300 × 200', '第二下：没有选区了，点一下选中指针下的那扇窗口');
});

test('有选区时指针在选区外移动不再问「下方是哪扇窗口」；清掉选区后识别恢复', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	engine.behavior.region = {x: 900, y: 600, w: 300, h: 200};
	const probes = (): number => engineLog(engine, /^cap-A:RegionAt/).length;
	const baseline = probes(); // 建出选区之前（还没有选区时）的识别不算
	move(page.surface(), 950, 650);
	move(page.surface(), 1000, 700);
	await sleep(80);
	// 以前有选区时指针在外面也识别（为了「点一下换过去」）：每次移动一趟 IPC，还画一个淡色框。现在用不着了。
	assert.equal(probes(), baseline, '有选区时不识别');
	assert.equal(page.q('.capture-hover').hidden, true, '也不画悬停框');
	down(page.surface(), 1000, 700);
	assert.equal(probes(), baseline, '在选区外按下也不补发识别');
	up(page.surface(), 1000, 700);
	await settle();
	await sleep(60);
	assert.equal(page.hasSelection(), false);
	assert.ok(probes() > baseline, '清掉之后为当前位置补一次识别');
	const cleared = probes();
	move(page.surface(), 1010, 710);
	await sleep(80);
	assert.ok(probes() > cleared, '之后指针移动照常识别');
	assert.ok(engineLog(engine, /^cap-A:RegionAt:/).at(-1)!.endsWith(':1010,710'), '识别的是最新指针位置');
});

test('选区里双击仍然复制', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	down(page.surface(), 300, 250);
	up(page.surface(), 300, 250);
	down(page.surface(), 302, 251);
	up(page.surface(), 302, 251);
	pointer(page.surface(), 'dblclick', 302, 251);
	await settle();
	assert.deepEqual(engineLog(engine, /Finish|Dismiss/), ['cap-A:Finish:copy', 'cap-A:Dismiss']);
});

test('刚移到另一扇窗口就点：按下处还没识别出来，等它回来照样选中那扇窗口', async () => {
	const engine = createEngine();
	const page = await readyOverlay(engine);
	engine.behavior.regionDelay = 25;
	engine.behavior.region = {x: 100, y: 100, w: 300, h: 200}; // W1
	move(page.surface(), 200, 200);
	await sleep(70); // W1 的识别回来了
	assert.equal(page.q('.capture-hover').hidden, false);

	engine.behavior.region = {x: 900, y: 600, w: 300, h: 200}; // W2
	move(page.surface(), 1000, 700); // W2 的识别刚发出，25ms 后才回
	down(page.surface(), 1000, 700);
	up(page.surface(), 1000, 700); // 立刻点下
	await sleep(70);
	// 以前：按下时拿的是上一次（W1）的识别结果，松手落点不在它里面，这一下就白点了。
	assert.equal(page.hasSelection(), true, '单击选中了 W2');
	assert.equal(page.size().textContent, '300 × 200');
});

test('点在选区里的那一下不白发窗口识别', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	const probes = () => engineLog(engine, /RegionAt/).length;
	// 先让指针停在选区里的悬停识别（节流的补发）落定。
	await sleep(60);
	const before = probes();
	down(page.surface(), 300, 250);
	up(page.surface(), 300, 250);
	await settle();
	assert.equal(probes(), before, '选区里的按下不发识别请求（补发只给可能是「点一下选窗口」的那一下）');
});

test('指针在选区上滑过不重画选区画布（铺满马赛克的选区重画一次要几十毫秒）', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	await sleep(5);
	const calls: any[] = page.q('.capture-shapes').getContext('2d').calls;
	const before = calls.length;
	move(page.surface(), 300, 250);
	move(page.surface(), 320, 260);
	move(page.surface(), 340, 270);
	assert.equal(calls.length, before, '悬停不重画');
	key(page.doc.body, {key: 's'});
	drawRect(page, 200, 200, 300, 260);
	assert.ok(calls.length > before, '标注变了才重画');
});

test('指针离开遮罩面：放大镜收起，回来再出现', async () => {
	const engine = createEngine();
	const page = await readyOverlay(engine);
	move(page.surface(), 300, 300);
	assert.equal(page.q('.capture-magnifier').hidden, false, '放大镜跟着指针');
	page.surface().dispatchEvent(new FakeEvent('pointerleave'));
	assert.equal(page.q('.capture-magnifier').hidden, true, '离面之后不留在原处（以前出了本窗还挂在最后一处）');
	move(page.surface(), 320, 320);
	assert.equal(page.q('.capture-magnifier').hidden, false, '回来接着显示');
});

test('启动握手：窗口名还没换回来时先收到自己的帧、再收到别扇窗的帧，自己的帧不会被盖掉', async () => {
	const engine = createEngine();
	engine.behavior.bootedDelay = 30; // 本页的 booted 往返比别的屏慢
	const a = await makeOverlay(engine, 'cap-A');
	const started = a.started;
	await sleep(5);
	// 帧事件是全窗口广播：几块屏几乎同时回报 booted 时，别扇窗的帧也会到这一页。
	a.frameCb(framePayload('cap-A'));
	a.frameCb(framePayload('cap-B'));
	await started;
	await settle();
	// 以前只记「最后一条」：本页的帧被别窗的帧盖掉，painted 永远报不上去，直到看护超时。
	assert.deepEqual(engineLog(engine, /Progress/), ['cap-A:Progress:booted', 'cap-A:Progress:painted:S1'], '本页照常加载自己的帧并上报 painted');
	assert.match(String(a.q('.capture-frame').getAttribute('src')), /^blob:/);
});

test('别的屏先起手之后本页才启动：加载完就是被动态，不用等到按下才发现', async () => {
	const engine = createEngine();
	const b = await readyOverlay(engine, 'cap-B');
	select(b, 100, 100, 500, 400);
	await settle();
	assert.equal(engine.session().owner, 'cap-B');

	const a = await readyOverlay(engine, 'cap-A');
	// 以前：本页没听过那次认领广播，加载完看上去是空闲屏（放大镜跟着指针走），按下才转被动。
	move(a.surface(), 300, 300);
	assert.equal(a.q('.capture-magnifier').hidden, true, '被动态：放大镜不出现');
	assert.equal(a.q('.capture-root').style.cursor, 'default');
	down(a.surface(), 200, 200);
	up(a.surface(), 200, 200);
	await settle();
	assert.equal(a.hasSelection(), false);
	assert.equal(engine.session().owner, 'cap-B');
});

test('文字底色：开关能开也能关；开着时新落的文字带底色', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 't'});
	await sleep(5);
	const toggle = page.q('.capture-flyout').querySelector('.capture-text-bg');
	assert.ok(toggle, '文字工具的二级菜单里有「底色」');
	assert.equal(toggle.getAttribute('aria-pressed'), 'false');
	clickButton(toggle);
	assert.equal(toggle.getAttribute('aria-pressed'), 'true');
	clickButton(toggle);
	assert.equal(toggle.getAttribute('aria-pressed'), 'false', '再点一下能关（以前只能开不能关）');
	clickButton(toggle);
	assert.equal(toggle.getAttribute('aria-pressed'), 'true');

	const fills = () => page.q('.capture-shapes').getContext('2d').calls.filter((c: any[]) => c[0] === 'fill').length;
	const before = fills();
	down(page.surface(), 200, 200);
	up(page.surface(), 200, 200);
	await sleep(5);
	assert.ok(page.input(), '文字输入框起来了');
	page.input().value = '新落的文字';
	page.input().dispatchEvent(new FakeEvent('input', {bubbles: true}));
	key(page.input(), {key: 'Enter', ctrlKey: true});
	await sleep(5);
	assert.equal(fills() - before, 1, '提交的文字带底色块（以前工具档位的底色对新落的文字不生效）');
});

test('文字落在选区右下角：输入框与提交后的文字都留在选区里', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine, [100, 100, 300, 200]); // 200 × 100
	key(page.doc.body, {key: 't'});
	await sleep(5);
	down(page.surface(), 290, 190); // 贴着选区的右下角
	up(page.surface(), 290, 190);
	await sleep(5);
	const input = page.input();
	assert.ok(input);
	// 输入框比文字块四边各多出十几像素自己的内边距，这一点点出界无妨；文字块本身必须在选区里。
	const slack = 16;
	const inside = (): boolean => {
		const left = parseFloat(input.style.left), top = parseFloat(input.style.top);
		const width = parseFloat(input.style.width), height = parseFloat(input.style.height);
		return left >= 0 && top >= 0 && left + width <= 200 + slack && top + height <= 100 + slack;
	};
	assert.ok(inside(), '空文字的输入框在选区里');
	input.value = '几个字';
	input.dispatchEvent(new FakeEvent('input', {bubbles: true}));
	assert.ok(inside(), '打了字之后输入框还留在选区里（以前从右下角伸出去，压到压暗层和屏幕外）');
	// 输入框与画布同一套字体字重：提交瞬间字形不跳。
	assert.match(input.style.fontFamily, /Segoe UI/);
	assert.equal(input.style.fontWeight, '600');
	key(input, {key: 'Enter', ctrlKey: true});
	await sleep(5);
	const text = page.q('.capture-shapes').getContext('2d').calls.filter((c: any[]) => c[0] === 'fillText').pop();
	const x = Number(text[2]), y = Number(text[3]);
	assert.ok(x >= 0 && x < 200 && y >= 0 && y < 100, `文字起点 (${x}, ${y}) 落在 200×100 的选区画布里`);
});

test('类型图标「切到某工具」选中的是此刻选中的那个标注', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine, [100, 100, 900, 500]);
	key(page.doc.body, {key: 's'});
	drawRect(page, 150, 150, 250, 220); // A
	drawRect(page, 450, 150, 550, 220); // B
	await sleep(5);
	key(page.doc.body, {key: 'v'}); // 选择工具：点谁选谁
	await sleep(5);
	const boxOf = () => page.q('.capture-shape-box').style.transform;
	down(page.surface(), 160, 160);
	up(page.surface(), 160, 160);
	const boxA = boxOf();
	down(page.surface(), 460, 160);
	up(page.surface(), 460, 160);
	const boxB = boxOf();
	assert.notEqual(boxA, boxB, '先点 A、再点 B：选框跟着走');
	clickButton(page.q('.capture-pick'));
	await sleep(5);
	// 以前点击时用的是建菜单那一刻捕获的下标：选框跳回 A。
	assert.equal(boxOf(), boxB, '切到形状工具之后选的还是 B');
});

test('按 C 取色：写进剪贴板才提示「已复制」，写不进去提示失败', async () => {
	const engine = createEngine();
	const page = await readyOverlay(engine);
	move(page.surface(), 300, 300);
	clipboard.texts.length = 0;
	clipboard.copyOK = true;
	key(page.doc.body, {key: 'c'});
	await sleep(5);
	assert.match(page.toast().textContent, /^已复制 #[0-9A-F]{6}$/i);
	assert.equal(clipboard.texts.length, 1);
	assert.equal(page.toast().classList.contains('is-on'), true);

	clipboard.copyOK = false;
	const warn = console.warn;
	console.warn = () => {};
	try {
		key(page.doc.body, {key: 'c'});
		await sleep(5);
	} finally {
		console.warn = warn;
		clipboard.copyOK = true;
	}
	// copyTextToClipboard 不抛错、只返回 false：以前照样提示「已复制」。
	assert.equal(page.toast().textContent, '复制色值失败');
});

test('发给 AI 失败：原因留在遮罩上、这一轮截图还在、可以改走复制', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	const warn = console.warn;
	console.warn = () => {};
	try {
		engine.behavior.toAIError = '没有可接收的主窗口';
		clickButton(page.tool('发给 AI'));
		await settle();
		assert.equal(page.toast().textContent, '发给 AI 失败：没有可接收的主窗口');
		assert.equal(page.toast().classList.contains('is-on'), true);
		assert.equal(page.hasSelection(), true, '遮罩还在');
		assert.deepEqual(engineLog(engine, /Dismiss/), [], '没有收起');
		key(page.doc.body, {key: 'Enter'});
		await settle();
		assert.deepEqual(engineLog(engine, /Finish|Dismiss/), ['cap-A:Finish:copy', 'cap-A:Dismiss'], '回退到复制照常');
	} finally {
		console.warn = warn;
	}
});

test('收起时把画面上的提示清掉，不会留到下一轮截图上', async () => {
	const engine = createEngine();
	const page = await readyOverlay(engine);
	move(page.surface(), 300, 300);
	key(page.doc.body, {key: 'c'});
	await sleep(5);
	assert.equal(page.toast().classList.contains('is-on'), true);
	esc(page.doc.body);
	await settle();
	// 以前 toast 还亮着：下一次截图的冻结帧上屏时它还在。
	assert.equal(page.toast().classList.contains('is-on'), false);
	assert.equal(page.toast().textContent, '');
});

test('Esc 的分层：输入文字时归输入框；调色板开着先关调色板；再按才收起', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 't'});
	await sleep(5);
	down(page.surface(), 200, 200);
	up(page.surface(), 200, 200);
	await sleep(5);
	assert.ok(page.input());
	esc(page.input());
	await sleep(5);
	assert.equal(page.input(), null, '输入框里的 Esc = 取消这段文字');
	assert.deepEqual(engineLog(engine, /Dismiss/), [], '不收起截图');
	assert.equal(page.hasSelection(), true);

	key(page.doc.body, {key: 's'});
	await sleep(5);
	clickButton(page.q('.capture-color-trigger'));
	await sleep(5);
	esc(page.doc.body);
	assert.equal(page.q('.capture-color-pop'), null, '第一下 Esc：关调色板');
	assert.deepEqual(engineLog(engine, /Dismiss/), []);
	esc(page.doc.body);
	await settle();
	assert.deepEqual(engineLog(engine, /Dismiss/), ['cap-A:Dismiss'], '第二下 Esc：收起');
});

test('画笔在 150% 缩放下保持系统笔尖，合并事件里的转角和松手位置都保留，连续移动只补画新增段', async () => {
	const engine = createEngine();
	const page = await makeOverlay(engine, 'cap-A', {dpr: 1.5});
	await page.started;
	engine.emitFrame(framePayload(page.name, {scale: 1.5}));
	await settle();
	select(page, 100, 100, 600, 400);
	await settle();
	key(page.doc.body, {key: 'p'});
	const surface = page.surface();
	const root = page.q('.capture-root');
	const ink = page.q('.capture-ink').getContext('2d');
	const lines = (ctx: any) => ctx.calls.filter(([name]: string[]) => name === 'lineTo');
	move(surface, 150, 150);
	const tip = root.style.cursor;
	assert.match(tip, /^url\(.*\) 6 6, crosshair$/);
	const cursor = decodeURIComponent(tip);
	assert.match(cursor, /width="13" height="13"/);
	assert.equal(cursor.match(/cx="6.5" cy="6.5" r="4"/g)?.length, 2, '双层描边对准实际热点');
	assert.match(cursor, /cx="6.5" cy="6.5" r="1"/, '笔尖中心点与热点同心');
	assert.equal(page.q('.capture-brush-cursor').hidden, true);
	down(surface, 150, 150);
	assert.equal(root.style.cursor, tip);
	move(surface, 250, 250, {samples: [{clientX: 250, clientY: 150}, {clientX: 250, clientY: 250}]});
	move(surface, 350, 250);
	move(surface, 350, 250, {samples: []});
	assert.deepEqual(lines(ink), [['lineTo', 225, 75], ['lineTo', 225, 225], ['lineTo', 375, 225]]);
	assert.equal(ink.calls.filter(([name]: string[]) => name === 'clearRect').length, 1);
	up(surface, 370, 250);
	assert.equal(root.style.cursor, tip);
	assert.equal(page.q('.capture-shape-box').hidden, true);
	const committed = page.q('.capture-shapes').getContext('2d');
	assert.deepEqual(lines(committed), [...lines(ink), ['lineTo', 405, 225]]);
	down(surface, 370, 250);
	assert.equal(root.style.cursor, tip, '在末端接笔，指针不能变成移动或缩放');
	up(surface, 390, 230);
	assert.equal(lines(committed).at(-1)[1], 435);
});

test('画圈回到起点马上接笔不算双击，真正的原地双击仍然复制', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 'p'});
	const surface = page.surface();
	down(surface, 200, 200);
	move(surface, 200, 200, {samples: [{clientX: 250, clientY: 180}, {clientX: 260, clientY: 245}]});
	up(surface, 200, 200);
	down(surface, 200, 200);
	assert.equal(page.q('.capture-ink').hidden, false);
	up(surface, 320, 230);
	await settle();
	assert.deepEqual(engineLog(engine, /Finish|Dismiss/), []);
	for (let n = 0; n < 2; n++) {
		down(surface, 400, 300);
		up(surface, 400, 300);
	}
	await settle();
	assert.deepEqual(engineLog(engine, /Finish|Dismiss/), ['cap-A:Finish:copy', 'cap-A:Dismiss']);
});

test('荧光笔只在起笔时准备底图，松手按一笔叠底，换回普通画笔不会继承透明度', async () => {
	const page = await selectedPage(createEngine());
	key(page.doc.body, {key: 'p'});
	const choose = (name: string) => clickButton(page.doc.body.querySelectorAll('.capture-variant')
		.find((b: any) => b.getAttribute('aria-label') === name));
	choose('荧光笔');
	const surface = page.surface(), ink = page.q('.capture-ink');
	const base = page.q('.capture-shapes').getContext('2d');
	const copies = () => base.calls.filter(([name]: string[]) => name === 'drawImage').length;
	down(surface, 200, 200);
	assert.equal(ink.style.mixBlendMode, 'multiply');
	assert.equal(ink.style.opacity, '0.45');
	assert.equal(copies(), 1);
	move(surface, 280, 200);
	move(surface, 200, 200);
	move(surface, 340, 200);
	assert.equal(copies(), 1);
	up(surface, 340, 200);
	assert.equal(ink.hidden, true);
	assert.equal(copies(), 2);
	choose('画笔');
	down(surface, 200, 300);
	assert.equal(ink.style.mixBlendMode, 'normal');
	assert.equal(ink.style.opacity, '1');
	up(surface, 250, 300);
});

test('手势进行中按别的工具键：这一笔按落笔工具画完，二级菜单的展开态不翻', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 'p'}); // 画笔（带二级菜单）
	await sleep(5);
	assert.ok(page.q('.capture-flyout'), '画笔的二级菜单开着');
	down(page.surface(), 200, 200);
	move(page.surface(), 260, 240);
	key(page.doc.body, {key: 'a'}); // 画到一半按「箭头」
	assert.equal(page.tool('画笔').classList.contains('is-active'), true, '工具没换');
	assert.ok(page.q('.capture-flyout'), '二级菜单没有被凭空关掉');
	up(page.surface(), 260, 240);
});

test('右键逐级回退：二级菜单 → 选中的标注 → 撤销标注 → 撤销选区 → 收起', async () => {
	const engine = createEngine();
	const page = await selectedPage(engine);
	key(page.doc.body, {key: 's'});
	drawRect(page, 200, 200, 300, 260);
	await sleep(5);
	const right = () => {
		down(page.surface(), 400, 350, {button: 2});
		up(page.surface(), 400, 350, {button: 2});
	};
	right();
	assert.equal(page.q('.capture-flyout'), null, '第一下：收起二级菜单');
	assert.equal(page.q('.capture-shape-box').hidden, false, '标注还选着');
	right();
	assert.equal(page.q('.capture-shape-box').hidden, true, '第二下：取消选中标注');
	const strokes = () => page.q('.capture-shapes').getContext('2d').calls.filter((c: any[]) => c[0] === 'stroke').length;
	const drawn = strokes();
	assert.ok(drawn > 0, '撤销之前画布上确实描过那一笔');
	right();
	await settle();
	assert.equal(strokes(), drawn, '第三下：撤销那一笔（重画后的画布上没有描边）');
	right();
	await settle();
	assert.equal(page.hasSelection(), false, '第四下：撤销选区（拖出选区本身也是一步历史）');
	assert.deepEqual(engineLog(engine, /Dismiss/), []);
	right();
	await settle();
	assert.deepEqual(engineLog(engine, /Dismiss/), ['cap-A:Dismiss'], '第五下：收起');
});

test('dispose：弹层栈里没有残留、window 上的监听全摘、节点移出文档', async () => {
	const engine = createEngine();
	disposeAll(); // 前面的用例建过的页面先清掉，栈里的条目数才对得上
	const page = await selectedPage(engine);
	assert.equal(overlayStack.size(), 1);
	assert.equal(overlayStack.has('capture-overlay'), true);
	const listeners = (type: string) => (page.win._ls.get(type) || []).length;
	assert.ok(listeners('keydown') >= 1 && listeners('resize') >= 1);
	page.overlay.dispose();
	assert.equal(overlayStack.size(), 0);
	assert.equal(overlayStack.has('capture-overlay'), false);
	assert.equal(listeners('keydown'), 0);
	assert.equal(listeners('resize'), 0);
	assert.equal(page.q('.capture-root'), null);
	assert.equal(page.q('.capture-toolbar'), null);
});
