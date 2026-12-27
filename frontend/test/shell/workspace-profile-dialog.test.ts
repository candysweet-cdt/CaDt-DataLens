import {overlayStack} from '../../src/core/ui/overlay-stack.ts';
import {buildWorkspaceProfileMenu} from '../../src/shell/workspace/workspace-profile-menu.ts';
import {invalidateWorkspaceRepoOwnership} from '../../src/shell/workspace/workspace-repo-ownership.ts';
import {workspaceRepoOwnershipMenuItem} from '../../src/ai/session/ai-session-list.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceProfileDialog, type WorkspaceProfileDraft} from '../../src/shell/workspace/workspace-profile-dialog.ts';
import type {WorkspaceProfile} from '../../src/core/workspace/workspace-profile-path.ts';

class Element extends EventTarget {
    tagName = 'DIV';
    className = '';
    draggable = false;
    hidden = false;
    scrollLeft = 0;
    scrollTop = 0;
    clientWidth = 600;
    clientHeight = 400;
    scrollWidth = 600;
    scrollHeight = 1000;
    readonly attributes = new Map<string, string>();
    classList = {
        contains: (name: string) => this.className.split(/\s+/).includes(name),
        add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/), ...names])].filter(Boolean).join(' '); },
        remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter(value => !names.includes(value)).join(' '); },
        toggle: (name: string, force?: boolean) => {
            const on = force ?? !this.classList.contains(name);
            if (on) this.classList.add(name); else this.classList.remove(name);
            return on;
        },
    };
    style = {
        setProperty() {},
        getPropertyValue() { return ''; },
        removeProperty() {},
    };
    dataset: Record<string, string> = {};
    id = '';
    value = '';
    disabled = false;
    checked = false;
    type = '';
    tabIndex = 0;
    innerHTML = '';
    parentNode: Element | null = null;
    children: Element[] = [];
    storedText = '';

    get isConnected(): boolean { return this === fakeDocument.body || Boolean(this.parentNode?.isConnected); }
    get textContent(): string { return this.storedText + this.children.map(child => child.textContent).join(''); }
    set textContent(value: string) {
        this.replaceChildren();
        this.storedText = value;
    }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
    getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string): boolean { return this.attributes.has(name); }
    removeAttribute(name: string): void { this.attributes.delete(name); }
    get parentElement(): Element | null { return this.parentNode; }

    matches(selector: string): boolean {
        return selector.split(',').some(raw => {
            const part = raw.trim();
            if (part.startsWith('.')) return this.classList.contains(part.slice(1));
            const tag = part.split(/[.[:]/)[0];
            return tag.toLowerCase() === this.tagName.toLowerCase();
        });
    }
    closest(selector: string): Element | null {
        for (let node: Element | null = this; node; node = node.parentNode) {
            if (node.matches(selector)) return node;
        }
        return null;
    }
    querySelectorAll(selector: string): Element[] {
        const out: Element[] = [];
        for (const child of this.children) {
            if (child.matches(selector)) out.push(child);
            out.push(...child.querySelectorAll(selector));
        }
        return out;
    }
    getBoundingClientRect() {
        const siblings = this.parentNode ? this.parentNode.children : [this];
        const top = Math.max(0, siblings.indexOf(this)) * 100;
        return {top, bottom: top + 80, left: 0, right: 600, width: 600, height: 80};
    }

    append(...children: Element[]): void { children.forEach(child => this.appendChild(child)); }
    appendChild(child: Element): Element {
        child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    replaceChildren(...children: Element[]): void {
        this.children.forEach(child => { child.parentNode = null; });
        this.children = [];
        this.storedText = '';
        this.append(...children);
    }
    remove(): void {
        const parent = this.parentNode;
        if (parent) parent.children = parent.children.filter(node => node !== this);
        this.parentNode = null;
        if (this.contains(fakeDocument.activeElement)) fakeDocument.activeElement = fakeDocument.body;
    }
    contains(node: Element): boolean { return this === node || this.children.some(child => child.contains(node)); }
    querySelector(selector: string): Element | undefined {
        return this.find(node => selector.startsWith('.') && node.classList.contains(selector.slice(1)));
    }
    find(predicate: (node: Element) => boolean): Element | undefined {
        if (predicate(this)) return this;
        for (const child of this.children) {
            const result = child.find(predicate);
            if (result) return result;
        }
        return undefined;
    }
    focus(): void { fakeDocument.activeElement = this; }
    click(): void { if (!this.disabled) this.dispatchEvent(new Event('click')); }
}

class FakeDocument extends EventTarget {
    body = new Element();
    activeElement = new Element();
    createElement(tag = 'div'): Element {
        const node = new Element();
        node.tagName = tag.toUpperCase();
        return node;
    }
}
const fakeDocument = new FakeDocument();
Object.defineProperty(globalThis, 'document', {value: fakeDocument, configurable: true});
Object.defineProperty(globalThis, 'HTMLElement', {value: Element, configurable: true});
Object.defineProperty(globalThis, 'Element', {value: Element, configurable: true});
Object.defineProperty(globalThis, 'window', {value: new EventTarget(), configurable: true});
Object.defineProperty(globalThis, 'getComputedStyle', {
    value: () => ({overflowX: 'visible', overflowY: 'visible'}), configurable: true,
});
if (!globalThis.requestAnimationFrame) {
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
        value: (cb: (time: number) => void) => setTimeout(() => cb(0), 0), configurable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
        value: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), configurable: true,
    });
}
function one(predicate: (node: Element) => boolean): Element {
    const element = fakeDocument.body.find(predicate);
    assert.ok(element);
    return element;
}
const btn = (label: string) => one(node => node.classList.contains('dlg-btn') && node.textContent === label);
const name = () => one(node => node.id === 'workspace-profile-name');
const add = () => one(node => node.classList.contains('workspace-profile-add'));
const wait = () => new Promise<void>(resolve => setTimeout(resolve, 5));
const profile: WorkspaceProfile = {
    id: 'ws-local', name: '保存名', major: 'r1', revision: 7, icon: 'puzzle', color: 'rose',
    roots: [{id: 'r1', path: 'D:\\工作\\代码', alias: '代码'}, {id: 'r2', path: 'E:\\离线\\素材', alias: '素材'}],
    retiredAliases: ['old'],
};

