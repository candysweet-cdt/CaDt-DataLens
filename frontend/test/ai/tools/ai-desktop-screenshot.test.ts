// ai-desktop-screenshot.test.ts —— 截图直达模型（desktop-mcp-performance 三期）的行为测试。
//
// 三条口径各有一组：审批不省（读授权链被拒就只留路径）、带 save_path 不附图、多模态门从严格。
// 另外钉住落点：图挂在「本次调用的会话」上（不是当前会话），生成停止后不挂图。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createDesktopScreenshotAttach,
    screenshotAttachDecision,
    imagePointNote,
    DESKTOP_SCREENSHOT_TOOLS,
    SCREENSHOT_NOT_ATTACHED,
} from '../../../src/ai/tools/ai-desktop-screenshot.ts';

const NOTE = '[image 已保存：C:\\Temp\\CaDt-DataLens\\mcp-images\\shot.png（用 read_image 查看这张图；image/png，120 KB）]';
const TEXT = 'Screenshot taken.\n' + NOTE;
const IMAGE = {path: 'C:\\Temp\\CaDt-DataLens\\mcp-images\\shot.png', mime: 'image/png', bytes: 120 * 1024, note: NOTE};
const TOOL = 'mcp__windows__Screenshot';
const ROUTE = {server: 'windows', rawName: 'Screenshot', openWorld: true};
const VISION = {id: 'm1', modalities: {image: true}};

const shot = (patch = {}) => Object.assign({text: TEXT, isError: false, image: {...IMAGE}}, patch);
const ctxOf = (patch = {}) => Object.assign({session: {id: 's-1'}, toolMessage: {id: 't-1'}}, patch);

function makeDeps(overrides = {}) {
    const calls = {approvals: [], reads: [], queued: [], payloadOpts: []};
    const deps = {
        entryOf: () => VISION,
        readPathWithApproval: async (_ctx: unknown, toolName: string, path: unknown) => {
            calls.approvals.push({toolName, path});
            return {ok: true, path: String(path)};
        },
        backend: {
            ReadImageAsDataURL: async (path: string) => {
                calls.reads.push(path);
                return 'data:image/png;base64,iVBORw0KGgo=';
            },
        },
        imageLimits: () => ({maxNormalizedDimension: 2048, maxImagePixels: 64000000, maxImageDimension: 65535}),
        prepareImagePayload: async (source: any, opts: any) => {
            calls.payloadOpts.push(opts);
            return {mime: 'image/png', data: String(source).split(',')[1], name: opts.name, width: 800, height: 600, bytes: 60};
        },
        queueSessionImage: (session: unknown, message: unknown) => {
            calls.queued.push({session, message});
        },
        toolHalted: () => false,
    };
    Object.assign(deps, overrides);
    return {deps, calls};
}

const attachOf = (deps) => createDesktopScreenshotAttach(deps).attachScreenshot;

test('纯判定：只有「有图 + 桌面截图工具 + 无 save_path + 会话在」才往下走多模态门', () => {
    const base = {hasSession: true, image: IMAGE, toolName: TOOL, rawName: 'Screenshot', args: {}, entry: VISION};
    assert.equal(screenshotAttachDecision(base), 'ok');
    const click = {...base, toolName: 'mcp__windows__Click', rawName:'Click'};
    assert.equal(screenshotAttachDecision({...click,args:{after:{observe:'vision'}}}), 'ok');
    assert.equal(screenshotAttachDecision({...click,args:{after:'changes'}}), 'not-desktop');
    assert.equal(screenshotAttachDecision({...base, rawName: 'Snapshot'}), 'ok');
    assert.equal(screenshotAttachDecision({...base, hasSession: false}), 'no-session');
    for (const image of [null, undefined, {path: '', mime: 'image/png', bytes: 1, note: ''}, 'C:\\x.png']) {
        // 形状不对的值（字符串路径、空路径）也要判成没有图：运行时来自后端，类型上不保证。
        assert.equal(screenshotAttachDecision({...base, image: image as any}), 'no-image', '不是带路径的图：' + JSON.stringify(image));
    }
    // 来源判定不只看工具名：公开名与路由到的原始名都要是桌面的截图工具
    assert.equal(screenshotAttachDecision({...base, toolName: 'mcp__other__Screenshot'}), 'not-desktop');
    assert.equal(screenshotAttachDecision({...base, toolName: 'mcp__windows__Find', rawName: 'Find'}), 'not-desktop');
    assert.equal(screenshotAttachDecision({...base, rawName: undefined}), 'not-desktop');
    assert.equal(screenshotAttachDecision({...base, args: {save_path: 'D:\\shots\\a.png'}}), 'save-path');
    assert.equal(screenshotAttachDecision({...base, args: {save_path: '  '}}), 'ok', '空白 save_path 等同没传');
    assert.equal(screenshotAttachDecision({...base, args: 'oops'}), 'ok', '参数不是对象时按没传处理');
    assert.deepEqual(DESKTOP_SCREENSHOT_TOOLS, new Set(['Screenshot', 'Snapshot', 'Observe']));
    const observe = {...base, toolName: 'mcp__windows__Observe', rawName: 'Observe'};
    assert.equal(screenshotAttachDecision(observe), 'not-desktop');
    assert.equal(screenshotAttachDecision({...observe, args:{intent:'adaptive',vision_if_empty:true}}), 'ok');
});

