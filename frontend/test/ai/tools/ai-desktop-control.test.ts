// ai-desktop-control.test.ts —— 桌面控制（Computer Use）新模型：会话级启用 +
// 控制模式声明（用户重设计）。旧模型的「应用级单飞」与「windows_desktop
// 懒加载揭示」已被移除，这里按新契约断言：
// · 启用是会话字段（session.desktopEnabled），模块只做判定；
// · 控制模式只存内存（重启即清空），进入要求「已启用 + 桌面 server 有工具」；
// · 工具注入 = 仅控制模式期间；退出即移除；
// · 执行器内置于应用：可用性判定只区分「没启用」与「启用了没起来」，提示不指向安装。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    DESKTOP_MCP_SERVER,
    DESKTOP_AVAILABILITY,
    controlModeActionOf,
    createAIDesktopControl,
    desktopAvailability,
    desktopAvailabilityMessage,
    desktopAvailabilitySummary,
    desktopWorkerBadge,
    desktopWorkerStatus,
    isDesktopToolDef,
    isDesktopToolName,
} from '../../../src/ai/tools/ai-desktop-control.ts';

const defs = (names) => names.map((n) => ({
    name: 'mcp__windows__' + n,
    description: '工具 ' + n,
    parameters: {type: 'object', properties: {}},
    mcpServer: DESKTOP_MCP_SERVER,
    mcpRawName: n,
}));

const session = (id, extra) => Object.assign({id}, extra || {});

test('Go 控制续期单飞，迟到的失效响应不能关闭新一轮，撤权后立即停止续期', async t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const mod = createAIDesktopControl({mcpToolDefs: () => defs(['Click']), onControlChange() {}});
    const s = session('a', {desktopEnabled: true});
    const enter = () => mod.enter(s, '', undefined, true).owner;
    const first = enter();
    assert.equal(enter(), first);
    let resolve!: (ok: boolean) => void;
    const pending = new Promise<boolean>(done => { resolve = done; });
    let calls = 0;
    const release = () => mod.exit(s);
    const ping = () => { calls++; return pending; };
    mod.watch(s.id, first, ping, () => true, release);
    mod.watch(s.id, first, ping, () => true, release);
    t.mock.timers.tick(20000);
    assert.equal(calls, 1);
    assert.equal(release().owner, first);
    const second = enter();
    assert.notEqual(first, second);
    resolve(false);
    await Promise.resolve();
    assert.equal(mod.ownerFor(s), second);
    mod.watch(s.id, second, ping, () => false, release);
    t.mock.timers.tick(10000);
    assert.equal(mod.activeOn(s), false);
    assert.equal(calls, 1);
});

function makeCtl(list = defs(['Snapshot', 'Click'])) {
    const changes = [];
    const ctl = createAIDesktopControl({
        mcpToolDefs: () => list,
        onControlChange: (s) => changes.push(s && s.id),
    });
    return {ctl, changes, list};
}

test('server 判定只认 def.mcpServer === windows', () => {
    assert.equal(DESKTOP_MCP_SERVER, 'windows');
    assert.ok(isDesktopToolName('mcp__windows__Snapshot'));
    assert.ok(!isDesktopToolName('mcp__other__Snapshot'));
    assert.ok(!isDesktopToolName('windows'));
    assert.ok(!isDesktopToolName(null));
    assert.ok(isDesktopToolDef({mcpServer: 'windows'}));
    assert.ok(!isDesktopToolDef({mcpServer: 'tts_local'}));
    assert.ok(!isDesktopToolDef(null));
});

test('controlModeActionOf：enter / exit / status 与中文别名，非法返回空串', () => {
    assert.equal(controlModeActionOf({action: 'enter'}), 'enter');
    assert.equal(controlModeActionOf({action: 'ENTER'}), 'enter');
    assert.equal(controlModeActionOf({action: '进入'}), 'enter');
    assert.equal(controlModeActionOf({action: 'exit'}), 'exit');
    assert.equal(controlModeActionOf({action: 'off'}), 'exit');
    assert.equal(controlModeActionOf({action: '退出'}), 'exit');
    assert.equal(controlModeActionOf({action: 'status'}), 'status');
    assert.equal(controlModeActionOf({action: 'wat'}), '');
    assert.equal(controlModeActionOf(null), '');
});