test('create: opens without a native pick or save; cancelled pick/close preserves no config', async () => {
    let picks = 0;
    let saves = 0;
    const dialog = createWorkspaceProfileDialog({
        pickFolder: async () => { picks++; return ''; },
        save: async () => { saves++; return profile; },
        onSaved: () => assert.fail('no save on close'),
    });
    dialog.open();
    assert.equal(picks, 0);
    assert.equal(btn('创建').disabled, true);
    await wait();
    assert.equal(fakeDocument.activeElement, add());
    add().click();
    await wait();
    assert.equal(picks, 1);
    assert.equal(btn('创建').disabled, true);
    btn('取消').click();
    assert.equal(saves, 0);
    assert.equal(fakeDocument.body.children.length, 0);
});

test('create: picks once, prefills a name, preserves a failed draft, then saves once per attempt', async () => {
    const drafts: WorkspaceProfileDraft[] = [];
    const saved: boolean[] = [];
    let picks = 0;
    let resolveSave: (() => void) | undefined;
    const dialog = createWorkspaceProfileDialog({
        pickFolder: async () => { picks++; return 'D:\\工作\\代码'; },
        save: async draft => {
            drafts.push(draft);
            if (drafts.length === 1) throw new Error('磁盘暂不可写');
            await new Promise<void>(resolve => { resolveSave = resolve; });
            return profile;
        },
        onSaved: (_, context) => saved.push(context.foreground),
    });
    dialog.open();
    add().click();
    await wait();
    assert.equal(name().value, '代码');
    assert.equal(picks, 1);
    btn('创建').click();
    await wait();
    assert.equal(name().value, '代码');
    assert.equal(one(node => node.attributes.get('role') === 'alert').textContent, '磁盘暂不可写');
    const confirm = btn('创建');
    confirm.click();
    confirm.click();
    assert.equal(drafts.length, 2);
    assert.deepEqual(drafts[1], {
        id: '', expectedRevision: 0, name: '代码', icon: 'folder', color: 'blue', majorIndex: 0,
        roots: [{id: '', alias: '代码', path: 'D:\\工作\\代码'}],
    });
    resolveSave?.();
    await wait();
    assert.deepEqual(saved, [true]);
    assert.equal(fakeDocument.body.children.length, 0);
});

test('promote: opens prefilled with the folder as the only source and saves it as a workspace', async () => {
    const drafts: WorkspaceProfileDraft[] = [];
    const dialog = createWorkspaceProfileDialog({
        pickFolder: () => assert.fail('promotion never prompts for a folder'),
        save: async draft => {
            drafts.push(draft);
            return {...profile, name: draft.name, major: 'r1', roots: [{id: 'r1', path: draft.roots[0].path, alias: draft.roots[0].alias}]};
        },
        onSaved() {},
    });
    dialog.open(undefined, 'D:\\repos\\demo');
    await wait();
    assert.equal(name().value, 'demo');
    assert.equal(fakeDocument.activeElement, name());
    assert.equal(btn('创建').disabled, false);
    btn('创建').click();
    await wait();
    assert.deepEqual(drafts, [{
        id: '', expectedRevision: 0, name: 'demo', icon: 'folder', color: 'blue', majorIndex: 0,
        roots: [{id: '', alias: 'demo', path: 'D:\\repos\\demo'}],
    }]);
});

test('edit: preserves previous members and revision; closing an active write does not navigate', async () => {
    const results: {foreground: boolean; created: boolean}[] = [];
    let request: WorkspaceProfileDraft | undefined;
    let resolveSave: (() => void) | undefined;
    const dialog = createWorkspaceProfileDialog({
        pickFolder: () => assert.fail('editing never prompts for a folder'),
        save: async draft => {
            request = draft;
            await new Promise<void>(resolve => { resolveSave = resolve; });
            return profile;
        },
        onSaved: (_, context) => results.push(context),
    });
    dialog.open(profile);
    assert.equal(btn('保存').disabled, true);
    assert.equal(name().value, '保存名');
    name().value = '手动名称';
    name().dispatchEvent(new Event('input'));
    btn('保存').click();
    btn('关闭').click();
    dialog.open();
    assert.equal(fakeDocument.body.children.length, 0, 'second dialog cannot start while save is pending');
    assert.deepEqual(request?.roots, profile.roots);
    assert.equal(request?.expectedRevision, 7);
    assert.equal(request?.majorIndex, 0);
    assert.equal(profile.name, '保存名');
    resolveSave?.();
    await wait();
    assert.deepEqual(results, [{foreground: false, created: false}]);
});


const byLabel = (label: string) => one(node => node.attributes.get('aria-label') === label);
const inputValue = (node: Element, value: string) => {
    node.value = value;
    node.dispatchEvent(new Event('input'));
};

test('multi-root draft: deduplicates paths, offers aliases and switches major without preview UI', async () => {
    const paths = ['D:\\client\\src', 'd:/CLIENT/src/', 'D:\\client\\src\\nested', 'E:\\server\\src'];
    const drafts: WorkspaceProfileDraft[] = [];
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true, pickFolder: async () => paths.shift(),
        save: async draft => { drafts.push(draft); return profile; },
        onSaved() {},
    });
    dialog.open();
    add().click();
    await wait();
    assert.equal(fakeDocument.body.find(node => node.id === 'workspace-profile-test-path'), undefined);
    add().click();
    await wait();
    assert.match(fakeDocument.body.textContent, /该文件夹已添加/);
    assert.equal(name().value, 'src');
    add().click();
    await wait();
    assert.match(fakeDocument.body.textContent, /存在包含关系/);
    add().click();
    await wait();
    const first = one(node => node.id === 'workspace-profile-alias-0');
    const second = one(node => node.id === 'workspace-profile-alias-1');
    assert.deepEqual([first.value, second.value], ['src', 'src-2']);
    // 预览功能已整体移除：多源行也没有路径预览或预览按钮。
    assert.equal(fakeDocument.body.find(node => node.id === 'workspace-profile-test-path'), undefined);
    assert.equal(fakeDocument.body.find(node => node.classList.contains('workspace-profile-test-result')), undefined);
    assert.ok(!fakeDocument.body.textContent.includes('路径预览'));
    inputValue(second, 'SRC');
    assert.equal(btn('创建').disabled, true);
    assert.match(fakeDocument.body.textContent, /短名 SRC 已被占用/);
    btn('使用 SRC-2').click();
    assert.equal(second.value, 'SRC-2');
    inputValue(second, '  api  ');
    assert.equal(btn('创建').disabled, false);
    assert.equal(drafts.length, 0);
    // 「主要」按钮只出现在非主要行（label 取目录末级名 src，不是短名 api）。
    const markButtons = fakeDocument.body.querySelectorAll('.workspace-profile-mark-major');
    assert.equal(markButtons.length, 1);
    assert.equal(markButtons[0].attributes.get('aria-label'), '设为主要 src');
    byLabel('设为主要 src').click();
    btn('创建').click();
    await wait();
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].majorIndex, 1);
    assert.deepEqual(drafts[0].roots.map(root => root.alias), ['src', 'api']);
});