test('纯判定：多模态门从严格——只有 modalities.image === true 才附', () => {
    const base = {hasSession: true, image: IMAGE, toolName: TOOL, rawName: 'Snapshot', args: {}};
    assert.equal(screenshotAttachDecision({...base, entry: VISION}), 'ok');
    for (const entry of [null, undefined, {}, {modalities: {}}, {modalities: {image: false}},
        {modalities: {image: 'true'}}, {modalities: null}]) {
        assert.equal(screenshotAttachDecision({...base, entry}), 'text-model', JSON.stringify(entry));
    }
});

test('附图：走 read_image 同一条授权链，图挂在本次调用的会话上，文本里的 read_image 提示换掉', async () => {
    const {deps, calls} = makeDeps();
    const session = {id: 's-1'};
    const text = await attachOf(deps)(shot(), TOOL, ROUTE, {region: [0, 0, 800, 600]}, ctxOf({session}));

    assert.deepEqual(calls.approvals, [{toolName: 'read_image', path: IMAGE.path}], '读取授权用的就是 read_image 那条链');
    assert.deepEqual(calls.reads, [IMAGE.path]);
    assert.equal(calls.payloadOpts.length, 1);
    assert.equal(calls.payloadOpts[0].maxDim, 2048, '归一化上限来自图片策略');
    assert.equal(calls.payloadOpts[0].name, '桌面截图');
    assert.equal(calls.queued.length, 1);
    assert.equal(calls.queued[0].session, session, '挂在本次调用的会话上（不是「当前会话」）');
    const message = calls.queued[0].message;
    assert.equal(message.role, 'user');
    assert.equal(message.images.length, 1);
    assert.equal(message.images[0].mime, 'image/png');
    assert.equal(message.images[0].data, 'iVBORw0KGgo=');
    assert.equal(message.app.label, '桌面截图');

    assert.ok(text.startsWith('Screenshot taken.\n'), '结果原有的文本不动');
    assert.ok(!text.includes('用 read_image 查看这张图'), '附了图就不能再让模型去调 read_image：' + text);
    assert.match(text, /画面已随本条结果附在对话里：直接看图回答，不必再调 read_image。截图文件：/);
    assert.ok(text.includes(IMAGE.path), '文件路径仍留在文本里');
    assert.match(text, /120\s?KB/, '大小沿用工具结果里的紧凑写法');
});

test('附图：文本里找不到那条提示（被截断 / 文案变了）时把说明追加在末尾', async () => {
    const {deps, calls} = makeDeps();
    const text = await attachOf(deps)(shot({text: 'done', image: {...IMAGE, note: '（不在文本里的提示）'}}),
        TOOL, ROUTE, {}, ctxOf());
    assert.equal(calls.queued.length, 1);
    assert.ok(text.startsWith('done\n[画面已随本条结果附在对话里'), text);
});

