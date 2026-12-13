// ai-desktop-control.test.ts —— 桌面控制（Computer Use）新模型：会话级启用 +
// 控制模式声明（用户重设计）。旧模型的「应用级单飞」与「windows_desktop
// 懒加载揭示」已被移除，这里按新契约断言：
// · 启用是会话字段（session.desktopEnabled），模块只做判定；
// · 控制模式只存内存（重启即清空），进入要求「已启用 + 桌面 server 有工具」；
// · 工具注入 = 仅控制模式期间；退出即移除；
// · 配置行一步到位（enabled + 白名单勾选），供「安装…」按钮直接写。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    DESKTOP_MCP_SERVER,
    DESKTOP_ALL_TOOLS,
    DESKTOP_BUILTIN_NOTES,
    DESKTOP_HIGH_RISK_TOOLS,
    DESKTOP_AVAILABILITY,
    controlModeActionOf,
    createAIDesktopControl,
    desktopAvailability,
    desktopAvailabilityMessage,
    desktopAvailabilitySummary,
    desktopConfigNeedsUpgrade,
    desktopServerConfigRow,
    desktopWorkerStatus,
    isBuiltinDesktopNotes,
    isDesktopToolDef,
    isDesktopToolName,
    mergeDesktopConfigRow,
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

test('进入控制模式：未启用拒绝；未安装拒绝；成功后 activeOn 为真且注入白名单工具', () => {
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

test('installedCount：只数 windows server 的工具（外部工具页开关的可用性判定）', () => {
    const mixed = defs(['Snapshot']).concat([
        {name: 'mcp__tts__speak', mcpServer: 'tts_local', description: 'x', parameters: {}},
        {name: 'mcp__ocr__read', mcpServer: 'ocr_windows', description: 'y', parameters: {}},
    ]);
    const {ctl} = makeCtl(mixed);
    assert.equal(ctl.installedCount(), 1);
    assert.equal(makeCtl([]).ctl.installedCount(), 0);
});

test('DESKTOP_ALL_TOOLS：上游 21 个 + 本地补丁的 Find = 22，高危组是子集', () => {
    assert.equal(DESKTOP_ALL_TOOLS.length, 22, '上游 21 个工具 + 本地补丁新增的 Find');
    assert.equal(new Set(DESKTOP_ALL_TOOLS).size, 22, '清单里不能有重复');
    assert.ok(DESKTOP_ALL_TOOLS.includes('Find'), '本地补丁新增的 Find 必须在清单里（否则设置页看不到、enabledTools 也不会勾它）');
    for (const name of ['Snapshot', 'Screenshot', 'Click', 'Type', 'WaitFor', 'Scrape', 'App',
        'PowerShell', 'FileSystem', 'Registry', 'Process', 'ControlStatus']) {
        assert.ok(DESKTOP_ALL_TOOLS.includes(name), name + ' 必须在上游工具清单里');
    }
    for (const name of DESKTOP_HIGH_RISK_TOOLS) {
        assert.ok(DESKTOP_ALL_TOOLS.includes(name), name + ' 的高危标注必须指向真实工具');
    }
});

test('desktopConfigNeedsUpgrade：只认结构性旧形态，不因用户取消勾选而反复判脏', () => {
    const latest = desktopServerConfigRow();
    assert.equal(desktopConfigNeedsUpgrade(latest), false);
    assert.equal(desktopConfigNeedsUpgrade(null), false);

    // 旧形态①：有 --from，但缺 --no-control（上游会弹接管确认窗，用户实测）
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {
        args: ['--from', 'C:/x/windows_mcp-0.8.9-py3-none-any.whl', 'windows-mcp', 'serve'],
    })), true);

    // 旧形态②：从 PyPI 现拉（缺 --from），应升级成内置 wheel
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {
        args: ['windows-mcp@0.8.9', 'serve', '--no-control'],
    })), true);

    // 旧形态⑤：--from 指向旧版本 wheel（版本升级后配置没跟上）——按 plan 比对判脏
    const plan = {wheelPath: 'C:/data/builtin-desktop-mcp/0.8.9+p4/windows_mcp-0.8.9+p4-py3-none-any.whl'};
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {
        args: ['--from', 'C:/data/builtin-desktop-mcp/0.8.9/windows_mcp-0.8.9-py3-none-any.whl', 'windows-mcp', 'serve', '--no-control'],
    }), plan), true, '指向旧版本 wheel 必须判为需更新');
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {
        args: ['--from', plan.wheelPath, 'windows-mcp', 'serve', '--no-control'],
    }), plan), false, '与 plan 一致时不该判脏');
    // 没有 plan（后端旧版）时不做版本比对，不能因此判脏
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {
        args: ['--from', 'C:/data/builtin-desktop-mcp/0.8.9/old.whl', 'windows-mcp', 'serve', '--no-control'],
    })), false, '没有 plan 时不做版本比对');

    // 旧形态③：command 不是 uvx
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {command: 'uvx-not-on-path'})), true);

    // 旧形态④：勾选为空 —— 空数组语义是「一个都不给」，等于装了不能用
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {enabledTools: []})), true);

    // 新契约：用户逐项取消勾选是正常操作，不能判成需要升级
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {enabledTools: ['Snapshot', 'Click']})), false);
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {enabledTools: ['ControlStatus']})), false);

    // 用户自己写的 notes 也不动（升级判定已不看 notes）
    assert.equal(desktopConfigNeedsUpgrade(Object.assign({}, latest, {
        notes: '我自己的约定：只操作记事本。',
    })), false);
});