const fireFrom = (host: Element, type: string, target: Element, extra: Record<string, unknown> = {}) => {
    const event = new Event(type, {cancelable: true});
    Object.defineProperty(event, 'target', {value: target, configurable: true});
    Object.assign(event, {isComposing: false, repeat: false}, extra);
    host.dispatchEvent(event);
};
const rowTitles = () => fakeDocument.body.querySelectorAll('.workspace-profile-root-title').map(node => node.textContent);

const closeOpenDialog = () => {
    fakeDocument.body.find(node => node.classList.contains('dlg-btn') && node.textContent === '取消')?.click();
};

test('reorder: left drag handle reorders roots via HTML5 drag and keeps major attached to its folder', async t => {
    t.after(closeOpenDialog);
    const paths = ['D:\\work\\web', 'D:\\work\\api', 'D:\\work\\docs'];
    const drafts: WorkspaceProfileDraft[] = [];
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true, pickFolder: async () => paths.shift(),
        save: async draft => { drafts.push(draft); return profile; },
        onSaved() {},
    });
    dialog.open();
    for (let i = 0; i < 3; i++) { add().click(); await wait(); }
    byLabel('设为主要 api').click();
    assert.deepEqual(rowTitles(), ['web', 'api', 'docs']);

    // 多源时手柄在每行第一个子节点，且被排序内核设为可拖。
    const webHandle = byLabel('拖拽排序 web');
    assert.equal(webHandle.parentNode?.children[0], webHandle);
    assert.equal(webHandle.draggable, true);

    const container = webHandle.parentNode?.parentNode as Element;
    container.getBoundingClientRect = () => ({top: -500, bottom: 500, left: 0, right: 600, width: 600, height: 1000});
    const dragRowTo = (label: string, targetLabel: string, before: boolean) => {
        const handle = byLabel('拖拽排序 ' + label);
        const targetRow = byLabel('拖拽排序 ' + targetLabel).parentNode as Element;
        const rect = targetRow.getBoundingClientRect();
        const clientY = before ? rect.top + 5 : rect.bottom - 5;
        fireFrom(container, 'dragstart', handle, {clientX: 10, clientY: rect.top + 40});
        fireFrom(container, 'dragover', targetRow, {clientX: 10, clientY});
        fireFrom(container, 'drop', targetRow, {clientX: 10, clientY});
    };

    // web 拖到 api 后面 → ['api', 'web', 'docs']，主目录仍是 api。
    dragRowTo('web', 'api', false);
    await wait();
    assert.deepEqual(rowTitles(), ['api', 'web', 'docs']);
    assert.equal(fakeDocument.activeElement.attributes.get('aria-label'), '拖拽排序 web');

    // docs 拖到 api 前面 → ['docs', 'api', 'web']，主目录 api 仍跟着 api 目录（现在下标 1）。
    dragRowTo('docs', 'api', true);
    await wait();
    assert.deepEqual(rowTitles(), ['docs', 'api', 'web']);

    btn('创建').click();
    await wait();
    assert.equal(drafts.length, 1);
    assert.deepEqual(drafts[0].roots.map(root => root.path), ['D:\\work\\docs', 'D:\\work\\api', 'D:\\work\\web']);
    assert.equal(drafts[0].majorIndex, 1);
});

test('reorder: keyboard Space + ArrowDown moves focused handle and keeps single-root rows handle-free', async t => {
    t.after(closeOpenDialog);
    const paths = ['D:\\work\\one', 'D:\\work\\two'];
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true, pickFolder: async () => paths.shift(),
        save: async () => profile,
        onSaved() {},
    });
    dialog.open();
    add().click();
    await wait();
    assert.equal(fakeDocument.body.find(node => node.classList.contains('workspace-profile-drag-handle')), undefined);

    add().click();
    await wait();
    const firstHandle = byLabel('拖拽排序 one');
    const container = firstHandle.parentNode?.parentNode as Element;
    container.getBoundingClientRect = () => ({top: -500, bottom: 500, left: 0, right: 600, width: 600, height: 1000});
    firstHandle.focus();
    fireFrom(container, 'keydown', firstHandle, {key: ' '});
    fireFrom(container, 'keydown', firstHandle, {key: 'ArrowDown'});
    fireFrom(container, 'keydown', firstHandle, {key: ' '});
    await wait();
    assert.deepEqual(rowTitles(), ['two', 'one']);
    btn('取消').click();
});

test('drop: workspace-roots target accepts directories, filters files, deduplicates and checks overlap', async () => {
    let drafts = 0;
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true,
        pickFolder: () => assert.fail('drop must not open the native picker'),
        isDir: async path => !path.toLowerCase().endsWith('.txt'),
        save: async draft => { drafts++; return {...profile, roots: draft.roots.map((root, i) => ({...root, id: 'r' + i})), major: 'r0'}; },
        onSaved() {},
    });
    dialog.open();
    assert.equal(add().attributes.get('data-file-drop-target'), 'workspace-roots');
    dialog.acceptDroppedPaths([
        'D:\\工作\\前端', 'D:\\工作\\前端\\', 'D:\\工作\\前端\\notes.txt', 'D:\\工作\\前端\\子目录', 'E:\\素材',
    ]);
    await wait();
    assert.equal(name().value, '前端');
    assert.match(fakeDocument.body.textContent, /存在包含关系/);
    const first = one(node => node.id === 'workspace-profile-alias-0');
    const second = one(node => node.id === 'workspace-profile-alias-1');
    assert.deepEqual([first.value, second.value], ['前端', '素材']);
    assert.equal(btn('创建').disabled, false);
    btn('创建').click();
    await wait();
    assert.equal(drafts, 1);
    assert.equal(fakeDocument.body.children.length, 0);
    // 弹窗已关闭：迟到的拖放不改变任何状态。
    dialog.acceptDroppedPaths(['F:\\迟到']);
    await wait();
    assert.equal(fakeDocument.body.children.length, 0);
});

