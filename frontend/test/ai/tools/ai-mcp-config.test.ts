// ai-mcp-config 测试：AI 代配 MCP 的视图脱敏、部分更新、env/工具授权红线与删除保护。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.ts';
import {
    mcpConfigView,
    mcpServerCommandPreview,
    mergeMcpServerConfig,
    planMcpServerDelete,
} from '../../../src/ai/tools/ai-mcp-config.ts';
import {createMcpConfigRunner} from '../../../src/ai/compose/tools-functions-factory.ts';

const sampleConfig = () => ({
    version: 1,
    enabled: true,
    mcpServers: {
        playwright: {
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest', '--token=secret-token'],
            enabled: true,
            enabledTools: ['browser_navigate'],
        },
        github: {
            command: 'github-mcp',
            env: {GITHUB_TOKEN: 'ghp_secret'},
            enabledTools: ['create_issue'],
        },
    },
});

test('mcpConfigView：只下发命令/参数个数/env 键名，不下发参数内容与 env 值', () => {
    const view = mcpConfigView(sampleConfig(), {
        enabled: true,
        servers: [{name: 'playwright', state: 'connected', toolCount: 3}],
    }, {search: 'mcp__playwright__search'});
    const playwright = view.servers.find((server) => server.name === 'playwright');
    assert.equal(playwright.command, 'npx');
    assert.equal(playwright.argCount, 3, '参数原文不可下发，只报个数');
    assert.deepEqual(playwright.envKeys, []);
    assert.deepEqual(playwright.enabledTools, ['browser_navigate']);
    assert.equal(playwright.state, 'connected');
    assert.equal(playwright.toolCount, 3);
    const github = view.servers.find((server) => server.name === 'github');
    assert.deepEqual(github.envKeys, ['GITHUB_TOKEN'], '只给 env 键名');
    assert.equal(JSON.stringify(view).includes('ghp_secret'), false, 'env 值不得出现在视图里');
    assert.equal(JSON.stringify(view).includes('secret-token'), false, 'args 原文不得出现在视图里');
    assert.equal(view.bindings.search, 'mcp__playwright__search');
});

test('mergeMcpServerConfig：新建条目默认启用、envKeys 只登记空值、工具授权为空', () => {
    const plan = mergeMcpServerConfig({version: 1, mcpServers: {}}, {
        name: 'fetch',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        envKeys: ['PROXY_URL'],
        enabled: true,
    });
    assert.equal(plan.created, true);
    const server = plan.config.mcpServers.fetch;
    assert.equal(server.command, 'uvx');
    assert.deepEqual(server.args, ['mcp-server-fetch']);
    assert.deepEqual(server.env, {PROXY_URL: ''}, 'AI 只能登记键名，值为空');
    assert.deepEqual(server.enabledTools, [], '工具授权默认全不勾');
    assert.equal(server.enabled, true);
    assert.equal(plan.server.env.PROXY_URL, '');
});

test('mergeMcpServerConfig：部分更新沿用未传字段，env 与 enabledTools 一律拒绝', () => {
    const config = sampleConfig();
    const plan = mergeMcpServerConfig(config, {name: 'playwright', cwd: 'C:/work'});
    const server = plan.config.mcpServers.playwright;
    assert.equal(plan.created, false);
    assert.equal(server.cwd, 'C:/work');
    assert.deepEqual(server.args, ['-y', '@playwright/mcp@latest', '--token=secret-token'], '未传 args 时保留原参数');
    assert.deepEqual(server.enabledTools, ['browser_navigate'], '工具授权不被 AI 覆盖');
    assert.throws(() => mergeMcpServerConfig(config, {name: 'playwright', env: {X: 'y'}}), /env 值不可由 AI 写入/);
    assert.throws(() => mergeMcpServerConfig(config, {name: 'playwright', enabledTools: []}), /工具授权必须由用户/);
});

test('mergeMcpServerConfig：已配环境变量的服务器拒绝任何修改', () => {
    assert.throws(
        () => mergeMcpServerConfig(sampleConfig(), {name: 'github', enabled: false}),
        /已配置环境变量.*不能修改/,
    );
});

test('mergeMcpServerConfig：名称/命令/超时校验', () => {
    assert.throws(() => mergeMcpServerConfig({mcpServers: {}}, {name: 'bad name', command: 'x'}), /服务器名/);
    assert.throws(() => mergeMcpServerConfig({mcpServers: {}}, {name: 'ok'}), /缺少启动命令/);
    assert.throws(() => mergeMcpServerConfig({mcpServers: {}}, {name: 'ok', command: 'x', callTimeoutMs: 9999999}), /秒/);
    assert.throws(() => mergeMcpServerConfig({mcpServers: {}}, {name: 'ok', command: 'x', envKeys: ['bad-key']}), /环境变量名不合法/);
});

