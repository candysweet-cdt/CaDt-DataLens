// frontend/test/explorer/workspace-member-ops.test.ts
// 附加目录（成员）文件管理的真实文件系统用例。
//
// 全部用 mkdtemp 出来的临时目录 + node:fs，跑的是生产同一份判定与操作编排：
//   core/workspace/workspace-member-fs.ts      纯判定（路径 / 保护 / 脏状态 / 剪贴板）
//   core/workspace/workspace-member-ops.ts     文件系统引擎（端口化）
//   explorer/workspace/workspace-member-ops.ts 界面编排（弹窗 / 剪贴板 / 提示）
// 不做文件系统 mock：文件真的被创建 / 改名 / 移动 / 删除，断言落在磁盘状态上。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
    renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {
    createWorkspaceMemberUiOps, type MemberTreeOps,
} from '../../src/explorer/workspace/workspace-member-ops.ts';
import {
    memberDirtyDocs, memberDisplayPath, memberTabName, memberUniqueTargets,
    type MemberFsPort, type MemberOpenDoc, type MemberRef, type MemberTarget,
} from '../../src/core/workspace/workspace-member-fs.ts';
import {
    memberCreateEntry, memberDeleteEntries, memberMoveEntries, memberPasteEntries,
    memberRenameEntry, type MemberOpsDeps,
} from '../../src/core/workspace/workspace-member-ops.ts';

// —— 真实文件系统的端口实现（语义与 Wails 后端一致）——
function realFsPort(): MemberFsPort {
    return {
        async createEntry(dir: string, name: string, isDir: boolean) {
            const target = join(dir, name);
            if (existsSync(target)) throw new Error('已存在同名项目');
            if (isDir) mkdirSync(target);
            else writeFileSync(target, '', 'utf8');
            return target;
        },
        async renameEntry(path: string, newName: string) {
            const target = join(dirname(path), newName);
            if (existsSync(target)) throw new Error('已存在同名项目');
            renameSync(path, target);
            return target;
        },
        async deleteEntry(path: string) {
            rmSync(path, {recursive: true, force: true});
        },
        async copyEntry(src: string, destDir: string, newName: string) {
            const target = join(destDir, newName);
            if (existsSync(target)) throw new Error('已存在同名项目');
            copyFileSync(src, target);
            return target;
        },
        async moveEntry(src: string, destDir: string, newName: string) {
            const target = join(destDir, newName);
            if (existsSync(target)) throw new Error('已存在同名项目');
            renameSync(src, target);
            return target;
        },
        async suggestCopyName(dir: string, name: string) {
            const dot = name.lastIndexOf('.');
            const stem = dot > 0 ? name.slice(0, dot) : name;
            const ext = dot > 0 ? name.slice(dot) : '';
            let index = 1;
            let candidate = name;
            while (existsSync(join(dir, candidate))) {
                candidate = stem + ' (' + index + ')' + ext;
                index += 1;
            }
            return candidate;
        },
    };
}

/** 生产后端的绑定名（与 frontend/src/types/backend.d.ts 一致）。 */
function wailsBackend(fs: MemberFsPort) {
    return {
        CreateEntry: (dir: string, name: string, isDir: boolean) => fs.createEntry(dir, name, isDir),
        RenameEntry: (path: string, newName: string) => fs.renameEntry(path, newName),
        DeleteEntry: (path: string) => fs.deleteEntry(path),
        CopyEntry: (src: string, destDir: string, newName: string) => fs.copyEntry(src, destDir, newName),
        MoveEntry: (src: string, destDir: string, newName: string) => fs.moveEntry(src, destDir, newName),
        SuggestCopyName: (dir: string, name: string, isDir: boolean) =>
            fs.suggestCopyName ? fs.suggestCopyName(dir, name, isDir) : Promise.resolve(name),
        ShowInFolder: async () => {},
    };
}

type Profile = {
    id: string; revision: number; name: string; icon: string; color: string; major: string;
    roots: Array<{id: string; alias: string; path: string}>;
    retiredAliases: string[];
};

type Harness = {
    base: string;
    webDir: string;
    apiDir: string;
    docs: MemberOpenDoc[];
    flashes: string[];
    copied: string[];
    opened: string[];
    dialogs: Array<{title: string; value: string; submit: (value: string) => Promise<void>}>;
    confirms: Array<{message: string; action: () => Promise<void>}>;
    remaps: Array<[string, string]>;
    ops: MemberTreeOps;
    absolutePath: (ref: MemberRef, purpose: 'file' | 'directory') => string;
    target: (rootId: string, relativePath: string, isDir: boolean, name?: string) => MemberTarget;
    setProfile: (next: Profile) => void;
    engineDeps: MemberOpsDeps;
    cleanup: () => void;
};

