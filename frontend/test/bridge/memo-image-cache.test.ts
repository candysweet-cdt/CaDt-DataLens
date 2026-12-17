import test from 'node:test';
import assert from 'node:assert/strict';
import {createMemoImageCache} from '../../src/bridge/memo/memo-image-cache.ts';
import {createBridgeMemoView} from '../../src/bridge/memo/bridge-memo-view.ts';

test('同名图片隔离工作区；迟到的旧工作区结果不能回填，即使切回原路径', async () => {
    let workspace = '/work/A';
    let unread = true;
    let releaseOld: (value: string) => void = () => {};
    let entered: () => void = () => {};
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const cache = createMemoImageCache({
        workspace: () => workspace,
        root: async (scope, ws) => scope === 'workspace' ? ws + '/memo' : '/global/memo',
        read: async path => {
            if (unread && path.startsWith('/work/A/')) {
                unread = false;
                return new Promise<string>(resolve => { releaseOld = resolve; entered(); });
            }
            return path;
        },
    });
    const rel = 'img/same.png';
    const a = cache.read(cache.capture('workspace'), rel);
    await waiting;
    workspace = '/work/B';
    cache.invalidate('workspace');
    const b = cache.capture('workspace');
    assert.equal(await cache.read(b, rel), '/work/B/memo/img/same.png');
    workspace = '/work/A';
    cache.invalidate('workspace');
    const again = cache.capture('workspace');
    releaseOld('STALE A');
    assert.equal(await a, '');
    assert.equal(cache.get(again, rel), undefined);
    assert.equal(await cache.read(again, rel), '/work/A/memo/img/same.png');
    assert.equal(await cache.read(cache.capture('global'), rel), '/global/memo/img/same.png');
});

test('字节预算按最近访问淘汰；超大图片直接返回但不保留；删除引用立即释放', async () => {
    const reads: string[] = [];
    const cache = createMemoImageCache({
        workspace: () => '/work/A',
        root: async () => '/memo',
        read: async path => {
            reads.push(path);
            return path.endsWith('big.png') ? 'x'.repeat(400) : 'x'.repeat(35);
        },
    }, 560);
    const ctx = cache.capture('workspace');
    const a = 'img/a.png', b = 'img/b.png', c = 'img/c.png', big = 'img/big.png';
    assert.equal((await cache.read(ctx, a)).length, 35);
    await cache.read(ctx, b);
    await cache.read(ctx, a);
    await cache.read(ctx, c);
    assert.equal(cache.get(ctx, b), undefined);
    assert.equal(cache.get(ctx, a)?.length, 35);
    assert.equal(cache.get(ctx, c)?.length, 35);
    assert.equal((await cache.read(ctx, big)).length, 400);
    assert.equal(cache.get(ctx, big), undefined);
    assert.equal(cache.get(ctx, a)?.length, 35, '超限不能把尚有价值的已缓存项冲掉');
    cache.prune(ctx, new Set([c]));
    assert.equal(cache.get(ctx, a), undefined);
    assert.equal(cache.get(ctx, c)?.length, 35);
    assert.equal(reads.filter(path => path.endsWith(a)).length, 1);
});

test('同一张图在途去重；失效会取消回填，不会删掉新请求', async () => {
    const rel = 'img/same.png';
    const results: Array<(value: string) => void> = [];
    const cache = createMemoImageCache({
        workspace: () => '/work/A',
        root: async () => '/memo',
        read: () => new Promise<string>(resolve => { results.push(resolve); }),
    });
    const ctx = cache.capture('workspace');
    const before1 = cache.read(ctx, rel);
    const before2 = cache.read(ctx, rel);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(results.length, 1);
    cache.prune(ctx, new Set());
    const after = cache.read(ctx, rel);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(results.length, 2);
    results[0]('old');
    assert.equal(await before1, '');
    assert.equal(await before2, '');
    results[1]('new');
    assert.equal(await after, 'new');
    assert.equal(cache.get(ctx, rel), 'new');
});

test('便签图片文件在同工作区原路径替换：收到事件后读到新图，不在上次缓存中命中', async () => {
    const path = '/work/A/.cadt/memo/img/same.png';
    const rel = 'img/same.png';
    let payload = 'old';
    const calls: string[] = [];
    const view = createBridgeMemoView({
        workspaceFolder: '/work/A',
        backend: {
            MemoLoad: async () => JSON.stringify({
                data: JSON.stringify({blocks: [{id: 'b', items: [{id: 'i', images: [rel]}]}]}),
                mtimeMs: 1,
            }),
            ReadImageAsDataURL: async (p: string) => {
                calls.push(p);
                return payload;
            },
        },
    });
    const loadImage = async () => (await view.memoApi.list('workspace', {})).images[0]?.dataUrl;
    assert.equal(await loadImage(), 'old');
    assert.equal(await loadImage(), 'old');
    assert.deepEqual(calls, [path]);
    payload = 'new';
    view.memoOnWorkspaceEvent({paths: [path]});
    assert.equal(await loadImage(), 'new');
    assert.deepEqual(calls, [path, path]);
});
