// ai-tool-card-parts.test.ts —— 可视化卡片「另存为」的归属校验。
//
// 回归：saveWidgetAs 的 checkOwner 曾把 payload.workspace（卡片所属**会话根**）与
// 窗口当前工作区 getScopeRoot() 对照；多工作区 / 运行中切换工作区后两者不同，
// 点「另存为」一律报「卡片或来源工作区已切换」被拒。
// 归属只认卡片自带的 valid()（会话仍是当前会话、会话根未变），窗口视图切换不作废。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createToolCardParts} from '../../../src/ai/tools/ai-tool-card-parts.ts';

function build(over: any = {}) {
    const saved: string[] = [];
    const instance = createToolCardParts({
        copyText: () => {},
        flash: () => {},
        backend: {
            AIEnsureDir: async () => {},
            SaveFileChecked: async (p: string) => { saved.push(p); return {ok: true}; },
        },
        renderMarkdown: (s: any) => s,
        renderMermaidBlocks: () => {},
        openExternal: () => {},
        settings: {},
        // 窗口当前工作区 ≠ 卡片所属会话根（切换工作区 / 多工作区下的常态）。
        getScopeRoot: () => 'D:/window/other-project',
        scopeRootOf: null,
        ...over,
    });
    return {instance, saved};
}

test('saveWidgetAs 在窗口工作区与会话根不同时仍能保存', async () => {
    const {instance, saved} = build();
    await instance.saveWidgetAs({
        workspace: 'D:/project/a', valid: () => true, ext: 'html', content: '<b>x</b>',
    });
    assert.equal(saved.length, 1);
    assert.match(saved[0], /^D:\/project\/a\/\.cadt\/answers\/card-/);
});

test('saveWidgetAs 保存成功后经 openTargets 在标签页打开，且打开失败不影响保存结果', async () => {
    const opened: any[] = [];
    const {instance, saved} = build({openTargets: async (targets: any) => { opened.push(...targets); }});
    await instance.saveWidgetAs({workspace: 'D:/project/a', valid: () => true, ext: 'html', content: '<b>x</b>'});
    assert.equal(saved.length, 1);
    assert.deepEqual(opened, [{path: saved[0]}]);

    const {instance: failing} = build({openTargets: async () => { throw new Error('boom'); }});
    await failing.saveWidgetAs({workspace: 'D:/project/a', valid: () => true, ext: 'html', content: 'x'});
});

test('saveWidgetAs 浮窗未注入 openTargets 时仅保存不报错', async () => {
    const {instance, saved} = build({openTargets: null});
    await instance.saveWidgetAs({workspace: 'D:/project/a', valid: () => true, ext: 'html', content: 'x'});
    assert.equal(saved.length, 1);
});

test('saveWidgetAs 在卡片所属会话已切走时仍拒绝', async () => {
    const {instance, saved} = build();
    await assert.rejects(
        instance.saveWidgetAs({workspace: 'D:/project/a', valid: () => false, ext: 'html', content: 'x'}),
        /卡片或来源工作区已切换/,
    );
    assert.equal(saved.length, 0);
});