test('按图指点位（P28）：说明带上模型收到的那张图的尺寸，拿不到尺寸就不编', async () => {
    const {deps} = makeDeps();
    const text = await attachOf(deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.match(text, /这张图发给你时是 800×600/, '尺寸取自归一化之后的图，不是原图');
    assert.match(text, /image_loc=\[x,y\] 与 image_size=\[800,600\]/);
    // 实机反馈：结果第一行是原始尺寸，模型拿它去换算后点偏。说明里要把这条路堵死。
    assert.match(text, /不要拿结果第一行的原始尺寸自己换算/);
    assert.ok(text.indexOf('画面已随本条结果附在对话里') < text.indexOf('这张图发给你时是'), '先说图在哪，再说怎么按图指点位');

    const blind = makeDeps({prepareImagePayload: async (source: any) => ({mime: 'image/png', data: String(source).split(',')[1]})});
    const plain = await attachOf(blind.deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.doesNotMatch(plain, /image_size/, '归一化没给出尺寸：不给可能算错的坐标指引');
    assert.match(plain, /画面已随本条结果附在对话里/);

    assert.equal(imagePointNote(0, 600), '');
    assert.equal(imagePointNote(undefined, null), '');
    assert.equal(imagePointNote(-5, 10), '', '尺寸为负或为零都不给');
    assert.match(imagePointNote('2048', '1103.4'), /2048×1103/);
});

test('附图：路径里带 $ 也不能被当成替换模式', async () => {
    const {deps} = makeDeps();
    const path = 'C:\\Temp\\a$&b\\shot.png';
    const text = await attachOf(deps)(shot({image: {...IMAGE, path, note: '[image 已保存：' + path + ']'}}),
        TOOL, ROUTE, {}, ctxOf());
    assert.ok(text.includes(path), '路径要原样出现：' + text);
});

test('审批不省：读取授权被拒 → 只留文本路径，不读图、不挂图', async () => {
    const {deps, calls} = makeDeps({
        readPathWithApproval: async () => ({ok: false, message: '用户未允许读取工作区外文件'}),
    });
    const text = await attachOf(deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.equal(text, TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '用户未允许读取工作区外文件]');
    assert.ok(text.includes('用 read_image 查看这张图'), '文本里的路径提示保留');
    assert.deepEqual(calls.reads, []);
    assert.deepEqual(calls.queued, []);
    // 授权链没给路径也按没附上处理
    const silent = makeDeps({readPathWithApproval: async () => ({ok: true})});
    assert.equal(await attachOf(silent.deps)(shot(), TOOL, ROUTE, {}, ctxOf()),
        TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '读取未被允许]');
    assert.deepEqual(silent.calls.queued, []);
});

test('读不了 / 归一化后不合格 / 数据为空：有意跳过，只留文本路径并说明原因', async () => {
    const failing = makeDeps({prepareImagePayload: async () => {
        throw new Error('图片过大（超过 6400 万像素）');
    }});
    let text = await attachOf(failing.deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.equal(text, TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '图片过大（超过 6400 万像素）]');
    assert.deepEqual(failing.calls.queued, []);

    const wrongMime = makeDeps({prepareImagePayload: async () => ({mime: 'application/octet-stream', data: 'AAAA'})});
    text = await attachOf(wrongMime.deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.equal(text, TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '图片数据无法解析或压缩后仍然过大。]');
    assert.deepEqual(wrongMime.calls.queued, []);

    const empty = makeDeps({prepareImagePayload: async () => null});
    text = await attachOf(empty.deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.ok(text.startsWith(TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '图片数据无法解析'), text);
    assert.deepEqual(empty.calls.queued, []);
});

test('生成已停止：不再挂图；授权卡等待期间按下停止同样不算', async () => {
    const stoppedBefore = makeDeps({toolHalted: () => true});
    let text = await attachOf(stoppedBefore.deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.ok(text.startsWith(TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '生成已停止'), text);
    assert.deepEqual(stoppedBefore.calls.approvals, [], '停了就不该再弹读取授权卡');

    let halted = false;
    const stoppedDuring = makeDeps({
        toolHalted: () => halted,
        readPathWithApproval: async () => {
            halted = true;
            return {ok: true, path: IMAGE.path};
        },
    });
    text = await attachOf(stoppedDuring.deps)(shot(), TOOL, ROUTE, {}, ctxOf());
    assert.ok(text.startsWith(TEXT + '\n' + SCREENSHOT_NOT_ATTACHED + '生成已停止'), text);
    assert.deepEqual(stoppedDuring.calls.reads, []);
    assert.deepEqual(stoppedDuring.calls.queued, []);
});

test('只为已批准且实际入队的图像计算摘要', async () => {
    const digests: string[] = [];
    const ctx = {...ctxOf(), desktopImageDigest: (s: string) => digests.push(s)};
    await attachOf(makeDeps({readPathWithApproval: async () => ({ok:false})}).deps)(shot(), TOOL, ROUTE, {}, ctx);
    assert.equal(digests.length, 0);
    await attachOf(makeDeps().deps)(shot(), TOOL, ROUTE, {}, ctx);
    assert.equal(digests.length, 1);
    assert.match(digests[0], /^\d+\/-?\d+$/);
});

test('判定不过：文本原样返回，授权 / 读图 / 入队一次都不发生', async () => {
    const cases = [
        {name: '没有图', result: {text: 'ok', isError: false, image: null}},
        {name: '文字模型', entry: {modalities: {image: false}}},
        {name: '模型条目缺省', entry: undefined},
        {name: '带 save_path（存文件不是看画面）', input: {save_path: 'D:\\shots\\a.png'}},
        {name: '不是截图工具', tool: 'mcp__windows__Find', route: {server: 'windows', rawName: 'Find'}},
        {name: '别的 server 的同名工具', tool: 'mcp__other__Screenshot'},
        {name: '没有路由', route: null},
        {name: '没有会话', ctx: {}},
    ];
    for (const item of cases) {
        const {deps, calls} = makeDeps('entry' in item ? {entryOf: () => item.entry} : {});
        const text = await attachOf(deps)(item.result || shot(), item.tool || TOOL,
            'route' in item ? item.route : ROUTE, item.input || {}, item.ctx || ctxOf());
        assert.equal(text, (item.result || shot()).text, item.name);
        assert.deepEqual(calls.approvals, [], item.name);
        assert.deepEqual(calls.reads, [], item.name);
        assert.deepEqual(calls.queued, [], item.name);
    }
});
