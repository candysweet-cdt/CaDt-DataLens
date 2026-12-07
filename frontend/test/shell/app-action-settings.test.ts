// app-action-settings.test.ts：set_setting_row 执行体的护栏。
// 重点锁「写后回读」——部分行的 change 处理器会二次确认并把控件回退（如默认权限档改成 full），
// 外层若直接报成功就是假成功（2026-12-07 设置写入审计）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAppSettingsActions} from '../../src/shell/actions/app-action-settings.ts';
import {
    PROTECTED_SETTING_IDS,
    coerceSettingsValue,
    describeSettingsInput,
    describeSettingsValue,
} from '../../src/settings/runtime/settings-tree.ts';

// 控件桩：只实现 coerce / describe / apply 会读的几面（与 settings-tree.test.ts 同款）。
function makeInput(type: string, value: string, extra: Record<string, unknown> = {}): any {
    return {tagName: 'INPUT', type, value, ...extra};
}

type Row = {
    id: string; pane: string; title: string; kind: string; control: any;
    settable: boolean; protected: boolean; risk: string;
};

// applySettingsValue 的真实语义：设值 + 派发 change；onApply 用来模拟各行 change 处理器。
function makeActions(row: Row, onApply?: (control: any) => void) {
    const deps: any = {
        findSettingsRow: (id: string) => (row.id === id ? row : null),
        coerceSettingsValue,
        describeSettingsValue,
        describeSettingsInput,
        applySettingsValue: (kind: string, control: any, value: unknown) => {
            if (kind === 'switch') control.checked = !!value;
            else control.value = String(value);
            if (onApply) onApply(control);
        },
        // 以下本测试不触达，给最小实现满足构造面。
        buildSettingsTree: () => ({panes: []}),
        settingsRowSnapshot: (item: any) => item,
        openSettingsAtRow: () => {},
        openSettings: () => {},
        setIconTheme: () => {},
        setTheme: () => {},
        toggleFullscreen: () => {},
        toggleAlwaysOnTop: () => {},
        openAppPageTab: () => null,
        assertAppPageId: (id: string) => id,
        applySettings: () => {},
        aiPanel: () => null,
        settings: () => ({}),
        rtFullscreen: () => false,
        setSetting: () => {},
    };
    return createAppSettingsActions(deps).set_setting_row;
}

test('低风险文本行：写入生效并回报原值 / 新值', async () => {
    const control = makeInput('text', '');
    const row: Row = {
        id: 'ai-persona-user-label', pane: 'persona', title: '对用户的称呼', kind: 'text',
        control, settable: true, protected: false, risk: 'low',
    };
    const result = await makeActions(row)({id: row.id, value: '橙天赪'}, {});
    assert.equal(result.applied, true);
    assert.equal(result.oldValue, '');
    assert.equal(result.newValue, '橙天赪');
    assert.equal(control.value, '橙天赪');
});

test('change 处理器把控件回退时报 applied:false，不再假成功', async () => {
    const control = makeInput('checkbox', '', {checked: false});
    // 模拟 ai-settings-dialog 的二次确认：先把勾选拨回，等用户在确认框里点头。
    const row: Row = {
        id: 'ai-opt-default-desktop', pane: 'ai', title: '新会话默认桌面控制', kind: 'switch',
        control, settable: true, protected: false, risk: 'low',
    };
    const run = makeActions(row, (node) => { node.checked = false; });
    const result = await run({id: row.id, value: true}, {});
    assert.equal(result.applied, false);
    assert.match(result.note, /写入未生效/);
    assert.equal(result.oldValue, '关闭');
    assert.equal(result.newValue, '开启');
});

test('回读不一致但值已离开旧值时仍判成功（格式化类字段不误报）', async () => {
    const control = makeInput('text', '');
    // 模拟 maxTokens：输入 8K，change 里格式化成 '8K' 回填。
    const row: Row = {
        id: 'set-window-fmt', pane: 'ai', title: '输出窗口', kind: 'text',
        control, settable: true, protected: false, risk: 'low',
    };
    const run = makeActions(row, (node) => { node.value = String(node.value).toUpperCase(); });
    const result = await run({id: row.id, value: '8k'}, {});
    assert.equal(result.applied, true);
    assert.equal(control.value, '8K');
});

test('受保护行（布局形态 / 动作参数型 / 未实现开关）拒绝写入', async () => {
    for (const id of ['ai-opt-display-mode', 'ai-opt-export-keys', 'opt-path-cmd']) {
        assert.ok(PROTECTED_SETTING_IDS.has(id), id + ' 应登记为不可写');
        const control = makeInput('checkbox', '', {checked: false});
        const row: Row = {
            id, pane: 'ai', title: '受保护行', kind: 'switch',
            control, settable: true, protected: true, risk: 'low',
        };
        await assert.rejects(
            () => makeActions(row)({id, value: true}, {}),
            /只能由用户手动修改/,
            id + ' 必须拒绝 AI 写入',
        );
    }
});

test('不可由 AI 写的行（action / readonly）明确报错', async () => {
    const row: Row = {
        id: 'set-abc', pane: 'x', title: '动作行', kind: 'action',
        control: null, settable: false, protected: false, risk: 'low',
    };
    await assert.rejects(
        () => makeActions(row)({id: row.id, value: 'x'}, {}),
        /不可由 AI 写入/,
    );
});

test('中/高风险：没有审批通道时确定性拒绝；用户拒绝时 applied:false', async () => {
    const control = makeInput('checkbox', '', {checked: false});
    const row: Row = {
        id: 'ai-opt-worklog', pane: 'ai', title: '工作日志', kind: 'switch',
        control, settable: true, protected: false, risk: 'high',
    };
    await assert.rejects(
        () => makeActions(row)({id: row.id, value: true}, {}),
        /需要用户在界面审批/,
    );

    const denied = await makeActions(row)({id: row.id, value: true}, {
        requestActionApproval: async () => ({approved: false}),
    });
    assert.equal(denied.applied, false);
    assert.equal(denied.denied, true);
    assert.equal(control.checked, false, '拒绝时不应改动控件');
});

test('中/高风险批准后正常写入', async () => {
    const control = makeInput('checkbox', '', {checked: false});
    const row: Row = {
        id: 'ai-opt-worklog', pane: 'ai', title: '工作日志', kind: 'switch',
        control, settable: true, protected: false, risk: 'high',
    };
    const result = await makeActions(row)({id: row.id, value: true}, {
        requestActionApproval: async () => ({approved: true}),
    });
    assert.equal(result.applied, true);
    assert.equal(result.risk, 'high');
    assert.equal(control.checked, true);
});
