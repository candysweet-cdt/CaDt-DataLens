// permission-policy.test.ts —— 权限档位能力表的自洽、覆盖与「deny 方向一致」。
//
// 钉子（对应 docs/unfinished-plans/permission-policy-table.md §2.6）：
//   ① 表自洽：每个 capability × 四档都有合法取值；
//   ② 覆盖：AI_TOOL_CATALOG 的每个工具都能映射到 capability 或显式 null；
//   ③ 方向性一致：表 deny ⇒ decidePermission 不为 allow（**只查 deny 方向**，不复刻 ask 细则，
//      否则表会退化成 decidePermission 的副本，两处一起改才绿）；
//   ④ 插件两个能力与 pluginInstallRoute / pluginUninstallRoute 等价（表是它们的视图）；
//   ⑤ 开机自启（set_setting_row 的 opt-auto-start 行）与 autoStartRoute 等价。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    AI_SCOPE_KEYS,
    SCOPE_POLICY,
    GROUP_CAPABILITY,
    TOOL_CAPABILITY_OVERRIDES,
    capabilityOfTool,
    resolveScopePolicy,
    policyDenyText,
} from '../../../src/ai/security/permission-policy.ts';
import {AI_TOOL_CATALOG} from '../../../src/ai/tools/ai-tool-defs.ts';
import {decidePermission} from '../../../src/ai/security/ai-permissions.ts';
import {autoStartRoute, pluginInstallRoute, pluginUninstallRoute} from '../../../src/ai/security/ai-app-approval.ts';

const VERDICTS = new Set(['allow', 'ask', 'deny']);

test('表自洽：每个 capability 四档齐全且取值合法', () => {
    const capabilities = Object.keys(SCOPE_POLICY);
    assert.ok(capabilities.length >= 12, '能力数不应少于文档里的 12 行，当前 ' + capabilities.length);
    for (const capability of capabilities) {
        const row = SCOPE_POLICY[capability];
        for (const scope of AI_SCOPE_KEYS) {
            assert.ok(VERDICTS.has(row[scope]), capability + '.' + scope + ' 取值非法：' + row[scope]);
        }
        assert.deepEqual(Object.keys(row).sort(), [...AI_SCOPE_KEYS].sort(), capability + ' 的档位键不齐');
    }
});

test('只读档的两个硬不变量：能读、不能写', () => {
    assert.equal(resolveScopePolicy('fs_read', 'read'), 'allow');
    assert.equal(resolveScopePolicy('web_read', 'read'), 'allow');
    for (const capability of ['fs_write', 'fs_write_outside', 'fs_delete', 'shell_run', 'shell_dangerous',
        'web_act', 'web_script', 'plugin_install', 'plugin_uninstall', 'app_autostart', 'mcp_tool', 'session_compact']) {
        assert.equal(resolveScopePolicy(capability, 'read'), 'deny', capability + ' 在 read 档必须 deny');
    }
});

test('未知输入返回 null，不猜', () => {
    assert.equal(resolveScopePolicy('nope', 'read'), null);
    assert.equal(resolveScopePolicy('fs_write', 'unknown'), null);
    assert.equal(capabilityOfTool('', 'write'), null);
    assert.equal(capabilityOfTool('mcp__foo__bar', 'app'), null);
    assert.equal(capabilityOfTool('plugin__abc__tool', 'app'), null);
});

test('覆盖：目录里每个工具都能映射，覆盖表的键必须真实存在', () => {
    const names = Object.keys(AI_TOOL_CATALOG);
    assert.ok(names.length >= 80, '工具目录数量异常：' + names.length);
    const unmappedGroups = new Set();
    for (const name of names) {
        const group = AI_TOOL_CATALOG[name].group;
        const capability = capabilityOfTool(name, group);
        if (capability === null) {
            if (GROUP_CAPABILITY[group] != null) unmappedGroups.add(name);
            continue;
        }
        assert.ok(SCOPE_POLICY[capability], name + ' 映射到了未登记的能力：' + capability);
    }
    assert.deepEqual([...unmappedGroups], [], '这些工具在「有档位语义的分组」里却没有能力映射');

    for (const name of Object.keys(TOOL_CAPABILITY_OVERRIDES)) {
        assert.ok(AI_TOOL_CATALOG[name], '覆盖表里有目录中不存在的工具：' + name);
        const capability = TOOL_CAPABILITY_OVERRIDES[name];
        assert.ok(SCOPE_POLICY[capability], name + ' 覆盖到了未登记的能力：' + capability);
    }
});

test('跨档工具映射：页面交互三档分裂、删除归 delete、插件归 plugin', () => {
    assert.equal(capabilityOfTool('browser_snapshot', 'browser'), 'web_read');
    assert.equal(capabilityOfTool('browser_click', 'browser'), 'web_act');
    assert.equal(capabilityOfTool('browser_type', 'browser'), 'web_act');
    assert.equal(capabilityOfTool('browser_evaluate', 'browser'), 'web_script');
    // 后台隐藏式只读浏览器：只读、无页面副作用，必须与 web_fetch / browser_snapshot 同档——
    // 归到 web_act 会让 read 档丢掉它，归到 web_script 则没有对应的档位语义
    assert.equal(capabilityOfTool('hidden_browser_read', 'browser'), 'web_read');
    assert.equal(capabilityOfTool('web_fetch', 'web'), capabilityOfTool('hidden_browser_read', 'browser'));
    assert.equal(capabilityOfTool('delete_path', 'write'), 'fs_delete');
    assert.equal(capabilityOfTool('write_file', 'write'), 'fs_write');
});

