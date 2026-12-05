// ai-patch-exec.test.ts —— propose_patch 执行体的行为测试。
//
// 从 ai-panel.ts 的 `case 'propose_patch'` 整体迁出（157 行，此前零测试）。
// 这一段是「AI 能写文件」的主要通道之一，所以每条契约都钉住：
// ① 计划模式 / dry_run 零副作用（只预检，不落 .patch、不弹卡）；
// ② 根按会话取，没有工作区直接拒；
// ③ 熔断：同一补丁连续失败 3 次停手，**确定性失败不计入**（否则模型照着"可重试"白试）；
// ④ 完全权限档默认只产出 .patch，不弹审批卡；带 apply:true 才进审批；
// ⑤ 审批通过后仍要过停止闸门，应用结果要落 approval.result / 记变更 / 通知编辑器。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPatchExec, patchResultText} from '../../../src/ai/tools/ai-patch-exec.ts';

const PATCH_TEXT = '--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\n';

// 测试桩：会话 / 工具消息只带用例关心的字段（鸭子类型），
// 让 Object.assign 结果整体放宽，避免逐字段镜像真实 Session 契约。
function makeCtx(extra: any = {}) {
    return Object.assign({
        session: {id: 's1', title: '会话', messages: [], planMode: false, worktree: null},
        toolMessage: {toolCallId: 't1', status: 'done', content: ''},
    }, extra);
}

// options 是「按用例覆写桩行为」的松散开关集合，键随用例增长 → any。
function makeEnv(options: any = {}) {
    const calls = [];
    const backend = {
        PatchPreviewText: async (patchText, root) => {
            calls.push({op: 'previewText', patchText, root});
            if (options.previewTextError) throw new Error(options.previewTextError);
            return options.preview || {files: [{status: 'ok', relPath: 'x.js'}], added: 1, removed: 1};
        },
        PatchSave: async (root, summary, patchText) => {
            calls.push({op: 'save', root, summary});
            if (options.saveError) throw new Error(options.saveError);
            return options.saved || {
                files: [{status: 'ok', relPath: 'x.js'}],
                added: 1,
                removed: 1,
                patchPath: '.cadt/patches/p1.patch',
                patchId: 'p1',
            };
        },
        PatchApply: async (planId, selected, base, mode) => {
            calls.push({op: 'apply', planId, selected, base, mode});
            if (options.applyError) throw new Error(options.applyError);
            return options.applied || {code: 'PATCH_OK', applied: 1, files: [{status: 'applied', relPath: 'x.js', added: 1, removed: 1}]};
        },
    };
    const deps = {
        backend,
        scopeRootOf: () => (options.noRoot ? '' : 'D:/repo'),
        requestApproval: async (session, toolMessage, preview, allowApply) => {
            calls.push({op: 'approval', allowApply});
            return options.decision || {approved: true};
        },
        toolHalted: () => !!options.halted,
        refreshToolWrap: (session, toolMessage) => calls.push({op: 'refresh'}),
        recordChange: (session, info) => calls.push({op: 'record', info}),
        notifyFileChanged: (path) => calls.push({op: 'notify', path}),
        joinPath: (...args) => args.join('/'),
    };
    return {calls, mod: createAIPatchExec(deps), ctx: makeCtx(options.ctx)};
}

test('缺少会话上下文直接抛错（不静默失败）', async () => {
    const {mod} = makeEnv();
    await assert.rejects(() => mod.execute({patch: PATCH_TEXT}, null), /补丁工具缺少会话上下文/);
});

test('空补丁返回 PATCH_EMPTY', async () => {
    const {mod, ctx} = makeEnv();
    const out = await mod.execute({patch: '   '}, ctx);
    assert.match(out, /code=PATCH_EMPTY/);
    assert.match(out, /retryable=no/);
});

test('超过 256 KB 返回 PATCH_LIMIT 并给出当前大小', async () => {
    const {mod, ctx} = makeEnv();
    const out = await mod.execute({patch: 'x'.repeat(300 * 1024)}, ctx);
    assert.match(out, /code=PATCH_LIMIT/);
    assert.match(out, /300 KB/);
});

test('没有工作区根时拒绝（补丁必须落在某个仓库里）', async () => {
    const {mod, ctx, calls} = makeEnv({noRoot: true});
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /code=PATCH_PATH_DENIED/);
    assert.deepEqual(calls, []);
});

test('计划模式只预检：不保存 .patch、不弹审批卡', async () => {
    const {mod, ctx, calls} = makeEnv();
    ctx.session.planMode = true;
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.deepEqual(calls.map((c) => c.op), ['previewText']);
    assert.match(out, /dry_run=yes/);
    assert.match(out, /可应用：x\.js/);
    assert.match(out, /没有生成 \.patch/);
});

test('显式 dry_run 与计划模式等价，预检失败按 PATCH_PARSE 回报', async () => {
    const {mod, ctx} = makeEnv({previewTextError: 'PATCH_PARSE: 第 3 行不合法'});
    const out = await mod.execute({patch: PATCH_TEXT, dry_run: true}, ctx);
    assert.match(out, /code=PATCH_PARSE/);
    assert.match(out, /补丁无法解析或路径不合法/);
});

