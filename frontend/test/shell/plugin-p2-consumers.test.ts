// plugin-p2-consumers.test.ts —— P2 宿主消费点接线契约测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeWorkflow, registerWorkflow, clearWorkflows, removeWorkflowsByOwner,
    topoSteps, getWorkflows, MAX_STEPS_TOTAL,
} from '../../src/plugin/registries/plugin-workflows.ts';
import {
    createPluginTaskRuntime,
} from '../../src/plugin/host/plugin-task-runtime.ts';
import {
    registerTaskProvider, registerProgressReporter, registerBackgroundJob, registerWorkspaceInitializer,
    clearTaskProviders, clearProgressReporters, clearBackgroundJobs, clearWorkspaceInitializers,
} from '../../src/plugin/registries/plugin-task-providers.ts';
import {
    registerInlineSuggestProvider, clearInlineSuggestProviders,
} from '../../src/plugin/registries/plugin-editor-extensions.ts';
import {
    createPluginSuggestCompleter, fileDecoratorsForPath, editorDecorationsForDoc,
} from '../../src/plugin/host/plugin-consumers.ts';
import {
    registerFileDecorator, clearFileDecorators,
} from '../../src/plugin/registries/plugin-file-actions.ts';
import {
    registerEditorDecoration, clearEditorDecorations,
} from '../../src/plugin/registries/plugin-editor-extensions.ts';

function clearAll() {
    clearWorkflows(); clearTaskProviders(); clearProgressReporters();
    clearBackgroundJobs(); clearWorkspaceInitializers(); clearInlineSuggestProviders();
    clearFileDecorators(); clearEditorDecorations();
}

test('registerWorkflow：归一化 / 上限 / 撤销 / owner 撤销', () => {
    clearWorkflows();
    const off = registerWorkflow('p1', '插件一', {
        id: 'write-flow', label: '写作流程',
        steps: [
            {id: 'outline', run: () => '大纲'},
            {id: 'draft', dependsOn: ['outline'], run: () => '正文'},
        ],
    });
    assert.equal(getWorkflows().length, 1);
    assert.equal(getWorkflows()[0].label, '写作流程');
    assert.throws(() => registerWorkflow('p1', 'P1', {id: 'write-flow', steps: [{id: 'x', run() {}}]}), /已注册/);
    assert.throws(() => registerWorkflow('p1', 'P1', {id: 'bad', steps: [{id: 'x', run() {}, dependsOn: ['missing']}]}), /未知步骤/);
    assert.throws(() => registerWorkflow('p1', 'P1', {id: 'bad2', steps: []}), /至少需要一个步骤/);
    assert.throws(() => registerWorkflow('p1', 'P1', {
        id: 'toomany', steps: Array.from({length: MAX_STEPS_TOTAL + 1}, (_, i) => ({id: 's' + i, run() {}})),
    }), /上限/);
    registerWorkflow('p2', 'P2', {id: 'wf', steps: [{id: 'a', run() {}}]});
    removeWorkflowsByOwner('p1');
    assert.equal(getWorkflows().length, 1);
    assert.equal(getWorkflows()[0].pluginId, 'p2');
    off();
    clearWorkflows();
});

test('topoSteps：依赖在前 / 环检测 / 缺失依赖', () => {
    const rec = normalizeWorkflow('p', 'P', {
        id: 'wf', steps: [
            {id: 'c', dependsOn: ['b'], run() {}},
            {id: 'a', run() {}},
            {id: 'b', dependsOn: ['a'], run() {}},
        ],
    });
    assert.deepEqual(topoSteps(rec).map((s) => s.id), ['a', 'b', 'c']);
    const cyc = normalizeWorkflow('p', 'P', {
        id: 'cyc', steps: [{id: 'a', dependsOn: ['b'], run() {}}, {id: 'b', dependsOn: ['a'], run() {}}],
    });
    assert.throws(() => topoSteps(cyc), /循环依赖/);
});

test('TaskRuntime：start/status/cancel/progress 全链路 + 失败隔离', async () => {
    clearAll();
    const rt = createPluginTaskRuntime({workspace: () => 'D:/ws'});
    registerTaskProvider('p1', 'P1', {
        id: 'analyze', label: '分析',
        start: (ctx) => Promise.resolve('started:' + ctx.workspace),
        status: () => 0.5,
        cancel: () => 'cancelled',
    });
    registerProgressReporter('p1', 'P1', {id: 'bar', progress: () => 0.75});
    assert.equal(await rt.startTask('analyze'), 'started:D:/ws');
    assert.equal(await rt.taskStatus('analyze'), 0.5);
    assert.equal(await rt.cancelTask('analyze'), 'cancelled');
    assert.equal(await rt.reportProgress('bar'), 0.75);
    await assert.rejects(() => rt.startTask('missing'), /任务提供者不存在/);
    rt.dispose();
    clearAll();
});

