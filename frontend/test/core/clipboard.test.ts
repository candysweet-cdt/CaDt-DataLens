// test/core/clipboard.test.ts：core/clipboard.js 的降级顺序（先 Go 绑定，再 Web API）与粘贴文件快照。
// 顺序是契约：WebView2 里 Web API 在窗口失焦时会被拒，只走 Web API = 用户点了复制没反应。
import test from 'node:test';
import assert from 'node:assert/strict';

const {copyTextToClipboard, snapshotPasteFiles, isPastedFiles} = await import('../../src/core/clipboard.ts');

function installClipboard(impl) {
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {clipboard: {writeText: impl}},
    });
}

test('优先走 Go 绑定：成功时不再碰 Web API', async () => {
    let webCalls = 0;
    installClipboard(async () => {
        webCalls++;
    });
    const calls = [];
    // goCopy 契约是 void（返回值被忽略）→ 用块体避免返回 number
    const ok = await copyTextToClipboard('文本', {goCopy: (value) => { calls.push(value); }});
    assert.equal(ok, true);
    assert.deepEqual(calls, ['文本']);
    assert.equal(webCalls, 0);
});

test('Go 绑定抛错（老版本 / IPC 失败）时退 Web API', async () => {
    const written = [];
    installClipboard(async (value) => written.push(value));
    const ok = await copyTextToClipboard('x', {
        goCopy: () => {
            throw new Error('no binding');
        },
    });
    assert.equal(ok, true);
    assert.deepEqual(written, ['x']);
});

test('没有 Go 绑定时直接走 Web API', async () => {
    const written = [];
    installClipboard(async (value) => written.push(value));
    assert.equal(await copyTextToClipboard('y'), true);
    assert.deepEqual(written, ['y']);
});

test('Web API 拒绝（未聚焦 / 无权限）时返回 false，不抛错', async () => {
    installClipboard(async () => {
        throw new Error('NotAllowedError');
    });
    assert.equal(await copyTextToClipboard('z'), false);
});

test('Web API 缺失（老 WebView）时返回 false', async () => {
    Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {}});
    assert.equal(await copyTextToClipboard('z'), false);
});

test('文本全部失败返回 false；空文本直接 false（不清用户剪贴板）', async () => {
    installClipboard(async () => {
        throw new Error('denied');
    });
    assert.equal(await copyTextToClipboard('', {goCopy: () => {}}), false);
    assert.equal(await copyTextToClipboard(null), false);
    // 非字符串入参是被测点 → 放宽形参
    assert.equal(await copyTextToClipboard(0 as any), false); // 0 也按「空」处理，与调用方旧判断一致
});

test('非字符串入参按字符串写入', async () => {
    const written = [];
    installClipboard(async (value) => written.push(value));
    assert.equal(await copyTextToClipboard(42 as any), true);
    assert.deepEqual(written, ['42']);
});

// ---------- 粘贴事件的文件快照（同步取、异步用） ----------
// 契约：DataTransfer 只在 paste 处理器的同步阶段有效，处理器里一旦 await（回读系统剪贴板
// 文件列表等），items 就被清空。所以入口必须先 snapshotPasteFiles 再 await。

function fakeFile(name: string, type: string) {
    return {name, type};
}

function fakeItem(kind: string, type: string, file: any) {
    return {kind, type, getAsFile: () => file};
}

test('snapshotPasteFiles：图片 / 视频分拣，文本项与取不到 File 的项一律丢弃', () => {
    const png = fakeFile('a.png', 'image/png');
    const mp4 = fakeFile('b.mp4', 'video/mp4');
    const data = {
        items: [
            fakeItem('file', 'image/png', png),
            fakeItem('file', 'video/mp4', mp4),
            fakeItem('string', 'text/plain', null),
            fakeItem('file', 'text/plain', fakeFile('c.txt', 'text/plain')),
            fakeItem('file', 'image/webp', null),
        ],
    };
    const snap = snapshotPasteFiles(data);
    assert.deepEqual(snap.images, [png]);
    assert.deepEqual(snap.videos, [mp4]);
});

test('snapshotPasteFiles：item.type 为空时回落 file.type', () => {
    const png = fakeFile('a.png', 'image/png');
    const snap = snapshotPasteFiles({items: [fakeItem('file', '', png)]});
    assert.deepEqual(snap.images, [png]);
    // 两者都空：不猜类型，按非媒体跳过
    assert.deepEqual(snapshotPasteFiles({items: [fakeItem('file', '', fakeFile('x', ''))]}), {images: [], videos: []});
});

test('snapshotPasteFiles：快照与 DataTransfer 解耦（事件结束后 items 清空也不影响）', () => {
    const png = fakeFile('a.png', 'image/png');
    const data: any = {items: [fakeItem('file', 'image/png', png)]};
    const snap = snapshotPasteFiles(data);
    data.items = []; // 模拟 paste 事件结束后浏览器清空 DataTransfer
    assert.deepEqual(snap.images, [png], '快照必须留住 File，否则复制图片后粘贴整批丢');
});

test('snapshotPasteFiles：形状不对（null / 无 items）返回空快照', () => {
    assert.deepEqual(snapshotPasteFiles(null), {images: [], videos: []});
    assert.deepEqual(snapshotPasteFiles({}), {images: [], videos: []});
    assert.deepEqual(snapshotPasteFiles({items: null}), {images: [], videos: []});
});

test('isPastedFiles：只认快照，不误判活 DataTransfer', () => {
    assert.equal(isPastedFiles({images: [], videos: []}), true);
    assert.equal(isPastedFiles({items: [], files: []}), false, '活 DataTransfer 没有 images/videos');
    assert.equal(isPastedFiles(null), false);
});
