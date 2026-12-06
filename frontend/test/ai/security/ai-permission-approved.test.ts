// ai-permission-approved.test.ts —— 「总是允许」授权清单：读根可见 / 可撤、清除覆盖四处。
//
// 背景（真实缺口）：config.approvedReadRoots 是审批卡点「总是允许此目录」记住的工作区外
// 读根，凭它直接放行读（security/ai-read-roots.ts + tools-functions-factory 的读授权链），
// 但设置页只画 config.approvedPaths，清除按钮也只清那一个 —— 读根只写不撤，只能手改
// ai-config.json。本文件钉住三件事：
//   ① approvedGrantsOf / hasApprovedGrants / clearApprovedGrants 四类授权都算、都清
//      （第四类是会话级后台浏览器授权 session.browserBackgroundGrant）；
//   ② renderApprovedSettings 把读根与浏览器授权画出来，× 能删掉它；
//   ③ 只剩会话级压缩 / 浏览器授权时清除按钮仍可用（否则用户无处撤销）。
// 渲染用例自带最小 DOM 桩：工厂只在 renderXxx 里碰 document，Node 下不引 jsdom。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    approvedGrantsOf, clearApprovedGrants, hasApprovedGrants, createAIPermissionSettings,
} from '../../../src/ai/security/ai-permission-settings.ts';

(globalThis as any).window = globalThis.window || {addEventListener() {}};

class FakeEl {
    className = '';
    textContent = '';
    type = '';
    disabled = false;
    dataset: Record<string, string> = {};
    children: FakeEl[] = [];
    listeners: Record<string, () => void> = {};
    set innerHTML(_value: string) { this.children = []; }
    get innerHTML() { return ''; }
    appendChild(child: FakeEl) { this.children.push(child); return child; }
    append(...children: FakeEl[]) { for (const child of children) this.children.push(child); }
    addEventListener(type: string, fn: () => void) { this.listeners[type] = fn; }
    /** 递归展开（容器 → 行 → 行内 span/button） */
    all(): FakeEl[] { return this.children.flatMap((child) => [child, ...child.all()]); }
}

(globalThis as any).document = {
    createElement: () => new FakeEl(),
};

/** 造一个带假 DOM 的 pane 实例；config 与 sessions 是可变的（渲染后读它们断言副作用）。 */
function makePane(options: any = {}) {
    const config: any = {profiles: [], approvedPaths: options.writePaths || [], approvedReadRoots: options.readRoots || []};
    const sessions: any[] = options.sessions || [];
    const approved = new FakeEl();
    const approvedClear = new FakeEl();
    const flushes: string[] = [];
    const flushesFlash: string[] = [];
    const mod = (createAIPermissionSettings as any)({
        opt: {approved, approvedClear},
        flash: (text: string, isError: any) => flushesFlash.push(text + (isError ? '!' : '')),
        backend: {},
        readTextFile: async () => { throw new Error('no file'); },
        currentSession: () => null,
        saveAIConfig: () => flushes.push('save'),
        aiNormalizePath: (p: any) => String(p == null ? '' : p),
        aiPathKey: (p: any) => String(p == null ? '' : p).replace(/\\/g, '/').toLowerCase(),
        aiProjectRoot: () => '',
        aiWorkspaceKey: (p: any) => String(p == null ? '' : p).toLowerCase(),
        getConfig: () => config,
        getSessions: () => sessions,
        localClassifier: () => null,
        openSettings: () => {},
        getPluginCommandClassifiers: () => [],
        getPermissionAudit: () => [],
        persistSessions: () => { flushes.push('persist'); },
    }, {});
    return {mod, config, sessions, approved, approvedClear, saves: flushes, flashes: flushesFlash};
}

/** 清单容器的分组标题与行（顺序即渲染顺序）。 */
function describeList(approved: FakeEl) {
    const groups: string[] = [];
    const rows: string[] = [];
    for (const child of approved.children) {
        if (child.className === 'ai-approved-group') groups.push(child.textContent);
        else if (child.className === 'ai-approved-row') rows.push(String(child.children[0].textContent));
    }
    return {groups, rows};
}

test('approvedGrantsOf：四类授权各自归一，脏数据按空处理', () => {
    const grants = approvedGrantsOf(
        {approvedPaths: ['D:/a'], approvedReadRoots: ['D:/b']},
        [
            {id: 's1', compactAllowAlways: true},
            {id: 's2', compactAllowAlways: false},
            {id: 's3', browserBackgroundGrant: true},
            null,
        ],
    );
    assert.deepEqual(grants.writePaths, ['D:/a']);
    assert.deepEqual(grants.readRoots, ['D:/b']);
    assert.deepEqual(grants.compactSessions.map((s: any) => s.id), ['s1']);
    assert.deepEqual(grants.browserSessions.map((s: any) => s.id), ['s3']);
    const dirty = approvedGrantsOf({approvedPaths: 'D:/a', approvedReadRoots: null}, null);
    assert.deepEqual(dirty.writePaths, [], '非数组按空处理，不把字符串当列表');
    assert.deepEqual(dirty.readRoots, []);
    assert.deepEqual(dirty.compactSessions, []);
    assert.deepEqual(dirty.browserSessions, []);
});

test('hasApprovedGrants：只有读根 / 会话压缩 / 浏览器授权时也算有（按钮可用态不能只看写路径）', () => {
    assert.equal(hasApprovedGrants({approvedPaths: [], approvedReadRoots: []}, []), false);
    assert.equal(hasApprovedGrants({approvedPaths: [], approvedReadRoots: ['D:/x']}, []), true);
    assert.equal(hasApprovedGrants({approvedPaths: [], approvedReadRoots: []}, [{id: 's', compactAllowAlways: true}]), true);
    assert.equal(hasApprovedGrants({approvedPaths: [], approvedReadRoots: []}, [{id: 's', browserBackgroundGrant: true}]), true);
    assert.equal(hasApprovedGrants({approvedPaths: [], approvedReadRoots: []}, [{id: 's', compactAllowAlways: false}]), false);
});