test('会话启用判定：只看 session.desktopEnabled，不做应用级单飞', () => {
    const {ctl} = makeCtl();
    const a = session('a', undefined);
    const b = session('b', {desktopEnabled: true});
    assert.equal(ctl.enabledOn(a), false);
    assert.equal(ctl.enabledOn(b), true);
    assert.equal(ctl.enabledOn(null), false);
    // 多个会话可以同时启用（会话字段各自独立，模块不持有任何全局授权）
    const c = session('c', {desktopEnabled: true});
    assert.equal(ctl.enabledOn(c), true);
    assert.equal(ctl.enabledOn(b), true);
});

test('进入控制模式：未启用拒绝；桌面服务没有工具时拒绝；成功后 activeOn 为真且注入白名单工具', () => {
    const {ctl, changes} = makeCtl();
    const s = session('s1', undefined);
    assert.equal(ctl.activeOn(s), false);
    assert.deepEqual(ctl.defsForSession(s), []);

    // 未启用
    const denied = ctl.enter(s, '试一下');
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'not-enabled');

    // 已启用但桌面 server 没有注册工具（未安装 / 未启动）
    const empty = makeCtl([]);
    const s2 = session('s2', {desktopEnabled: true});
    const noTools = empty.ctl.enter(s2, '');
    assert.equal(noTools.ok, false);
    assert.equal(noTools.reason, 'not-installed');

    // 正常进入
    s.desktopEnabled = true;
    const ok = ctl.enter(s, '在记事本里输入配置');
    assert.equal(ok.ok, true);
    assert.equal(ok.already, false);
    assert.deepEqual(ok.tools, ['mcp__windows__Snapshot', 'mcp__windows__Click']);
    assert.equal(ctl.activeOn(s), true);
    assert.deepEqual(ctl.activeInfo(s).reason, '在记事本里输入配置');
    assert.equal(ctl.defsForSession(s).length, 2);
    assert.deepEqual(changes, ['s1']);

    // 重复进入幂等（不再触发回调、不再重复算「刚进入」）
    const again = ctl.enter(s, '');
    assert.equal(again.already, true);
    assert.deepEqual(changes, ['s1']);
});

test('退出控制模式：幂等、不审批；退出后工具立刻移除；会通知面板', () => {
    const {ctl, changes} = makeCtl();
    const s = session('s1', {desktopEnabled: true});
    ctl.enter(s, '');
    const out = ctl.exit(s);
    assert.equal(out.ok, true);
    assert.equal(out.wasActive, true);
    assert.equal(ctl.activeOn(s), false);
    assert.deepEqual(ctl.defsForSession(s), []);
    assert.deepEqual(changes, ['s1', 's1']);
    // 再退一次：不报错、不重复通知
    const twice = ctl.exit(s);
    assert.equal(twice.wasActive, false);
    assert.deepEqual(changes, ['s1', 's1']);
});

test('控制模式按会话隔离：A 处于控制模式不影响 B；clearSession 收尾', () => {
    const {ctl} = makeCtl();
    const a = session('a', {desktopEnabled: true});
    const b = session('b', {desktopEnabled: true});
    ctl.enter(a, '');
    assert.equal(ctl.activeOn(a), true);
    assert.equal(ctl.activeOn(b), false);
    assert.equal(ctl.enter(b, '').reason, 'desktop-busy');
    assert.deepEqual(ctl.defsForSession(b), []);
    assert.deepEqual(ctl.snapshot().sessions, ['a']);
    ctl.clearSession('a');
    assert.equal(ctl.activeOn(a), false);
    assert.deepEqual(ctl.snapshot().sessions, []);
});

test('installedCount：只数 windows server 的工具（进入控制模式的前置）', () => {
    const mixed = defs(['Snapshot']).concat([
        {name: 'mcp__tts__speak', mcpServer: 'tts_local', description: 'x', parameters: {}},
        {name: 'mcp__ocr__read', mcpServer: 'ocr_windows', description: 'y', parameters: {}},
    ]);
    const {ctl} = makeCtl(mixed);
    assert.equal(ctl.installedCount(), 1);
    assert.equal(makeCtl([]).ctl.installedCount(), 0);
});

