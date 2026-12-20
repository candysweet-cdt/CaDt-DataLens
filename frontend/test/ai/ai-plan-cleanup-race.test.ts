// 计划清理并发回归：实际 pane、复选框及 modal 在狭义 DOM 桩上运行；后端只记录请求，不读写文件。
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createSettingsPanePlanCleanup} from '../../src/settings/panes/settings-pane-plan-cleanup.ts';
import * as planCleanup from '../../src/ai/core/plan-cleanup.ts';
import type {ConfirmDialogFn} from '../../src/types/dialogs.d.ts';

class TestNode extends EventTarget {
    id = '';
    className = '';
    disabled = false;
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    children: TestNode[] = [];
    parent: TestNode | null = null;
    text = '';
    style = new Map<string, string>();
    classList = {
        contains: (name: string) => this.className.split(/\s+/).includes(name),
        add: (name: string) => { if (!this.classList.contains(name)) this.className += ' ' + name; },
        remove: (name: string) => { this.className = this.className.split(/\s+/).filter(c => c !== name).join(' '); },
    };
    readonly tag: string;
    constructor(tag: string) {
        super();
        this.tag = tag;
        const style = this.style;
        Object.assign(style, {
            setProperty: (name: string, value: string) => style.set(name, value),
            getPropertyValue: (name: string) => style.get(name) || '',
            removeProperty: (name: string) => style.delete(name),
        });
    }
    get textContent(): string { return this.text + this.children.map(child => child.textContent).join(''); }
    set textContent(text: string) { this.text = text; this.replaceChildren(); }
    get isConnected(): boolean { return this.tag === 'body' || !!this.parent?.isConnected; }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    appendChild(child: TestNode) { child.parent = this; this.children.push(child); return child; }
    append(...children: TestNode[]) { for (const child of children) this.appendChild(child); }
    replaceChildren(...children: TestNode[]) {
        for (const child of this.children) child.parent = null;
        this.children = [];
        this.append(...children);
    }
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
        this.parent = null;
    }
    descendants(): TestNode[] { return this.children.flatMap(child => [child, ...child.descendants()]); }
    querySelector(selector: string) {
        return this.descendants().find(node => selector.startsWith('.') && node.classList.contains(selector.slice(1))) || null;
    }
    contains(target: TestNode) { return this === target || this.descendants().includes(target); }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    focus() {}
}

function installGlobal(t: TestContext, key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {value, configurable: true});
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
    });
}

function deferred<T>() {
    let resolve: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return {promise, resolve};
}