test('planMcpServerDelete：env-free 可删，env-bearing 拒绝，缺失返回 deleted=false', () => {
    const plan = planMcpServerDelete(sampleConfig(), 'playwright');
    assert.equal(plan.deleted, true);
    assert.equal(Object.prototype.hasOwnProperty.call(plan.config.mcpServers, 'playwright'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(plan.config.mcpServers, 'github'), true);
    assert.throws(() => planMcpServerDelete(sampleConfig(), 'github'), /已配置环境变量.*不能删除/);
    assert.equal(planMcpServerDelete(sampleConfig(), 'missing').deleted, false);
});

test('接线护栏：app_control 拦截 MCP 动作，写操作必须走命令确认', () => {
    // B11：runMcpConfigAction 的函数体迁 compose 工厂——扫描范围随之加上工厂
    // （MCP_CONFIG_ACTIONS 常量仍留在 ai-panel.ts，三方对账按主文件取它）。
    // B16：函数体再移 compose/tools-functions-factory.ts（tools-factory 只留装配），
    // 两份 compose 源码都进扫描，拆文件不许让接线断言静默失效。
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'))
        + readFileSync(new URL('../../../src/ai/tools/bundles/app-bundle.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/compose/tools-factory.ts', import.meta.url), 'utf8')
        + readFileSync(new URL('../../../src/ai/compose/tools-functions-factory.ts', import.meta.url), 'utf8');
    for (const action of ['get_external_tools', 'set_external_source', 'delete_external_source',
        'set_capability_backends', 'add_external_preset', 'set_bridge_config', 'list_mcp_samples', 'install_mcp_sample',
        'desktop_worker']) {
        assert.ok(panel.includes("'" + action + "'"), 'MCP 配置动作清单缺少 ' + action);
    }
    assert.ok(panel.includes('backend.MCPDesktopWorker(op)'), '桌面执行器操控必须走后端绑定');
    // T5 起执行体在 app-bundle，常量经 deps 注入（mcpConfig.actions / permissions.requestAction）
    assert.ok(/MCP_CONFIG_ACTIONS\.includes\(action\)|mcpConfigActions\.includes\(action\)|deps\.mcpConfig\.actions\.includes\(action\)/.test(panel));
    assert.ok(panel.includes('backend.MCPInstallSample(id)'), '安装内置示例必须走后端释放+合并');
    // 安装后必须重读 mcp.json（render），不能用内存旧 config（renderAll）——否则新 server
    // 列表不刷新，要重开页面/退出重进才出现（用户实测）。两处安装入口都要覆盖。
    // （B11 后工厂侧是 getter 可选链：mcpSettings()?.render()）
    assert.ok(/MCPInstallSample\(id\);[\s\S]{0,300}mcpSettings\(\)\?\.render\(\)/.test(panel),
        'AI 工具安装示例后必须 render() 重读配置，不能只 renderAll()');
    assert.ok(/refreshMcpConfig:[\s\S]{0,400}mcpSettingsMod\.render\(\)/.test(panel),
        'refreshMcpConfig（外部工具页安装后调用）必须 render() 重读配置');
    assert.ok(panel.includes("tool: 'install_mcp_sample'"));
    assert.ok(panel.includes("tool: 'set_mcp_server'"));
    assert.ok(panel.includes("tool: 'delete_mcp_server'"));
    assert.ok(panel.includes('requestCommandApproval(session, ctx.toolMessage'), 'MCP 配置写操作必须经过审批卡');
    assert.ok(panel.includes('session.planMode === true) throw new Error(\'计划模式不修改 MCP 配置'), '计划模式必须硬拒绝');
});

test('desktop_worker：状态只读随时可查，开启/停止/重启需会话启用桌面控制', async () => {
    const calls: string[] = [];
    const backend = {
        MCPDesktopWorker: async (op: string) => {
            calls.push(op);
            return {action: op, state: 'standby', toolCount: 23, running: false, control: false, stopped: false};
        },
    };
    const runner = createMcpConfigRunner({
        backend,
        flash: () => {},
        mcp: () => ({refresh: async () => {}}),
        mcpSettings: () => null,
        externalToolsConfig: () => ({}),
        requestCommandApproval: async () => ({approved: true}),
    } as any);
    const active = {session: {id: 's1', desktopEnabled: true, planMode: false}, toolMessage: {}};
    for (const [input, want] of [['状态', 'status'], ['开启', 'start'], ['停止', 'stop'], ['重启', 'restart'],
        ['start', 'start'], ['stop', 'stop'], ['restart', 'restart'], ['', 'status']] as any[]) {
        const out = await runner.runMcpConfigAction('desktop_worker', input === '' ? {} : {action: input}, active);
        assert.equal(out.action, want, '动作 ' + JSON.stringify(input) + ' 应归一为 ' + want);
        assert.ok(out.note, '应带结果说明给模型');
    }
    assert.deepEqual(calls, ['status', 'start', 'stop', 'restart', 'start', 'stop', 'restart', 'status']);
    // 未启用桌面控制的会话只能读状态，不能操控执行器
    const denied = {session: {id: 's2', desktopEnabled: false, planMode: false}, toolMessage: {}};
    await assert.rejects(() => runner.runMcpConfigAction('desktop_worker', {action: 'restart'}, denied), /尚未启用桌面控制/);
    assert.equal((await runner.runMcpConfigAction('desktop_worker', {action: 'status'}, denied)).action, 'status');
    // 计划模式只允许读状态
    const plan = {session: {id: 's3', desktopEnabled: true, planMode: true}, toolMessage: {}};
    assert.equal((await runner.runMcpConfigAction('desktop_worker', {action: 'status'}, plan)).action, 'status');
    await assert.rejects(() => runner.runMcpConfigAction('desktop_worker', {action: 'stop'}, plan), /计划模式/);
    await assert.rejects(() => runner.runMcpConfigAction('desktop_worker', {action: 'bogus'}, active), /action 必须是/);
});

test('mcpServerCommandPreview：审批卡展示完整命令与参数', () => {
    assert.equal(
        mcpServerCommandPreview(sampleConfig().mcpServers.playwright),
        'npx -y @playwright/mcp@latest --token=secret-token',
    );
});