test('drop: single-root mode adds only the first dropped directory; duplicate is ignored', async () => {
    const dialog = createWorkspaceProfileDialog({
        pickFolder: () => assert.fail('drop must not open the native picker'),
        isDir: async () => true,
        save: async () => profile,
        onSaved() {},
    });
    dialog.open();
    dialog.acceptDroppedPaths(['D:\\工作\\代码', 'D:\\工作\\素材']);
    await wait();
    assert.equal(name().value, '代码');
    assert.equal(one(node => node.classList.contains('workspace-profile-path')).textContent, 'D:\\工作\\代码');
    dialog.acceptDroppedPaths(['D:\\工作\\代码']);
    await wait();
    assert.equal(one(node => node.classList.contains('workspace-profile-path')).textContent, 'D:\\工作\\代码');
    btn('取消').click();
});

test('drop: non-directory paths are ignored with a status message', async () => {
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true,
        pickFolder: () => assert.fail('drop must not open the native picker'),
        isDir: async path => !path.toLowerCase().endsWith('.txt'),
        save: async () => profile,
        onSaved() {},
    });
    dialog.open();
    dialog.acceptDroppedPaths(['D:\\工作\\a.txt', 'D:\\工作\\真目录']);
    await wait();
    assert.match(fakeDocument.body.textContent, /只能添加文件夹，已忽略文件/);
    assert.match(fakeDocument.body.textContent, /D:\\工作\\真目录/);
    assert.doesNotMatch(fakeDocument.body.textContent, /a\.txt/);
    btn('取消').click();
});

test('multi-root draft: requires conscious reselection after removing major; a lone invalid alias recovers', async () => {
    const paths = ['D:\\web', 'D:\\api', 'D:\\docs'];
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true, pickFolder: async () => paths.shift(),
        save: async () => assert.fail('no save'),
        onSaved: () => assert.fail('no save'),
    });
    dialog.open();
    for (let index = 0; index < 3; index++) {
        add().click();
        await wait();
    }
    inputValue(name(), '独立名称');
    byLabel('移除源文件夹 web').click();
    assert.equal(btn('创建').disabled, true);
    assert.match(fakeDocument.body.textContent, /请选择新的主目录/);
    byLabel('设为主要 api').click();
    assert.equal(btn('创建').disabled, false);
    inputValue(byLabel('短名 docs'), '..');
    assert.equal(btn('创建').disabled, true);
    byLabel('移除源文件夹 api').click();
    assert.equal(btn('创建').disabled, false);
    assert.equal(name().value, '独立名称');
    assert.match(fakeDocument.body.textContent, /已恢复自动短名/);
    assert.equal(fakeDocument.body.find(node => node.id === 'workspace-profile-test-path'), undefined);
    btn('取消').click();
});

test('multi-root editing: major and saved aliases are locked; staged removal restores ID and frees no name early', async () => {
    let addedPath = 'F:\\copy\\素材';
    const drafts: WorkspaceProfileDraft[] = [];
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true, pickFolder: async () => addedPath,
        save: async draft => { drafts.push(draft); return profile; },
        onSaved() {},
    });
    dialog.open(profile);
    assert.equal(btn('保存').disabled, true);
    assert.equal(fakeDocument.body.find(node => node.attributes.get('aria-label') === '移除源文件夹 代码'), undefined);
    assert.equal(fakeDocument.body.find(node => node.attributes.get('aria-label') === '设为主要 素材'), undefined);
    assert.equal((byLabel('短名 素材') as Element & {readOnly: boolean}).readOnly, true);
    byLabel('移除源文件夹 素材').click();
    assert.equal(btn('保存').disabled, false);
    assert.match(fakeDocument.body.textContent, /旧引用将失效/);
    byLabel('撤销移除 素材').click();
    assert.equal(btn('保存').disabled, true, 'restore identical member and order');
    byLabel('移除源文件夹 素材').click();
    addedPath = profile.roots[1].path;
    add().click();
    await wait();
    assert.match(fakeDocument.body.textContent, /请用「撤销移除」恢复/);
    addedPath = 'F:\\copy\\素材';
    add().click();
    await wait();
    const newAlias = () => one(node => node.id === 'workspace-profile-alias-1');
    assert.equal(newAlias().value, '素材-2');
    inputValue(newAlias(), 'old');
    assert.equal(btn('保存').disabled, true);
    inputValue(newAlias(), 'new-source');
    byLabel('撤销移除 素材').click();
    btn('保存').click();
    await wait();
    assert.equal(drafts[0].expectedRevision, 7);
    assert.equal(drafts[0].majorIndex, 0);
    assert.deepEqual(drafts[0].roots.slice(0, 2), profile.roots);
    assert.deepEqual(drafts[0].roots[2], {id: '', path: addedPath, alias: 'new-source'});
});

test('multi-root: cancelling while a second folder picker is open ignores the late selection', async () => {
    let next: ((value: string) => void) | undefined;
    let picks = 0;
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: true,
        pickFolder: async () => ++picks === 1 ? 'D:\\web' : new Promise<string>(resolve => { next = resolve; }),
        save: async () => assert.fail('late pick must not save'),
        onSaved: () => assert.fail('no save'),
    });
    dialog.open();
    add().click();
    await wait();
    add().click();
    assert.equal(btn('创建').disabled, true);
    btn('取消').click();
    next?.('E:\\late');
    await wait();
    dialog.open();
    assert.equal(name().value, '');
    assert.equal(btn('创建').disabled, true);
    btn('取消').click();
});

