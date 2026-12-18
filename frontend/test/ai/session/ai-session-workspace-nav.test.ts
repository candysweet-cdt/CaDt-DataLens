// ai-session-workspace-nav.test.ts：工作区导航桥（B32）。
//
// 这批最要紧的一条是**候选池谓词的唯一性**：switchToWorkspace 与 restoreActive 曾各写
// 一套条件、各漏一截（一处漏归档与支线、一处漏临时/沙盒）。现在谓词收进模块一处
// （isWorkspaceEligibleSession），两处行为由同一份代码保证。
//
// DOM 只在 setDraft 用到：极简 input 桩（value / dispatchEvent / focus / setSelectionRange）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionWorkspaceNav} from '../../../src/ai/session/ai-session-workspace-nav.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

function makeEnv(over: any = {}) {
    const calls = {
        jump: [], switch: [], reveal: [], setActive: [], invalidate: 0,
        save: 0, renderList: 0, syncUi: 0, newNoWorkspace: 0, opened: [], persist: 0, prefetch: [],
    };
    const events = [];
    const input = {
        value: '', dataset: {},
        dispatchEvent(ev) { events.push(ev.type); return true; },
        focus() { events.push('focus'); },
        setSelectionRange(a, b) { events.push('sel:' + a + ':' + b); },
    };
    const sessions = over.sessions || [];
    const deps = {
        el: {input: over.noInput ? null : input},
        open: (force) => calls.opened.push(force),
        sessions: {
            list: () => sessions,
            activeId: () => over.activeId || '',
            current: () => over.current || null,
            visible: () => over.visible || sessions,
            isBusy: () => over.busy === true,
            isVirgin: (s) => (typeof over.isVirgin === 'function' ? over.isVirgin(s) : true),
        },
        workspacePath: (s) => (s && s.workspace) || '',
        windowWorkspace: () => over.windowWorkspace || 'D:/ws',
        isMultiWorkspace: () => over.multi === true,
        actions: {
            jumpToMessage: (index) => { calls.jump.push(index); return over.jumpOk !== false; },
            switchTo: (id, reason) => { calls.switch.push({id, reason}); },
            reveal: (id, session) => calls.reveal.push({id, title: session.title}),
            setActive: (id) => calls.setActive.push(id),
            saveConfig: () => { calls.save += 1; },
            renderList: () => { calls.renderList += 1; },
            syncActiveUi: () => { calls.syncUi += 1; },
            newNoWorkspace: () => { calls.newNoWorkspace += 1; },
            persist: () => { calls.persist += 1; },
            prefetchBacking: (s) => calls.prefetch.push(s && s.id),
        },
    };
    return {mod: createAISessionWorkspaceNav(deps), calls, input, events, sessions};
}

const session = (id, extra = {}) => ({id, title: id, workspace: 'D:/ws', updatedAt: 1, ...extra});

// ── locateMessage ──────────────────────────────────────────────────────────

test('定位消息：mid 优先，liveIndex 兜底，找不到返回 false', () => {
    const current = {id: 's1', messages: [{_mid: 'm1'}, {_mid: 'm2'}, {}]};
    const {mod, calls} = makeEnv({current});
    assert.equal(mod.locateMessage('m2', 99), true);
    assert.deepEqual(calls.jump, [1], '按 mid 命中下标 1');
    assert.equal(mod.locateMessage('gone', 2), true, 'mid 失配回落 liveIndex=2');
    assert.deepEqual(calls.jump[1], 2);
    assert.equal(mod.locateMessage('gone', 42), false, 'liveIndex 越界不定位');
    assert.equal(mod.locateMessage('', ''), false);
    const none = makeEnv({current: null});
    assert.equal(none.mod.locateMessage('m1', 0), false, '无会话时 false');
});

test('定位消息：命中会话与本窗口当前会话不一致时不跨会话高亮（同一 liveIndex 也不跳）', () => {
    // A 与 B 都有下标 1；搜索命中的是 B，但当前视图已被 C 抢占。
    const current = {id: 'C', messages: [{_mid: 'x'}, {_mid: 'm2'}, {}]};
    const {mod, calls} = makeEnv({current});
    assert.equal(mod.locateMessage('m2', 1, 'B'), false, '不在本窗口就不定位');
    assert.deepEqual(calls.jump, []);
    assert.equal(mod.locateMessage('m2', 1, 'C'), true, '仍是命中会话才按 mid 定位');
    assert.deepEqual(calls.jump, [1]);
    assert.equal(mod.locateMessage('gone', 1, 'B'), false, '被抢占时连 liveIndex 兜底也不可用');
    assert.deepEqual(calls.jump, [1], '没有新增跳转');
    assert.equal(mod.locateMessage('m2', 1, ''), true, '未传 expectedId 时沿用旧规则');
});

