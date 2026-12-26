// capture-share.test.ts：主窗口接收截图的两个入口（node:test）——发给 AI 输入区、以图片标签页打开。
// 钉住三件事：载荷先过形状校验（token 与 URL 必须对得上）、发给 AI 的图取完就释放而图片标签页的
// 图由标签页自己释放、两种 token 各走各的入口。DOM 相关的 FileReader / fetch 用最小桩。
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSharedImage, receiveCaptureForAI, receiveCaptureImage, type CaptureShareDeps} from '../../src/shell/windows/capture-share.ts';

/** 记录调用的依赖：释放 / 取图 / 附加 / 开标签 / 提示都各记一笔。 */
function harness(options: {attach?: boolean; opened?: unknown; fetchOK?: boolean} = {}): {deps: CaptureShareDeps; calls: Record<string, unknown[]>} {
    const calls: Record<string, unknown[]> = {release: [], fetch: [], attach: [], open: [], flash: []};
    const deps: CaptureShareDeps = {
        // 只用到释放这一个绑定：桩按整份 Backend 的形状转型。
        backend: {ScreenCaptureReleaseImage: async (token) => { calls.release.push(token); }} as unknown as CaptureShareDeps['backend'],
        attachToAI: (name, dataURL) => {
            calls.attach.push([name, dataURL]);
            return options.attach !== false;
        },
        openImageTab: (image) => {
            calls.open.push(image);
            return 'opened' in options ? options.opened : {id: 'doc'};
        },
        flash: (message, isError) => { calls.flash.push([message, isError]); },
    };
    (globalThis as any).fetch = async (url: string, init: RequestInit) => {
        calls.fetch.push([url, init]);
        return {ok: options.fetchOK !== false, status: 200, blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])])};
    };
    (globalThis as any).FileReader = class {
        result: string | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL(blob: Blob): void {
            blob.arrayBuffer().then(() => {
                this.result = 'data:image/png;base64,iVBORw==';
                this.onload?.();
            });
        }
    };
    return {deps, calls};
}

const AI = {token: 'ai0123abcd', name: '截图 2026-12-26 153000.png', url: '/__capture/ai0123abcd.png', width: 800, height: 600};
const IMG = {token: 'img0123abcd', name: '截图 2026-12-26 153001.png', url: '/__capture/img0123abcd.png', width: 800, height: 600};

test('parseSharedImage：token 与 URL 必须对得上，前缀只认 ai / img + 十六进制', () => {
    assert.deepEqual(parseSharedImage(AI), AI);
    assert.deepEqual(parseSharedImage(IMG), IMG);
    // 名字缺了给个默认；尺寸不是正整数就当未知（0），不让 NaN 混进去。
    assert.deepEqual(parseSharedImage({token: 'ai1', url: '/__capture/ai1.png'}), {token: 'ai1', name: '截图', url: '/__capture/ai1.png', width: 0, height: 0});
    assert.equal(parseSharedImage({...AI, width: -5, height: Number.NaN})?.width, 0);
    for (const bad of [
        null, undefined, 'x', 42, [],
        {...AI, url: '/__capture/ai0123abce.png'},               // URL 指向别的 token
        {...AI, url: 'https://evil.example/__capture/ai0123abcd.png'},
        {...AI, url: '/__capture/ai0123abcd.png?x=1'},
        {...AI, token: 'pin0123abcd', url: '/__capture/pin0123abcd.png'},  // 贴图不是共享图
        {...AI, token: 'aiZZZ', url: '/__capture/aiZZZ.png'},    // 不是十六进制
        {...AI, token: ''},
    ]) {
        assert.equal(parseSharedImage(bad), null, JSON.stringify(bad));
    }
});

test('发给 AI：取图 → 作为图片附件进输入区 → 释放内存仓里的图（不自动发送）', async () => {
    const {deps, calls} = harness();
    await receiveCaptureForAI(deps, AI);
    assert.deepEqual(calls.fetch, [[AI.url, {cache: 'no-store'}]], '只认事件里带来的路由地址');
    assert.deepEqual(calls.attach, [[AI.name, 'data:image/png;base64,iVBORw==']]);
    assert.deepEqual(calls.release, [AI.token], '取完就让 Go 放掉这份');
    assert.deepEqual(calls.flash, []);
});

test('发给 AI：面板不可用或取图失败时说一声，图照样释放', async () => {
    const noPanel = harness({attach: false});
    await receiveCaptureForAI(noPanel.deps, AI);
    assert.equal(noPanel.calls.release.length, 1, '失败了也要释放');
    assert.equal(noPanel.calls.flash.length, 1);
    assert.match(String(noPanel.calls.flash[0][0]), /AI 面板不可用/);
    assert.equal(noPanel.calls.flash[0][1], true);

    const badRoute = harness({fetchOK: false});
    await receiveCaptureForAI(badRoute.deps, AI);
    assert.match(String(badRoute.calls.flash[0][0]), /取图路由返回/);
    assert.deepEqual(badRoute.calls.attach, [], '没取到图不去碰输入区');
    assert.deepEqual(badRoute.calls.release, [AI.token]);
});

test('发给 AI：坏载荷与「应用内打开」的图都不认，什么也不发生', async () => {
    const {deps, calls} = harness();
    for (const bad of [null, {...IMG, url: '/__capture/other.png'}, {...AI, token: 'imgffff', url: '/__capture/imgffff.png'}]) {
        await receiveCaptureForAI(deps, bad);
    }
    assert.deepEqual(calls, {release: [], fetch: [], attach: [], open: [], flash: []});
});

test('在应用内打开：直接开图片标签页；图由标签页自己释放，接收端不动', () => {
    const {deps, calls} = harness();
    receiveCaptureImage(deps, IMG);
    assert.deepEqual(calls.open, [IMG]);
    assert.deepEqual(calls.release, [], '视图里的 <img> 是异步取图的，这里一释放它就 404 了');
    assert.deepEqual(calls.fetch, [], '接收端不自己取图');
    assert.deepEqual(calls.flash, []);
    // 没有内容区可开：提示，不抛。
    const none = harness({opened: null});
    receiveCaptureImage(none.deps, IMG);
    assert.equal(none.calls.flash.length, 1);
    // 「发给 AI」的图与坏载荷不归它管。
    receiveCaptureImage(deps, AI);
    receiveCaptureImage(deps, null);
    assert.equal(calls.open.length, 1);
});