const file = (name: string) => ({name, mtimeMs: 123, size: 32});
type PlanFile = ReturnType<typeof file>;
type Scan = {root: string; wait: ReturnType<typeof deferred<PlanFile[]>>};
type Read = {root: string; name: string; mtimeMs: number; wait: ReturnType<typeof deferred<string>>};
type DeleteRef = Pick<PlanFile, 'name' | 'mtimeMs'>;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(t: TestContext, withConfirm = true) {
    let root = '/fixture/a';
    let writeMarkers: (ids: string[]) => Promise<number> = async () => 123;
    let storageVisible = true;
    let sessionMetas: Array<{id: string; workspace?: string}> = [];
    let deleteGate: ReturnType<typeof deferred<void>> | undefined;
    const body = new TestNode('body');
    const storage = body.appendChild(new TestNode('section'));
    installGlobal(t, 'HTMLElement', TestNode);
    installGlobal(t, 'document', {
        body,
        activeElement: body,
        createElement: (tag: string) => new TestNode(tag),
        createTextNode: (text: string) => Object.assign(new TestNode('#text'), {text}),
        getElementById: (id: string) => body.descendants().find(node => node.id === id) || null,
        querySelector: (selector: string) => selector.startsWith('#dlg-settings') && !storageVisible ? null : storage,
    });
    const scans: Scan[] = [];
    const reads: Read[] = [];
    const deletes: Array<{root: string; items: DeleteRef[]}> = [];
    const confirmations: NonNullable<Parameters<ConfirmDialogFn>[1]>[] = [];
    const messages: string[] = [];
    const tombstones: string[][] = [];
    const backend = {
        StorageScanPlanFiles(root: string) {
            const wait = deferred<PlanFile[]>();
            scans.push({root, wait});
            return wait.promise;
        },
        AISessionList: async () => sessionMetas.map(meta => JSON.stringify(meta)),
        AISessionMarkPlanCleared: async (ids: string[]) => { tombstones.push(ids); return writeMarkers(ids); },
        StorageReadPlanFile(root: string, name: string, mtimeMs: number) {
            const wait = deferred<string>();
            reads.push({root, name, mtimeMs, wait});
            return wait.promise;
        },
        async StorageClearPlanFiles(root: string, items: DeleteRef[]) {
            deletes.push({root, items});
            if (deleteGate) await deleteGate.promise;
            return items.map(item => ({...item, status: 'deleted'}));
        },
    };
    const pane = createSettingsPanePlanCleanup({
        backend, root: () => root, planCleanup, aiPanel: null,
        flash: (message) => messages.push(message),
        confirmAction: withConfirm ? (_message, action) => confirmations.push(action) : undefined,
    });
    t.after(() => pane.dispose());
    pane.renderSection();
    function button(label: string) {
        const button = storage.descendants().find(node => node.tag === 'button' && node.textContent.includes(label));
        assert.ok(button, '按钮未渲染：' + label);
        return button;
    }
    async function finishScan(...files: PlanFile[]) {
        const done = pane.scan();
        scans.at(-1)?.wait.resolve(files);
        await done;
    }
    function navigate(path: string) {
        pane.suspendWorkspace();
        root = path;
        pane.resumeWorkspace();
    }
    return {
        pane, button, finishScan, navigate, scans, reads, deletes, confirmations, messages, storage, tombstones,
        setMarkerWriter: (fn: typeof writeMarkers) => { writeMarkers = fn; },
        setRootWithoutNavigation: (path: string) => { root = path; },
        setSessionMetas: (metas: typeof sessionMetas) => { sessionMetas = metas; },
        holdDelete: () => { deleteGate = deferred<void>(); return () => deleteGate?.resolve(undefined); },
        selectAll: () => {
            const all = storage.descendants().find(node => node.tag === 'input');
            assert.ok(all, '全选复选框未渲染');
            Object.assign(all, {checked: true});
            all.dispatchEvent(new Event('change'));
        },
        preview: () => body.querySelector('.plan-cleanup-preview-body'),
        hideStorage: () => { storageVisible = false; },
    };
}

test('切换中的扫描禁用；旧响应不得恢复旧列表或结束新扫描', async t => {
    const f = fixture(t);
    const a = f.pane.scan();
    f.pane.suspendWorkspace();
    assert.equal(f.button('扫描').disabled, true);
    assert.equal(f.button('删除选中').disabled, true);
    f.navigate('/fixture/b');
    const b = f.pane.scan();
    assert.deepEqual(f.scans.map(scan => scan.root), ['/fixture/a', '/fixture/b']);
    f.scans[0].wait.resolve([file('plan-a.md')]);
    await a;
    assert.equal(f.button('扫描中').disabled, true);
    assert.doesNotMatch(f.storage.textContent, /plan-a\.md/);
    f.scans[1].wait.resolve([file('plan-b.md')]);
    await b;
    assert.match(f.storage.textContent, /plan-b\.md/);
    assert.equal(f.button('删除选中').disabled, false);
});

test('同名同 mtime：旧确认在导航待决、切到另一根和返回原根后都不能删除；新确认只消费一次', async t => {
    const f = fixture(t);
    const same = file('plan-same.md');
    await f.finishScan(same);
    f.button('删除选中').click();
    const stale = f.confirmations[0];
    f.pane.suspendWorkspace();
    await stale();
    f.navigate('/fixture/b');
    await f.finishScan(same);
    await stale();
    f.navigate('/fixture/a');
    await f.finishScan(same);
    await stale();
    assert.equal(f.deletes.length, 0);
    f.button('删除选中').click();
    const current = f.confirmations[1];
    const first = current();
    await tick();
    await current();
    assert.deepEqual(f.deletes, [{root: '/fixture/a', items: [{name: same.name, mtimeMs: same.mtimeMs}]}]);
    f.scans.at(-1)?.wait.resolve([]);
    await first;
});

