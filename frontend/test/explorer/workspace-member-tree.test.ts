import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceMemberWatches} from '../../src/explorer/workspace/workspace-member-watches.ts';
import {inBrowser} from '../_helpers/ui-browser.ts';

test('same-name secondary branches refresh locally, retain descendants/focus, and do not revive on stale acknowledgement', t => {
    inBrowser(t, ['./src/explorer/workspace/workspace-member-tree.ts'], async (api, check) => {
        type Ref = {rootId: string; relativePath: string; workspaceId: string};
        type Subscription = {ref: Ref; revision: number; token: string};
        type Watch = {epoch: number; rows: Subscription[]; done(tokens: string[]): void};
        const watches: Watch[] = [];
        const reads: string[] = [];
        const logs: string[] = [];
        const source = new Map<string, string>([['a/src', 'same.txt'], ['b/src', 'same.txt']]);
        let addSibling = false;
        const entry = (name: string, relativePath: string, isDir = false) => ({name, relativePath, isDir});
        const tree = api.createWorkspaceMemberTree({
            watch: (epoch: number, rows: Subscription[]) => new Promise<string[]>(done => watches.push({epoch, rows, done})),
            browse: async ({ref}: {ref: Ref}) => {
                const path = ref.rootId + '/' + ref.relativePath;
                reads.push(path);
                if (ref.relativePath === '') return {entries: [
                    ...(addSibling && ref.rootId === 'a' ? [entry('a-first.txt', 'a-first.txt')] : []),
                    entry('src', 'src', true),
                ], truncated: false};
                const name = source.get(path) ?? 'same.txt';
                return {entries: [entry(name, 'src/' + name)], truncated: false};
            },
            copyPath: (path: string) => logs.push('copy:' + path),
            preview: async (_ref: Ref, _rev: number, path: string) => { logs.push('preview:' + path); },
        });
        const base = {id: 'w', revision: 7, name: 'folder', icon: 'folder', color: 'blue', major: 'p', retiredAliases: [],
            roots: ['p', 'a', 'b'].map(id => ({id, alias: id, path: 'D:/fixture/' + id}))};
        document.body.append(tree.element);
        const find = <E extends Element = HTMLElement>(css: string, node: ParentNode = document) => node.querySelector<E>(css)!;
        const wait = (ms = 25) => new Promise<void>(done => setTimeout(done, ms));
        const last = () => watches.at(-1)!;
        const accept = (request: Watch) => request.done(request.rows.map(row => row.token));
        const notify = (request: Watch, rootId: string, relativePath: string, live = true) => {
            const row = request.rows.find(item => item.ref.rootId === rootId && item.ref.relativePath === relativePath);
            if (!row) throw new Error('Subscription not found: ' + rootId + '/' + relativePath);
            tree.handleMemberChange({kind: 'workspace-member-directory', owner: 'win-test', epoch: request.epoch, token: row.token, live});
        };
        const clickOpen = (branch: HTMLElement) => find('summary', branch).click();

        tree.setProfile(base);
        const a = find<HTMLDetailsElement>('.workspace-member-tree > details:nth-child(1)');
        const b = find<HTMLDetailsElement>('.workspace-member-tree > details:nth-child(2)');
        clickOpen(a);
        await wait();
        const oldest = last();
        clickOpen(b);
        await wait();
        clickOpen(find('details', a));
        await wait();
        clickOpen(find('details', b));
        await wait();
        const current = last();
        check(current.rows.map(row => row.ref.rootId + '/' + row.ref.relativePath).join(',') === 'a/,b/,a/src,b/src',
            'only exact expanded paths subscribed; main repo absent');
        accept(current);
        await wait();
        accept(oldest);
        await wait();
        const aSrc = find<HTMLDetailsElement>('details', a);
        const aFile = find<HTMLButtonElement>('.workspace-member-file', aSrc);
        const bFile = find<HTMLButtonElement>('.workspace-member-file', b);
        check(aFile.textContent === 'same.txt' && bFile.textContent === 'same.txt', 'same names loaded in separate roots');
        bFile.focus();
        let start = reads.length;
        source.set('a/src', 'only-a.txt');
        notify(oldest, 'a', '');
        tree.handleMemberChange({kind: 'workspace-member-directory', owner: 'win-test', epoch: current.epoch, token: 'not-registered', live: true});
        notify(current, 'a', 'src');
        notify(current, 'a', 'src');
        await wait(160);
        check(reads.slice(start).join(',') === 'a/src' &&
            find('.workspace-member-file', aSrc).textContent === 'only-a.txt' && bFile.textContent === 'same.txt',
            'burst notifications and stale epoch only refresh the intended current root/path once');
        check(document.activeElement === bFile && logs.length === 0, 'no focus steal, copy, or preview on notifications');

        start = reads.length;
        addSibling = true;
        const focusedA = find<HTMLButtonElement>('.workspace-member-file', aSrc);
        focusedA.focus();
        notify(current, 'a', '');
        await wait(160);
        check(reads.slice(start).join(',') === 'a/' && find('details', a) === aSrc && aSrc.open &&
            focusedA === document.activeElement && find('.workspace-member-file', aSrc) === focusedA,
            'parent refresh preserves the open child and the actual focused element');
        focusedA.click();
        check(logs.join(',') === 'preview:a::src/only-a.txt', 'manual preview still targets exact member identity');

        start = reads.length;
        const aToken = current.rows.find(row => row.ref.rootId === 'a' && row.ref.relativePath === 'src')!.token;
        clickOpen(aSrc);
        await wait();
        const smaller = last();
        accept(smaller);
        notify(current, 'a', 'src');
        tree.handleMemberChange({kind: 'workspace-member-directory', owner: 'win-test',
            epoch: smaller.epoch, token: aToken, live: true});
        await wait(160);
        check(reads.length === start && !smaller.rows.some(row => row.token === aToken), 'collapse promptly removes exact subscription');

        // Deliberately leave this expansion's acknowledgement pending.
        clickOpen(aSrc);
        await wait();
        const pending = last();
        const reopened = pending.rows.find(row => row.ref.rootId === 'a' && row.ref.relativePath === 'src')!;
        check(reopened.token !== aToken, 'reopen creates a new token');
        start = reads.length;
        tree.setProfile({...base, revision: 8, roots: [base.roots[0], base.roots[2]]});
        check(last().rows.length === 0 && !a.isConnected && find('#main-file').isConnected,
            'removing a member immediately releases the whole old revision and leaves the main tree alone');
        accept(last());
        accept(pending);
        notify(pending, 'a', 'src');
        await wait(165);
        check(reads.length === start && !tree.element.innerText.includes('only-a.txt'), 'late acknowledgement and old events cannot resurrect removed member');
    }, '', '<div id="main-file">main tree sentinel</div>', {strict: true});
});

