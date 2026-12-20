import {overlayStack} from '../../src/core/ui/overlay-stack.ts';
import {buildWorkspaceProfileMenu} from '../../src/shell/workspace/workspace-profile-menu.ts';
import {invalidateWorkspaceRepoOwnership} from '../../src/shell/workspace/workspace-repo-ownership.ts';
import {workspaceRepoOwnershipMenuItem} from '../../src/ai/session/ai-session-list.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceProfileDialog, type WorkspaceProfileDraft} from '../../src/shell/workspace/workspace-profile-dialog.ts';
import type {WorkspaceProfile} from '../../src/core/workspace/workspace-profile-path.ts';

class Element extends EventTarget {
    className = '';
    readonly attributes = new Map<string, string>();
    classList = {
        contains: (name: string) => this.className.split(/\s+/).includes(name),
        add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/), ...names])].filter(Boolean).join(' '); },
        remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter(value => !names.includes(value)).join(' '); },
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
    removeAttribute(name: string): void { this.attributes.delete(name); }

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

const fakeDocument = {body: new Element(), activeElement: new Element(), createElement: () => new Element()};
Object.defineProperty(globalThis, 'document', {value: fakeDocument, configurable: true});
Object.defineProperty(globalThis, 'HTMLElement', {value: Element, configurable: true});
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

test('multi-root draft: deduplicates paths, offers aliases, previews without saving and switches the bare path only', async () => {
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
    const sample = one(node => node.id === 'workspace-profile-test-path');
    const target = one(node => node.classList.contains('workspace-profile-test-result'));
    assert.deepEqual([first.value, second.value], ['src', 'src-2']);
    assert.equal(target.textContent, 'D:\\client\\src\\src\\config.json');
    inputValue(second, 'SRC');
    assert.equal(btn('创建').disabled, true);
    assert.match(fakeDocument.body.textContent, /短名 SRC 已被占用/);
    btn('使用 SRC-2').click();
    assert.equal(second.value, 'SRC-2');
    inputValue(second, '  api  ');
    assert.equal(btn('创建').disabled, false);
    byLabel('预览使用短名 api').click();
    assert.equal(sample.value, 'api::src/config.json');
    assert.equal(target.textContent, 'E:\\server\\src\\src\\config.json');
    assert.equal(drafts.length, 0);
    byLabel('设为主要 src').click();
    inputValue(sample, 'src::config.json');
    assert.equal(target.textContent, 'D:\\client\\src\\config.json');
    inputValue(sample, 'config.json');
    assert.equal(target.textContent, 'E:\\server\\src\\config.json');
    inputValue(sample, 'api::../../config.json');
    assert.match(target.textContent, /无法定位/);
    btn('创建').click();
    await wait();
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].majorIndex, 1);
    assert.deepEqual(drafts[0].roots.map(root => root.alias), ['src', 'api']);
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