test('workspace menu click is the only inspection trigger; hides paths, ignores late replies, verifies root/revision', async t => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
    const windowStub = new EventTarget();
    Object.defineProperty(globalThis, 'window', {value: windowStub, configurable: true});
    let catalogChannel: EventTarget | undefined;
    class CatalogChannel extends EventTarget {
        constructor() { super(); catalogChannel = this; }
        close() {}
    }
    Object.defineProperty(globalThis, 'BroadcastChannel', {value: CatalogChannel, configurable: true});
    t.after(() => {
        invalidateWorkspaceRepoOwnership();
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
        else Reflect.deleteProperty(globalThis, 'window');
        if (originalChannel) Object.defineProperty(globalThis, 'BroadcastChannel', originalChannel);
        else Reflect.deleteProperty(globalThis, 'BroadcastChannel');
    });
    const multi = {...profile, roots: [
        {...profile.roots[0]!, path: '/demo/primary'},
        {...profile.roots[1]!, path: '/demo/secondary'},
    ]};
    let records = [multi], root = '/demo/primary', bound = '/demo/primary', globalMode = false;
    const calls: Array<{id: string; revision: number; resolve: (value: unknown) => void; reject: (error: Error) => void}> = [];
    const wouldWrite = () => assert.fail('inspection must not pick, open, save, remove, call Git, or call AI');
    const menu = buildWorkspaceProfileMenu({
        backend: {
            WorkspaceProfiles: async () => records,
            WorkspaceSaveProfile: async () => wouldWrite(),
            WorkspaceRemoveProfile: async () => wouldWrite(),
            WorkspaceRepoOwnership: (id, revision) => new Promise((resolve, reject) => calls.push({id, revision, resolve, reject})),
        },
        pickFolder: async () => wouldWrite(), open: wouldWrite, flash: wouldWrite, currentRoot: () => root, boundRoot: () => globalMode ? null : bound,
    });
    menu.onWorkspaceProfilesChanged?.(() => {});
    await wait();
    assert.equal(calls.length, 0);
    globalMode = true;
    assert.equal(workspaceRepoOwnershipMenuItem(multi, menu), undefined, 'global view ignores stale bound path');
    menu.inspectWorkspaceRepoOwnership?.(multi);
    assert.equal(calls.length, 0);
    globalMode = false;
    bound = '';
    assert.equal(workspaceRepoOwnershipMenuItem(multi, menu), undefined, 'global view is not a native bound workspace');
    menu.inspectWorkspaceRepoOwnership?.(multi);
    assert.equal(calls.length, 0);
    bound = '/demo/Primary';
    assert.equal(workspaceRepoOwnershipMenuItem(multi, menu), undefined, 'bound path preserves case');
    bound = '/demo/primary/';
    assert.ok(workspaceRepoOwnershipMenuItem(multi, menu), 'current view and true bound folder match the profile');
    assert.equal(workspaceRepoOwnershipMenuItem({...multi, roots: multi.roots.slice(0, 1)}, menu), undefined);
    root = '/demo/other';
    assert.equal(workspaceRepoOwnershipMenuItem(multi, menu), undefined);
    root = '/demo/primary';

    const openByClick = (selected = multi, entry?: Element) => {
        const item = workspaceRepoOwnershipMenuItem(selected, menu, entry as unknown as HTMLElement | undefined);
        assert.ok(item);
        assert.equal(item.label, '查看仓库归属（只读）');
        const button = entry ?? new Element();
        button.addEventListener('click', item.action, {once: true});
        button.click();
    };
    const response = (selected = multi, rowKinds = ['repository','repository']) => ({
        workspaceId: selected.id, revision: selected.revision,
        rows: selected.roots.map((member, index) => ({
            rootId: member.id, alias: member.alias, primary: index === 0, kind: rowKinds[index],
            relation: index === 0 ? 'root' : 'within', worktreeGroup: 'opaque-only',
            remote: 'https://PRIVATE/token', path: 'D:/DO_NOT_RENDER', index: 'private-idx',
        })),
    });
    openByClick();
    openByClick();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls.map(({id,revision}) => ({id,revision})), [{id: multi.id, revision: multi.revision}]);
    btn('关闭').click();
    calls[0]!.resolve(response());
    await wait();
    assert.equal(fakeDocument.body.children.length, 0);

    openByClick();
    root = '/demo/other';
    invalidateWorkspaceRepoOwnership(); // production view-root notification, including A→B→A
    root = '/demo/primary';
    openByClick();
    assert.equal(calls.length, 2, 'never overlap the older IPC with the new view');
    assert.match(fakeDocument.body.textContent, /上一次核验尚未结束/);
    calls[1]!.resolve(response());
    await wait();
    assert.equal(calls.length, 3);
    assert.doesNotMatch(fakeDocument.body.textContent, /同一工作树/);
    calls[2]!.resolve(response());
    await wait();
    assert.match(fakeDocument.body.textContent, /代码.*主目录.*识别到本地 Git 目录结构.*同一工作树.*素材.*附加目录/s);
    assert.doesNotMatch(fakeDocument.body.textContent, /opaque-only|PRIVATE|DO_NOT_RENDER|private-idx/);
    btn('关闭').click();

    openByClick();
    records = [{...multi, revision: multi.revision + 1}];
    windowStub.dispatchEvent(new Event('focus'));
    await wait();
    calls[3]!.resolve(response());
    await wait();
    assert.equal(fakeDocument.body.children.length, 0);
    assert.equal(workspaceRepoOwnershipMenuItem(multi, menu), undefined);
    openByClick(records[0]!);
    calls[4]!.reject(new Error('D:/DO_NOT_RENDER'));
    await wait();
    assert.match(fakeDocument.body.textContent, /暂未能核验/);
    assert.doesNotMatch(fakeDocument.body.textContent, /DO_NOT_RENDER/);
    btn('关闭').click();

    openByClick(records[0]!);
    calls[5]!.resolve(response(records[0]!, ['ordinary', 'unknown']));
    await wait();
    assert.match(fakeDocument.body.textContent, /不探测未登记的上级目录/);
    assert.match(fakeDocument.body.textContent, /在已允许范围没发现仓库标记.*未核验/s);
    assert.doesNotMatch(fakeDocument.body.textContent, /同一工作树/);
    btn('关闭').click();

    openByClick(records[0]!);
    calls[6]!.resolve({...response(records[0]!), workspaceId: 'foreign-account'});
    await wait();
    assert.match(fakeDocument.body.textContent, /暂未能核验/);
    assert.equal(fakeDocument.body.find(node => node.classList.contains('workspace-repo-ownership-row')), undefined);
    btn('关闭').click();

    const entry = new Element();
    fakeDocument.body.appendChild(entry);
    entry.focus();
    openByClick(records[0]!, entry);
    await wait();
    assert.equal(fakeDocument.activeElement, btn('关闭'));
    overlayStack.dispatchEscape(Object.assign(new Event('keydown', {cancelable: true}), {key: 'Escape'}) as KeyboardEvent);
    await wait();
    assert.equal(fakeDocument.activeElement, entry);
    entry.remove();
    calls[7]!.resolve(response(records[0]!));
    await wait();
    assert.equal(fakeDocument.body.children.length, 0);

    openByClick(records[0]!);
    assert.ok(catalogChannel);
    catalogChannel.dispatchEvent(new Event('message'));
    assert.equal(fakeDocument.body.children.length, 0, 'remote config save invalidates before refresh settles');
    calls[8]!.resolve(response(records[0]!));
    await wait();
    assert.equal(fakeDocument.body.children.length, 0);
});

