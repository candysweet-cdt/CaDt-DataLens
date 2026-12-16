// ai-tools-guards.test.ts —— B16 迁入 compose/tools-functions-factory.ts 的
// 两道安全闸（desktopInputGuard / gateWebTarget）与扫描根解析（resolveScanRoot）的行为测试。
//
// 搬迁前 test/ai 下只有 plan-bundle / read-bundle / external-service-bundle 对它们的
// **mock**（接线侧），实现本身零覆盖——按 B16 批次要求先补用例再搬（用户指令 #2：
// 安全相关函数搬动前必须确认有测试覆盖）。这里锁四类口径：
//   允许（--no-control 齐备 / 无规则 full 档放行 / 默认起点走同一条授权链）、
//   拒绝（旧配置缺 --no-control / 未安装 / deny 域名规则 / path 不是目录）、
//   弹卡（ask 域名规则 × 批准 / 拒绝两条出口）、
//   回退（旧后端无 MCPGetConfig / 读配置异常，行为回退到上游默认，不阻塞）。
// 判定层（decidePermission / evaluatePermissionRules / effectiveExternalMode）用真实实现——
// 它们有自己的纯函数测试；这里只 mock 宿主闭包能力（审批卡 / 项目规则 / 会话根 / 审计）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createDesktopInputGuard,
    createToolsFunctionsDomain,
} from '../../../src/ai/compose/tools-functions-factory.ts';
import {DESKTOP_MCP_SERVER} from '../../../src/ai/tools/ai-desktop-control.ts';

/** 构造 createToolsFunctionsDomain 的全量端口（22 键）：默认全放行，逐例覆写。
 *  over 是逐例覆写的松散开关集合（键随用例增长），端口桩也只实现被走到的分支 → any。 */
function basePorts(over: any = {}) {
    const calls = {approvals: [], logs: []};
    const ports = {
        backend: over.backend || {},
        flash: () => {},
        mcp: () => over.mcp || {mcpToolDefs: () => [], getState: () => ({})},
        mcpSettings: () => null,
        externalToolsConfig: () => over.externalConfig || {},
        requestCommandApproval: async (ses, toolMessage, info) => {
            calls.approvals.push(info);
            return over.answer || {approved: true};
        },
        currentScopeOf: () => over.scope || 'full',
        sessionById: () => null,
        aiResolveScopePath: (value) => {
            if (over.outOfWorkspace) {
                const e: any = new Error('out of workspace');
                e.outOfWorkspace = true;
                e.absPath = String(value);
                throw e;
            }
            return String(value);
        },
        getAIAppDir: async () => over.appDir || '',
        readAccess: {approvedReadRoots: () => over.approvedRoots || [], appControlOn: () => false, aiDisplayPath: path => path},
        registerPendingApproval: (ses, toolMessage, approval, notifyBody) => {
            calls.approvals.push({approval, notifyBody});
            return over.readAnswer || {approved: true};
        },
        ensureProjectRules: async () => over.rules || null,
        logPermission: (...args) => calls.logs.push(args),
        sessionScopeRoot: () => over.scopeRoot || '',
        commandRulesFor: () => over.commandRules || [],
        aiPathKey: (v) => String(v),
        activity: () => over.activity || null,
        desktopAvail: () => over.desktopAvail || null,
        desktopInstalledCount: () => (over.installedCount == null ? 0 : over.installedCount),
        notices: () => over.notices || {},
        subagents: () => over.subagents || {},
    };
    return {ports, calls};
}

// desktopInputGuard：进入桌面控制模式前的硬闸 ────────────────────────────────

// 内置执行器只认后端折算过的行：宿主合成的精确参数、已启用且有勾选。
test('desktopInputGuard：内置执行器只接受宿主标记、精确参数、已启用且有勾选的行', async () => {
    const row = {command: 'self.exe', args: ['--desktop-worker'], enabled: true, enabledTools: ['Observe']};
    const check = async (desktopGo, override) => {
        const guard = createDesktopInputGuard({backend: {MCPDesktopControl: async () => {}, MCPGetConfig: async () =>
            ({desktopGo, mcpServers: {windows: {...row, ...override}}})}});
        return (await guard()).ok;
    };
    assert.equal(await check(true, {}), true);
    // 没有宿主标记就不是内置执行器：同样一行按自备服务对待，缺 --no-control 不放行。
    assert.equal(await check(false, {}), false);
    for (const bad of [{enabled: false}, {enabledTools: []}, {args: ['--desktop-worker', 'extra']}]) {
        assert.equal(await check(true, bad), false);
    }
});

