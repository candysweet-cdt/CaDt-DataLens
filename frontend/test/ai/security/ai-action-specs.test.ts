// ai-action-specs.test.ts —— 动作审批规格注册表（P4 第 1 步：生命周期钩子三个动作）。
//
// 钉子：
//   ① 快照逐字一致：迁移到注册表后，三个钩子动作的 spec 与迁移前**同一个 JSON 字符串**
//      （键序也一致，含 remember）；
//   ② 未登记 fail-closed：不认识的 action 抛错，不用默认 medium 蒙过去；
//   ③ 校验：risk 非法 / title 缺失 / warnings 超 6 条都要被挡住或截断；
//   ④ 委托成立：buildLifecycleHookApprovalSpec 不再自己拼文案，就是注册表的薄封装。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ACTION_APPROVAL_SPECS,
    buildActionApprovalSpec,
    isRegisteredActionSpec,
} from '../../../src/core/action-approval-spec.ts';
import {buildLifecycleHookApprovalSpec} from '../../../src/core/lifecycle-hooks.ts';

const ENTRY = {event: 'workspace-open', command: 'npm run prepare\nnpm run gen', enabled: true, timeoutMs: 30000, id: 'h1'};
const OLD = {event: 'pre-tool-use', command: 'echo old', enabled: true, timeoutMs: 10000, id: 'h1'};

// 迁移前（注册表之前）的逐字输出：改这三个字符串等于改审批卡文案，必须是有意的。
const SNAPSHOT = {
    add: '{"action":"add_lifecycle_hook","risk":"high","source":"设置 → 生命周期","title":"新增生命周期钩子（demo-ws）","target":"npm run prepare\\nnpm run gen","oldValue":"（无）","newValue":"命令：npm run prepare · 时机：打开工作区 · 超时 30 秒 · 启用","warnings":["批准后该命令将在「打开工作区」（demo-ws）时自动执行，无需再次审批","命令以本机权限运行，请确认内容与来源可信"],"remember":"none"}',
    update: '{"action":"update_lifecycle_hook","risk":"high","source":"设置 → 生命周期","title":"修改生命周期钩子（demo-ws）","target":"npm run prepare\\nnpm run gen","oldValue":"命令：echo old · 时机：工具调用前 · 超时 10 秒 · 匹配工具 全部 · 启用","newValue":"命令：npm run prepare · 时机：打开工作区 · 超时 30 秒 · 启用","warnings":["批准后该命令将在「打开工作区」（demo-ws）时自动执行，无需再次审批","命令以本机权限运行，请确认内容与来源可信"],"remember":"none"}',
    remove: '{"action":"remove_lifecycle_hook","risk":"high","source":"设置 → 生命周期","title":"删除生命周期钩子（demo-ws）","target":"npm run prepare\\nnpm run gen","oldValue":"命令：npm run prepare · 时机：打开工作区 · 超时 30 秒 · 启用","newValue":"（删除）","warnings":["删除后该命令不再随「打开工作区」事件自动执行"],"remember":"none"}',
};

test('快照：三个钩子动作的 spec 与迁移前逐字一致（含键序）', () => {
    assert.equal(JSON.stringify(buildLifecycleHookApprovalSpec('add', ENTRY, 'demo-ws', undefined)), SNAPSHOT.add);
    assert.equal(JSON.stringify(buildLifecycleHookApprovalSpec('update', ENTRY, 'demo-ws', OLD)), SNAPSHOT.update);
    assert.equal(JSON.stringify(buildLifecycleHookApprovalSpec('remove', ENTRY, 'demo-ws', undefined)), SNAPSHOT.remove);
});

test('委托成立：钩子 builder 就是注册表的薄封装（同一份文案）', () => {
    const viaRegistry = buildActionApprovalSpec('add_lifecycle_hook', {
        name: 'demo-ws',
        when: '打开工作区',
        command: ENTRY.command,
        newSummary: '命令：npm run prepare · 时机：打开工作区 · 超时 30 秒 · 启用',
        oldSummary: '',
    });
    assert.equal(JSON.stringify(viaRegistry), SNAPSHOT.add);
});

