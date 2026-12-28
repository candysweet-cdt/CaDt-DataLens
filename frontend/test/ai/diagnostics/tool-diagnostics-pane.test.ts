// tool-diagnostics-pane.test.ts：诊断页的视图模型纯函数 + 应用页面接线守卫。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildDiagnosticRecordView, buildGuardLines, toolDiagnosticTotals} from '../../../src/ai/diagnostics/tool-diagnostics-pane.ts';
import {createToolDiagnosticsHost} from '../../../src/ai/diagnostics/tool-diagnostics-host.ts';
import {createToolDiagnosticsStore, filterDiagnosticRecords} from '../../../src/ai/diagnostics/tool-diagnostics-store.ts';
import {APP_PAGES} from '../../../src/core/app-pages.ts';
import {iconSvg} from '../../../src/core/icons.ts';
import {readAllStyles} from '../../_helpers/css.ts';

const read = (rel: string) => readFileSync(fileURLToPath(new URL('../../../' + rel, import.meta.url)), 'utf8');
const paneSrc = read('src/ai/diagnostics/tool-diagnostics-pane.ts');
const hostSrc = read('src/ai/diagnostics/tool-diagnostics-host.ts');
const panelSrc = read('src/ai/ai-panel.ts');
const pagesHostSrc = read('src/shell/app-pages-host.ts');

test('诊断对照最终声明和返回键，区分 strict 缺省与 false，不保留参数正文', () => {
    const host = createToolDiagnosticsHost();
    const contract = {protocol: 'openai', model: 'example', fields: ['command', 'shell'], required: ['command']};
    host.recordResult({sessionId: 'a', tool: 'run_command', contract,
        args: {command: 'secret-value', shell: 'pwsh', privateKeyName: 'other-secret'}, result: 'ok'});
    host.recordResult({sessionId: 'b', tool: 'run_command', contract: {...contract, strict: false},
        args: {command: 'no-save'}, blocked: true});
    const records = host.snapshot().records;
    assert.doesNotMatch(JSON.stringify(records), /secret-value|privateKeyName|other-secret|no-save|pwsh/);
    assert.equal(filterDiagnosticRecords(records, {model: 'other'}).length, 0);
    assert.equal(filterDiagnosticRecords(records, {model: 'example'}).length, 2);
    assert.match(toolDiagnosticTotals(records), /失败 0 · 拦截 1 · 可选字段全填 1\/2/);
    assert.equal(records[0].contract?.strict, 'false');
    assert.equal(records[1].contract?.strict, '未指定');
    assert.equal(records[1].contract?.full, true);
    assert.equal(records[1].contract?.extraCount, 1);
    assert.deepEqual(records[1].contract?.received, ['command', 'shell']);
    assert.equal(buildDiagnosticRecordView(records[0]).badge, '已拦截');
    assert.match(JSON.stringify(buildDiagnosticRecordView(records[1])), /可选字段全填/);
});

test('buildDiagnosticRecordView：被拒记录带规则/删除字段/建议参数/计数，成功与失败分档', () => {
    const store = createToolDiagnosticsStore({now: () => 1766000000000});
    store.recordRejected({
        sessionId: 'session-abcdefghijkl', tool: 'read_file', args: {path: 'README.md', startLine: 5, offset: 10},
        issue: {
            code: 'READ_WINDOW_CONFLICT', rule: 'read_window_mixed', retryable: true,
            fields: ['startLine', 'offset'], removeFields: ['offset', 'limit'],
            keepFields: ['startLine', 'endLine'], suggestedArguments: {startLine: 5},
        },
        count: 6, blocked: true,
    });
    const view = buildDiagnosticRecordView(store.snapshot()[0]);
    assert.equal(view.tone, 'warn');
    assert.equal(view.badge, '参数被拒');
    assert.equal(view.title, 'read_file · READ_WINDOW_CONFLICT');
    assert.match(view.subtitle, /…abcdefghijkl/);
    const labels = view.details.map((line) => line.label);
    assert.deepEqual(labels.slice(0, 6), ['规则', '删除字段', '保留字段', '建议参数', '同类计数', '原始参数']);
    assert.equal(view.details[0].value, 'READ_WINDOW_CONFLICT / read_window_mixed / 字段 offset, startLine');
    assert.equal(view.details[1].value, 'offset, limit');
    assert.equal(view.details[3].value, '{"startLine":5}');
    assert.equal(view.details[4].value, '6 次（已达阈值，已拦截）');
    assert.match(view.details[5].value, /"path": "README\.md"/);

    store.recordDone({
        sessionId: 'session-abcdefghijkl', tool: 'read_file',
        args: {path: 'README.md', startLine: 1, endLine: 5, offset: 0, limit: 65536},
        semanticArgs: {path: 'README.md', startLine: 1, endLine: 5},
        ok: true, durationMs: 9, warnings: ['已按 startLine/endLine 读取'],
    });
    const okView = buildDiagnosticRecordView(store.snapshot()[0]);
    assert.equal(okView.tone, 'success');
    assert.equal(okView.badge, '成功');
    assert.equal(okView.title, 'read_file');
    const okLabels = okView.details.map((line) => line.label);
    assert.ok(okLabels.includes('耗时') && okLabels.includes('提示') && okLabels.includes('原始参数') && okLabels.includes('归一后参数'));
    assert.equal(okView.details.find((line) => line.label === '耗时').value, '9 ms');
    assert.doesNotMatch(okView.details.find((line) => line.label === '归一后参数').value, /offset/);

    store.recordDone({
        sessionId: 's2', tool: 'browser_click', args: {selector: '#a'},
        ok: false, failureCode: 'code DENY', durationMs: 3,
    });
    const failView = buildDiagnosticRecordView(store.snapshot()[0]);
    assert.equal(failView.tone, 'danger');
    assert.equal(failView.badge, '失败');
    assert.equal(failView.title, 'browser_click · code DENY');
    assert.equal(failView.details.find((line) => line.label === '失败码').value, 'code DENY');
});