function makeHarness(): Harness {
    const base = mkdtempSync(join(tmpdir(), 'cadt-member-'));
    const webDir = join(base, 'web');
    const apiDir = join(base, 'api');
    mkdirSync(webDir);
    mkdirSync(apiDir);
    const docs: MemberOpenDoc[] = [];
    const flashes: string[] = [];
    const copied: string[] = [];
    const opened: string[] = [];
    const dialogs: Harness['dialogs'] = [];
    const confirms: Harness['confirms'] = [];
    const remaps: Array<[string, string]> = [];
    let profile: Profile = {
        id: 'ws-1', revision: 1, name: '商城联调', icon: 'folder', color: 'blue', major: 'r1',
        roots: [
            {id: 'r1', alias: 'web', path: webDir},
            {id: 'r2', alias: 'api', path: apiDir},
        ],
        retiredAliases: [],
    };
    const absolutePath = (ref: MemberRef, purpose: 'file' | 'directory') => {
        const root = profile.roots.find(item => item.id === ref.rootId);
        if (!root) return '';
        const rel = String(ref.relativePath || '').replace(/\\/g, '/');
        if (!rel) return purpose === 'directory' ? root.path : '';
        return join(root.path, ...rel.split('/').filter(Boolean));
    };
    const target = (rootId: string, relativePath: string, isDir: boolean, name?: string) => {
        const root = profile.roots.find(item => item.id === rootId)!;
        const last = relativePath.split('/').filter(Boolean).pop() || root.alias;
        return {
            ref: {workspaceId: profile.id, rootId, relativePath},
            alias: root.alias,
            relativePath,
            name: name ?? last,
            isDir,
        };
    };
    const engineDeps: MemberOpsDeps = {
        fs: realFsPort(),
        absolutePath,
        openDocs: () => docs,
        remapPath: (oldPath, newPath) => {
            remaps.push([oldPath, newPath]);
            for (const doc of docs) {
                if (!doc.path) continue;
                if (doc.path === oldPath) doc.path = newPath;
                else if (doc.path.startsWith(oldPath + '/')) doc.path = newPath + doc.path.slice(oldPath.length);
            }
        },
    };
    const ops = createWorkspaceMemberUiOps({
        backend: wailsBackend(realFsPort()),
        absolutePath,
        openDocs: () => docs,
        remapPath: engineDeps.remapPath,
        openNameDialog: (options) => {
            dialogs.push({
                title: options.title,
                value: options.value ?? '',
                submit: async (value: string) => { await options.onSubmit(value); },
            });
        },
        openConfirmDialog: (message, action) => {
            confirms.push({message, action: action as () => Promise<void>});
        },
        flash: (message: string) => { flashes.push(message); },
        openPath: (path: string) => { opened.push(path); },
        copyText: (text: string) => { copied.push(text); },
        readOnlyMode: () => false,
    });
    return {
        base, webDir, apiDir, docs, flashes, copied, opened, dialogs, confirms, remaps, ops,
        absolutePath, target, engineDeps,
        setProfile: (next: Profile) => { profile = next; },
        cleanup: () => { rmSync(base, {recursive: true, force: true}); },
    };
}

test('附加目录内新建文件与文件夹（含子目录），落点由实际选择的节点决定', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    const root = h.target('r2', '', true, 'api');
    const sub = h.target('r2', 'sub', true, 'sub');

    h.ops.promptCreate(root.ref, false);
    assert.equal(h.dialogs.length, 1, '新建文件走统一名称弹窗');
    await h.dialogs[0].submit('data.json');
    assert.ok(existsSync(join(h.apiDir, 'data.json')), '文件真的落在成员根目录里');
    assert.deepEqual(h.opened, [join(h.apiDir, 'data.json')], '新建文件后按常规路径打开');

    h.ops.promptCreate(root.ref, true);
    await h.dialogs[1].submit('sub');
    assert.ok(existsSync(join(h.apiDir, 'sub')) && statSync(join(h.apiDir, 'sub')).isDirectory(), '文件夹真的建在成员根目录里');

    // 在成员目录的子目录里新建：落点必须跟着选中的节点走，不是永远落根目录。
    h.ops.promptCreate(sub.ref, false);
    await h.dialogs[2].submit('inner.json');
    assert.ok(existsSync(join(h.apiDir, 'sub', 'inner.json')), '子目录里新建的文件落在子目录');
    assert.ok(!existsSync(join(h.apiDir, 'inner.json')), '不会误落到成员根目录');
});