test('clearApprovedGrants：写路径与读根一并清空，压缩 / 浏览器授权只清已授权的会话', () => {
    const config: any = {approvedPaths: ['D:/w1', 'D:/w2'], approvedReadRoots: ['D:/r1']};
    const granted = {id: 'a', compactAllowAlways: true, messages: [{role: 'user'}]};
    const browser = {id: 'c', browserBackgroundGrant: true};
    const other = {id: 'b', compactAllowAlways: false};
    const cleared = clearApprovedGrants(config, [granted, browser, other]);
    assert.deepEqual(cleared, {writePaths: 2, readRoots: 1, compact: 1, browser: 1});
    assert.deepEqual(config.approvedPaths, []);
    assert.deepEqual(config.approvedReadRoots, [], '读根必须一起清（曾经漏掉的正是这一处）');
    assert.equal(granted.compactAllowAlways, false);
    assert.equal(browser.browserBackgroundGrant, false);
    assert.deepEqual(granted.messages, [{role: 'user'}], '只改授权位，不动会话内容');
    assert.equal(other.compactAllowAlways, false);
});

test('renderApprovedSettings：写路径与读根分两组画，各自带撤销按钮', () => {
    const pane = makePane({writePaths: ['D:/ws/write'], readRoots: ['D:/lib/read', 'D:/docs/read']});
    pane.mod.renderApprovedSettings();
    const list = describeList(pane.approved);
    assert.deepEqual(list.groups, ['写路径', '工作区外读根']);
    assert.deepEqual(list.rows, ['D:/ws/write', 'D:/lib/read', 'D:/docs/read']);
    assert.equal(pane.approvedClear.disabled, false);
});

test('renderApprovedSettings：只有读根时不出空态、只出读根分组', () => {
    const pane = makePane({readRoots: ['D:/lib/read']});
    pane.mod.renderApprovedSettings();
    const list = describeList(pane.approved);
    assert.deepEqual(list.groups, ['工作区外读根']);
    assert.deepEqual(list.rows, ['D:/lib/read']);
    assert.equal(pane.approved.children.some((el) => el.className === 'ai-approved-empty'), false);
});

test('renderApprovedSettings：都没有时一条合并空态，清除按钮禁用', () => {
    const pane = makePane();
    pane.mod.renderApprovedSettings();
    const empty = pane.approved.children.filter((el) => el.className === 'ai-approved-empty');
    assert.equal(empty.length, 1);
    assert.match(empty[0].textContent, /工作区外读取/);
    assert.equal(pane.approvedClear.disabled, true);
});

test('renderApprovedSettings：会话级后台浏览器授权单独成组，× 撤销并落盘', () => {
    const session = {id: 's-browser', title: '查资料', browserBackgroundGrant: true};
    const pane = makePane({sessions: [session]});
    pane.mod.renderApprovedSettings();
    const list = describeList(pane.approved);
    assert.deepEqual(list.groups, ['AI 浏览器后台授权']);
    assert.deepEqual(list.rows, ['查资料 · 全部浏览器操作（含页面脚本）']);
    assert.equal(pane.approvedClear.disabled, false, '只有浏览器授权时清除按钮也要可用');

    const row = pane.approved.children.find((el) => el.className === 'ai-approved-row');
    row!.children[1].listeners.click();
    assert.equal(session.browserBackgroundGrant, false, '× 撤销该会话的授权');
    assert.ok(pane.saves.includes('persist'), '撤销会话授权要落盘');
    assert.equal(pane.approved.children.some((el) => el.className === 'ai-approved-empty'), true, '撤销后回空态');
});

test('读根行点 ×：按归一化口径删掉那一条、落盘、重画，其它读根保留', () => {
    // 存的是反斜杠与尾分隔符，删的时候要比对同一口径（normalizeReadRoot）
    const pane = makePane({readRoots: ['D:\\lib\\read\\', 'D:/docs/read']});
    pane.mod.renderApprovedSettings();
    const row = pane.approved.children.find((el) => el.className === 'ai-approved-row');
    assert.ok(row, '应渲染出第一行');
    row!.children[1].listeners.click();
    assert.deepEqual(pane.config.approvedReadRoots, ['D:/docs/read'], '反斜杠/尾分隔写法也要能删掉自己');
    assert.equal(pane.saves.length, 1, '删一条要落盘');
    const list = describeList(pane.approved);
    assert.deepEqual(list.rows, ['D:/docs/read'], '重画后只剩另一条');
    assert.match(pane.flashes[0], /已移除读根授权/);
});

test('写路径行点 × 仍只动 approvedPaths，不误删读根', () => {
    const pane = makePane({writePaths: ['D:/ws/write'], readRoots: ['D:/lib/read']});
    pane.mod.renderApprovedSettings();
    const row = pane.approved.children.find(
        (el) => el.className === 'ai-approved-row' && el.children[0].textContent === 'D:/ws/write',
    );
    row!.children[1].listeners.click();
    assert.deepEqual(pane.config.approvedPaths, []);
    assert.deepEqual(pane.config.approvedReadRoots, ['D:/lib/read']);
    assert.match(pane.flashes[0], /已移除授权/);
});

test('只有会话级压缩授权时清除按钮仍可用（禁用判据含三类）', () => {
    const pane = makePane({sessions: [{id: 'a', compactAllowAlways: true}]});
    pane.mod.renderApprovedSettings();
    assert.equal(pane.approvedClear.disabled, false);
    assert.deepEqual(describeList(pane.approved).rows, []);
});