const dataLocationSwitch = () => one(node => node.id === 'workspace-profile-data-location');
const dataLocationPreview = () => one(node => node.classList.contains('workspace-profile-data-location-preview'));
function changeDataLocation(checked: boolean): void {
    const control = dataLocationSwitch();
    control.checked = checked;
    control.dispatchEvent(new Event('change'));
}

test('workspace data preview stays a draft: common switch defaults on, then shows the app hint without writing', async () => {
    const dialog = createWorkspaceProfileDialog({
        pickFolder: async () => 'D:\\作品\\项目',
        save: () => assert.fail('must not write through the legacy host'),
        dataLocation: {save: () => assert.fail('editing/preview/cancel must not write')},
        onSaved: () => assert.fail('cancelled'),
    });
    dialog.open();
    const control = dataLocationSwitch();
    assert.equal(control.type, 'checkbox');
    assert.equal(control.tabIndex, 0);
    assert.equal(control.attributes.get('role'), 'switch');
    assert.equal(one(node => node.id === control.attributes.get('aria-labelledby')).textContent,
        '在主目录中保存工作区数据（.cadt）');
    assert.match(one(node => node.id === control.attributes.get('aria-describedby')).textContent, /不在项目目录创建 .cadt 文件夹/);
    assert.equal(control.checked, true);
    assert.equal(dataLocationPreview().textContent, '');
    add().click();
    await wait();
    assert.equal(dataLocationPreview().textContent, 'D:\\作品\\项目\\.cadt');
    control.focus();
    changeDataLocation(false);
    assert.equal(fakeDocument.activeElement, control);
    assert.equal(control.checked, false);
    assert.equal(dataLocationPreview().textContent, '本机应用数据目录 · 仅此工作区');
    btn('取消').click();
    assert.equal(fakeDocument.body.children.length, 0);
});

test('editing external workspace restores host path; cancelled migration leaves draft available for retry', async () => {
    const preset = {...profile, workspaceDataLocation: 'app'} as const;
    const drafts: WorkspaceProfileDraft[] = [];
    let cachedReads = 0;
    const destination = 'C:\\Private data\\workspaces\\opaque-host-id\\.cadt';
    const dialog = createWorkspaceProfileDialog({
        pickFolder: () => assert.fail('not requested'),
        save: () => assert.fail('position is only saved through the trusted host'),
        dataLocation: {
            appPath: existing => { assert.equal(existing, preset); cachedReads++; return destination; },
            save: async d => {
                drafts.push(d);
                return drafts.length === 1 ? null : {...preset, workspaceDataLocation: 'project'};
            },
        },
        onSaved: saved => assert.equal(saved.workspaceDataLocation, 'project'),
    });
    dialog.open(preset);
    assert.equal(dataLocationSwitch().checked, false);
    assert.equal(dataLocationPreview().textContent, destination);
    assert.equal(btn('保存').disabled, true);
    changeDataLocation(true);
    assert.equal(dataLocationPreview().textContent, 'D:\\工作\\代码\\.cadt');
    btn('保存').click();
    await wait();
    assert.equal(dataLocationSwitch().checked, true);
    assert.equal(btn('保存').disabled, false);
    btn('保存').click();
    await wait();
    assert.equal(cachedReads, 1);
    assert.deepEqual(drafts.map(d => [d.id, d.expectedRevision, d.workspaceDataLocation]),
        [[profile.id, 7, 'project'], [profile.id, 7, 'project']]);
    assert.equal(fakeDocument.body.children.length, 0);
});

test('editing app profile without capability or a corrupt value never degrades to the legacy save', async () => {
    for (const value of ['app', 'broken'] as const) {
        const dialog = createWorkspaceProfileDialog({
            pickFolder: () => assert.fail('not requested'),
            save: () => assert.fail('must not change storage placement'),
            dataLocation: value === 'broken' ? {save: () => assert.fail('corrupt policy')} : undefined,
            onSaved: () => assert.fail('no saves'),
        });
        dialog.open({...profile, workspaceDataLocation: value as 'app'});
        assert.equal(fakeDocument.body.find(node => node.attributes.get('role') === 'switch'), undefined);
        name().value = '新名称';
        name().dispatchEvent(new Event('input'));
        assert.equal(btn('保存').disabled, true);
        btn('取消').click();
        assert.equal(fakeDocument.body.children.length, 0);
    }
});

test('creating an external workspace hands off the location and lets the host allocate the ID', async () => {
    let calls = 0;
    const dialog = createWorkspaceProfileDialog({
        pickFolder: async () => 'D:\\fixture\\example',
        save: () => assert.fail('legacy save must not receive app'),
        dataLocation: {save: async draft => {
            calls++;
            assert.equal(draft.id, '');
            assert.equal(draft.expectedRevision, 0);
            assert.equal(draft.workspaceDataLocation, 'app');
            return {...profile, workspaceDataLocation: 'app'};
        }},
        onSaved: (saved, context) => {
            assert.equal(saved.workspaceDataLocation, 'app');
            assert.deepEqual(context, {foreground: true, created: true});
        },
    });
    dialog.open();
    add().click();
    await wait();
    changeDataLocation(false);
    assert.equal(calls, 0);
    btn('创建').click();
    await wait();
    assert.equal(calls, 1);
    assert.equal(fakeDocument.body.children.length, 0);
});

// —— 新建外置存储工作区的状态机（P0-1）——
// 未确认前不落任何可见的工作区配置；「取消创建」与「关闭确认框」都不得被解释成
// 用户同意改回主目录。

type NewMoveHarness = {
    menu: ReturnType<typeof buildWorkspaceProfileMenu>;
    calls: string[];
    flashes: string[];
};