test('desktopServerConfigRow：内置 wheel（--from）+ 默认全选 + 超时放宽 + notes ≤1000', () => {
    // 没有 plan 时降级预览：路径占位，工具清单用前端常量
    const preview = desktopServerConfigRow();
    assert.equal(preview.command, 'uvx');
    assert.deepEqual(preview.args, ['--from', '<内置组件路径>', 'windows-mcp', 'serve', '--no-control']);
    assert.equal(preview.enabled, true);
    assert.deepEqual(preview.enabledTools, DESKTOP_ALL_TOOLS);
    assert.equal(preview.startupTimeoutMs, 600000);
    assert.equal(preview.env.ANONYMIZED_TELEMETRY, 'false');

    // 有 plan（后端 MCPDesktopPlan）时按它写：真实 wheel 路径 + 上游工具清单
    const wheel = 'C:/Users/x/builtin-desktop-mcp/0.8.9/windows_mcp-0.8.9-py3-none-any.whl';
    const plan = {
        version: '0.8.9',
        wheelPath: wheel,
        command: wheel ? 'uvx' : 'uvx',
        args: ['--from', wheel, 'windows-mcp', 'serve', '--no-control'],
        enabledTools: ['Snapshot', 'Click'],
        startupTimeoutMs: 600000,
        notes: '后端给的约定：任务结束调 windows_control_mode 退出。',
        tools: [{name: 'Snapshot'}, {name: 'Click'}, {name: 'PowerShell'}],
    };
    const row = desktopServerConfigRow(plan);
    assert.deepEqual(row.args, plan.args);
    assert.deepEqual(row.enabledTools, ['Snapshot', 'Click']);
    assert.equal(row.notes, plan.notes);
    assert.ok(row.notes.length <= 1000, 'notes 超过 ValidateServer 的 1000 字上限');

    // 兜底 notes 必须告诉模型任务结束时退出控制模式
    assert.match(desktopServerConfigRow().notes, /windows_control_mode/);

    // env / enabledTools 都是拷贝不是共享引用
    // 环境变量表在 src 侧是只读类型；这里要验证的是「拷贝而非共享引用」，必须写一次
    (row.env as any).WINDOWS_MCP_MAX_TREE_ELEMENTS = '999';
    row.enabledTools.push('FileSystem');
    assert.equal(desktopServerConfigRow(plan).env.WINDOWS_MCP_MAX_TREE_ELEMENTS, '500');
    assert.deepEqual(desktopServerConfigRow(plan).enabledTools, ['Snapshot', 'Click']);
});

// 默认使用约定是模型决定「先 Snapshot 还是直接 Find」的主要依据。三处文案（wheel 里的工具描述、
// Go 侧 serverNotes、前端兜底与系统提示词工具链）必须说同一套：只改一处会被另外几处抵消。
test('默认使用约定：兜底文案写的是「名称已知直接 Find、按需 Snapshot / Screenshot、WaitFor 等窗口」', () => {
    const notes = desktopServerConfigRow().notes;
    assert.ok([...notes].length <= 1000, '兜底 notes 也不能超过 ValidateServer 的 1000 字上限');
    for (const want of ['Find(window=', 'action="list"', 'Snapshot(window=', 'Screenshot',
        'WaitFor(condition="active_window"', 'windows_control_mode']) {
        assert.ok(notes.includes(want), '兜底 notes 缺少 ' + want);
    }
    // 不可逆按钮先列候选再点
    assert.match(notes, /不可逆[\s\S]*action="list"/);
    // +p4 的兜底文案写「元素带编号」，而编号只画在带标注的截图上：模型照着文本树猜编号，
    // label=0 落在标题栏的关闭按钮上。当前文案要写清编号的来源，以及截图会自动附进对话。
    assert.ok(!notes.includes('元素带编号'), '兜底文案不能再写「元素带编号」');
    for (const want of ['Snapshot(window=…, use_vision=True)', '会被拒绝', '自动附进对话', '不必再调 read_image']) {
        assert.ok(notes.includes(want), '兜底 notes 缺少 ' + want);
    }
});

