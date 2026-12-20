// app-action-settings.test.ts：set_setting_row 执行体的护栏。
// 重点锁「写后回读」——部分行的 change 处理器会二次确认并把控件回退（如默认权限档改成 full），
// 外层若直接报成功就是假成功（2026-12-07 设置写入审计）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAppSettingsActions} from '../../src/shell/actions/app-action-settings.ts';
import {
    PROTECTED_SETTING_IDS,
    SCOPE_ROUTED_SETTING_IDS,
    coerceSettingsValue,
    describeSettingsInput,
    describeSettingsValue,
} from '../../src/settings/runtime/settings-tree.ts';
import {autoStartRoute} from '../../src/ai/security/ai-app-approval.ts';

// 控件桩：只实现 coerce / describe / apply 会读的几面（与 settings-tree.test.ts 同款）。
function makeInput(type: string, value: string, extra: Record<string, unknown> = {}): any {
    return {tagName: 'INPUT', type, value, ...extra};
}

type Row = {
    id: string; pane: string; title: string; kind: string; control: any;
    settable: boolean; protected: boolean; risk: string;
    riskReason?: string; paneLabel?: string; group?: string;
};

// applySettingsValue 的真实语义：设值 + 派发 change；onApply 用来模拟各行 change 处理器。
// extra：按用例追加的 deps（按档路由 / 惰性行 / 审批通道之外的宿主能力）。
function makeDeps(row: Row, onApply?: (control: any) => void, extra: Record<string, unknown> = {}) {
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
        // 缺省：没有按档路由的行，惰性行读写都是空操作
        settingRowRoute: () => null,
        lazySettingRows: {load: async () => {}, settled: async () => {}},
        ...extra,
    };
    return deps;
}

function makeActions(row: Row, onApply?: (control: any) => void, extra: Record<string, unknown> = {}) {
    return createAppSettingsActions(makeDeps(row, onApply, extra)).set_setting_row;
}

// 与 main.ts 的接线同口径：只有 SCOPE_ROUTED_SETTING_IDS 里的行走 autoStartRoute，其余行返回 null。
const routeLikeMain = (id: string, scope: any) => (SCOPE_ROUTED_SETTING_IDS[id] ? autoStartRoute(scope) : null);
const autoStartRow = (): Row => {
    const control = makeInput('checkbox', '', {checked: false});
    const row: Row = {
        id: 'opt-auto-start', pane: 'general', paneLabel: '通用', group: '启动', title: '开机自启', kind: 'switch',
        control, settable: true, protected: false, risk: 'high', riskReason: '开机自启会写入系统启动项（注册表）',
    };
    return row;
};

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

// —— 开机自启：按权限档路由（full 直通 / edit·auto 审批 / read 拒绝），不走「非 low 即审批」——

test('开机自启 · full：不弹审批卡直接写入，结果带 approval:direct', async () => {
    const row = autoStartRow();
    const result = await makeActions(row, undefined, {settingRowRoute: routeLikeMain})({id: row.id, value: true}, {scope: 'full'});
    assert.equal(result.applied, true);
    assert.equal(result.approval, 'direct');
    assert.equal(result.risk, 'high');
    assert.equal(row.control.checked, true);
});