test('工作区 ABA 或切离存储页后忽略旧预览；有效新预览以纯文本挂在设置窗内', async t => {
    const f = fixture(t);
    const same = file('plan-same.md');
    await f.finishScan(same);
    f.button('预览').click();
    f.navigate('/fixture/b');
    f.navigate('/fixture/a');
    await f.finishScan(same);
    f.reads[0].wait.resolve('陈旧的内容');
    await tick();
    assert.equal(f.preview(), null);
    f.button('预览').click();
    const literal = '<h1>纯文本</h1>';
    f.reads[1].wait.resolve(literal);
    await tick();
    assert.equal(f.preview()?.tag, 'pre');
    assert.equal(f.preview()?.textContent, literal);
    assert.equal(f.preview()?.children.length, 0);
    f.navigate('/fixture/b');
    assert.equal(f.preview(), null);
    await f.finishScan(same);
    f.button('预览').click();
    f.hideStorage();
    f.reads[2].wait.resolve('切页后的预览');
    await tick();
    assert.equal(f.preview(), null);
});

test('进入删除确认后，迟回预览不能遮住确认；未确认不能请求删除', async t => {
    const f = fixture(t);
    await f.finishScan(file('plan-demo.md'));
    f.button('预览').click();
    f.button('删除选中').click();
    assert.equal(f.confirmations.length, 1);
    f.reads[0].wait.resolve('迟回的预览');
    await tick();
    assert.equal(f.preview(), null);
    assert.equal(f.deletes.length, 0);
});

test('缺少确认能力时不能直接删除', async t => {
    const f = fixture(t, false);
    await f.finishScan(file('plan-demo.md'));
    f.button('删除选中').click();
    assert.equal(f.deletes.length, 0);
    assert.match(f.messages.join(' '), /无法确认删除/);
});

test('删除已发出后切根：旧回执仅收尾 A 的会话，不写同名 B 或未知归属墓碑，不刷新 B', async t => {
    const f = fixture(t);
    const sessionA = 'fixture:shared';
    f.setSessionMetas([
        {id: sessionA, workspace: '/fixture/a'},
        {id: 'fixture/shared', workspace: '/fixture/b'},
        {id: 'fixture@shared'},
    ]);
    const same = file('plan-fixture-shared.md');
    await f.finishScan(same);
    assert.equal(f.button('删除选中').disabled, true, '有对应会话的条目不得默认标为孤儿');
    f.selectAll();
    f.button('删除选中').click();
    const finishDelete = f.holdDelete();
    const deleted = f.confirmations[0]();
    assert.equal(f.deletes[0]?.root, '/fixture/a');
    f.navigate('/fixture/b');
    await f.finishScan(same);
    finishDelete();
    await deleted;
    assert.deepEqual(f.tombstones, [[sessionA]]);
    assert.deepEqual(f.scans.map(scan => scan.root), ['/fixture/a', '/fixture/b']);
    assert.equal(f.messages.length, 0, '上一根的删除回执不能在新根显示通知');
    assert.match(f.storage.textContent, /plan-fixture-shared\.md/);
});

test('普通设置回退：重绘进入新根后，已打开的旧确认不能向新根发送删除', async t => {
    const f = fixture(t);
    await f.finishScan(file('plan-demo.md'));
    f.button('删除选中').click();
    const previous = f.confirmations[0];
    f.setRootWithoutNavigation('/fixture/b');
    f.pane.renderSection();
    const settled = previous();
    assert.deepEqual(f.deletes, [], '旧确认不得删除新工作区内同名文件');
    await settled;
    assert.equal(f.button('删除选中').disabled, true);
});
test('计划清理：实际删除后一直等待防复活落盘，失败不可继续报成功', async t => {
    const f = fixture(t);
    f.setSessionMetas([{id: 'known', workspace: '/fixture/a'}]);
    await f.finishScan(file('plan-known.md'));
    f.selectAll(); f.button('删除选中').click();
    const mark = deferred<number>(); f.setMarkerWriter(() => mark.promise);
    const done = f.confirmations[0]();
    await tick();
    assert.equal(f.deletes.length, 1);
    assert.deepEqual(f.tombstones, [['known']]);
    assert.equal(f.messages.some(m => m.includes('已删除')), false);
    mark.resolve(0); await tick();
    f.scans.at(-1)?.wait.resolve([]);
    await done;
    assert.ok(f.messages.some(m => m.includes('防复活') && m.includes('失败')), '必须显示持久写入失败');
    assert.equal(f.messages.some(m => /^已删除/.test(m)), false, '不得用成功覆盖写入失败');
});