test('定位消息：fallback 槽已被别的消息占住（带别的 mid）时不误跳', () => {
    const current = {id: 's1', messages: [{_mid: 'a'}, {_mid: 'b'}]};
    const {mod, calls} = makeEnv({current});
    // liveIndex=1 已被 mid=b 占据，请求的 mid 不存在 → 不能跳到「别人的消息」上
    assert.equal(mod.locateMessage('gone', 1), false);
    assert.deepEqual(calls.jump, []);
});

// ── setDraft ───────────────────────────────────────────────────────────────

test('setDraft：先开面板，填草稿触发 input，光标到尾', () => {
    const {mod, events, calls} = makeEnv({});
    assert.equal(mod.setDraft('分析这段'), true);
    assert.deepEqual(events, ['input', 'focus', 'sel:4:4']);
    assert.deepEqual(calls.opened, [true]);
});

test('setDraft：没有输入框返回 false（浮窗可能没有 composer）', () => {
    const {mod} = makeEnv({noInput: true});
    assert.equal(mod.setDraft('x'), false);
});

// ── switchToWorkspace ──────────────────────────────────────────────────────

test('切工作区：无候选 false，有候选切最近活动并展开分组', () => {
    const {mod, calls} = makeEnv({
        sessions: [session('old', {updatedAt: 1}), session('new', {updatedAt: 9})],
        activeId: 'old',
    });
    assert.equal(mod.switchToWorkspace('D:/ws'), true);
    assert.deepEqual(calls.switch, [{id: 'new', reason: 'workspace-menu'}]);
    assert.deepEqual(calls.reveal, [{id: 'new', title: 'new'}]);
});

test('切工作区：已是活动会话时只展开不重切', () => {
    const {mod, calls} = makeEnv({sessions: [session('a')], activeId: 'a'});
    assert.equal(mod.switchToWorkspace('D:/ws'), true);
    assert.deepEqual(calls.switch, [], '重复切换会让切换世代作废，必须避免');
    assert.deepEqual(calls.reveal, [{id: 'a', title: 'a'}]);
});

test('切工作区：空路径或无候选返回 false，不擅自新建', () => {
    const {mod, calls} = makeEnv({sessions: []});
    assert.equal(mod.switchToWorkspace(''), false);
    assert.equal(mod.switchToWorkspace('D:/other'), false);
    assert.deepEqual(calls.switch, []);
});

// ── ensureVisible ──────────────────────────────────────────────────────────

test('保证可见：当前可见就什么都不做', () => {
    const {mod, calls} = makeEnv({sessions: [session('a')], current: session('a'), activeId: 'a'});
    assert.equal(mod.ensureVisible(), false);
    assert.deepEqual(calls.switch, []);
});

test('保证可见：切到最近的一条；全无候选时建无工作区沙盒', () => {
    const env = makeEnv({
        sessions: [session('a', {updatedAt: 1}), session('b', {updatedAt: 2})],
        current: session('hidden'),
        visible: [session('a', {updatedAt: 1}), session('b', {updatedAt: 2})],
    });
    assert.equal(env.mod.ensureVisible(), true);
    assert.deepEqual(env.calls.switch, [{id: 'b', reason: 'ensure-visible'}]);

    const empty = makeEnv({current: session('hidden'), visible: []});
    assert.equal(empty.mod.ensureVisible(), true);
    assert.equal(empty.calls.newNoWorkspace, 1, '绝不 newSession()：它的根可能仍是刚隐藏的目录');
});

// ── restoreActive ──────────────────────────────────────────────────────────

test('恢复活动会话：已在槽位只刷列表；否则经选择提交口作废切换世代并落盘', () => {
    const same = makeEnv({sessions: [session('a')], activeId: 'a'});
    assert.equal(same.mod.restoreActive('a'), true);
    assert.equal(same.calls.setActive.length, 0, '已在槽位不重复 setActive');
    assert.equal(same.calls.renderList, 1);

    const move = makeEnv({sessions: [session('a')], activeId: 'b'});
    assert.equal(move.mod.restoreActive('a'), true);
    assert.equal(move.calls.invalidate, 0, '作废责任已收进宿主的 setActive 提交口');
    assert.deepEqual(move.calls.setActive, ['a'], '改选统一走选择提交口');
    assert.equal(move.calls.save, 1);
    assert.equal(move.calls.syncUi, 1);
});