function newMoveHarness(opts: {files: number; retained: boolean; migrateError?: string}): NewMoveHarness {
    const calls: string[] = [];
    const flashes: string[] = [];
    const saved: WorkspaceProfile = {
        id: 'ws-new', name: '新工作区', major: 'r1', revision: 1, icon: 'folder', color: 'blue',
        roots: [{id: 'r1', path: 'D:\\工作\\代码', alias: '代码'}],
        retiredAliases: [], workspaceDataLocation: 'app',
    };
    const backend: any = {
        WorkspaceProfiles: async () => [],
        WorkspaceSaveProfile: async (draft: any) => {
            calls.push('save:' + (draft.workspaceDataLocation || 'project'));
            return {...saved, workspaceDataLocation: draft.workspaceDataLocation || 'project'};
        },
        WorkspaceSaveProfileWithDataMove: async (draft: any, ticket: string) => {
            calls.push('move:' + ticket);
            if (opts.migrateError) throw new Error(opts.migrateError);
            return saved;
        },
        WorkspacePrepareProfileDataMove: async (draft: any, location: string) => {
            calls.push('prepare:' + location);
            return {
                ticket: 'dm-1', from: 'D:\\工作\\代码\\.cadt', to: '<app>\\workspaces\\ws-new\\.cadt',
                files: opts.files, bytes: opts.files * 128, retained: opts.retained, adoptCopy: false,
                reservedId: 'ws-new', adopt: opts.files > 0,
            };
        },
        WorkspacePrepareDataMove: async () => assert.fail('existing profile switch is not used here'),
        WorkspaceCancelDataMove: async (ticket: string) => { calls.push('cancel:' + ticket); },
        WorkspaceRemoveProfile: async () => {},
    };
    const menu = buildWorkspaceProfileMenu({
        backend,
        pickFolder: async () => 'D:\\工作\\代码',
        open: () => {},
        flash: (message: string) => { flashes.push(message); },
    });
    return {menu, calls, flashes};
}

// 上一条用例留下的弹窗会干扰下一条（one() 会命中旧按钮）：开场先把弹层栈与 DOM 清空。
function resetOverlayDom(): void {
    for (let i = 0; i < 3; i++) {
        overlayStack.dispatchEscape(Object.assign(new Event('keydown', {cancelable: true}),
            {key: 'Escape'}) as KeyboardEvent);
    }
    fakeDocument.body.children.length = 0;
}

async function openExternalDraft(menu: ReturnType<typeof buildWorkspaceProfileMenu>): Promise<void> {
    menu.createWorkspace();
    await wait();
    add().click();
    await wait();
    changeDataLocation(false);
    await wait();
}

test('新建外置工作区：主目录没有已有数据时直接创建 app 模式，不落 project 中间态', async () => {
    resetOverlayDom();
    const {menu, calls} = newMoveHarness({files: 0, retained: false});
    await openExternalDraft(menu);
    btn('创建').click();
    await wait();
    assert.deepEqual(calls, ['prepare:app', 'save:app']);
    assert.equal(calls.includes('save:project'), false, '不能先落一份 project 配置再迁移');
    assert.equal(fakeDocument.body.children.length, 0);
});

test('新建外置工作区：主目录已有数据时先确认，取消创建不落任何配置', async () => {
    resetOverlayDom();
    const {menu, calls, flashes} = newMoveHarness({files: 12, retained: true});
    await openExternalDraft(menu);
    btn('创建').click();
    await wait();
    assert.ok(btn('迁移并使用应用目录'), '确认框提供迁移选项');
    assert.ok(btn('继续使用主目录'), '确认框提供保留选项');
    assert.ok(btn('取消创建'), '确认框提供取消选项');
    btn('取消创建').click();
    await wait();
    assert.deepEqual(calls, ['prepare:app', 'cancel:dm-1']);
    assert.equal(calls.includes('save:project'), false, '取消不得被解释成同意改回主目录');
    assert.equal(calls.includes('save:app'), false);
    assert.equal(calls.includes('move:dm-1'), false);
    assert.equal(flashes.length, 1);
    // 弹窗仍在：草稿保留，用户可以改主意再保存。
    assert.ok(btn('创建'));
});

test('新建外置工作区：关闭确认框等同于取消，不落任何配置', async () => {
    resetOverlayDom();
    const {menu, calls} = newMoveHarness({files: 3, retained: true});
    await openExternalDraft(menu);
    btn('创建').click();
    await wait();
    overlayStack.dispatchEscape(Object.assign(new Event('keydown', {cancelable: true}),
        {key: 'Escape'}) as KeyboardEvent);
    await wait();
    assert.deepEqual(calls, ['prepare:app', 'cancel:dm-1']);
    assert.equal(calls.includes('save:project'), false);
    assert.equal(calls.includes('move:dm-1'), false);
});

test('新建外置工作区：明确选择保留在主目录时按 project 落一份配置', async () => {
    resetOverlayDom();
    const {menu, calls} = newMoveHarness({files: 3, retained: true});
    await openExternalDraft(menu);
    btn('创建').click();
    await wait();
    btn('继续使用主目录').click();
    await wait();
    assert.deepEqual(calls, ['prepare:app', 'cancel:dm-1', 'save:project']);
    assert.equal(calls.includes('move:dm-1'), false);
});

test('新建外置工作区：确认迁移时只走迁移票据，不再单独落配置', async () => {
    resetOverlayDom();
    const {menu, calls} = newMoveHarness({files: 3, retained: true});
    await openExternalDraft(menu);
    btn('创建').click();
    await wait();
    btn('迁移并使用应用目录').click();
    await wait();
    assert.deepEqual(calls, ['prepare:app', 'move:dm-1']);
    assert.equal(calls.includes('save:project'), false);
    assert.equal(calls.includes('save:app'), false);
    assert.equal(fakeDocument.body.children.length, 0);
});

test('新建外置工作区：迁移失败保留草稿并显示原因，允许安全重试', async () => {
    resetOverlayDom();
    const {menu, calls} = newMoveHarness({files: 3, retained: true, migrateError: '目标目录被占用'});
    await openExternalDraft(menu);
    btn('创建').click();
    await wait();
    btn('迁移并使用应用目录').click();
    await wait();
    assert.equal(one(node => node.attributes.get('role') === 'alert').textContent, '目标目录被占用');
    assert.ok(btn('创建'), '失败后弹窗保留，用户可以重试');
    // 重试不再重新分配预留 ID：票据语义保持一致，不产生第二份配置。
    btn('创建').click();
    await wait();
    btn('迁移并使用应用目录').click();
    await wait();
    assert.deepEqual(calls.filter(item => item.startsWith('move:')), ['move:dm-1', 'move:dm-1']);
    assert.equal(calls.filter(item => item.startsWith('save:')).length, 0);
});