test('系统提示词的桌面工具链：名称已知先 Find，不再把全桌面 Snapshot 写成第一步', () => {
    const source = readFileSync(
        fileURLToPath(new URL('../../../src/ai/tools/ai-tool-defs.ts', import.meta.url)), 'utf8');
    const chain = source.split('\n').find((line) => line.includes("{need: ['windows_control_mode']"));
    assert.ok(chain, '找不到桌面工具链那一行');
    assert.ok(chain.indexOf('Find by name') < chain.indexOf('Snapshot of that window'),
        '工具链里 Find 应排在 Snapshot 之前');
    assert.doesNotMatch(chain, /→ Snapshot for the accessibility tree/, '全桌面 Snapshot 不能再是第一步');
    assert.match(chain, /Screenshot or Snapshot to confirm/);
    assert.match(chain, /windows_control_mode to exit/);
    // 文本树里没有编号：工具链要说清 label= 来自带标注的截图，模型才不会去猜。
    assert.match(chain, /use_vision=True adds a numbered screenshot that label= refers to/);
});

// 卡片说明行按「启用 / 连接 / 待命 / 急停 / 全局停用」区分，每句都对应一个真实存在的入口。
test('Go 卡片区分已启用、已连接、急停和全局停用', () => {
    const row = {enabled: true};
    const live = {name:'windows', state:'connected', toolCount:3};
    assert.match(desktopWorkerStatus(row, null), /等待连接/);
    assert.match(desktopWorkerStatus(row, {servers:[{...live, state:'standby'}]}), /空闲 60 秒/);
    assert.match(desktopWorkerStatus(row, {servers:[live]}), /已注册 3/);
    assert.match(desktopWorkerStatus(row, {enabled:false, servers:[live]}), /总开关/);
    assert.match(desktopWorkerStatus(row, {servers:[{...live,reason:'desktop-worker-stopped'}]}), /手动重启/);
    assert.match(desktopWorkerStatus({enabled:false}, {servers:[live]}), /先勾选/);
});

// 卡片开关砖块里的短状态标签：只留一句短词，tone 决定圆点颜色（完整原因在 desktopWorkerStatus）。
test('Go 卡片短状态标签按状态给出文字与 tone', () => {
    const row = {enabled: true};
    const live = {name:'windows', state:'connected', toolCount:3};
    assert.deepEqual(desktopWorkerBadge({enabled:false}, {servers:[live]}), {text: '未启用', tone: 'idle'});
    assert.deepEqual(desktopWorkerBadge(row, {enabled:false, servers:[live]}), {text: 'MCP 总开关已关闭', tone: 'danger'});
    assert.deepEqual(desktopWorkerBadge(row, {servers:[{...live, reason:'desktop-worker-stopped'}]}), {text: '执行器已停止', tone: 'danger'});
    assert.deepEqual(desktopWorkerBadge(row, {servers:[{...live, state:'standby'}]}), {text: '待命中 · 空闲 60 秒自动退出', tone: 'ok'});
    assert.deepEqual(desktopWorkerBadge(row, {servers:[{...live, state:'failed'}]}), {text: '执行器连接异常', tone: 'danger'});
    assert.deepEqual(desktopWorkerBadge(row, {servers:[live]}), {text: '已连接 · 3 项工具', tone: 'ok'});
    assert.deepEqual(desktopWorkerBadge(row, null), {text: '等待连接', tone: 'warn'});
});

// 执行器内置于应用，没有「安装」这回事：启动中与急停后的提示只能指向「重启执行器」。
test('内置执行器的启动与急停提示指向「重启执行器」，不提安装', () => {
    for (const state of ['connecting', 'failed']) {
        const status = desktopAvailability({configRow: {args: ['--desktop-worker'], enabledTools: ['Act']}, server: {state}});
        const message = desktopAvailabilityMessage(status);
        assert.match(message, /桌面执行器/);
        assert.doesNotMatch(message, /安装|Python/, '内置执行器不需要安装，提示里不能出现安装引导');
        if (state === 'failed') assert.match(message, /重启执行器/);
    }
});