test('表自洽：本批三个动作已登记，风险与记住策略合法', () => {
    for (const action of ['add_lifecycle_hook', 'update_lifecycle_hook', 'remove_lifecycle_hook']) {
        assert.ok(isRegisteredActionSpec(action), action + ' 未登记');
        const spec = ACTION_APPROVAL_SPECS[action];
        assert.equal(spec.action, action);
        assert.ok(['low', 'medium', 'high'].includes(spec.risk), action + ' 的 risk 非法：' + spec.risk);
        assert.ok(['none', 'session-fingerprint', 'session-origin'].includes(spec.remember), action + ' 的 remember 非法');
        assert.ok(Array.isArray(spec.passThrough), action + ' 必须显式声明 passThrough（可以为空数组）');
    }
});

test('未登记 fail-closed：抛错且带明确指引', () => {
    assert.equal(isRegisteredActionSpec('nope'), false);
    assert.equal(isRegisteredActionSpec(''), false);
    assert.equal(isRegisteredActionSpec(null), false);
    assert.throws(() => buildActionApprovalSpec('nope', {}), /未登记的动作审批：nope/);
    assert.throws(() => buildActionApprovalSpec('', {}), /未登记的动作审批/);
});

test('校验与截断：risk 非法 / title 缺失 / warnings 超限', () => {
    // 临时登记 → 断言 → 立即删除；每个用例独立 try/finally，别让异常路径留下脏条目。
    const name = '__tmp_spec_probe';
    const withTemp = (spec, run) => {
        ACTION_APPROVAL_SPECS[name] = spec;
        try {
            run();
        } finally {
            delete ACTION_APPROVAL_SPECS[name];
        }
    };

    withTemp({action: name, risk: 'nope', title: 'x', warnings: []}, () => {
        assert.throws(() => buildActionApprovalSpec(name, {}), /风险等级非法/);
    });
    withTemp({action: name, risk: 'medium', title: '', warnings: []}, () => {
        assert.throws(() => buildActionApprovalSpec(name, {}), /缺少 title/);
    });
    withTemp({
        action: name,
        risk: 'medium',
        title: '临时',
        warnings: () => ['1', '2', '3', '4', '5', '6', '7', '8'],
        remember: 'none',
        passThrough: [],
    }, () => {
        // buildActionApprovalSpec 返回 Record<string, unknown>，这里只关心 warnings 的具体形态
        const resolved: any = buildActionApprovalSpec(name, {});
        assert.equal(resolved.warnings.length, 6, 'warnings 上限 6 条');
    });
    assert.equal(isRegisteredActionSpec(name), false, '临时规格必须已清理');
});

// —— P4 第 2 步：main.js 五个动作（迁移前是就地构造，这里钉住迁移后的逐字文案）——

test('adopt_browser_tab：三条警告与申请理由分支', () => {
    const withReason = buildActionApprovalSpec('adopt_browser_tab', {
        url: 'https://oa.example.com/x', name: 'OA', id: 'b1', reason: '看下待办',
    });
    assert.deepEqual(withReason, {
        action: 'adopt_browser_tab',
        risk: 'high',
        source: 'AI 申请理由：看下待办',
        title: 'AI 请求接管你的浏览器标签页',
        target: 'https://oa.example.com/x',
        newValue: '本会话的 browser_* 工具将直接操作这张标签页及其登录态',
        warnings: [
            'AI 将直接读取并操作这张标签的当前页面，包括你已登录的账号内容（邮箱 / 后台 / 网银等）',
            'AI 的点击与脚本会在你的登录态下执行，可能改变页面数据；请确认页面内容允许 AI 查看和操作',
            '接管后 AI 不能关闭这张标签，需要你手动关闭；file:// 页面不再重复走工作区外读取审批',
        ],
        remember: 'none',
    });
    const noReason = buildActionApprovalSpec('adopt_browser_tab', {url: '', name: 'OA', id: 'b1', reason: ''});
    assert.equal(noReason.source, 'AI 主动申请（未说明理由）');
    assert.equal(noReason.target, 'OA', '无 URL 时退回标签名');
    assert.equal(buildActionApprovalSpec('adopt_browser_tab', {url: '', name: '', id: 'b1'}).target, 'b1');
});