// 用户自备的桌面服务没有归属与心跳，只剩这一道对上游低级键盘钩子的护栏。
test('desktopInputGuard：自备服务带 --no-control → 放行（无归属、无心跳）', async () => {
    const guard = createDesktopInputGuard({
        backend: {MCPDesktopControl: async () => {}, MCPGetConfig: async () => ({mcpServers: {[DESKTOP_MCP_SERVER]: {command: 'x', args: ['--no-control']}}})},
    });
    assert.deepEqual(await guard(), {ok: true});
});

test('desktopInputGuard：自备服务缺 --no-control → 拒绝并指引去工具来源加参数', async () => {
    const guard = createDesktopInputGuard({
        backend: {MCPGetConfig: async () => ({mcpServers: {[DESKTOP_MCP_SERVER]: {command: 'x', args: ['--control']}}})},
    });
    const r = await guard();
    assert.equal(r.ok, false);
    assert.match(r.message, /--no-control/);
    assert.match(r.message, /工具来源/);
    // 桌面卡片上已经没有「更新配置」：指过去是死路。
    assert.doesNotMatch(r.message, /更新配置/);
});

test('desktopInputGuard：桌面控制未启用 → 拒绝并指引开关入口', async () => {
    const guard = createDesktopInputGuard({
        backend: {MCPGetConfig: async () => ({mcpServers: {}})},
    });
    const r = await guard();
    assert.equal(r.ok, false);
    assert.match(r.message, /启用桌面控制/);
    assert.doesNotMatch(r.message, /安装/, '执行器内置于应用，没有安装入口');
});

test('desktopInputGuard：旧后端无 MCPGetConfig → 回退放行（不阻塞）', async () => {
    const guard = createDesktopInputGuard({backend: {}});
    assert.deepEqual(await guard(), {ok: true});
});

test('desktopInputGuard：读配置异常 → 回退放行（行为回退到上游默认）', async () => {
    const guard = createDesktopInputGuard({
        backend: {MCPGetConfig: async () => { throw new Error('permission denied'); }},
    });
    assert.deepEqual(await guard(), {ok: true});
});

// ── gateWebTarget：联网工具共用的目标闸门 ─────────────────────────────────────

test('gateWebTarget：外部抓取被用户关闭 → 直接拒绝（不弹卡）', async () => {
    const {ports, calls} = basePorts({externalConfig: {capabilities: {fetch: {autoFallback: false, backends: []}}}});
    const {gateWebTarget} = createToolsFunctionsDomain(ports);
    await assert.rejects(() => gateWebTarget('https://example.com/', {session: {id: 's1'}, toolMessage: {}}, 'web_fetch'),
        /网页抓取已被用户关闭/);
    assert.equal(calls.approvals.length, 0, '关闭档是硬闸，不许弹审批卡');
});

test('gateWebTarget：项目 Web deny 规则 → 拒绝并报出规则', async () => {
    const {ports} = basePorts({
        externalConfig: {capabilities: {fetch: {autoFallback: false, backends: [{name: 'fetcher', builtin: 'fetcher'}]}}},
        rules: {web: {deny: ['domain:blocked.example'], ask: [], allow: []}},
        scope: 'auto',
    });
    const {gateWebTarget} = createToolsFunctionsDomain(ports);
    await assert.rejects(() => gateWebTarget('https://blocked.example/page', {session: {id: 's1'}, toolMessage: {}}, 'web_fetch'),
        /项目权限规则禁止访问该域名：domain:blocked\.example（规则 domain:blocked\.example）/);
});

test('gateWebTarget：项目 Web ask 规则 × 用户拒绝 → 返回拒绝文案', async () => {
    const {ports, calls} = basePorts({
        externalConfig: {capabilities: {fetch: {autoFallback: false, backends: [{name: 'fetcher', builtin: 'fetcher'}]}}},
        rules: {web: {deny: [], ask: ['domain:ask.example'], allow: []}},
        scope: 'edit',
        answer: {approved: false},
    });
    const {gateWebTarget} = createToolsFunctionsDomain(ports);
    const r = await gateWebTarget('https://ask.example/page', {session: {id: 's1'}, toolMessage: {}}, 'web_fetch');
    assert.equal(r, '用户未允许抓取该网页：https://ask.example/page');
    assert.equal(calls.approvals.length, 1);
    assert.equal(calls.approvals[0].web, true, '弹卡载荷必须带 web 标记（网络类审批语义）');
});

test('gateWebTarget：项目 Web ask 规则 × 用户批准 → 放行', async () => {
    const {ports} = basePorts({
        externalConfig: {capabilities: {fetch: {autoFallback: false, backends: [{name: 'fetcher', builtin: 'fetcher'}]}}},
        rules: {web: {deny: [], ask: ['domain:ask.example'], allow: []}},
        scope: 'edit',
        answer: {approved: true},
    });
    const {gateWebTarget} = createToolsFunctionsDomain(ports);
    assert.equal(await gateWebTarget('https://ask.example/page', {session: {id: 's1'}, toolMessage: {}}, 'web_fetch'), null);
});