test('buildGuardLines：参数/失败/环境三类守卫快照转成文本行；空快照返回空数组', () => {
    assert.deepEqual(buildGuardLines(null), []);
    assert.deepEqual(buildGuardLines({argumentErrors: [], failureStates: [], envStates: []}), []);
    const lines = buildGuardLines({
        argumentErrors: [{tool: 'read_file', code: 'READ_WINDOW_CONFLICT', rule: 'read_window_mixed', fields: ['offset', 'limit'], count: 3, blocked: 1}],
        failureStates: [{tool: 'run_command', sig: 'exit #', count: 2, blocked: 0}],
        envStates: [{tool: 'read_file', code: 'DENY', count: 4, blocked: 2}],
    });
    assert.equal(lines.length, 3);
    assert.match(lines[0], /参数计数 · read_file · READ_WINDOW_CONFLICT · read_window_mixed · 字段 offset, limit · 3 次 · 已拦 1 次/);
    assert.match(lines[1], /失败熔断 · run_command · exit # · 2 次/);
    assert.match(lines[2], /环境错误 · read_file · DENY · 4 次 · 已拦 2 次/);
});

test('应用页面注册与接线：tool-diagnostics 表项、图标、mounter 与 ai-panel 薄接线', () => {
    const page = APP_PAGES.find((item) => item.id === 'tool-diagnostics');
    assert.ok(page, 'APP_PAGES 必须有 tool-diagnostics 页面');
    assert.equal(page.group, '记录');
    assert.equal(page.icon, 'diagnose');
    assert.ok(iconSvg('diagnose', 14).includes('<svg'), 'diagnose 图标必须在 core/icons.ts 注册');
    assert.ok(pagesHostSrc.includes("'tool-diagnostics': (root) => ports.ensureAiPanel()?.bridgeMountToolDiagnostics(root)"),
        'createAppPageMounters 必须登记 tool-diagnostics');
    assert.ok(pagesHostSrc.includes('bridgeMountToolDiagnostics(root: HTMLElement): ReturnType<Mount>;'),
        'ensureAiPanel 类型必须声明 bridgeMountToolDiagnostics');
    assert.ok(panelSrc.includes("from './diagnostics/tool-diagnostics-host.ts'"), 'ai-panel 必须引入诊断宿主');
    assert.ok(panelSrc.includes('toolDiagnostics.recordRejected('), 'prepare 失败路径必须记录被拒诊断');
    assert.ok(panelSrc.includes('toolDiagnostics.recordResult('), '执行结果必须记录完成诊断');
    assert.ok(panelSrc.includes('bridgeMountToolDiagnostics: (root: any) => toolDiagnostics.bridgeMountToolDiagnostics(root)'),
        'ai-panel 公共桥必须暴露诊断页挂载');
    assert.ok(hostSrc.includes('mountToolDiagnosticsPane'), 'host 必须挂载诊断页');
});

test('诊断页控件走工厂、无裸表单控件，样式已落地', () => {
    // 行内按钮必须有标准按钮外观：appearance:'plain' 会剥掉 .dlg-btn，落回浏览器原生按钮。
    assert.doesNotMatch(paneSrc, /appearance:\s*'plain'/, '诊断页按钮不得剥掉标准按钮外观（appearance:plain）');
    assert.ok(paneSrc.includes('createButton({'), '按钮必须走 createButton');
    assert.ok(paneSrc.includes('createCheckbox({'), '仅失败开关必须走 createCheckbox');
    assert.ok(paneSrc.includes('createSelect({'), '筛选下拉必须走 createSelect');
    assert.ok(paneSrc.includes('renderEmptyState({'), '空态必须走 renderEmptyState');
    assert.ok(paneSrc.includes("icon: 'diagnose'"), '空态图标必须用已注册图标名');
    assert.ok(paneSrc.includes('copyTextToClipboard('), '详情复制必须走 core/clipboard 的 copyTextToClipboard');
    assert.ok(paneSrc.includes('createBadge({text: view.badge'), '状态徽标必须走 createBadge');
    assert.ok(!paneSrc.includes('ui-kit.ts'), '新页面不得深引 core/ui-kit.ts（arch-check deep-import）');
    assert.doesNotMatch(paneSrc, /createElement\(\s*['"](?:input|select|textarea|button)['"]\s*\)/,
        '诊断页不得手搓表单控件');
    const css = readAllStyles();
    for (const cls of ['.td-toolbar', '.td-guard', '.td-list', '.td-row', '.td-detail-value']) {
        assert.ok(css.includes(cls), 'style 必须定义 ' + cls);
    }
});
