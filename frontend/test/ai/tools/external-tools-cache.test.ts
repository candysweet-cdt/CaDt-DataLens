import test from 'node:test';
import assert from 'node:assert/strict';
import {createExternalToolsCache} from '../../../src/ai/tools/external-tools-cache.ts';

function controlledReads() {
    const replies: Array<(raw: unknown) => void> = [];
    const cache = createExternalToolsCache({read: () => new Promise(resolve => replies.push(resolve))});
    return {cache, replies};
}

test('默认配置与普通并发加载：共享同一次读取，所有 getter 都能读到新值', async () => {
    const {cache, replies} = controlledReads();
    const current = cache.current;
    assert.equal(current().bridgeMailboxEnabled, false);
    const a = cache.load(), b = cache.load();
    assert.equal(replies.length, 1);
    replies[0]({config: {bridgeMailboxEnabled: true, searchCount: 999}});
    assert.equal(await a, await b);
    assert.equal(current().bridgeMailboxEnabled, true);
    assert.equal(current().searchCount, 50);
    assert.equal(await cache.load(), current());
    assert.equal(replies.length, 1);
});

test('开关更新后的成功重读不能被旧读响应覆盖，也不能被旧 finally 清掉', async () => {
    const {cache, replies} = controlledReads();
    const old = cache.load();
    const latest = cache.refreshAfterWrite();
    replies[1]({bridgeMailboxEnabled: true});
    await latest;
    replies[0]({bridgeMailboxEnabled: false});
    await old;
    assert.equal(cache.current().bridgeMailboxEnabled, true);
    const changing = cache.load(true);
    const next = cache.load(true);
    replies[2]({searchCount: 20});
    await changing;
    const same = cache.load();
    assert.equal(replies.length, 4);
    replies[3]({searchCount: 30});
    assert.equal(await same, await next);
    assert.equal(cache.current().searchCount, 30);
});

test('首次同步抛错、异步失败均可重试，普通刷新容错，写后读显式传错', async () => {
    let n = 0;
    const cache = createExternalToolsCache({read: () => {
        n++;
        if (n === 1) throw new Error('not ready');
        if (n === 2 || n === 4 || n === 5) return Promise.reject(new Error('offline'));
        return Promise.resolve({searchCount: 20 + n});
    }});
    assert.equal((await cache.load()).searchCount, 10);
    assert.equal((await cache.load()).searchCount, 10);
    assert.equal((await cache.load()).searchCount, 23);
    assert.equal((await cache.load(true)).searchCount, 23);
    await assert.rejects(cache.refreshAfterWrite(), /offline/);
    assert.equal((await cache.load()).searchCount, 26);
});