test('重命名文件与文件夹：磁盘改名，标签跟随新路径，未保存状态不丢', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    writeFileSync(join(h.apiDir, 'old.json'), 'x', 'utf8');
    const file = h.target('r2', 'old.json', false, 'old.json');
    h.docs.push({path: join(h.apiDir, 'old.json'), name: 'old.json', dirty: true});

    h.ops.promptRename(file);
    assert.equal(h.dialogs.length, 1);
    await h.dialogs[0].submit('new.json');
    assert.ok(!existsSync(join(h.apiDir, 'old.json')), '旧名字在磁盘上消失');
    assert.equal(readFileSync(join(h.apiDir, 'new.json'), 'utf8'), 'x', '内容没变');
    assert.deepEqual(h.remaps, [[join(h.apiDir, 'old.json'), join(h.apiDir, 'new.json')]], '打开的标签被改码到新路径');
    assert.equal(h.docs[0].path, join(h.apiDir, 'new.json'), '标签指向新路径');
    assert.equal(h.docs[0].dirty, true, '未保存状态保留');
});

test('删除：先弹确认；有未保存修改时确认文案点明会丢', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    writeFileSync(join(h.apiDir, 'gone.json'), 'x', 'utf8');
    const file = h.target('r2', 'gone.json', false, 'gone.json');

    h.ops.remove([file]);
    assert.equal(h.confirms.length, 1, '删除前要确认');
    assert.ok(existsSync(join(h.apiDir, 'gone.json')), '确认之前不删');
    await h.confirms[0].action();
    assert.ok(!existsSync(join(h.apiDir, 'gone.json')), '确认后真的删掉了');

    // 有未保存修改时，文案必须点明「修改会一并丢失」。
    writeFileSync(join(h.apiDir, 'dirty.json'), 'x', 'utf8');
    h.docs.push({path: join(h.apiDir, 'dirty.json'), name: 'dirty.json', dirty: true});
    h.ops.remove([h.target('r2', 'dirty.json', false, 'dirty.json')]);
    assert.equal(h.confirms.length, 2);
    assert.ok(h.confirms[1].message.includes('未保存'), '确认文案点明未保存的修改：' + h.confirms[1].message);
    await h.confirms[1].action();
    assert.ok(!existsSync(join(h.apiDir, 'dirty.json')));
});

test('成员根目录行不允许删除 / 重命名 / 剪切', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    writeFileSync(join(h.apiDir, 'keep.json'), 'x', 'utf8');
    const root = h.target('r2', '', true, 'api');

    h.ops.remove([root]);
    assert.equal(h.confirms.length, 0, '成员根不弹删除确认');
    assert.ok(h.flashes.some(text => text.includes('成员根目录')), '给出明确拒绝理由：' + h.flashes.join('|'));

    h.ops.promptRename(root);
    assert.equal(h.dialogs.length, 0, '成员根不弹重命名弹窗');

    h.ops.cut([root]);
    assert.ok(h.flashes.some(text => text.includes('成员根目录')), '成员根不能剪切');
    assert.ok(existsSync(join(h.apiDir, 'keep.json')), '磁盘文件没被动过');
});

test('复制 / 剪切 / 粘贴：成员目录内跨目录复制与移动都落到磁盘', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    mkdirSync(join(h.apiDir, 'dest'));
    writeFileSync(join(h.apiDir, 'a.json'), 'A', 'utf8');
    writeFileSync(join(h.apiDir, 'b.json'), 'B', 'utf8');
    const a = h.target('r2', 'a.json', false, 'a.json');
    const b = h.target('r2', 'b.json', false, 'b.json');
    const dest = h.target('r2', 'dest', true, 'dest');

    h.ops.copy([a]);
    await h.ops.paste(dest.ref);
    assert.ok(existsSync(join(h.apiDir, 'dest', 'a.json')), '复制后目标目录里出现副本');
    assert.ok(existsSync(join(h.apiDir, 'a.json')), '复制不删源文件');

    h.ops.cut([b]);
    await h.ops.paste(dest.ref);
    assert.ok(existsSync(join(h.apiDir, 'dest', 'b.json')), '剪切后目标目录里出现文件');
    assert.ok(!existsSync(join(h.apiDir, 'b.json')), '剪切把源文件搬走了');
});