test('移除工作区：说明影响并保留数据，二次确认后只移除配置', async () => {
    resetOverlayDom();
    const calls: string[] = [];
    const flashes: string[] = [];
    const menu = buildWorkspaceProfileMenu({
        backend: {
            WorkspaceProfiles: async () => [profile],
            WorkspaceSaveProfile: async () => assert.fail('remove must not save'),
            WorkspaceRemoveProfile: async (id: string, revision: number) => { calls.push(`remove:${id}:${revision}`); },
            WorkspaceDataOverview: async () => ({entries: []}),
        },
        pickFolder: async () => '',
        open: () => {},
        flash: (message: string) => { flashes.push(message); },
    });
    menu.removeWorkspaceProfile?.(profile);
    await wait();
    const text = fakeDocument.body.textContent;
    assert.match(text, /确定移除「保存名」的工作区配置吗/);
    assert.match(text, /不会删除项目源文件/);
    assert.match(text, /工作区数据可以稍后重新恢复/);
    assert.match(text, /工作区数据：保留/);
    assert.match(text, /设置 → 存储与清理 → 工作区数据/);
    btn('取消').click();
    await wait();
    assert.equal(calls.length, 0);
    assert.equal(fakeDocument.body.children.length, 0);
    menu.removeWorkspaceProfile?.(profile);
    await wait();
    btn('移除工作区').click();
    await wait();
    assert.deepEqual(calls, [`remove:${profile.id}:${profile.revision}`]);
    assert.match(flashes.join('\n'), /已移除工作区配置，工作区数据已保留/);
});

test('新建工作区发现已移除工作区的数据：默认恢复走新配置与新数据导入，不写旧配置', async () => {
    resetOverlayDom();
    const calls: string[] = [];
    const opened: string[] = [];
    const restored: WorkspaceProfile = {
        id: 'ws-restored', name: '商城联调', major: 'r-new', revision: 1, icon: 'folder', color: 'blue',
        roots: [{id: 'r-new', path: 'D:\工作\代码', alias: '代码'}], retiredAliases: [], workspaceDataLocation: 'app',
    };
    const menu = buildWorkspaceProfileMenu({
        backend: {
            WorkspaceProfiles: async () => [],
            WorkspaceSaveProfile: async () => assert.fail('restore must not call legacy save'),
            WorkspaceRemoveProfile: async () => {},
            WorkspaceDiscoverData: async (workspace: string) => {
                calls.push('discover:' + workspace);
                return [{
                    workspaceId: 'ws-old', workspaceName: '商城联调', majorPath: 'D:\工作\代码',
                    location: 'app', files: 12, bytes: 2048, updatedAt: 1700000000000,
                    categories: [{key: 'memory', label: '项目记忆', files: 3, bytes: 100}], sensitiveCount: 1,
                }];
            },
            WorkspacePrepareRestoreData: async (draft: any, sourceKind: string, sourceId: string) => {
                calls.push(`prepare-restore:${sourceKind}:${sourceId}:${draft.workspaceDataLocation}:${draft.name}`);
                return {ticket: 'di-1', sourceKind, sourceId, from: 'old', to: 'new'};
            },
            WorkspaceApplyRestoreData: async (ticket: string, draft: any) => {
                calls.push(`apply-restore:${ticket}:${draft.name}`);
                return {profile: restored, skippedCount: 1};
            },
        },
        pickFolder: async () => 'D:\工作\代码',
        open: (path: string) => { opened.push(path); },
        flash: () => {},
    });
    menu.createWorkspace();
    await wait();
    add().click();
    await wait();
    btn('创建').click();
    await wait();
    assert.match(fakeDocument.body.textContent, /发现已有工作区数据/);
    assert.match(fakeDocument.body.textContent, /商城联调/);
    assert.match(fakeDocument.body.textContent, /项目记忆/);
    assert.match(fakeDocument.body.textContent, /是否恢复原有工作区数据/);
    btn('继续').click();
    await wait();
    assert.deepEqual(calls, [
        'discover:D:\工作\代码',
        'prepare-restore:retired:ws-old:app:商城联调',
        'apply-restore:di-1:商城联调',
    ]);
    assert.deepEqual(opened, ['D:\工作\代码']);
});

test('发现已有工作区数据时取消：不创建配置、不写数据', async () => {
    resetOverlayDom();
    const calls: string[] = [];
    const menu = buildWorkspaceProfileMenu({
        backend: {
            WorkspaceProfiles: async () => [],
            WorkspaceSaveProfile: async () => assert.fail('cancel must not save'),
            WorkspaceRemoveProfile: async () => {},
            WorkspaceDiscoverData: async () => {
                calls.push('discover');
                return [{workspaceId: 'ws-old', workspaceName: '旧工作区', majorPath: 'D:\工作\代码', files: 1, bytes: 1}];
            },
            WorkspacePrepareRestoreData: async () => assert.fail('cancel must not prepare restore'),
            WorkspaceApplyRestoreData: async () => assert.fail('cancel must not apply restore'),
        },
        pickFolder: async () => 'D:\工作\代码',
        open: () => {},
        flash: () => {},
    });
    menu.createWorkspace();
    await wait();
    add().click();
    await wait();
    btn('创建').click();
    await wait();
    btn('取消').click();
    await wait();
    assert.deepEqual(calls, ['discover']);
    assert.ok(btn('创建'), '发现弹窗取消后主弹窗保留草稿');
});

test('非编辑器窗口（设置窗 / 浮窗）不订阅工作区配置：canManage=false 不调用绑定、不弹不可用提示', async t => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {value: new EventTarget(), configurable: true});
    t.after(() => {
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
        else Reflect.deleteProperty(globalThis, 'window');
    });
    let reads = 0;
    const flashes: string[] = [];
    const menu = buildWorkspaceProfileMenu({
        backend: {
            WorkspaceProfiles: async () => { reads++; return []; },
            WorkspaceSaveProfile: async () => { throw new Error('must not save'); },
            WorkspaceRemoveProfile: async () => { throw new Error('must not remove'); },
        },
        pickFolder: async () => '',
        open: () => {},
        flash: message => flashes.push(message),
        canManage: () => false,
    });
    menu.onWorkspaceProfilesChanged?.(() => {});
    await wait();
    assert.equal(reads, 0, '设置窗 / 浮窗不调用只对主窗口开放的工作区配置绑定');
    assert.deepEqual(flashes, [], '不弹「工作区配置不可用，已保留原文件」');
    assert.deepEqual(menu.workspaceProfiles?.(), [], '未订阅时配置列表为空且不报错');
});