test('开机自启 · auto / edit：弹审批卡；没有审批通道、被拒绝时都不写', async () => {
    const specs: any[] = [];
    for (const scope of ['auto', 'edit']) {
        // 没有审批通道：确定性拒绝
        const bare = autoStartRow();
        await assert.rejects(
            () => makeActions(bare, undefined, {settingRowRoute: routeLikeMain})({id: bare.id, value: true}, {scope}),
            /需要用户在界面审批/,
        );
        assert.equal(bare.control.checked, false);

        // 用户拒绝：不动控件
        const deniedRow = autoStartRow();
        const denied = await makeActions(deniedRow, undefined, {settingRowRoute: routeLikeMain})(
            {id: deniedRow.id, value: true}, {scope, requestActionApproval: async () => ({approved: false})});
        assert.equal(denied.applied, false);
        assert.equal(denied.denied, true);
        assert.equal(deniedRow.control.checked, false);

        // 批准后写入；审批卡带高风险等级与风险原因
        const approvedRow = autoStartRow();
        const approved = await makeActions(approvedRow, undefined, {settingRowRoute: routeLikeMain})(
            {id: approvedRow.id, value: true},
            {scope, requestActionApproval: async (spec: any) => { specs.push(spec); return {approved: true}; }});
        assert.equal(approved.applied, true);
        assert.equal(approved.approval, 'approve');
        assert.equal(approvedRow.control.checked, true);
        const spec = specs[specs.length - 1];
        assert.equal(spec.risk, 'high');
        assert.ok(spec.warnings.includes('开机自启会写入系统启动项（注册表）'), '审批卡必须说明为什么危险');
        assert.equal(spec.locate.row, 'opt-auto-start');
    }
});

test('开机自启 · read：拒绝；拿不到权限档时按审批处理，不当成 full 放行', async () => {
    const readOnly = autoStartRow();
    await assert.rejects(
        () => makeActions(readOnly, undefined, {settingRowRoute: routeLikeMain})({id: readOnly.id, value: true}, {scope: 'read'}),
        /只读权限档不能修改/,
    );
    assert.equal(readOnly.control.checked, false);

    const unknown = autoStartRow();
    await assert.rejects(
        () => makeActions(unknown, undefined, {settingRowRoute: routeLikeMain})({id: unknown.id, value: true}, {}),
        /需要用户在界面审批/,
    );
    assert.equal(unknown.control.checked, false);
});

test('按档路由只作用于登记的行：其余高风险行在 full 下仍然要审批', async () => {
    const control = makeInput('checkbox', '', {checked: false});
    const row: Row = {
        id: 'opt-file-assoc', pane: 'integration', title: '文件关联', kind: 'switch',
        control, settable: true, protected: false, risk: 'high',
    };
    await assert.rejects(
        () => makeActions(row, undefined, {settingRowRoute: routeLikeMain})({id: row.id, value: true}, {scope: 'full'}),
        /需要用户在界面审批/,
    );
    assert.equal(control.checked, false);
});

// —— 惰性行：开机自启的系统状态按需加载、保存异步落定 ——

test('惰性行：写入前先 load；保存被系统拒绝、控件异步回退时报 applied:false', async () => {
    const row = autoStartRow();
    const calls: string[] = [];
    const result = await makeActions(row, undefined, {
        settingRowRoute: routeLikeMain,
        lazySettingRows: {
            load: async () => { calls.push('load'); },
            // 系统启动项写入失败：控件在异步流程里被拨回
            settled: async () => { calls.push('settled'); row.control.checked = false; },
        },
    })({id: row.id, value: true}, {scope: 'full'});
    assert.deepEqual(calls, ['load', 'settled']);
    assert.equal(result.applied, false);
    assert.match(result.note, /写入被系统拒绝/);
    assert.equal(row.control.checked, false);
});

test('get_settings_tree：带 pane 时先让惰性行就绪再出快照；只要页清单时不读', async () => {
    let loads = 0;
    const lazyRow: Row = {...autoStartRow(), settable: false};
    const actions = createAppSettingsActions(makeDeps(lazyRow, undefined, {
        lazySettingRows: {
            // 就绪后这一行才可写（设置页没打开过的窗口里，开机自启的控件是禁用的）
            load: async () => { loads += 1; lazyRow.settable = true; },
            settled: async () => {},
        },
        buildSettingsTree: () => ({panes: [{id: 'general', label: '通用', group: '', rows: [lazyRow]}]}),
    }));
    const pages = await actions.get_settings_tree({}, {});
    assert.equal(loads, 0);
    assert.equal(pages.panes[0].rowCount, 1);

    const pane = await actions.get_settings_tree({pane: 'general'}, {});
    assert.equal(loads, 1);
    assert.equal(pane.groups[0].rows[0].settable, true);
});