test('deny 方向一致：表 deny ⇒ decidePermission 不为 allow', () => {
    // 代表探针（与 docs §6 的 8 个场景同源）。只覆盖 decidePermission 真正判得到的 kind：
    // web_act / web_script / plugin_* / mcp_tool 不在 decidePermission 里判，另行对齐（见下一条）。
    // 注意 fs_read 在「工作区内」没有内核对应物：decidePermission 的 kind:'read' 语义是
    // 「可能越界」，调用方对工作区内路径直接放行、根本不进内核——所以它只查 deny 方向。
    const probes = [
        {capability: 'fs_read', input: {kind: 'read', subject: 'src/a.js'}, allowSides: []},
        {capability: 'fs_read_outside', input: {kind: 'read', subject: 'D:/other/a.js', outOfWorkspace: true}, allowSides: ['auto', 'full']},
        {capability: 'fs_write', input: {kind: 'write', subject: 'src/a.js'}, allowSides: ['auto', 'full']},
        {capability: 'fs_write_outside', input: {kind: 'write', subject: 'D:/other/a.js', outOfWorkspace: true}, allowSides: []},
        {capability: 'fs_delete', input: {kind: 'delete', subject: 'src/a.js'}, allowSides: ['auto', 'full']},
        {capability: 'shell_run', input: {kind: 'command', subject: 'npm run build'}, allowSides: ['full']},
        {capability: 'shell_dangerous', input: {kind: 'command', subject: 'rm -rf dist', dangerous: true}, allowSides: ['full']},
        {capability: 'web_read', input: {kind: 'web', subject: 'https://example.com'}, allowSides: ['read', 'edit', 'auto', 'full']},
    ];
    for (const probe of probes) {
        for (const scope of AI_SCOPE_KEYS) {
            const table = resolveScopePolicy(probe.capability, scope);
            // scope 来自文本表格（推断成 string），内核参数是四档联合 → 单点放宽
            const decision = decidePermission({scope: scope as any, ...probe.input} as any);
            if (table === 'deny') {
                assert.notEqual(decision.decision, 'allow',
                    probe.capability + ' @ ' + scope + '：表说 deny，decidePermission 却 allow（source=' + decision.source + '）');
            }
            if (probe.allowSides.includes(scope)) {
                assert.equal(table, 'allow', probe.capability + ' @ ' + scope + '：内核直通，表应记 allow');
                assert.equal(decision.decision, 'allow',
                    probe.capability + ' @ ' + scope + '：表说 allow，decidePermission 却 ' + decision.decision);
            }
        }
    }
});

test('插件两个能力与 pluginInstallRoute / pluginUninstallRoute 等价', () => {
    for (const scope of AI_SCOPE_KEYS) {
        const tableInstall = resolveScopePolicy('plugin_install', scope);
        // 表里 auto 记 ask，但官方来源由谓词直通：表是「非官方」的最严口径
        const official = pluginInstallRoute(scope, true);
        const unofficial = pluginInstallRoute(scope, false);
        assert.equal(tableInstall === 'deny', official === 'deny', 'install deny 档不一致 @ ' + scope);
        assert.equal(tableInstall === 'deny', unofficial === 'deny', 'install deny 档不一致 @ ' + scope);
        if (tableInstall === 'allow') assert.equal(official, 'direct', 'install allow 档不一致 @ ' + scope);

        const tableUninstall = resolveScopePolicy('plugin_uninstall', scope);
        assert.equal(tableUninstall === 'deny', pluginUninstallRoute(scope) === 'deny', 'uninstall deny 档不一致 @ ' + scope);
        if (tableUninstall === 'allow') assert.equal(pluginUninstallRoute(scope), 'direct');
    }
});

test('开机自启与 autoStartRoute 等价：full 直通 / edit·auto 审批 / read 拒绝', () => {
    for (const scope of AI_SCOPE_KEYS) {
        const table = resolveScopePolicy('app_autostart', scope);
        assert.equal(table === 'deny', autoStartRoute(scope) === 'deny', 'autostart deny 档不一致 @ ' + scope);
        assert.equal(table === 'allow', autoStartRoute(scope) === 'direct', 'autostart allow 档不一致 @ ' + scope);
        assert.equal(table === 'ask', autoStartRoute(scope) === 'approve', 'autostart ask 档不一致 @ ' + scope);
    }
    // 它是 app_control 的动作行、不是工具：工具目录里没有任何工具会映射到这个能力
    for (const name of Object.keys(AI_TOOL_CATALOG)) {
        assert.notEqual(capabilityOfTool(name, AI_TOOL_CATALOG[name].group), 'app_autostart', name + ' 不应映射到 app_autostart');
    }
});

test('policyDenyText：只在 deny 时给文案，且带工具名与档位', () => {
    assert.equal(policyDenyText('run_command', 'shell_run', 'edit'), '');
    assert.equal(policyDenyText('run_command', 'shell_run', 'full'), '');
    const text = policyDenyText('run_command', 'shell_run', 'read');
    assert.ok(text.includes('read'));
    assert.ok(text.includes('run_command'));
    assert.ok(text.includes('执行终端命令'));
    assert.equal(policyDenyText('delete_path', 'fs_delete', 'read').includes('删除文件'), true);
});
