// ai-plan-io.test.ts —— 计划文件定位 / 落盘 / 打开的行为（B41）。
//
// 这段原先在面板闭包里，只能靠源码切片断言「路径怎么拼」。搬进 session/ai-plan-io.ts
// 后可以用假后端跑四条真实分支：会话根优先、文件被删补写、墓碑拦下不复活、写失败不打开。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPlanIo} from '../../../src/ai/session/ai-plan-io.ts';

function makeEnv(overrides = {}) {
    const calls = {ensureDir: [], save: [], stat: [], opened: [], virtual: [], flash: [], fileChanged: [], persist: 0};
    const state: any = {
        session: {
            id: 's1',
            title: '计划：重构登录',
            workspace: '/repo/a',
            activePlan: {markdown: '# 计划正文', status: 'pending', ts: 1700000000000, title: '重构登录'},
        },
        clearedAt: 0,
        blocks: false,
        saveThrows: null,
        hasSave: true,
        hasEnsureDir: true,
        hasStat: true,
        hasVirtual: true,
    };
    Object.assign(state, overrides);

    const io = createAIPlanIo({
        sessions: {current: () => state.session},
        paths: {
            projectRoot: () => '/repo/a',
            join: (root, rel) => root + '/' + rel,
            normalize: (path) => path,
        },
        cleanup: {
            blocksOpen: () => state.blocks,
            clearedAt: async () => state.clearedAt,
        },
        io: {
            ensureDir: state.hasEnsureDir ? async (dir) => { calls.ensureDir.push(dir); } : null,
            save: state.hasSave
                ? async (abs, body) => {
                    calls.save.push({abs, body});
                    if (state.saveThrows) throw state.saveThrows;
                }
                : null,
            stat: state.hasStat ? async (abs) => { calls.stat.push(abs); return state.statResult || {exists: true}; } : null,
        },
        open: {
            file: (abs) => calls.opened.push(abs),
            virtualDoc: state.hasVirtual ? (name, text, opts) => calls.virtual.push({name, text, opts}) : null,
        },
        ui: {
            flash: (text, isError) => calls.flash.push({text, isError: !!isError}),
            fileChanged: (abs) => calls.fileChanged.push(abs),
        },
        persist: {sessions: () => { calls.persist += 1; }},
    });
    return {io, calls, state};
}

test('目标路径：没有计划或正文为空白时不产出目标', () => {
    const blank = makeEnv();
    blank.state.session.activePlan = {markdown: '   ', status: 'pending'};
    assert.equal(blank.io.targetOf(), null);

    const none = makeEnv();
    none.state.session.activePlan = null;
    assert.equal(none.io.targetOf(), null);
});

test('目标路径：根优先取会话记下的工作区（换过工作区也不写到新目录）', () => {
    const {io, state} = makeEnv();
    state.session.workspace = '/repo/old';
    const target = io.targetOf();
    assert.ok(target.abs.startsWith('/repo/old/'), '会话自己的根优先');
    assert.equal(target.dir, '/repo/old/.cadt/plan');
    assert.ok(target.body.includes('# 计划正文'), '正文由 core 的 planFileBody 拼，不在这里重写');
});

test('目标路径：会话没有工作区时回落项目根；两者都空则 null', () => {
    const {io, state} = makeEnv();
    state.session.workspace = '';
    assert.ok(io.targetOf().abs.startsWith('/repo/a/'));

    const noRoot = makeEnv({session: {id: 's2', title: 't', workspace: '', activePlan: {markdown: 'x', status: 'pending'}}});
    // projectRoot 固定返回 /repo/a，这里单独构造一个返回空的
    const empty = createAIPlanIo({
        sessions: {current: () => ({id: 's3', workspace: '', activePlan: {markdown: 'x'}})},
        paths: {projectRoot: () => '', join: (a, b) => a + b, normalize: (x) => x},
        cleanup: {blocksOpen: () => false, clearedAt: async () => 0},
        io: {ensureDir: null, save: null, stat: null},
        open: {file: () => {}, virtualDoc: null},
        ui: {flash: () => {}, fileChanged: () => {}},
        // 桩：deps 必填 persist（本用例只走 targetOf，落盘路径不触发，给空实现）
        persist: {sessions: () => {}},
    });
    assert.equal(empty.targetOf(), null, '没有根就不该产出目标（否则会写到应用数据目录）');
    assert.equal(noRoot.io.targetOf().abs.startsWith('/repo/a/'), true);
});

test('写文件：先建目录再写，成功后通知视图刷新', async () => {
    const {io, calls} = makeEnv();
    const ok = await io.write(io.targetOf());
    assert.equal(ok, true);
    assert.equal(calls.ensureDir.length, 1);
    assert.equal(calls.save.length, 1);
    assert.equal(calls.fileChanged.length, 1);
});

test('写文件：后端缺能力时返回 false，不抛（老宿主 / 目录不可用）', async () => {
    const noSave = makeEnv({hasSave: false});
    assert.equal(await noSave.io.write(noSave.io.targetOf()), false);

    const noDir = makeEnv({hasEnsureDir: false});
    assert.equal(await noDir.io.write(noDir.io.targetOf()), false);

    const noTarget = makeEnv();
    assert.equal(await noTarget.io.write(null), false);
});

test('写文件：底层抛错要冒泡（调用方据此提示「未批准生效」）', async () => {
    const {io, state} = makeEnv({saveThrows: new Error('磁盘满')});
    await assert.rejects(() => io.write(io.targetOf()), /磁盘满/);
    state.saveThrows = null;
});

