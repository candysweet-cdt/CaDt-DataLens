// workspace-hidden-ctl.test.ts：「关闭工作区」宿主接线工厂的冒烟测试。
// 覆盖：关闭→隐藏+关文件夹+广播、重新打开→清标记、取消隐藏、远端变化重读收敛、
// 幂等（无变化不刷新/不切会话）、远端变化把当前会话切到可见会话。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceHiddenCtl} from '../../src/shell/workspace/workspace-hidden-ctl.ts';
import {setHiddenKeys, isWorkspaceHidden} from '../../src/ai/session/hidden-workspaces.ts';
import {HIDDEN_WORKSPACES_KEY} from '../../src/core/storage-keys.ts';

// Node 下无浏览器 localStorage：注入内存实现，让 reloadFromDisk 能读到 setHiddenKeys 落盘的值。
if (!globalThis.localStorage) {
    const store = new Map();
    // 内存 Storage 只要 getItem/setItem/removeItem → 放宽
    globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
    } as any;
}

function makeEnv({multi = false, folder = 'D:/repos/foo', panel = null} = {}) {
    const state = {folder, emitted: [], refreshes: 0, switched: 0, flashes: []};
    let appHandler = null;
    const deps = {
        rt: {EventsEmit: (name, payload) => state.emitted.push({name, payload})},
        appEvents: {onApp: (name, cb) => { if (name === 'workspace-hidden-changed') appHandler = cb; }},
        get aiPanel() { return panel; },
        isMultiWorkspace: () => multi,
        get workspaceFolder() { return state.folder; },
        closeFolder: () => { state.folder = null; },
        flash: (msg) => state.flashes.push(msg),
        baseNameOf: (p) => String(p || '').split('/').pop(),
    };
    const ctl = createWorkspaceHiddenCtl(() => deps);
    return {ctl, state, fireRemote: (payload) => appHandler && appHandler(payload)};
}

test('close：单工作区当前目录 → 隐藏 + 关文件夹 + 广播 + 刷新 + 文案', () => {
    setHiddenKeys([]);
    let switched = 0;
    const panel = {
        refreshSessionList: () => {}, refreshSessionBadge: () => {},
        bridgeEnsureVisibleSession: () => { switched++; },
    };
    const {ctl, state} = makeEnv({panel});
    ctl.close('D:/repos/foo');
    assert.equal(isWorkspaceHidden('d:/repos/foo'), true);
    assert.equal(state.folder, null, '当前工作区应被 closeFolder 清掉');
    assert.equal(state.emitted.length, 1);
    assert.equal(state.emitted[0].name, 'workspace-hidden-changed');
    assert.equal(switched, 1, '应把当前会话切到可见会话');
    assert.ok(state.flashes.some((m) => m.includes('已关闭工作区')));
});

test('close：多工作区只加隐藏标记，不关文件夹', () => {
    setHiddenKeys([]);
    const {ctl, state} = makeEnv({multi: true, folder: 'D:/other'});
    ctl.close('D:/repos/bar');
    assert.equal(isWorkspaceHidden('d:/repos/bar'), true);
    assert.equal(state.folder, 'D:/other', '多工作区不该动别的窗口绑定');
});

test('revealOnOpen / unhide：清标记并广播', () => {
    setHiddenKeys([]);
    const {ctl, state} = makeEnv();
    ctl.close('D:/repos/foo');
    const before = state.emitted.length;
    ctl.revealOnOpen('d:/repos/foo');
    assert.equal(isWorkspaceHidden('d:/repos/foo'), false, '重新打开应清标记');
    assert.equal(state.emitted.length, before + 1, '应广播清标记');
    // 再隐藏一次，然后 unhide
    ctl.close('D:/repos/foo');
    ctl.unhide('D:/repos/foo');
    assert.equal(isWorkspaceHidden('d:/repos/foo'), false);
});

test('远端变化：重读收敛 + 把当前会话切到可见会话', () => {
    setHiddenKeys([]);
    let switched = 0, refreshed = 0;
    const panel = {
        refreshSessionList: () => { refreshed++; }, refreshSessionBadge: () => {},
        bridgeEnsureVisibleSession: () => { switched++; },
    };
    const {fireRemote} = makeEnv({panel});
    // 模拟另一窗口写入共享 localStorage 后广播：直接写 store（绕过本窗口内存集合），
    // payload 故意传空数组，验证接收方不信任快照、从磁盘重读。
    setHiddenKeys([]); // 本窗口内存 = 空
    globalThis.localStorage.setItem(HIDDEN_WORKSPACES_KEY, JSON.stringify(['d:/repos/remote']));
    fireRemote([]);
    assert.equal(isWorkspaceHidden('D:/REPOS/REMOTE'), true, '应从磁盘重读，不信任 payload');
    assert.ok(refreshed > 0, '应刷新列表');
    assert.ok(switched > 0, '应把当前会话切到可见会话');
});

test('幂等：集合无变化时不刷新、不切会话', () => {
    setHiddenKeys(['d:/repos/foo']);
    let switched = 0, refreshed = 0;
    const panel = {
        refreshSessionList: () => { refreshed++; }, refreshSessionBadge: () => {},
        bridgeEnsureVisibleSession: () => { switched++; },
    };
    const {fireRemote} = makeEnv({panel});
    fireRemote(['d:/repos/foo']); // 与当前一致 → reloadFromDisk 无变化
    assert.equal(refreshed, 0, '无变化不该刷新');
    assert.equal(switched, 0, '无变化不该切会话');
    setHiddenKeys([]);
});