test('粘贴重名时自动改名，不覆盖既有文件', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    mkdirSync(join(h.apiDir, 'dest'));
    writeFileSync(join(h.apiDir, 'c.json'), 'C', 'utf8');
    writeFileSync(join(h.apiDir, 'dest', 'c.json'), 'OLD', 'utf8');
    h.ops.copy([h.target('r2', 'c.json', false, 'c.json')]);
    await h.ops.paste(h.target('r2', 'dest', true, 'dest').ref);
    assert.equal(readFileSync(join(h.apiDir, 'dest', 'c.json'), 'utf8'), 'OLD', '既有同名文件没被覆盖');
    const names = readdirSync(join(h.apiDir, 'dest'));
    assert.equal(names.length, 2, '冲突时另起一个名字：' + names.join(','));
});

test('源文件夹之间：复制允许，移动（剪切 / 拖放）一律拒绝并提示改用复制', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    writeFileSync(join(h.apiDir, 'x.json'), 'X', 'utf8');
    const x = h.target('r2', 'x.json', false, 'x.json');
    const webRoot = h.target('r1', '', true, 'web');

    // 跨源文件夹复制：允许。
    h.ops.copy([x]);
    await h.ops.paste(webRoot.ref);
    assert.ok(existsSync(join(h.webDir, 'x.json')), '跨源文件夹复制成功');

    // 跨源文件夹移动：拒绝。
    h.ops.cut([x]);
    await h.ops.paste(webRoot.ref);
    assert.ok(h.flashes.some(text => text.includes('不能在源文件夹之间移动')), '跨源移动有明确提示：' + h.flashes.join('|'));
    assert.ok(existsSync(join(h.apiDir, 'x.json')), '源文件没被搬走');

    // 跨源文件夹拖放移动：同样拒绝。
    h.flashes.length = 0;
    await h.ops.move([x], webRoot.ref);
    assert.ok(h.flashes.some(text => text.includes('不能在源文件夹之间移动')), '拖放跨源移动有明确提示');
    assert.ok(existsSync(join(h.apiDir, 'x.json')), '拖放跨源移动没有动文件');
});

test('拖放移动：成员内跨目录移动文件，源目录不再留副本', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    mkdirSync(join(h.apiDir, 'dest'));
    writeFileSync(join(h.apiDir, 'm.json'), 'M', 'utf8');
    const file = h.target('r2', 'm.json', false, 'm.json');
    await h.ops.move([file], h.target('r2', 'dest', true, 'dest').ref);
    assert.ok(existsSync(join(h.apiDir, 'dest', 'm.json')), '文件被搬到目标目录');
    assert.ok(!existsSync(join(h.apiDir, 'm.json')), '源目录不再留副本');
});

test('未保存保护：删除未保存的文件会被拦下（引擎层返回 DIRTY）', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    writeFileSync(join(h.apiDir, 'dirty.json'), 'x', 'utf8');
    h.docs.push({path: join(h.apiDir, 'dirty.json'), name: 'dirty.json', dirty: true});
    const target = h.target('r2', 'dirty.json', false, 'dirty.json');
    const blocked = await memberDeleteEntries(h.engineDeps, [target]);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, 'DIRTY', '未确认前不删');
    assert.equal(blocked.dirty?.length, 1);
    assert.ok(existsSync(join(h.apiDir, 'dirty.json')), '文件还在');
    const confirmed = await memberDeleteEntries(h.engineDeps, [target], {confirmed: true});
    assert.equal(confirmed.ok, true);
    assert.ok(!existsSync(join(h.apiDir, 'dirty.json')), '确认后才删');
});

test('成员移除后：磁盘文件仍在，操作被明确拒绝，已打开的标签不受影响', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    writeFileSync(join(h.apiDir, 'keep.json'), 'x', 'utf8');
    const file = h.target('r2', 'keep.json', false, 'keep.json');
    h.docs.push({path: join(h.apiDir, 'keep.json'), name: 'keep.json', dirty: true});

    // 成员从工作区移除：只解除关联，磁盘文件与已打开的标签都不动。
    h.setProfile({
        id: 'ws-1', revision: 2, name: '商城联调', icon: 'folder', color: 'blue', major: 'r1',
        roots: [{id: 'r1', alias: 'web', path: h.webDir}],
        retiredAliases: ['api'],
    });

    h.ops.remove([file]);
    assert.ok(h.flashes.some(text => text.includes('不可用')), '对已移除成员的操作被拒绝：' + h.flashes.join('|'));
    assert.equal(h.confirms.length, 0, '不会走到删除确认');
    assert.ok(existsSync(join(h.apiDir, 'keep.json')), '磁盘文件仍在（成员移除不删文件）');
    assert.equal(h.docs.length, 1, '已打开的标签没被关掉');
    assert.equal(h.docs[0].dirty, true, '脏状态没丢');
});