test('恢复活动会话：空 id / 不在候选池 / 单工作区跨仓都拒绝', () => {
    const base = {sessions: [session('a')], activeId: 'b'};
    assert.equal(makeEnv(base).mod.restoreActive(''), false);
    assert.equal(makeEnv({...base, sessions: [session('a', {sideOf: 'x'})]}).mod.restoreActive('a'), false,
        '候选池谓词：支线会话不是「可恢复」的（与切工作区同一套判定）');
    const cross = makeEnv({...base, multi: false, windowWorkspace: 'D:/ws', sessions: [session('a', {workspace: 'D:/other'})]});
    assert.equal(cross.mod.restoreActive('a'), false, '单工作区下恢复别的仓库的会话会停错面板');
});

test('恢复活动会话：多工作区不判跨仓（它的职责就是管多个仓库）', () => {
    const env = makeEnv({
        sessions: [session('a', {workspace: 'D:/other'})],
        activeId: 'b',
        multi: true,
    });
    assert.equal(env.mod.restoreActive('a'), true);
    assert.deepEqual(env.calls.setActive, ['a']);
});

// ── revealActive ───────────────────────────────────────────────────────────

test('展开当前会话：无 id / 找不到 false，命中则 reveal', () => {
    const ok = makeEnv({sessions: [session('a')], activeId: 'a'});
    assert.equal(ok.mod.revealActive(), true);
    assert.deepEqual(ok.calls.reveal, [{id: 'a', title: 'a'}]);
    assert.equal(makeEnv({activeId: ''}).mod.revealActive(), false);
    assert.equal(makeEnv({activeId: 'x', sessions: []}).mod.revealActive(), false);
});

// ── adoptEmptySessionToRoot（多工作区换根后空会话跟随）───────────────────

test('adoptEmptySessionToRoot：多工作区下把没动过的空会话改绑到新根并落盘', () => {
    const current = session('s-new', {workspace: 'D:/old'});
    const {mod, calls} = makeEnv({multi: true, current, sessions: [current]});
    assert.equal(mod.adoptEmptySessionToRoot('D:/new'), true);
    assert.equal(current.workspace, 'D:/new');
    assert.equal(calls.persist, 1, '改绑属于会话 meta，必须落盘');
    assert.equal(calls.renderList, 1, '归属变了列表要按工作区分组重排');
    assert.equal(calls.syncUi, 1, '范围芯片 / 标题跟着刷新');
});

test('adoptEmptySessionToRoot：单工作区 / 忙 / 写过的会话都不改绑', () => {
    const current = session('s-new', {workspace: 'D:/old'});
    const single = makeEnv({multi: false, current, sessions: [current]});
    assert.equal(single.mod.adoptEmptySessionToRoot('D:/new'), false);
    assert.equal(current.workspace, 'D:/old');
    const busy = makeEnv({multi: true, current, sessions: [current], busy: true});
    assert.equal(busy.mod.adoptEmptySessionToRoot('D:/new'), false);
    const written = makeEnv({multi: true, current, sessions: [current], isVirgin: () => false});
    assert.equal(written.mod.adoptEmptySessionToRoot('D:/new'), false);
    assert.equal(current.workspace, 'D:/old');
});

// ── rebindEmptySessionToRoot / rebindEmptySessionToSandbox（作用域行工作区选择器）──

test('rebindEmptySessionToRoot：单/多工作区都改绑当前空会话（保留 id），并落盘刷新', () => {
    for (const multi of [false, true]) {
        const current = session('s-new', {workspace: 'D:/old'});
        const {mod, calls} = makeEnv({multi, current, sessions: [current]});
        assert.equal(mod.rebindEmptySessionToRoot('D:\\new\\'), true);
        assert.equal(current.workspace, 'D:/new', '路径归一（反斜杠 / 尾斜杠）');
        assert.equal(calls.persist, 1);
        assert.equal(calls.renderList, 1);
        assert.equal(calls.syncUi, 1);
    }
});

test('rebindEmptySessionToRoot：沙盒会话可改绑回工作区（清 noWorkspace）', () => {
    const current = session('s-box', {workspace: '', noWorkspace: true});
    const {mod, calls} = makeEnv({current, sessions: [current]});
    assert.equal(mod.rebindEmptySessionToRoot('D:/work/a'), true);
    assert.equal(current.workspace, 'D:/work/a');
    assert.equal((current as any).noWorkspace, false);
    assert.equal(calls.persist, 1);
});