test('系统提示词的桌面工具链与默认使用约定一致：名称已知先 Find，不再把全桌面 Snapshot 写成第一步', () => {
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

// 「更新配置」原先用新行整字段覆盖已有行：用户自己写的 notes 每点一次就被内置文案冲掉一次。
// 现在只替换仍等于某条内置默认文案的 notes（Go 侧历次文案随 plan.builtinNotes 下发，前端这一支的
// 历史文案在本模块），其余保留。
test('isBuiltinDesktopNotes：只认与内置默认文案全文相等（首尾空白不计）的 notes', () => {
    assert.equal(DESKTOP_BUILTIN_NOTES.length, 6,
        '前端这一支写过的内置文案：当前兜底 + 前两版兜底 + 内嵌 wheel 之前的三版');
    assert.equal(new Set(DESKTOP_BUILTIN_NOTES).size, 6, '历史文案不能重复');
    // 第二条是 +p4 的兜底文案：停在那一版的用户点「更新配置」时，靠它把旧约定换成新的。
    assert.ok(DESKTOP_BUILTIN_NOTES[1].includes('元素带编号'), '+p4 的兜底文案要原样留在历史清单里');
    for (const builtin of DESKTOP_BUILTIN_NOTES) {
        assert.ok(isBuiltinDesktopNotes(builtin), '内置文案必须被认出：' + builtin.slice(0, 24));
    }
    assert.ok(isBuiltinDesktopNotes(' \n' + DESKTOP_BUILTIN_NOTES[1] + '\n'), '首尾空白不计');
    assert.ok(isBuiltinDesktopNotes('上一版 Go 侧默认', {builtinNotes: ['当前默认', '上一版 Go 侧默认']}));
    assert.ok(isBuiltinDesktopNotes(' 上一版 Go 侧默认 ', {builtinNotes: ['上一版 Go 侧默认']}));
    assert.equal(DESKTOP_BUILTIN_NOTES[0], desktopServerConfigRow().notes, '首条就是当前兜底文案');

    assert.ok(!isBuiltinDesktopNotes('我自己写的约定：只操作记事本。'));
    assert.ok(!isBuiltinDesktopNotes(DESKTOP_BUILTIN_NOTES[1] + ' 只操作记事本。'), '在默认文案上改过就算用户的');
    assert.ok(!isBuiltinDesktopNotes(''));
    assert.ok(!isBuiltinDesktopNotes('   '));
    assert.ok(!isBuiltinDesktopNotes(undefined));
    assert.ok(!isBuiltinDesktopNotes(null));
    // plan 字段形态不对时不崩，也不误判
    assert.ok(!isBuiltinDesktopNotes('x', undefined));
    assert.ok(!isBuiltinDesktopNotes('x', {builtinNotes: 'x'}));
    assert.ok(!isBuiltinDesktopNotes('x', {builtinNotes: [1, null, {}, 'y']}));
});

test('mergeDesktopConfigRow：首次安装给新默认行；已有行只升级我们管理的字段', () => {
    const wheel = 'C:/data/builtin-desktop-mcp/0.8.9+p4/windows_mcp-0.8.9+p4-py3-none-any.whl';
    const plan = {
        version: '0.8.9+p4', serverName: 'windows', wheelPath: wheel, wheelReady: true, command: 'uvx',
        args: ['--from', wheel, 'windows-mcp', 'serve', '--no-control'],
        enabledTools: ['Snapshot', 'Click'], startupTimeoutMs: 600000,
        notes: '当前默认使用约定', builtinNotes: ['上一版默认使用约定', '当前默认使用约定'],
        tools: [{name: 'Snapshot'}, {name: 'Click'}],
    };

    // 还没有行：就是新默认行
    assert.deepEqual(mergeDesktopConfigRow(null, plan), desktopServerConfigRow(plan));
    assert.deepEqual(mergeDesktopConfigRow(undefined, plan), desktopServerConfigRow(plan));

    // 已有行：wheel 路径等升级到当前版本，用户的东西保留
    const existing = {
        command: 'uvx',
        args: ['--from', 'C:/data/builtin-desktop-mcp/0.8.9/windows_mcp-0.8.9.whl', 'windows-mcp', 'serve', '--no-control'],
        env: {}, enabled: true, enabledTools: ['Snapshot', 'Click'], startupTimeoutMs: 600000,
        notes: '我的约定：只操作记事本。',
        cwd: 'D:\\my-dir', // 用户加的自定义字段
    };
    const row = mergeDesktopConfigRow(existing, plan);
    assert.deepEqual(row.args, plan.args, '--from 要升级到当前 wheel');
    assert.deepEqual(row.enabledTools, ['Snapshot', 'Click'], '用户取消过的勾选保留');
    assert.equal(row.notes, '我的约定：只操作记事本。', '用户自己写的 notes 保留');
    assert.equal(row.cwd, 'D:\\my-dir', '我们不管的字段原样带过去');
    // 不改入参，返回的数组是拷贝
    assert.equal(existing.args[1], 'C:/data/builtin-desktop-mcp/0.8.9/windows_mcp-0.8.9.whl');
    row.enabledTools.push('FileSystem');
    assert.deepEqual(existing.enabledTools, ['Snapshot', 'Click']);
});

test('mergeDesktopConfigRow：notes 仍是内置默认文案时换成当前默认，空勾选补成全量', () => {
    const wheel = 'C:/data/builtin-desktop-mcp/0.8.9+p4/windows_mcp-0.8.9+p4-py3-none-any.whl';
    const plan = {
        wheelPath: wheel, command: 'uvx', args: ['--from', wheel, 'windows-mcp', 'serve', '--no-control'],
        enabledTools: ['Snapshot', 'Click'], startupTimeoutMs: 600000,
        notes: '当前默认使用约定', builtinNotes: ['上一版默认使用约定', '当前默认使用约定'],
    };

    // 旧版 Go 侧默认文案（靠 plan.builtinNotes 认出）与前端历次兜底文案都换成当前默认
    for (const builtin of ['上一版默认使用约定', '当前默认使用约定', ' 上一版默认使用约定 ']) {
        assert.equal(mergeDesktopConfigRow({notes: builtin}, plan).notes, '当前默认使用约定');
    }
    for (const legacy of DESKTOP_BUILTIN_NOTES) {
        assert.equal(mergeDesktopConfigRow({notes: legacy}, plan).notes, '当前默认使用约定',
            '前端历次兜底文案也要换成当前默认：' + legacy.slice(0, 24));
    }
    // 没有 notes（或不是字符串）→ 用当前默认
    assert.equal(mergeDesktopConfigRow({}, plan).notes, '当前默认使用约定');
    assert.equal(mergeDesktopConfigRow({notes: ''}, plan).notes, '当前默认使用约定');
    assert.equal(mergeDesktopConfigRow({notes: 42}, plan).notes, '当前默认使用约定');

    // 在默认文案上改过：算用户的
    const edited = '上一版默认使用约定；另外只操作记事本。';
    assert.equal(mergeDesktopConfigRow({notes: edited}, plan).notes, edited);

    // enabledTools 为空 = 「一个都不给」，要补成全量；非空则保留
    assert.deepEqual(mergeDesktopConfigRow({enabledTools: []}, plan).enabledTools, plan.enabledTools);
    assert.deepEqual(mergeDesktopConfigRow({enabledTools: ['Click']}, plan).enabledTools, ['Click']);

    // 没有 plan（浏览器 mock）时只认前端这一支的内置文案
    assert.equal(mergeDesktopConfigRow({notes: DESKTOP_BUILTIN_NOTES[2]}).notes, desktopServerConfigRow().notes);
    const mine = '只操作记事本';
    assert.equal(mergeDesktopConfigRow({notes: mine}).notes, mine);
});

// 用户实测缺陷：mcp.json 有 windows 行、开关开着、工具全勾，但 server 启动失败
// （uv 缺失 / 依赖没下完）时工具数是 0，旧代码据此回「桌面控制尚未安装…点『安装』」，
// 而卡片自 起是「开关即安装」——界面上根本没有安装按钮，用户被指向死路。
// 四态判定必须把「没装」与「装了没起来」分开，并带上 state 与失败原因。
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

test('Go 启动及急停提示不引导安装 Python', () => {
    for (const state of ['connecting', 'failed']) {
        const status = desktopAvailability({configRow: {args: ['--desktop-worker'], enabledTools: ['Act']}, server: {state}});
        const message = desktopAvailabilityMessage(status);
        assert.doesNotMatch(message, /Python|安装依赖/);
        if (state === 'failed') assert.match(message, /重启执行器/);
    }
});

test('desktopAvailability：配置行 + 快照 state 区分未安装 / 未启用 / 启动中 / 启动失败 / 可用', () => {
    const row = (extra) => Object.assign({command: 'uvx', args: ['--from', 'x.whl', 'windows-mcp'], enabledTools: ['Snapshot']}, extra || {});
    const server = (extra) => Object.assign({name: DESKTOP_MCP_SERVER, state: 'connected', toolCount: 3}, extra || {});

    // ① 真没装：配置行与快照里都没有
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

    // ③ 已安装 + 开关开，但 server 启动失败：这是本次缺陷的核心回归点
    const failed = desktopAvailability({
        configRow: row(undefined),
        server: server({state: 'failed', toolCount: 0, lastError: 'uv: command not found'}),
        configKnown: true, snapshotLoaded: true, mcpEnabled: true,
    });
    assert.equal(failed.kind, DESKTOP_AVAILABILITY.FAILED, '启动失败不能被判成未安装');
    assert.equal(failed.installed, true);
    assert.equal(failed.state, 'failed');
    const failedText = desktopAvailabilityMessage(failed);
    assert.match(failedText, /state=failed/, '文案必须带 state');
    assert.match(failedText, /uv: command not found/, '文案必须带失败原因');
    assert.match(failedText, /不是未安装/, '必须明确「不是未安装」');
    assert.doesNotMatch(failedText, /点「安装」/, '不能再引导用户去找不存在的安装按钮');
    // 审查补充：FAILED 时配置本身通常是好的，「更新配置」按钮并不渲染；MCPDesktopDoctor
    // 是 Wails 绑定、不是 AI 可调用工具——两者都不能写进指引，否则又是一条死路。
    assert.doesNotMatch(failedText, /更新配置/, '不能指向启动失败时并不存在的「更新配置」按钮');
    assert.doesNotMatch(failedText, /MCPDesktopDoctor/, '不能让 AI 去调它调不到的 Wails 绑定方法');
    assert.match(failedText, /关掉再打开/, '应指向始终存在的「启用桌面控制」开关');
    assert.match(desktopAvailabilitySummary(failed), /启动失败/, '权限面板短文案要能区分失败');

    // ④ 正在连（首次下载依赖要几分钟）
    const starting = desktopAvailability({
        configRow: row(undefined), server: server({state: 'reconnecting', toolCount: 0}),
        configKnown: true, snapshotLoaded: true, mcpEnabled: true,
    });
    assert.equal(starting.kind, DESKTOP_AVAILABILITY.STARTING);
    assert.match(desktopAvailabilityMessage(starting), /正在连接/);
    assert.doesNotMatch(desktopAvailabilityMessage(starting), /MCPDesktopDoctor/, '启动中文案也不该提不可调用的工具');

    // ⑤ 可用：已连上且有工具 → 才允许走审批
    assert.equal(
        desktopAvailability({configRow: row(undefined), server: server(undefined), configKnown: true, snapshotLoaded: true, mcpEnabled: true}).kind,
        DESKTOP_AVAILABILITY.READY);

    // ⑥ 配置与快照都读不到：不许断言「没装」（宁可报异常，也不要给错误指引）
    const unknown = desktopAvailability({configRow: null, server: null, configKnown: false, snapshotLoaded: false});
    assert.notEqual(unknown.kind, DESKTOP_AVAILABILITY.NOT_INSTALLED);

    // ⑦ 单有配置行（快照还没到）：不算没装，也不假装可用
    const noSnapshot = desktopAvailability({configRow: row(undefined), server: null, configKnown: true, snapshotLoaded: false});
    assert.notEqual(noSnapshot.kind, DESKTOP_AVAILABILITY.NOT_INSTALLED);
    assert.notEqual(noSnapshot.kind, DESKTOP_AVAILABILITY.READY);

    // ⑧ 未安装的文案指向「打开开关」而不是「点安装」
    const notInstalledText = desktopAvailabilityMessage(none);
    assert.match(notInstalledText, /启用桌面控制/);
    assert.doesNotMatch(notInstalledText, /点「安装」/);
});