test('打开：没有计划 → 提示且返回 false', async () => {
    const {io, calls, state} = makeEnv();
    state.session.activePlan = null;
    assert.equal(await io.open(), false);
    assert.equal(calls.flash[0].isError, true);
    assert.match(calls.flash[0].text, /没有可查看的计划/);
});

test('打开：被计划清理打过墓碑 → 既不补写也不预览', async () => {
    const {io, calls, state} = makeEnv();
    state.blocks = true;
    state.session.activePlan.status = 'approved';
    assert.equal(await io.open(), false);
    assert.equal(calls.save.length, 0, '不许复活已清除的计划');
    assert.equal(calls.opened.length, 0);
    assert.equal(calls.virtual.length, 0);
    assert.match(calls.flash[0].text, /已被清除/);
});

test('打开已批准的计划：文件还在就直接打开，不重写', async () => {
    const {io, calls, state} = makeEnv();
    state.session.activePlan.status = 'approved';
    state.statResult = {exists: true};
    assert.equal(await io.open(), true);
    assert.equal(calls.stat.length, 1);
    assert.equal(calls.save.length, 0, '文件在就不该重写');
    assert.equal(calls.opened.length, 1);
});

test('打开已批准的计划：文件被删过 → 按同一份内容补写再打开', async () => {
    const {io, calls, state} = makeEnv();
    state.session.activePlan.status = 'approved';
    state.statResult = {exists: false};
    assert.equal(await io.open(), true);
    assert.equal(calls.save.length, 1);
    assert.equal(calls.opened.length, 1);
});

test('打开已批准的计划：补写失败 → 提示并且不打开半截文件', async () => {
    const {io, calls, state} = makeEnv();
    state.session.activePlan.status = 'approved';
    state.statResult = {exists: false};
    state.saveThrows = new Error('权限不足');
    assert.equal(await io.open(), false);
    assert.equal(calls.opened.length, 0);
    assert.match(calls.flash[0].text, /计划文件写入失败/);
});

test('打开未批准的计划：走虚拟只读标签页，标题取计划标题', async () => {
    const {io, calls} = makeEnv();
    assert.equal(await io.open(), true);
    assert.equal(calls.virtual.length, 1);
    assert.equal(calls.virtual[0].name, '重构登录.md', '标题已带「计划：」前缀时不再叠加');
    assert.deepEqual(calls.virtual[0].opts, {readOnlyFixed: true, viewKind: 'plan', planVisualOff: false});
    assert.equal(calls.opened.length, 0);
});

test('打开未批准的计划：来源会话禁用配图 → 预览带 planVisualOff（不出可视化卡片）', async () => {
    const env = makeEnv();
    env.state.session.mode = 'chat';
    env.state.session.visualMode = 'off';
    assert.equal(await env.io.open(), true);
    assert.equal(env.calls.virtual.length, 1);
    assert.equal(env.calls.virtual[0].opts.planVisualOff, true);
    assert.equal(env.calls.virtual[0].opts.viewKind, 'plan');
});

test('打开未批准的计划：宿主没有虚拟文档能力 → 提示且返回 false', async () => {
    const {io, calls} = makeEnv({hasVirtual: false});
    assert.equal(await io.open(), false);
    assert.match(calls.flash[0].text, /不支持计划预览/);
});

test('打开已批准的计划：文件缺失且补写不可用 → 不许打开空路径', async () => {
    const {io, calls, state} = makeEnv({hasSave: false});
    state.session.activePlan.status = 'approved';
    state.statResult = {exists: false};
    assert.equal(await io.open(), false, '补不出来就不该说「已打开」');
    assert.equal(calls.opened.length, 0);
    assert.match(calls.flash[0].text, /不存在且无法补写/);
    assert.equal(calls.flash[0].isError, true);
});

test('批准落盘：没有待批准的计划时直接放行（可能已被别的路径批准过）', async () => {
    const {io, calls, state} = makeEnv();
    state.session.activePlan.status = 'approved';
    assert.equal(await io.writeForApproval(state.session), true);
    assert.equal(calls.save.length, 0);
    assert.equal(calls.persist, 0);
});

test('批准落盘：没有工作区目录 → 失败且保持 pending', async () => {
    const {io, state} = makeEnv({session: {id: 's9', title: 't', workspace: '', activePlan: {markdown: 'x', status: 'pending'}}});
    const empty = createAIPlanIo({
        sessions: {current: () => state.session},
        paths: {projectRoot: () => '', join: (a, b) => a + b, normalize: (x) => x},
        cleanup: {blocksOpen: () => false, clearedAt: async () => 0},
        io: {ensureDir: null, save: null, stat: null},
        open: {file: () => {}, virtualDoc: null},
        ui: {flash: () => {}, fileChanged: () => {}},
        persist: {sessions: () => {}},
    });
    assert.equal(await empty.writeForApproval(state.session), false);
    assert.equal(state.session.activePlan.status, 'pending');
});

test('批准落盘：写盘抛错 → 失败且保持 pending，绝不置 approved', async () => {
    const {io, calls, state} = makeEnv({saveThrows: new Error('磁盘满')});
    assert.equal(await io.writeForApproval(state.session), false);
    assert.equal(state.session.activePlan.status, 'pending', '没写盘就不许标批准（否则执行入口会以为已生效）');
    assert.equal(calls.persist, 0);
    assert.match(calls.flash[0].text, /计划文件写入失败/);
});

test('批准落盘：成功 → 置 approved + 记相对路径 + 落盘一次', async () => {
    const {io, calls, state} = makeEnv();
    assert.equal(await io.writeForApproval(state.session), true);
    assert.equal(state.session.activePlan.status, 'approved');
    assert.ok(state.session.activePlan.fileRel.endsWith('.md'));
    assert.equal(calls.persist, 1);
});
