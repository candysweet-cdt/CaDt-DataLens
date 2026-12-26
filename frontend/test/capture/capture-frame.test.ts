// capture-frame.test.ts：帧元数据契约与文件名提示（node:test，纯函数，无 DOM）。
// 标注图形的纯函数与绘制序列在 capture-shapes.test.ts，放大镜的在这里。
import test from 'node:test';
import assert from 'node:assert/strict';
import {failedStage, paintedStage, parseCaptureFrame, parseCaptureOwner} from '../../src/capture/capture-frame.ts';
import {captureFileHint} from '../../src/capture/capture-export.ts';
import {MAG_CELLS, MAG_SIZE_CSS, MAG_ZOOM, drawMagnifier, samplePixel} from '../../src/capture/capture-magnifier.ts';

// ── 帧元数据 ───────────────────────────────────────────────────────────────

test('parseCaptureFrame：合法载荷换算成帧元数据，副屏负原点原样保留', () => {
    assert.deepEqual(parseCaptureFrame({
        sessionId: 'abc', target: 'capture-2', url: '/__capture/0123abcd.png',
        x: -2560, y: -200, width: 2560.4, height: 1440.6, scale: 1.5,
    }), {
        sessionId: 'abc', target: 'capture-2', url: '/__capture/0123abcd.png', x: -2560, y: -200, width: 2560, height: 1441, scale: 1.5, restore: null,
    });
    // 缺省字段：会话 id 补空串，缩放比按 1，没有要恢复的选区
    assert.deepEqual(parseCaptureFrame({target: 'capture', url: '/__capture/ab12.png', x: 0, y: 0, width: 10, height: 10}),
        {sessionId: '', target: 'capture', url: '/__capture/ab12.png', x: 0, y: 0, width: 10, height: 10, scale: 1, restore: null});
});

test('parseCaptureFrame.restore：上次选区只认落在帧内的整数矩形；形状不对当没有（不钳制、不猜）', () => {
    const ok = {target: 'capture', url: '/__capture/ab12.png', x: 0, y: 0, width: 1000, height: 800};
    assert.deepEqual(parseCaptureFrame({...ok, restore: {x: 40, y: 30, width: 500, height: 320}})?.restore, {x: 40, y: 30, width: 500, height: 320});
    // 贴着右边与下边也算在帧内
    assert.deepEqual(parseCaptureFrame({...ok, restore: {x: 600, y: 400, width: 400, height: 400}})?.restore, {x: 600, y: 400, width: 400, height: 400});
    for (const bad of [
        null, undefined, 'x', 42, [],
        {}, {x: 1, y: 1},
        {x: 1.5, y: 1, width: 10, height: 10},               // 不是整数像素
        {x: 0, y: 0, width: 0, height: 10},                   // 没有面积
        {x: -1, y: 0, width: 10, height: 10},                 // 出了帧
        {x: 600, y: 400, width: 401, height: 400},            // 右边越界
        {x: 0, y: 0, width: 1000, height: 801},               // 下边越界
        {x: '0', y: 0, width: 10, height: 10},
    ]) {
        assert.equal(parseCaptureFrame({...ok, restore: bad})?.restore, null, JSON.stringify(bad));
    }
    // restore 形状不对不影响帧本身：载荷照常有效
    assert.equal(parseCaptureFrame({...ok, restore: 'garbage'})?.url, ok.url);
});

test('parseCaptureFrame：形状不对的载荷一律丢弃（事件载荷当不可信数据）', () => {
    const ok = {target: 'capture', url: '/__capture/ab12.png', x: 0, y: 0, width: 10, height: 10};
    for (const bad of [
        null, undefined, 'capture', 42,
        {...ok, target: ''},
        {...ok, url: 'http://evil.example/x.png'},
        {...ok, url: ''},
        // 帧路由只认 /__capture/<十六进制 token>.png 这一种形状
        {...ok, url: '//evil.example/__capture/ab12.png'},      // 协议相对地址
        {...ok, url: '/\\evil.example\\x.png'},                 // 反斜杠变体
        {...ok, url: '/__capture/../ab12.png'},                 // 上级目录
        {...ok, url: '/__capture/ab12.png?x=1'},                // 查询串
        {...ok, url: '/__capture/ab12.png/'},                   // 尾斜杠
        {...ok, url: '/__capture/ab12.bmp'},                    // 旧 BMP 扩展名不再接收
        {...ok, url: '/__capture/zz.png'},                      // 不是十六进制 token
        {...ok, x: 'a'}, {...ok, y: Number.NaN}, {...ok, width: 0}, {...ok, height: -1},
        {...ok, width: undefined},
    ]) {
        assert.equal(parseCaptureFrame(bad), null, JSON.stringify(bad));
    }
    // 非法缩放比不丢弃载荷，按 1
    assert.equal(parseCaptureFrame({...ok, scale: 0}).scale, 1);
    assert.equal(parseCaptureFrame({...ok, scale: 'x'}).scale, 1);
});