test('同名文件区分：两个源文件夹里的同名文件给出不同的来源短名', () => {
    assert.equal(memberDisplayPath('api', 'src/config.json'), 'api::src/config.json');
    assert.equal(memberTabName('api', 'config.json'), 'api · config.json');
    assert.notEqual(memberTabName('api', 'config.json'), memberTabName('web', 'config.json'),
        '两个根里的同名文件在标题上能区分');
});

test('纯判定：目标去重丢掉被父目录覆盖的子项，脏文档按目录包含匹配', () => {
    const items: MemberTarget[] = [
        {ref: {workspaceId: 'w', rootId: 'r', relativePath: 'dir'}, alias: 'a', relativePath: 'dir', name: 'dir', isDir: true},
        {ref: {workspaceId: 'w', rootId: 'r', relativePath: 'dir/file.txt'}, alias: 'a', relativePath: 'dir/file.txt', name: 'file.txt', isDir: false},
        {ref: {workspaceId: 'w', rootId: 'r', relativePath: 'dir'}, alias: 'a', relativePath: 'dir', name: 'dir', isDir: true},
    ];
    const unique = memberUniqueTargets(items);
    assert.equal(unique.length, 1, '重复项与被父目录覆盖的子项都被丢掉');

    const docs: MemberOpenDoc[] = [
        {path: 'D:/x/dir/inner.txt', name: 'inner.txt', dirty: true},
        {path: 'D:/x/other.txt', name: 'other.txt', dirty: true},
        {path: 'D:/x/dir/inner.txt', name: 'inner.txt', dirty: false},
    ];
    const hit = memberDirtyDocs(docs, [{path: 'D:/x/dir', isDir: true}]);
    assert.equal(hit.length, 1, '只有落在目录目标里的未保存文档被命中');
    assert.equal(hit[0].path, 'D:/x/dir/inner.txt');
});

test('引擎层：成员根作为删除 / 移动目标一律拒绝', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    const root = h.target('r2', '', true, 'api');
    const deleted = await memberDeleteEntries(h.engineDeps, [root]);
    assert.equal(deleted.blocked, 'ROOT_PROTECTED');
    const moved = await memberMoveEntries(h.engineDeps, [root], h.target('r2', 'dest', true, 'dest').ref);
    assert.equal(moved.ok, false);
    assert.ok((moved.message || '').includes('成员根目录'));
    const created = await memberCreateEntry(h.engineDeps, root.ref, 'ok.json', false);
    assert.equal(created.ok, true, '往成员根里新建是允许的');
});

test('引擎层：粘贴到自身子目录被跳过，复制与移动按剪切分别处理', async t => {
    const h = makeHarness();
    t.after(h.cleanup);
    mkdirSync(join(h.apiDir, 'dir'));
    writeFileSync(join(h.apiDir, 'dir', 'in.txt'), 'I', 'utf8');
    const dir = h.target('r2', 'dir', true, 'dir');
    const inside = h.target('r2', 'dir/in.txt', false, 'in.txt');

    // 把文件夹粘进它自己 → 跳过，不造出嵌套副本。
    const copied = await memberPasteEntries(h.engineDeps, {items: [dir], cut: false}, dir.ref);
    assert.equal(copied.ok, true);
    assert.equal(copied.skipped, 1, '把文件夹粘进它自己会被跳过');
    assert.ok(!existsSync(join(h.apiDir, 'dir', 'dir')), '不会造出嵌套副本');

    // 把子文件复制回同一目录 → 正常复制并自动改名，不覆盖原文件。
    const copiedFile = await memberPasteEntries(h.engineDeps, {items: [inside], cut: false}, dir.ref);
    assert.equal(copiedFile.ok, true);
    assert.equal(copiedFile.skipped, 0);
    assert.ok(existsSync(join(h.apiDir, 'dir', 'in (1).txt')), '重名时另起一个名字');
    assert.equal(readFileSync(join(h.apiDir, 'dir', 'in.txt'), 'utf8'), 'I', '原文件没被覆盖');

    // 已经在目标目录里的移动 → 跳过。
    const moved = await memberMoveEntries(h.engineDeps, [dir], dir.ref);
    assert.equal(moved.ok, true);
    assert.equal(moved.skipped, 1, '已经在目标目录里的项被跳过');
});