test('secondary subscriptions cap at 12, hide releases all, missing ack leaves manual refresh working', t => {
    inBrowser(t, ['./src/explorer/workspace/workspace-member-tree.ts'], async (api, check) => {
        type Ref = {rootId: string; relativePath: string; workspaceId: string};
        type Sub = {ref: Ref; revision: number; token: string};
        const watches: {rows: Sub[]; epoch: number}[] = [];
        let refreshes = 0;
        const tree = api.createWorkspaceMemberTree({
            watch: async (epoch: number, rows: Sub[]) => {
                watches.push({epoch, rows});
                throw new Error('本地目录观察不可用');
            },
            browse: async () => { refreshes++; return {entries: [], truncated: false}; },
            copyPath() {},
        });
        const roots = Array.from({length: 16}, (_, index) => ({id: 'r-' + index, alias: 'ws-' + index, path: 'D:/fake/' + index}));
        tree.setProfile({id: 'ws-cap', revision: 1, name: 'many', icon: 'folder', color: 'blue', major: roots[0].id, roots});
        document.body.append(tree.element);
        const wait = (ms = 25) => new Promise<void>(done => setTimeout(done, ms));
        for (const button of tree.element.querySelectorAll('summary')) (button as HTMLElement).click();
        await wait();
        check(watches.at(-1)?.rows.length === 12 && Math.max(...watches.map(req => req.rows.length)) === 12 &&
            refreshes === 15, 'watcher cap does not limit manual browsing to 12 roots');
        const prior = watches.at(-1)!;
        tree.handleMemberChange({kind: 'workspace-member-directory', owner: 'test', epoch: prior.epoch,
            token: prior.rows[0].token, live: true});
        await wait(160);
        check(refreshes === 15, 'a failed watch acknowledgement prevents unsolicited refresh');
        (tree.element.querySelector('.workspace-member-controls button') as HTMLButtonElement).click();
        await wait();
        check(refreshes === 16, 'manual refresh works when watcher registration fails');
        tree.setWatching(false);
        check(watches.at(-1)?.rows.length === 0 && tree.element.querySelectorAll('details[open]').length === 15,
            'hidden pane unsubscribes without collapsing the visible state');
        tree.setWatching(true);
        check(watches.at(-1)?.rows.length === 12, 'returning to pane restores bounded subscriptions');
        tree.setProfile();
        check(watches.at(-1)?.rows.length === 0 && !tree.element.childElementCount, 'closing workspace releases all subscriptions');
    }, '', '', {strict: true});
});