test('gateWebRule：不受「网页抓取来源」开关影响，只判项目 Web 规则（内嵌浏览器导航用）', async () => {
    // 抓取来源关闭：联网工具（web_fetch）应被拦，内嵌浏览器导航不应被同一开关停用
    const off = basePorts({externalConfig: {capabilities: {fetch: {autoFallback: false, backends: []}}}});
    const domainOff = createToolsFunctionsDomain(off.ports);
    await assert.rejects(() => domainOff.gateWebTarget('https://e.example/', {session: {id: 's1'}, toolMessage: {}}, 'web_fetch'),
        /已被用户关闭/);
    assert.equal(await domainOff.gateWebRule('https://e.example/', {session: {id: 's1'}, toolMessage: {}}, 'browser_navigate'), null);

    // 项目 Web deny 规则对内嵌浏览器导航仍然生效
    const denied = basePorts({
        externalConfig: {capabilities: {fetch: {autoFallback: false, backends: []}}},
        rules: {web: {deny: ['domain:blocked.example'], ask: [], allow: []}},
        scope: 'auto',
    });
    await assert.rejects(() => createToolsFunctionsDomain(denied.ports)
        .gateWebRule('https://blocked.example/page', {session: {id: 's1'}, toolMessage: {}}, 'browser_navigate'),
        /项目权限规则禁止访问该域名/);
});

test('gateWebTarget：无规则 full 档 → 放行且记审计', async () => {
    const {ports, calls} = basePorts({scope: 'full', externalConfig: {capabilities: {fetch: {autoFallback: false, backends: [{name: 'fetcher', builtin: 'fetcher'}]}}}});
    const {gateWebTarget} = createToolsFunctionsDomain(ports);
    assert.equal(await gateWebTarget('https://example.com/', {session: {id: 's1'}, toolMessage: {}}, 'web_fetch'), null);
    assert.equal(calls.logs.length, 1, '放行也要留痕（logPermission web）');
    assert.equal(calls.logs[0][0], 'web');
});

// ── resolveScanRoot：扫描类工具（search_text / glob）的起点解析 ────────────────

test('resolveScanRoot：缺省起点且没有会话根 → 明确报错，不静默扫盘', async () => {
    const {ports} = basePorts({});
    const {resolveScanRoot} = createToolsFunctionsDomain(ports);
    const r = await resolveScanRoot({session: {id: 's1'}}, 'search_text', '');
    assert.equal(r.ok, false);
    assert.match(r.message, /当前没有工作区范围/);
});

test('resolveScanRoot：显式 path 不存在 → 拒绝（审批之前先校验目录）', async () => {
    const {ports} = basePorts({
        backend: {GetPathInfo: async () => null},
        scopeRoot: '',
    });
    const {resolveScanRoot} = createToolsFunctionsDomain(ports);
    const r = await resolveScanRoot({session: {id: 's1'}}, 'search_text', 'D:/missing');
    assert.equal(r.ok, false);
    assert.match(r.message, /路径不存在或不可访问/);
});

test('resolveScanRoot：path 是文件且未带 allowFile → 拒绝并指引 read_file', async () => {
    const {ports} = basePorts({
        backend: {GetPathInfo: async () => ({isDir: false})},
    });
    const {resolveScanRoot} = createToolsFunctionsDomain(ports);
    const r = await resolveScanRoot({session: {id: 's1'}}, 'search_text', 'D:/ws/file.txt');
    assert.equal(r.ok, false);
    assert.match(r.message, /path 必须是目录/);
});

test('resolveScanRoot：search_text + allowFile 传单文件 → fileOnly 授权（记父目录）', async () => {
    const {ports, calls} = basePorts({
        backend: {GetPathInfo: async () => ({isDir: false})},
    });
    const {resolveScanRoot} = createToolsFunctionsDomain(ports);
    const r = await resolveScanRoot({session: {id: 's1'}}, 'search_text', 'D:/ws/file.txt', {allowFile: true});
    assert.ok(r.ok);
    assert.equal(r.fileOnly, true);
    assert.equal(r.path, 'D:/ws/file.txt');
    assert.equal(r.parent, 'D:/ws', '授权粒度与 read_file 相同：记父目录');
    assert.equal(calls.approvals.length, 0, '工作区内单文件不弹卡（点名直读语义由上层处理）');
});

test('resolveScanRoot：缺省起点有会话根 → 与显式 path 走同一条授权链', async () => {
    const {ports} = basePorts({scopeRoot: 'D:/ws'});
    const {resolveScanRoot} = createToolsFunctionsDomain(ports);
    const r = await resolveScanRoot({session: {id: 's1'}}, 'glob', '');
    assert.ok(r.ok);
    assert.equal(r.path, 'D:/ws', '默认扫描根 = 会话作用域根');
});