test('set_setting：风险与风险理由跟随设置树行', () => {
    // buildActionApprovalSpec 返回 Record<string, unknown>，用例要读 warnings 数组的具体形态（下面同形处一并放宽）
    const spec: any = buildActionApprovalSpec('set_setting', {
        title: '自动保存',
        path: '编辑器 / 保存 / 自动保存（editor.autoSave）',
        oldValue: '关',
        newValue: '开',
        risk: 'medium',
        riskReason: '会让磁盘写入变频繁',
        paneLabel: '编辑器',
        locate: {pane: 'editor', row: 'editor.autoSave'},
    });
    assert.deepEqual(spec, {
        action: 'set_setting',
        risk: 'medium',
        source: '设置 → 编辑器',
        title: '修改设置：自动保存',
        target: '编辑器 / 保存 / 自动保存（editor.autoSave）',
        oldValue: '关',
        newValue: '开',
        locate: {pane: 'editor', row: 'editor.autoSave'},
        warnings: ['会让磁盘写入变频繁'],
        remember: 'none',
    });
    assert.deepEqual(buildActionApprovalSpec('set_setting', {title: 'x', path: 'y', risk: 'low'}).warnings, [],
        '没有风险理由时警告为空数组，不编造文案');
});

test('cognition_toggle：启用/关闭两套警告', () => {
    const on = buildActionApprovalSpec('cognition_toggle', {enabled: true, oldValue: '关闭', newValue: '开启'});
    assert.equal(on.title, '启用 AI 认知索引');
    assert.equal(on.risk, 'medium');
    assert.equal(on.source, 'app_control · cognition_toggle');
    assert.deepEqual(on.locate, {pane: 'ai', row: 'ai-opt-cognition'});
    assert.ok(on.warnings[0].startsWith('启用后 AI 会话每会话注入一份路径地图'));
    const off = buildActionApprovalSpec('cognition_toggle', {enabled: false, oldValue: '开启', newValue: '关闭'});
    assert.equal(off.title, '关闭 AI 认知索引');
    assert.ok(off.warnings[0].startsWith('关闭后 AI 不再注入认知索引'));
});

test('install_plugin：官方 / 未知来源两套风险与警告', () => {
    const official = buildActionApprovalSpec('install_plugin', {
        label: 'Markdown 预览', url: 'https://github.com/cadt-datalens-plugins/md',
        official: true, marketName: 'Markdown 预览', version: '1.2.0',
    });
    assert.equal(official.risk, 'medium');
    assert.equal(official.title, '安装插件：Markdown 预览');
    assert.equal(official.target, 'Markdown 预览 · https://github.com/cadt-datalens-plugins/md');
    assert.equal(official.newValue, 'Markdown 预览 v1.2.0');
    assert.equal(official.source, 'https://github.com/cadt-datalens-plugins/md');
    assert.equal(official.warnings[1], '来源：官方插件市场（cadt-datalens-plugins）');

    const unknown = buildActionApprovalSpec('install_plugin', {
        label: 'https://gitlab.com/x/y', url: 'https://gitlab.com/x/y', official: false, marketName: '', version: '',
    });
    assert.equal(unknown.risk, 'high');
    assert.equal(unknown.target, 'https://gitlab.com/x/y');
    assert.equal(unknown.newValue, '来自仓库地址');
    assert.ok(unknown.warnings[1].startsWith('未知来源：'));
});

test('uninstall_plugin：永久删除的双警告与版本号', () => {
    const spec: any = buildActionApprovalSpec('uninstall_plugin', {id: 'md', name: 'Markdown 预览', version: '1.2.0'});
    assert.deepEqual(spec, {
        action: 'uninstall_plugin',
        risk: 'high',
        source: '已安装插件（本地）',
        title: '卸载插件：Markdown 预览',
        target: 'Markdown 预览（md）',
        oldValue: '已安装 v1.2.0',
        newValue: '已卸载（永久删除）',
        warnings: [
            '插件代码会被永久删除，不进回收站',
            '依赖该插件扩展的格式 / 命令 / 主题会立即失效',
        ],
        remember: 'none',
    });
    assert.equal(buildActionApprovalSpec('uninstall_plugin', {id: 'x', name: '', version: ''}).title, '卸载插件：x');
});