// 用户实测缺陷：配置里有 windows 行、开关开着、工具全勾，但 server 启动失败时工具数是 0，
// 旧代码据此回「桌面控制尚未安装…点『安装』」，而界面上根本没有安装按钮，用户被指向死路。
// 五态判定必须把「没启用」与「启用了没起来」分开，并带上 state 与失败原因。
// 这里的配置行是用户自备的 windows 服务：内置执行器没有接管它，也就没有「重启执行器」
// 按钮，指引只能落到始终存在的「启用桌面控制」开关上。
test('desktopAvailability：配置行 + 快照 state 区分未启用 / 未启动 / 启动中 / 启动失败 / 可用', () => {
    const row = (extra) => Object.assign({command: 'custom-desktop-mcp', args: ['serve', '--no-control'], enabledTools: ['Snapshot']}, extra || {});
    const server = (extra) => Object.assign({name: DESKTOP_MCP_SERVER, state: 'connected', toolCount: 3}, extra || {});

    // ① 没有可用的桌面执行器：配置行与快照里都没有
    const none = desktopAvailability({configRow: null, server: null, configKnown: true, snapshotLoaded: true, mcpEnabled: true});
    assert.equal(none.kind, DESKTOP_AVAILABILITY.NOT_INSTALLED);
    assert.equal(none.installed, false);

    // ② 有行但总开关关 / 行停用 / 工具勾成空
    assert.equal(
        desktopAvailability({configRow: row(undefined), server: null, configKnown: true, snapshotLoaded: true, mcpEnabled: false}).kind,
        DESKTOP_AVAILABILITY.DISABLED);
    assert.equal(
        desktopAvailability({configRow: row({enabled: false}), server: null, configKnown: true, snapshotLoaded: true, mcpEnabled: true}).kind,
        DESKTOP_AVAILABILITY.DISABLED);
    const noTools = desktopAvailability({configRow: row({enabledTools: []}), server: null, configKnown: true, snapshotLoaded: true, mcpEnabled: true});
    assert.equal(noTools.kind, DESKTOP_AVAILABILITY.DISABLED);
    assert.match(noTools.detail, /勾选/);

    // ③ 已配置 + 开关开，但 server 启动失败：这是本次缺陷的核心回归点
    const failed = desktopAvailability({
        configRow: row(undefined),
        server: server({state: 'failed', toolCount: 0, lastError: 'port 7001 already in use'}),
        configKnown: true, snapshotLoaded: true, mcpEnabled: true,
    });
    assert.equal(failed.kind, DESKTOP_AVAILABILITY.FAILED, '启动失败不能被判成未启用');
    assert.equal(failed.installed, true);
    assert.equal(failed.worker, false);
    assert.equal(failed.state, 'failed');
    const failedText = desktopAvailabilityMessage(failed);
    assert.match(failedText, /state=failed/, '文案必须带 state');
    assert.match(failedText, /port 7001 already in use/, '文案必须带失败原因');
    assert.match(failedText, /不是未启用/, '必须明确「不是未启用」');
    assert.doesNotMatch(failedText, /安装/, '不能再引导用户去找不存在的安装入口');
    // 「重启执行器」只在内置执行器启用时渲染；自备服务没有这个按钮，指引不能指过去。
    assert.doesNotMatch(failedText, /重启执行器/, '不能指向自备服务并不存在的「重启执行器」按钮');
    assert.match(failedText, /关掉再打开/, '应指向始终存在的「启用桌面控制」开关');
    assert.match(desktopAvailabilitySummary(failed), /启动失败/, '权限面板短文案要能区分失败');

    // ④ 正在连
    const starting = desktopAvailability({
        configRow: row(undefined), server: server({state: 'reconnecting', toolCount: 0}),
        configKnown: true, snapshotLoaded: true, mcpEnabled: true,
    });
    assert.equal(starting.kind, DESKTOP_AVAILABILITY.STARTING);
    assert.match(desktopAvailabilityMessage(starting), /正在连接/);

    // ⑤ 可用：已连上且有工具 → 才允许走审批
    assert.equal(
        desktopAvailability({configRow: row(undefined), server: server(undefined), configKnown: true, snapshotLoaded: true, mcpEnabled: true}).kind,
        DESKTOP_AVAILABILITY.READY);

    // ⑥ 配置与快照都读不到：不许断言「没启用」（宁可报异常，也不要给错误指引）
    const unknown = desktopAvailability({configRow: null, server: null, configKnown: false, snapshotLoaded: false});
    assert.notEqual(unknown.kind, DESKTOP_AVAILABILITY.NOT_INSTALLED);

    // ⑦ 单有配置行（快照还没到）：不算没启用，也不假装可用
    const noSnapshot = desktopAvailability({configRow: row(undefined), server: null, configKnown: true, snapshotLoaded: false});
    assert.notEqual(noSnapshot.kind, DESKTOP_AVAILABILITY.NOT_INSTALLED);
    assert.notEqual(noSnapshot.kind, DESKTOP_AVAILABILITY.READY);

    // ⑧ 未启用的文案指向「打开开关」
    const notInstalledText = desktopAvailabilityMessage(none);
    assert.match(notInstalledText, /启用桌面控制/);
    assert.doesNotMatch(notInstalledText, /安装/);
});
