// ai-tool-media-snapshot.test.ts：工具图片队列 + 守卫执行前后指纹采集（ai/chat/ai-tool-media-snapshot.ts）。
// 覆盖四件容易坏的事：① 队列只在 flush 时挂上消息并落盘（提前 push 会被 OpenAI 拒收整轮）；
// ② 采集同时看得见队列增量与直接 push 的消息增量，且只读不消费（flush 照常把队列挂上）；
// ③ 页面状态只对 browser_* / hidden_browser_read 取，无标签 / 查询失败一律降级为 null；
// ④ 无会话时 begin/attach 不抛错、返回空指纹（守卫按旧口径记账）。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIToolMedia} from '../../../src/ai/chat/ai-tool-media-snapshot.ts';

function makeMedia(browserState?: (tabId: any) => any) {
    const persisted: number[] = [];
    const media = createAIToolMedia({
        persist: () => persisted.push(Date.now()),
        browserState: browserState || (() => null),
    });
    return {media, persisted};
}

test('队列：queue 不立即进 messages，flush 才挂上并落盘一次', () => {
    const {media, persisted} = makeMedia();
    const session: any = {messages: []};
    media.queue(session, {role: 'user', images: [{mime: 'image/png', data: 'a'}]});
    media.queue(session, {role: 'user', images: [{mime: 'image/png', data: 'b'}]});
    assert.equal(session.messages.length, 0, '批次结束前不许 push（会插在 tool_calls 与 tool 结果之间）');
    assert.equal(persisted.length, 0);
    assert.equal(media.flush(session), 2);
    assert.equal(session.messages.length, 2);
    assert.equal(persisted.length, 1, 'flush 后必须落盘');
    assert.equal(media.flush(session), 0, '队列已清空，重复 flush 不重复挂');
    assert.equal(persisted.length, 1);
});

test('队列：空会话 / 空消息直接忽略，flush 无队列返回 0 不落盘', () => {
    const {media, persisted} = makeMedia();
    media.queue(null, {role: 'user'});
    media.queue({messages: []}, null);
    assert.equal(media.flush({messages: []}), 0);
    assert.equal(media.flush(null), 0);
    assert.equal(persisted.length, 0);
});

test('采集：队列增量与直接 push 的消息增量都要看见，且只读不消费', async () => {
    const {media} = makeMedia();
    const session: any = {messages: [{role: 'assistant', content: '旧消息'}]};
    const base = media.begin(session);
    const queued = {role: 'user', images: [{mime: 'image/png', data: 'q'}]};
    const pushed = {role: 'user', images: [{mime: 'image/png', data: 'p'}]};
    media.queue(session, queued);          // read_image 走队列
    session.messages.push(pushed);         // browser_screenshot / app_control 直接 push
    const [attached] = await media.attach('browser_screenshot', base);
    assert.deepEqual(attached, [queued, pushed], '两条落点都要采集，且只取基线之后的增量');
    assert.equal(session.messages.length, 2, '采集只读，不许改动会话消息');
    assert.equal(media.flush(session), 1, '队列未被消费，flush 照常挂上');
    assert.equal(session.messages.length, 3);
});

test('采集：基线之前已有的消息不算增量', async () => {
    const {media} = makeMedia();
    const session: any = {messages: [{role: 'assistant', content: 'a'}, {role: 'assistant', content: 'b'}]};
    const base = media.begin(session);
    const [attached] = await media.attach('read_image', base);
    assert.deepEqual(attached, []);
});

test('采集：无会话时 begin/attach 不抛错，返回空指纹', async () => {
    const {media} = makeMedia();
    const base = media.begin(null);
    const [attached, page] = await media.attach('browser_click', base);
    assert.deepEqual(attached, []);
    assert.equal(page, null);
});

test('页面状态：只对 browser_* 与 hidden_browser_read 取，其它工具零查询', async () => {
    const calls: any[] = [];
    const {media} = makeMedia(async (tabId: any) => {
        calls.push(tabId);
        return {title: 'T', url: 'https://example.com'};
    });
    const session: any = {messages: [], browserTabId: 'tab-1'};
    const base = media.begin(session);
    const [, readPage] = await media.attach('read_file', base);
    const [, clickPage] = await media.attach('browser_click', base);
    const [, hiddenPage] = await media.attach('hidden_browser_read', base);
    assert.equal(readPage, null, '非浏览器工具不许白加一次状态查询');
    assert.deepEqual(calls, ['tab-1', 'tab-1'], '只有两个浏览器工具查询了状态');
    assert.deepEqual(clickPage, {title: 'T', url: 'https://example.com'});
    assert.deepEqual(hiddenPage, {title: 'T', url: 'https://example.com'});
});

test('页面状态：无标签返回 null 不查询；查询抛错也降级为 null（不弄坏工具执行）', async () => {
    const calls: any[] = [];
    const {media} = makeMedia(async (tabId: any) => {
        calls.push(tabId);
        throw new Error('桥挂了');
    });
    const noTab: any = {messages: []};
    const [, noTabPage] = await media.attach('browser_click', media.begin(noTab));
    assert.equal(noTabPage, null);
    assert.deepEqual(calls, [], '没有标签就不查询');
    const withTab: any = {messages: [], browserTabId: 'tab-2'};
    const [, failedPage] = await media.attach('browser_click', media.begin(withTab));
    assert.equal(failedPage, null, '状态查不到按无指纹记账');
    assert.deepEqual(calls, ['tab-2']);
});

test('页面状态：状态对象缺字段时归一为空串（签名口径稳定）', async () => {
    const {media} = makeMedia(async () => ({}));
    const session: any = {messages: [], browserTabId: 'tab-3'};
    const [, page] = await media.attach('browser_navigate', media.begin(session));
    assert.deepEqual(page, {title: '', url: ''});
});