// —— P4 第 3 步：数据库连接两个动作 ——

test('db_save_connection：新建 / 更新两套文案，密码不进 spec', () => {
    const created = buildActionApprovalSpec('db_save_connection', {
        hasId: false, name: '本地库', host: '127.0.0.1', port: 3306, database: 'demo',
        user: 'root', allowEdit: true, addToWorkspace: true, password: 'SuperSecret123',
    });
    assert.deepEqual(created, {
        action: 'db_save_connection',
        risk: 'medium',
        title: '新建数据库连接：本地库',
        target: '127.0.0.1:3306/demo',
        oldValue: '未配置',
        newValue: 'root@127.0.0.1:3306 · 允许编辑 · 加入当前工作区',
        warnings: [
            '密码将经 DPAPI 加密存储在本机，不会回传到对话',
            '连接仅用于本应用的数据库浏览面板',
        ],
        remember: 'none',
    });
    assert.ok(!JSON.stringify(created).includes('SuperSecret123'), '密码绝不能进审批规格');

    const updated = buildActionApprovalSpec('db_save_connection', {
        hasId: true, name: '本地库', host: 'db.internal', port: 3307, database: '',
        user: 'app', allowEdit: false, addToWorkspace: false,
    });
    assert.equal(updated.title, '更新数据库连接：本地库');
    assert.equal(updated.oldValue, '已有连接（更新配置）');
    assert.equal(updated.target, 'db.internal:3307');
    assert.equal(updated.newValue, 'app@db.internal:3307 · 只读');
});

test('db_delete_connection：有配置与只剩 id 两种目标', () => {
    const withCfg = buildActionApprovalSpec('db_delete_connection', {
        id: 'db1', name: '本地库', host: '127.0.0.1', port: 3306, database: 'demo',
    });
    assert.deepEqual(withCfg, {
        action: 'db_delete_connection',
        risk: 'high',
        title: '删除数据库连接：本地库',
        target: '127.0.0.1:3306/demo',
        oldValue: '已配置',
        newValue: '删除（配置 + 加密凭据 + 工作区引用）',
        warnings: ['保存的密码（加密凭据）一并删除，不可恢复；不影响数据库本身'],
        remember: 'none',
    });
    const orphan = buildActionApprovalSpec('db_delete_connection', {id: 'db9', name: '', host: '', port: '', database: ''});
    assert.equal(orphan.title, '删除数据库连接：db9', '配置已丢失时退回 id');
    assert.equal(orphan.target, 'db9');
});

// —— P4 第 4 步：面板内三个动作 ——

test('request_desktop_control：三条警告 + 申请理由分支', () => {
    const spec: any = buildActionApprovalSpec('request_desktop_control', {sessionTitle: '长任务', reason: '要操作 Excel'});
    assert.equal(spec.action, 'request_desktop_control');
    assert.equal(spec.risk, 'high');
    assert.equal(spec.title, 'AI 请求控制你的电脑（桌面控制）');
    assert.equal(spec.target, '长任务（仅本会话生效，随时可关闭）');
    assert.equal(spec.newValue, '启用桌面控制：读取界面 / 点击 / 输入 / 滚动 / 剪贴板');
    assert.equal(spec.source, 'AI 申请理由：要操作 Excel');
    assert.equal(spec.warnings.length, 3);
    assert.ok(spec.warnings[1].includes('AI 正在控制你的电脑'));
    assert.equal(buildActionApprovalSpec('request_desktop_control', {sessionTitle: '', reason: ''}).target,
        '本会话（仅本会话生效，随时可关闭）');
    assert.equal(buildActionApprovalSpec('request_desktop_control', {}).source, 'AI 主动申请（未说明理由）');
});