test('only the current host acknowledgement admits buffered changes; revocation before ACK cannot be revived', async () => {
    type Pending = {epoch: number; token: string; resolve: (value: string[]) => void};
    const pending: Pending[] = [];
    let seen = 0;
    const observer = createWorkspaceMemberWatches((epoch, rows) => new Promise(resolve =>
        pending.push({epoch, token: rows[0]?.token ?? '', resolve})));
    const branch = {ref: {workspaceId: 'fixture', rootId: 'r-a', relativePath: 'src'},
        revision: 1, active: () => true, refresh: () => { seen++; }};
    const notice = (candidate: Pending, live: boolean) => observer.notice({
        kind: 'workspace-member-directory', owner: 'window-test', epoch: candidate.epoch,
        token: candidate.token, live,
    });
    observer.sync([branch]);
    const first = pending.at(-1)!;
    notice(first, true);
    assert.equal(seen, 0);
    first.resolve([first.token, 'unknown']);
    await Promise.resolve();
    assert.equal(seen, 1, 'the one early event is admitted if that same latest token was installed');

    observer.sync([]);
    const clearing = pending.at(-1)!;
    observer.sync([branch]);
    const second = pending.at(-1)!;
    notice(second, true);
    notice(second, false);
    second.resolve([second.token]);
    clearing.resolve([]);
    await Promise.resolve();
    notice(second, true);
    notice(first, true);
    assert.equal(seen, 1, 'a revocation supersedes an in-flight ACK and rejects the old token');
    observer.sync([branch], branch);
    const retry = pending.at(-1)!;
    assert.ok(retry.epoch > second.epoch);
    retry.resolve([retry.token]);
    await Promise.resolve();
    notice(retry, true);
    assert.equal(seen, 2, 'an explicit manual retry may reinstall a watched branch');
});