test('paintedStage / failedStage：带会话 id 的阶段串与 Go 的 PaintStage / FailStage 同形', () => {
    assert.equal(paintedStage('a1b2'), 'painted:a1b2');
    assert.equal(failedStage('a1b2'), 'failed:a1b2');
});

test('parseCaptureOwner：选区持有者广播只认带 sessionId 的字符串形状，空 owner 表示无人持有', () => {
    assert.deepEqual(parseCaptureOwner({sessionId: 'abc', owner: 'capture-2'}), {sessionId: 'abc', owner: 'capture-2'});
    assert.deepEqual(parseCaptureOwner({sessionId: 'abc', owner: ''}), {sessionId: 'abc', owner: ''});
    for (const bad of [
        null, undefined, 'capture', 42, [], {},
        {sessionId: '', owner: 'capture'},
        {sessionId: 7, owner: 'capture'},
        {sessionId: 'abc'},
        {sessionId: 'abc', owner: 5},
        {sessionId: 'abc', owner: null},
    ]) {
        assert.equal(parseCaptureOwner(bad), null, JSON.stringify(bad));
    }
});

test('captureFileHint：文件名提示带时间与尺寸', () => {
    assert.equal(captureFileHint(new Date(2026, 11, 20, 15, 30, 0), 800, 600), '截图 2026-12-20 153000 800×600');
    assert.equal(captureFileHint(new Date(2026, 0, 3, 9, 5, 7), 1, 1), '截图 2026-01-03 090507 1×1');
});

// ── 图形模型 ───────────────────────────────────────────────────────────────

// ── 放大镜 ─────────────────────────────────────────────────────────────────

test('放大镜：奇数格；网格以光标像素为中心；中心格描红框', () => {
    assert.equal(MAG_CELLS % 2, 1);
    assert.equal(MAG_SIZE_CSS, MAG_ZOOM * MAG_CELLS);
    assert.equal(MAG_SIZE_CSS, 88, '与 capture.css 里 .capture-magnifier-canvas 的边长一致');
    const calls: string[] = [];
    const image = {} as CanvasImageSource;
    const mag = {
        imageSmoothingEnabled: true, lineWidth: 0, strokeStyle: '',
        clearRect: (...n: number[]) => { calls.push('clearRect ' + n.join(' ')); },
        drawImage: (...n: unknown[]) => { calls.push('drawImage ' + n.slice(1).join(' ')); },
        beginPath: () => { calls.push('beginPath'); },
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke: () => { calls.push('stroke'); },
        strokeRect: (...n: number[]) => { calls.push('strokeRect ' + n.join(' ')); },
    } as unknown as CanvasRenderingContext2D;
    drawMagnifier(mag, image, {x: 100.7, y: 40.2});
    assert.deepEqual(calls.slice(0, 3), ['clearRect 0 0 88 88', 'drawImage 95 35 11 11 0 0 88 88', 'beginPath'],
        '取光标所在像素（向下取整）四周各 5 个像素');
    assert.equal(mag.imageSmoothingEnabled, false, '像素格要锐利');
    assert.equal(calls[calls.length - 1], 'strokeRect 40.5 40.5 7 7', '最后描中心格');
});

test('samplePixel：色值直接取自冻结帧的光标像素，不读画了网格线与红框的放大镜画布', () => {
    const image = {} as CanvasImageSource;
    const calls: unknown[][] = [];
    const scratch = {
        clearRect: () => undefined,
        drawImage: (...n: unknown[]) => { calls.push(n); },
        getImageData: (...n: number[]) => { calls.push(n); return {data: [10, 20, 30, 0]}; },
    } as unknown as CanvasRenderingContext2D;
    assert.deepEqual(samplePixel(scratch, image, {x: 100.7, y: 40.2}), {r: 10, g: 20, b: 30});
    assert.deepEqual(calls, [[image, 100, 40, 1, 1, 0, 0, 1, 1], [0, 0, 1, 1]],
        '从帧的 (100, 40) 取 1×1 画进暂存画布，再读回那一个像素');
    // 取不了色（暂存画布被判跨源污染）只是不报色值，不抛错
    const broken = {
        clearRect: () => undefined,
        drawImage: () => { throw new Error('SecurityError'); },
        getImageData: () => ({data: []}),
    } as unknown as CanvasRenderingContext2D;
    assert.equal(samplePixel(broken, image, {x: 1, y: 1}), null);
    const empty = {...scratch, getImageData: () => ({data: []})} as unknown as CanvasRenderingContext2D;
    assert.equal(samplePixel(empty, image, {x: 1, y: 1}), null, '读不到 4 个字节时不报色值');
});