test('enable_work_tools：聊天会话开启工作工具的确认卡（不可记住，写明完全权限档的后果）', () => {
    const spec: any = buildActionApprovalSpec('enable_work_tools', {sessionTitle: '闲聊', reason: '批量重命名附件'});
    assert.equal(spec.action, 'enable_work_tools');
    assert.equal(spec.risk, 'high');
    assert.equal(spec.title, 'AI 请求在本会话开启工作工具');
    assert.equal(spec.target, '闲聊（仅本会话生效，随时可收回）');
    assert.equal(spec.oldValue, '聊天工具：读材料、联网、生图、保存回答');
    assert.equal(spec.newValue, '工作工具：修改与删除文件、运行命令、子代理、MCP 与插件工具');
    assert.equal(spec.warnings.length, 2);
    assert.ok(spec.warnings[0].includes('完全权限档'), '第一句要说清开启后不再逐次确认');
    assert.equal(spec.source, 'AI 申请理由：批量重命名附件');
    assert.equal(spec.remember, 'none', '一次性确认，不提供「总是允许」');
    assert.equal(buildActionApprovalSpec('enable_work_tools', {}).target, '本会话（仅本会话生效，随时可收回）');
    assert.equal(buildActionApprovalSpec('enable_work_tools', {}).source, 'AI 主动申请（未说明理由）');
});

test('browser_evaluate：脚本全文与指纹原样透传，target 只给摘要', () => {
    const code = 'document.body.innerText.length';
    const spec: any = buildActionApprovalSpec('browser_evaluate', {
        scriptLength: code.length,
        scriptHash: 'bs-1a2b3c4d',
        scriptText: code,
    });
    assert.equal(spec.title, 'AI 请求在页面执行脚本');
    assert.equal(spec.target, '共 ' + code.length + ' 字符，全文见下方「脚本」栏');
    assert.equal(spec.scriptText, code, '全文必须原样透传（不受 target 截断影响）');
    assert.equal(spec.scriptHash, 'bs-1a2b3c4d');
    assert.equal(spec.remember, 'session-fingerprint');
    assert.equal(spec.rememberLabel, '本会话允许相同脚本');
    assert.equal(spec.warnings.length, 2);
});

test('browser_act：站点与摘要进 target，记住键是 origin', () => {
    const spec: any = buildActionApprovalSpec('browser_act', {
        origin: 'https://oa.example.com',
        toolName: 'browser_type',
        summary: '输入 8 个字符到 #pwd',
    });
    assert.equal(spec.risk, 'medium');
    assert.equal(spec.target, 'https://oa.example.com · browser_type · 输入 8 个字符到 #pwd');
    assert.equal(spec.remember, 'session-origin');
    assert.equal(spec.rememberLabel, '本会话允许操作该站点');
    assert.equal(spec.rememberPayload, 'https://oa.example.com');
    const unknown = buildActionApprovalSpec('browser_act', {origin: '', toolName: 'browser_click', summary: ''});
    assert.equal(unknown.target, '(未知站点) · browser_click');
    assert.equal(unknown.rememberPayload, undefined, '站点解析不出时不给记住键（每次必问）');
});

// —— P4 第 5 步：子代理 preset 写入授权 ——

test('agent-preset-grant：范围与来源进卡，三条警告', () => {
    const spec: any = buildActionApprovalSpec('agent-preset-grant', {
        presetName: '代码助手', owner: '@demo/plugin', rootsText: 'src、docs', presetId: 'plugin:code',
    });
    assert.deepEqual(spec, {
        action: 'agent-preset-grant',
        risk: 'high',
        source: '主代理派单点名 preset：plugin:code',
        title: 'AI 请求授予子代理 preset 写入能力',
        target: 'preset「代码助手」（插件 @demo/plugin）',
        newValue: '工作区写入：src、docs',
        warnings: [
            '该 preset 的子代理可以直接修改授权范围内的文件（不再逐次审批）',
            '可写范围由插件声明：src、docs',
            '拒绝后本次子代理按只读运行；确认按 插件 + preset + 工作区 记住一次，preset 声明改动后需重新确认',
        ],
        remember: 'none',
    });
    assert.ok(buildActionApprovalSpec('agent-preset-grant', {
        presetName: 'p', owner: 'o', rootsText: '整个工作区', presetId: 'x',
    }).warnings[1].includes('整个工作区'));
});
