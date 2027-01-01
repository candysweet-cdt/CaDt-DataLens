import test from 'node:test';
import assert from 'node:assert/strict';
import {createExternalDocSync, type WatchedDocument} from '../../src/editor/engine/external-doc-sync.ts';

function rig(context: {mock: {timers: {enable: Function; tick: (ms: number) => void}}}) {
    context.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
    const tick = async (ms: number) => {
        context.mock.timers.tick(ms);
        for (let i = 0; i < 8; ++i) await Promise.resolve();
    };
    const file = (path: string, name: string) => ({path, name, diskMtime: '1', diskVersion: 'base'} as WatchedDocument);
    const a = file('D:\\old\\main.md', 'main.md');
    const b = file('D:/other/second.md', 'second.md');
    const docs = [a, b];
    const active = a;
    const visible = new Set([a, b]);
    const stat: {exists: boolean; mtime: string; version?: string; size?: number} = {exists: true, mtime: '1'};
    const visits: string[] = [], reads: string[] = [], marks: string[] = [], subscriptions: string[][] = [];
    const sync = createExternalDocSync({
        docs: () => docs, active: () => active, visible: doc => visible.has(doc),
        backend: () => ({
            GetFileStat: async path => { visits.push(path); return {...stat}; },
            GetFileStatVersion: async path => { visits.push('version:' + path); return {...stat, version: stat.version || 'next'}; },
            WatchEditorDirectories: async dirs => { subscriptions.push(dirs.slice()); },
        }),
        reload: async doc => { reads.push(doc.name); return true; },
        mark: doc => { marks.push(doc.name); },
        flash: () => {},
    });
    return {tick, docs, a, b, stat, visible, reads, visits, marks, subscriptions, file, sync};
}

test('独立文件、旧工作区与另一可见分栏：按路径精确匹配，同 mtime 事件照样核对快照', async t => {
    const r = rig(t); t.after(r.sync.dispose);
    r.sync.syncDirectories();
    await r.tick(80);
    assert.deepEqual(r.subscriptions, [['D:/old', 'D:/other']]);
    r.sync.handle({root: 'd:\\OLD', paths: ['MAIN.md', '.tmp']});
    r.sync.handle({root: 'D:/Other/', paths: ['second.md']});
    r.sync.handle({root: 'D:/outside', overflow: true});
    await r.tick(220); await r.tick(0);
    assert.deepEqual(r.reads, ['main.md', 'second.md']);
    assert.equal(r.visits.length, 2);
});

test('图内引用仅收到变更信号，不主动读取源码或重载',async t=>{
    const r=rig(t);t.after(r.sync.dispose)
    const pending:string[]=[]
    r.a.mapSourceSignal=(_root,paths)=>pending.push(...paths)
    r.sync.handle({root:'D:/Code',paths:['src/main.ts']})
    await r.tick(300)
    assert.deepEqual(pending,['d:/code/src/main.ts'])
    assert.deepEqual(r.reads,[])
    assert.deepEqual(r.visits,[])
})

test('脏缓冲、IME 和未提交单元格：只核对版本，不重载', async t => {
    const r = rig(t);t.after(r.sync.dispose);
    for (const flag of ['dirty', 'composing', 'csvPendingCell'] as const) {
        r.a[flag] = true;
        r.sync.handle({root: 'D:/old', paths: ['main.md']});
        await r.tick(700);
        assert.equal(r.a.staleOnDisk, true);
        r.a[flag] = false;
    }
    assert.equal(r.reads.length, 0);
    assert.equal(r.visits.filter(p => p.startsWith('version:')).length, 3);
    r.visits.length = 0;
    r.a.saveInFlight = new Promise(() => {});
    r.sync.handle({root: 'D:/old', paths: ['main.md']});
    r.sync.handle({root: 'D:/other', paths: ['second.md']});
    await r.tick(220); await r.tick(0);
    assert.deepEqual(r.reads, ['second.md'], '一份长期未完成的保存不能阻塞别的文档');
});

test('普通隐藏标签只标记、激活补检查；目录移走不猜测新路径', async t => {
    const r = rig(t);t.after(r.sync.dispose);
    r.visible.delete(r.b);
    r.sync.handle({root: 'D:/', paths: ['other', 'new']});
    await r.tick(220);
    assert.equal(r.b.staleOnDisk, true);
    assert.deepEqual(r.reads, []);
    r.visible.add(r.b);
    r.sync.refresh(r.b);
    await r.tick(700);
    assert.deepEqual(r.reads, ['second.md']);
    r.stat.exists = false;
    r.sync.handle({root: 'D:/', paths: ['old']});
    await r.tick(220);
    assert.equal(r.a.missingOnDisk, undefined, '原子写窗口内的短暂消失不能立即当成删除');
    await r.tick(380);
    assert.equal(r.a.missingOnDisk, true);
    assert.equal(r.a.path, 'D:\\old\\main.md');
    assert.deepEqual(r.reads, ['second.md']);
});

test('持续事件有最大等待、命中路径去重、完全空闲不轮询', async t => {
    const r = rig(t);t.after(r.sync.dispose);
    for (let i = 0; i < 40; i++) {
        r.sync.handle({root: 'D:/old', paths: ['main.md', 'main.md']});
        await r.tick(20);
    }
    assert.equal(r.reads.length, 1, '连续写入期间已有一轮读盘，不能无限防抖');
    await r.tick(850);
    assert.equal(r.reads.length, 2);
    const count = r.visits.length;
    await r.tick(10_000);
    assert.equal(r.visits.length, count);
});

test('目录上限、同父目录去重、关闭最后一份归并移除、销毁取消待办', async t => {
    const r = rig(t);t.after(r.sync.dispose);
    for (let i = 0; i < 40; i++) {
        r.docs.push(r.file('D:/folder' + i + '/f1.md', 'f1'));
        r.docs.push(r.file('D:/folder' + i + '/f2.md', 'f2'));
    }
    r.sync.syncDirectories(); await r.tick(80);
    r.sync.syncDirectories(); await r.tick(80);
    assert.equal(r.subscriptions.length, 1);
    assert.equal(r.subscriptions[0].length, 16);
    assert.equal(new Set(r.subscriptions[0]).size, 16);
    r.docs.splice(0); r.sync.syncDirectories(); await r.tick(80);
    assert.deepEqual(r.subscriptions[1], []);
    r.docs.push(r.a);
    r.sync.handle({root: 'D:/old', paths: ['main.md']});
    r.sync.dispose();
    await r.tick(1000);
    assert.deepEqual(r.reads, []);
});

test('大外部文件只提示，不在后台读全文件或解码', async t => {
    const r = rig(t); t.after(r.sync.dispose);
    r.stat.mtime = '2';
    r.stat.size = 40 * 1024 * 1024;
    r.sync.handle({root: 'D:/old', paths: ['main.md']});
    await r.tick(220);
    assert.deepEqual(r.visits, [r.a.path]);
    assert.deepEqual(r.reads, []);
    assert.equal(r.a.staleOnDisk, true);
});