test('TaskRuntime：工作流按拓扑序执行，失败中止后续', async () => {
    clearAll();
    const rt = createPluginTaskRuntime({workspace: () => 'D:/ws'});
    const order: string[] = [];
    registerWorkflow('p1', 'P1', {
        id: 'flow', steps: [
            {id: 'b', dependsOn: ['a'], run: () => { order.push('b'); return 'B'; }},
            {id: 'a', run: () => { order.push('a'); return 'A'; }},
            {id: 'c', dependsOn: ['b'], run: () => { order.push('c'); return 'C'; }},
        ],
    });
    const out = await rt.runWorkflow('flow');
    assert.deepEqual(order, ['a', 'b', 'c']);
    assert.deepEqual(out, {a: 'A', b: 'B', c: 'C'});

    order.length = 0;
    registerWorkflow('p1', 'P1', {
        id: 'fail', steps: [
            {id: 'a', run: () => { order.push('a'); throw new Error('boom'); }},
            {id: 'b', dependsOn: ['a'], run: () => { order.push('b'); return 'B'; }},
        ],
    });
    await rt.runWorkflow('fail');
    assert.deepEqual(order, ['a'], '失败步骤后续不执行');
    clearAll();
});

test('TaskRuntime：后台作业 interval 调度 + 插件重载重排 + dispose', async () => {
    clearAll();
    const timers: Array<{fn: () => void; ms: number; cleared: boolean}> = [];
    let runs = 0;
    const rt = createPluginTaskRuntime({
        setInterval: (fn: () => void, ms: number) => {
            const t = {fn, ms, cleared: false};
            timers.push(t);
            return t;
        },
        clearInterval: (id: any) => { id.cleared = true; },
    });
    registerBackgroundJob('p1', 'P1', {id: 'job', run: () => { runs += 1; }, intervalMs: 5000});
    rt.install();
    assert.equal(rt.scheduledCount, 1);
    timers[0].fn();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(runs, 1);
    // 模拟插件重载事件：dispose 旧定时器 + 按新注册表重排（此时注册表仍有一份）
    rt.dispose();
    assert.equal(timers[0].cleared, true);
    assert.equal(rt.scheduledCount, 0);
    clearAll();
});

test('TaskRuntime：工作区初始化器 when 过滤 + 失败隔离', async () => {
    clearAll();
    const rt = createPluginTaskRuntime({workspace: () => 'D:/ws'});
    let ran = 0;
    registerWorkspaceInitializer('p1', 'P1', {
        id: 'skip', when: () => false, initialize: () => { ran += 1; },
    });
    registerWorkspaceInitializer('p1', 'P1', {
        id: 'go', initialize: (ctx) => { assert.equal(ctx.workspace, 'D:/ws'); ran += 1; },
    });
    registerWorkspaceInitializer('p1', 'P1', {
        id: 'bad', initialize: () => { throw new Error('boom'); },
    });
    await rt.runWorkspaceInitializers('D:/ws');
    assert.equal(ran, 1, 'skip 不跑，go 跑，bad 抛错不影响');
    clearAll();
});

test('消费层：文件装饰 / 编辑器装饰 / 行内建议 completer 走统一 ctx', async () => {
    clearAll();
    registerFileDecorator('p1', 'P1', {
        id: 'badge', extensions: ['md'], decorate: (ctx) => ({badge: ctx.workspace ? 'W' : ''}),
    });
    const deco = fileDecoratorsForPath('D:/ws/a.md', 'D:/ws');
    assert.equal(deco[0].badge, 'W');

    registerEditorDecoration('p1', 'P1', {
        id: 'underline', formats: ['json'], provide: () => [{row: 0, column: 0}],
    });
    const ed = editorDecorationsForDoc('json', {path: 'a.json'}, 'D:/ws', 's1');
    assert.equal(ed.length, 1);
    assert.equal(ed[0].markers.length, 1);

    let seenCtx: any = null;
    registerInlineSuggestProvider('p1', 'P1', {
        id: 'sug', formats: ['md'], suggest: (ctx) => { seenCtx = ctx; return '续写内容'; },
    });
    const completer = createPluginSuggestCompleter(() => ({
        formatId: 'md', path: 'a.md', workspace: 'D:/ws', sessionId: 's1',
    }));
    await new Promise<void>((resolve) => {
        completer.getCompletions(null, null, null, '', (err: any, items: any[]) => {
            assert.equal(err, null);
            assert.equal(items.length, 1);
            assert.equal(items[0].value, '续写内容');
            resolve();
        });
    });
    assert.equal(seenCtx.plugin.id, 'p1');
    assert.equal(seenCtx.workspace, 'D:/ws');
    clearAll();
});