test('member tree wires file management: multi-select, context menu, shortcuts, drag & drop, member removal', t => {
    inBrowser(t, ['./src/explorer/workspace/workspace-member-tree.ts'], async (api, check) => {
        type Ref = {rootId: string; relativePath: string; workspaceId: string};
        const calls: any[] = [];
        const menus: any[][] = [];
        const entries: Record<string, any[]> = {
            'a/': [
                {name: 'one.txt', relativePath: 'one.txt', isDir: false},
                {name: 'two.txt', relativePath: 'two.txt', isDir: false},
                {name: 'sub', relativePath: 'sub', isDir: true},
            ],
        };
        const tree = api.createWorkspaceMemberTree({
            browse: async ({ref}: {ref: Ref}) => ({
                entries: entries[ref.rootId + '/' + ref.relativePath] || [], truncated: false,
            }),
            copyPath: () => {},
            open: () => { calls.push(['open']); },
            ops: {
                absolutePath: () => 'D:/fake',
                displayPath: (target: any) => target.alias + '::' + target.relativePath,
                promptCreate: () => { calls.push(['create']); },
                promptRename: (target: any) => { calls.push(['rename', target.name]); },
                remove: (list: any[]) => { calls.push(['remove', list.map((item: any) => item.name)]); },
                copy: (list: any[]) => { calls.push(['copy', list.map((item: any) => item.name)]); },
                cut: (list: any[]) => { calls.push(['cut', list.map((item: any) => item.name)]); },
                paste: (dest: any) => { calls.push(['paste', dest.relativePath]); return Promise.resolve(); },
                move: (list: any[], dest: any) => {
                    calls.push(['move', list.map((item: any) => item.name), dest.relativePath]);
                    return Promise.resolve();
                },
                showInFolder: () => { calls.push(['show']); },
                openTarget: () => { calls.push(['openTarget']); },
                copyText: (text: string) => { calls.push(['copyText', text]); },
                subscribeChanges: () => () => {},
            },
            openMenu: (items: any[]) => { menus.push(items); },
        });
        const base = {
            id: 'w', revision: 7, name: 'folder', icon: 'folder', color: 'blue', major: 'p', retiredAliases: [],
            roots: ['p', 'a'].map(id => ({id, alias: id, path: 'D:/fixture/' + id})),
        };
        document.body.append(tree.element);
        tree.setProfile(base);
        const find = <E extends Element = HTMLElement>(css: string, node: ParentNode = document) => node.querySelector<E>(css)!;
        const wait = (ms = 25) => new Promise<void>(done => setTimeout(done, ms));
        const branch = find<HTMLDetailsElement>('.workspace-member-tree > details:nth-child(1)');
        find('summary', branch).click();
        await wait();
        const one = find<HTMLButtonElement>('.workspace-member-file', branch);
        const two = Array.from(branch.querySelectorAll<HTMLButtonElement>('.workspace-member-file')).find(b => b.textContent === 'two.txt')!;
        check(one.textContent === 'one.txt', 'file rows rendered');

        // 单击：选中 + 正常打开。
        one.click();
        check(tree.getSelection().length === 1 && tree.getSelection()[0].name === 'one.txt', 'click selects the node');
        check(calls.some(call => call[0] === 'open'), 'click still opens the file');

        // Ctrl+点击：多选。
        two.dispatchEvent(new MouseEvent('click', {bubbles: true, ctrlKey: true}));
        check(tree.getSelection().length === 2, 'ctrl+click extends the selection: ' + tree.getSelection().length);

        // 右键菜单：文件节点有全套动作。
        one.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 5, clientY: 6}));
        const fileMenu = menus[0];
        const labels = fileMenu.flatMap((item: any) => item.row || [item]).map((item: any) => item.label || '');
        check(fileMenu[0].row.find((item: any) => item.label === '重命名…').disabled, '多选时禁用重命名');
        check(labels.includes('打开') && labels.includes('复制') && labels.includes('剪切') && labels.includes('粘贴') &&
            labels.includes('重命名…') && labels.includes('删除') && labels.includes('复制工作区路径') &&
            labels.includes('在文件管理器中显示'), 'file menu is fully wired: ' + labels.join('/'));

        // 右键菜单：成员根只有安全动作（可新建，不可重命名 / 删除）。
        find('summary', branch).dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true}));
        const rootLabels = menus[1].flatMap((item: any) => item.row || [item]).map((item: any) => item.label || '');
        check(menus[1][0].row.find((item: any) => item.label === '剪切').disabled, '成员根不可剪切');
        check(rootLabels.includes('新建'), 'member root can create inside: ' + rootLabels.join('/'));
        check(!rootLabels.includes('删除') && !rootLabels.includes('重命名…'), 'member root cannot be deleted or renamed');

        // 快捷键：Delete / F2 / Ctrl+C。
        one.focus();
        one.dispatchEvent(new KeyboardEvent('keydown', {key: 'Delete', bubbles: true, cancelable: true}));
        check(calls.some(call => call[0] === 'remove'), 'Delete deletes the selection');
        one.dispatchEvent(new KeyboardEvent('keydown', {key: 'F2', bubbles: true, cancelable: true}));
        check(calls.some(call => call[0] === 'rename'), 'F2 renames the single selection');
        one.dispatchEvent(new KeyboardEvent('keydown', {key: 'c', ctrlKey: true, bubbles: true, cancelable: true}));
        check(calls.some(call => call[0] === 'copy'), 'Ctrl+C copies the selection');

        // 拖放：把文件拖到成员内的另一个目录。
        const transfer = new DataTransfer();
        one.dispatchEvent(new DragEvent('dragstart', {bubbles: true, dataTransfer: transfer}));
        const sub = find<HTMLDetailsElement>('details', branch);
        sub.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer}));
        const moves = calls.filter(call => call[0] === 'move');
        check(moves.length === 1 && moves[0][2] === 'sub', 'drop only handled by the innermost directory (no bubbling to the root): ' + JSON.stringify(moves));

        // 成员移除：分支消失、选择清空，但不触发任何写盘动作。
        const before = calls.length;
        tree.setProfile({...base, revision: 8, roots: [base.roots[0]]});
        check(tree.element.childElementCount === 0 && tree.getSelection().length === 0, 'removed member disappears with its selection');
        check(calls.length === before, 'removing a member performs no file operation');
    }, '', '', {strict: true});
});