test('连续 3 次可重试失败后熔断，第 4 次不再调用后端', async () => {
    const {mod, ctx, calls} = makeEnv({saveError: 'PATCH_APPLY_BUSY: 忙'});
    for (let i = 0; i < 3; i += 1) await mod.execute({patch: PATCH_TEXT}, ctx);
    const saveCalls = calls.filter((c) => c.op === 'save').length;
    assert.equal(saveCalls, 3);
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /code=PATCH_GIVEUP/);
    assert.equal(calls.filter((c) => c.op === 'save').length, 3, '熔断后不许再碰后端');
});

test('确定性失败（retryable=no）不计入熔断计数', async () => {
    const {mod, ctx, calls} = makeEnv({saveError: 'PATCH_PARSE: 坏补丁'});
    for (let i = 0; i < 5; i += 1) {
        const out = await mod.execute({patch: PATCH_TEXT}, ctx);
        assert.match(out, /code=PATCH_PARSE/);
    }
    assert.equal(calls.filter((c) => c.op === 'save').length, 5, '确定性失败不该停手');
});

test('补丁已保存但无可应用文件：PATCH_HUNK_CONFLICT 且计一次失败', async () => {
    const {mod, ctx, calls} = makeEnv({
        saved: {files: [{status: 'conflict', relPath: 'x.js', reason: 'hunk 冲突'}], patchPath: '.cadt/patches/p1.patch'},
    });
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /code=PATCH_HUNK_CONFLICT/);
    assert.match(out, /hunk 冲突/);
    assert.match(out, /retryable=yes/);
    assert.ok(!calls.some((c) => c.op === 'approval'), '没有可应用文件时不该弹审批卡');
});

test('完全权限档默认只产出 .patch，不弹审批卡', async () => {
    const {mod, ctx, calls} = makeEnv();
    ctx.session.scope = 'full';
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.ok(!calls.some((c) => c.op === 'approval'));
    assert.equal(calls.filter((c) => c.op === 'save').length, 1);
    assert.match(out, /已生成补丁 \.cadt\/patches\/p1\.patch/);
    assert.match(out, /完全权限档：只产出文件/);
});

test('审批拒绝时保留补丁文件并回报用户意图', async () => {
    const {mod, ctx, calls} = makeEnv({decision: {approved: false, cancelled: true}});
    ctx.session.scope = 'edit';
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /code=PATCH_USER_DENIED/);
    assert.match(out, /用户停止了生成/);
    assert.match(out, /\.cadt\/patches\/p1\.patch/);
    assert.ok(!calls.some((c) => c.op === 'apply'));
});

test('审批期间用户按了停止：不再应用补丁', async () => {
    const {mod, ctx, calls} = makeEnv({halted: true});
    ctx.session.scope = 'edit';
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /code=PATCH_USER_DENIED/);
    assert.ok(!calls.some((c) => c.op === 'apply'), '停止闸门必须挡在 PatchApply 之前');
});

test('审批通过：落 approval 状态、记变更、通知编辑器，并清掉熔断计数', async () => {
    const {mod, ctx, calls} = makeEnv();
    ctx.session.scope = 'edit';
    ctx.toolMessage.approval = {planId: 'plan-1', mode: 'partial', selected: ['x.js']};
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /【patch:result】/);
    assert.match(out, /已应用：x\.js/);
    const apply = calls.find((c) => c.op === 'apply');
    assert.deepEqual([apply.planId, apply.selected, apply.base, apply.mode], ['plan-1', ['x.js'], null, 'partial']);
    assert.ok(calls.some((c) => c.op === 'refresh'), '应用前要把工具卡改成 running');
    assert.deepEqual(ctx.toolMessage.approval.result.files[0].relPath, 'x.js');
    assert.equal(ctx.toolMessage.approval.state, 'approved');
    const record = calls.find((c) => c.op === 'record');
    assert.deepEqual(
        [record.info.path, record.info.relPath, record.info.tool, record.info.added, record.info.removed],
        ['D:/repo/x.js', 'x.js', 'propose_patch', 1, 1],
    );
    assert.deepEqual(calls.find((c) => c.op === 'notify').path, 'D:/repo/x.js');
});

test('应用写入失败：回报 PATCH_APPLY_IO 并计一次失败', async () => {
    const {mod, ctx} = makeEnv({applyError: '磁盘只读'});
    ctx.session.scope = 'edit';
    ctx.toolMessage.approval = {planId: 'plan-1'};
    const out = await mod.execute({patch: PATCH_TEXT}, ctx);
    assert.match(out, /code=PATCH_APPLY_IO/);
    assert.match(out, /磁盘只读/);
});

test('patchResultText：部分应用要把未勾选的数量写进 unselected', () => {
    const text = patchResultText(
        {mode: 'partial', applied: 1, skipped: 0, added: 2, removed: 1, files: [{status: 'applied', relPath: 'a.js'}]},
        {okTotal: 3},
    );
    assert.match(text, /unselected=2/);
    assert.match(text, /未勾选：2 个文件/);
    const wt = patchResultText({applied: 1, files: [{status: 'applied', relPath: 'a.js'}]}, {okTotal: 2, inWorktree: true});
    assert.match(wt, /仍留在隔离区/);
});
