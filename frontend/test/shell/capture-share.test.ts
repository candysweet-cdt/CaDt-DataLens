// capture-share.test.ts：主窗口接收截图的两个入口（node:test）——发给 AI 输入区、以图片标签页打开。
// 钉住四件事：载荷先过形状校验（token 与 URL 必须对得上）、两条入口都是取完就让 Go 释放、
// 图片标签页拿到的是页面自己的副本地址（blob:）而开不了标签页时副本被撤销、两种 token 各走各的入口。
// DOM 相关的 FileReader / fetch 用最小桩，测完恢复全局。
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {parseSharedImage, receiveCaptureForAI, receiveCaptureImage, type CaptureShareDeps} from '../../src/shell/windows/capture-share.ts';

const originalFetch = (globalThis as any).fetch;
const originalFileReader = (globalThis as any).FileReader;
const originalRevoke = URL.revokeObjectURL;
after(() => {
    (globalThis as any).fetch = originalFetch;
    (globalThis as any).FileReader = originalFileReader;
    URL.revokeObjectURL = originalRevoke;
});

/** 记录调用的依赖：释放 / 取图 / 附加 / 开标签 / 提示 / 撤销副本都各记一笔。 */
function harness(options: {attachProblem?: string | null; opened?: unknown; fetchOK?: boolean; openThrows?: boolean} = {}): {deps: CaptureShareDeps; calls: Record<string, unknown[]>} {
    const calls: Record<string, unknown[]> = {release: [], fetch: [], attach: [], open: [], flash: [], revoke: []};
    const deps: CaptureShareDeps = {
        // 只用到释放这一个绑定：桩按整份 Backend 的形状转型。
        backend: {ScreenCaptureReleaseImage: async (token) => { calls.release.push(token); }} as unknown as CaptureShareDeps['backend'],
        attachToAI: (name, dataURL) => {
            calls.attach.push([name, dataURL]);
            return 'attachProblem' in options ? options.attachProblem : null;
        },
        openImageTab: (image) => {
            calls.open.push(image);
            if (options.openThrows) throw new Error('内容区没就绪');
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
    // 每次都从真的 revoke 包起：多次建桩不会层层嵌套，把撤销记到别人的账上。
    URL.revokeObjectURL = originalRevoke;
    URL.revokeObjectURL = (url: string) => { calls.revoke.push(url); originalRevoke(url); };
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

test('发给 AI：宿主给出的原因原样提示（面板不可用 / 群聊视图），图照样释放', async () => {
    const noPanel = harness({attachProblem: 'AI 面板不可用（悬浮窗口模式请先把面板停靠回主窗口）'});
    await receiveCaptureForAI(noPanel.deps, AI);
    assert.equal(noPanel.calls.release.length, 1, '失败了也要释放');
    assert.equal(noPanel.calls.flash.length, 1);
    assert.match(String(noPanel.calls.flash[0][0]), /截图没能发给 AI：AI 面板不可用/);
    assert.equal(noPanel.calls.flash[0][1], true);

    const group = harness({attachProblem: '群聊视图暂不支持图片附件：切回普通会话后再发'});
    await receiveCaptureForAI(group.deps, AI);
    assert.match(String(group.calls.flash[0][0]), /群聊视图暂不支持图片附件/);
    assert.deepEqual(group.calls.release, [AI.token]);
});

test('发给 AI：取图失败时说一声，不碰输入区，图照样释放', async () => {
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
    assert.deepEqual(calls, {release: [], fetch: [], attach: [], open: [], flash: [], revoke: []});
});

test('在应用内打开：取图成页面自己的副本 → 立即让 Go 释放 → 带副本地址开标签页', async () => {
    const {deps, calls} = harness();
    await receiveCaptureImage(deps, IMG);
    assert.deepEqual(calls.fetch, [[IMG.url, {cache: 'no-store'}]], '只认事件里带来的路由地址');
    assert.equal(calls.open.length, 1);
    const opened = calls.open[0] as {token: string; name: string; src: string; width: number; height: number; url?: string};
    assert.equal(opened.token, IMG.token, 'token 留着做标签页去重的身份');
    assert.equal(opened.name, IMG.name);
    assert.equal(opened.width, 800);
    assert.equal(opened.height, 600);
    assert.match(opened.src, /^blob:/, '标签页拿的是 blob: 副本地址，不是内存仓的路由');
    assert.equal(opened.url, undefined, '取图用的路由不外传');
    assert.deepEqual(calls.release, [IMG.token], 'Go 那份取完就释放，不为开着的标签页留着');
    assert.deepEqual(calls.revoke, [], '标签页开着时副本不能被撤销');
    assert.deepEqual(calls.flash, []);
});

test('在应用内打开：没有内容区可开就撤销副本并提示；取图失败不开标签页，图照样释放', async () => {
    const none = harness({opened: null});
    await receiveCaptureImage(none.deps, IMG);
    assert.equal(none.calls.open.length, 1);
    assert.equal(none.calls.revoke.length, 1, '开不了标签页：副本要撤销，否则这份字节一直占着');
    assert.match(String(none.calls.revoke[0]), /^blob:/);
    assert.equal(none.calls.flash.length, 1);
    assert.deepEqual(none.calls.release, [IMG.token]);

    const badRoute = harness({fetchOK: false});
    await receiveCaptureImage(badRoute.deps, IMG);
    assert.deepEqual(badRoute.calls.open, [], '没取到图不开空标签页');
    assert.deepEqual(badRoute.calls.revoke, []);
    assert.match(String(badRoute.calls.flash[0][0]), /截图没能打开：取图路由返回/);
    assert.deepEqual(badRoute.calls.release, [IMG.token], '取不到也释放');
});

test('在应用内打开：开标签页时出错也说一声并撤销副本，不留未处理的异常，图照样释放', async () => {
    const boom = harness({openThrows: true});
    await receiveCaptureImage(boom.deps, IMG);   // 不该抛出去
    assert.equal(boom.calls.open.length, 1);
    assert.equal(boom.calls.revoke.length, 1, '标签页没接住这份副本：撤销它');
    assert.match(String(boom.calls.flash[0][0]), /截图没能打开：内容区没就绪/);
    assert.equal(boom.calls.flash[0][1], true);
    assert.deepEqual(boom.calls.release, [IMG.token]);
});

test('在应用内打开：「发给 AI」的图与坏载荷不归它管', async () => {
    const {deps, calls} = harness();
    await receiveCaptureImage(deps, AI);
    await receiveCaptureImage(deps, null);
    assert.deepEqual(calls, {release: [], fetch: [], attach: [], open: [], flash: [], revoke: []});
});