test('rebindEmptySessionToRoot：同根 / 占位 / 忙 / 写过的会话 / 归档 / 支线都不改绑', () => {
    const same = session('s1', {workspace: 'D:/work'});
    const env = makeEnv({current: same, sessions: [same]});
    assert.equal(env.mod.rebindEmptySessionToRoot('d:/WORK/'), false, '同一根（大小写归一）返回 false');
    assert.equal(env.calls.persist, 0);

    const cases = [
        session('stub', {_stub: true}),
        session('arch', {archivedAt: 1}),
        session('side', {sideOf: 'p'}),
    ];
    for (const current of cases) {
        const {mod, calls} = makeEnv({current, sessions: [current]});
        assert.equal(mod.rebindEmptySessionToRoot('D:/new'), false);
        assert.equal(current.workspace, 'D:/ws', '未改动');
        assert.equal(calls.persist, 0);
    }
    const busyCurrent = session('busy');
    const busy = makeEnv({current: busyCurrent, sessions: [busyCurrent], busy: true});
    assert.equal(busy.mod.rebindEmptySessionToRoot('D:/new'), false);
    const written = session('written');
    const w = makeEnv({current: written, sessions: [written], isVirgin: () => false});
    assert.equal(w.mod.rebindEmptySessionToRoot('D:/new'), false);
    assert.equal(makeEnv({current: null}).mod.rebindEmptySessionToRoot('D:/new'), false);
    assert.equal(makeEnv({current: session('x')}).mod.rebindEmptySessionToRoot(''), false);
});

test('rebindEmptySessionToSandbox：当前空会话直接改绑沙盒（不新建），预取沙盒根', () => {
    const current = session('s-new', {workspace: 'D:/work'});
    const {mod, calls} = makeEnv({current, sessions: [current]});
    assert.equal(mod.rebindEmptySessionToSandbox(), true);
    assert.equal(current.id, 's-new', '不新建会话，保留原 id（草稿随会话留着）');
    assert.equal(current.workspace, '');
    assert.equal((current as any).noWorkspace, true);
    assert.deepEqual(calls.prefetch, ['s-new']);
    assert.equal(calls.persist, 1);
    assert.equal(calls.renderList, 1);
    assert.equal(calls.syncUi, 1);
});

test('rebindEmptySessionToSandbox：已是沙盒 / 忙 / 写过的 / 占位都不动', () => {
    const already = session('s-box', {workspace: '', noWorkspace: true});
    const env = makeEnv({current: already, sessions: [already]});
    assert.equal(env.mod.rebindEmptySessionToSandbox(), false);
    assert.equal(env.calls.persist, 0);

    const current = session('s-n');
    const busy = makeEnv({current, sessions: [current], busy: true});
    assert.equal(busy.mod.rebindEmptySessionToSandbox(), false);
    assert.equal((current as any).noWorkspace, undefined);
    const w = makeEnv({current, sessions: [current], isVirgin: () => false});
    assert.equal(w.mod.rebindEmptySessionToSandbox(), false);
    const stub = session('stub', {_stub: true});
    assert.equal(makeEnv({current: stub, sessions: [stub]}).mod.rebindEmptySessionToSandbox(), false);
});

// ── 接线守卫（B32）─────────────────────────────────────────────────────────

test('B32 接线：七个桥只许一行转发，候选池谓词不再散在两处', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    assert.match(panel, /createAISessionWorkspaceNav\(\{/, '面板必须装配导航桥');
    for (const bridge of ['LocateMessage', 'SetDraft', 'SwitchToWorkspaceSession', 'EnsureVisibleSession', 'RestoreActiveSession', 'RevealActiveSession', 'AdoptEmptySessionToRoot']) {
        assert.match(panel, new RegExp('bridge' + bridge + ': [^\\n]*workspaceNav\\.'),
            'bridge' + bridge + ' 必须一行转发到导航桥');
    }
    assert.ok(!/isWorkspaceEligibleSession\(s\) &&/.test(panel),
        '候选池谓词已收进模块，宿主不许再写第二份');
    assert.match(panel, /const workspaceNav = createAISessionWorkspaceNav/, '装配必须存在');
});

test('B32 接线：metasDiffer 的实现落在 merge 模块', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    assert.ok(!/function metasDiffer/.test(panel), '宿主不再自己判差');
    const merge = readFileSync(new URL('../../../src/ai/session/ai-session-merge.ts', import.meta.url), 'utf8');
    assert.match(merge, /export function metasDiffer\(metas: Array<any>, sessions: Array<any>\)/,
        '纯判定应做成 merge 的纯函数（sessionList 经参数传入）');
});
