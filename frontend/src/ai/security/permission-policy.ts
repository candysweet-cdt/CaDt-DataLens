// permission-policy.js：权限档位的能力表（单一真源）。
//
// 只回答一个问题：**某个「能力」在某个权限档下是 allow / ask / deny**。
// 它不判断「这条命令危不危险」「这个路径在不在工作区外」「插件是不是官方来源」——
// 那些是谓词（ai-command-rules / ai-read-roots / ai-app-approval），谓词先跑，再查这张表。
//
// 消费方（docs/unfinished-plans/permission-policy-table.md §2）：
//   ① 执行侧 deny-only 兜底（executeToolInner 入口）——只拦 deny，allow/ask 一律不干预；
//   ② 工具表下发末端过滤（toolsForScope）——表 deny 的能力，对应工具不得出现在该档；
//   ③ 一致性测试——断言「表 deny ⇒ decidePermission 结果不为 allow」。
//
// 三条硬约束：
//   · 表**只表达档位语义**，不复制 decidePermission 的 ask 细则（避免两处一起漂）；
//   · 未知工具（MCP / 插件 / 未来新增）返回 null，**不拦**——不能让未登记的东西被误杀；
//   · 新增能力/工具必须登记，否则 test/ai/security/permission-policy.test.ts 会红。

export const AI_SCOPE_KEYS = ['read', 'edit', 'auto', 'full'];

// 决策格：capability × 四档。取值只有 allow / ask / deny。
// 例外（auto 下官方插件直通、危险命令单次有效、页面脚本指纹放行）由谓词决定，不进表。
export const SCOPE_POLICY = {
    fs_read:          {read: 'allow', edit: 'allow', auto: 'allow', full: 'allow'},
    // 应用对象只读，但引用不是读取许可；摘要与正文都须本人逐次确认，full 也不豁免。
    reference_read:   {read: 'ask',   edit: 'ask',   auto: 'ask',   full: 'ask'},
    fs_read_outside:  {read: 'ask',   edit: 'ask',   auto: 'allow', full: 'allow'},
    fs_write:         {read: 'deny',  edit: 'ask',   auto: 'allow', full: 'allow'},
    fs_write_outside: {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    fs_delete:        {read: 'deny',  edit: 'ask',   auto: 'allow', full: 'allow'},
    shell_run:        {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    shell_dangerous:  {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    web_read:         {read: 'allow', edit: 'allow', auto: 'allow', full: 'allow'},
    web_act:          {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    web_script:       {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    plugin_install:   {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    plugin_uninstall: {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    app_autostart:    {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
    mcp_tool:         {read: 'deny',  edit: 'ask',   auto: 'allow', full: 'allow'},
    session_compact:  {read: 'deny',  edit: 'ask',   auto: 'ask',   full: 'allow'},
};

// 工具目录的 group → 默认能力（AI_TOOL_GROUPS 的 15 组里只有前五组有档位语义）。
// null = 该组不参与档位策略（外部服务的可用性由服务配置决定，不由档位决定）。
export const GROUP_CAPABILITY = {
    read: 'fs_read',
    write: 'fs_write',
    shell: 'shell_run',
    web: 'web_read',
    browser: 'web_read',
    gen: null,
    media: null,
    app: null,
    memory: null,
    env: null,
    task: null,
    desktop: null,
    session: null,
    cognition: null,
};

// 与 group 默认不一致的工具：删除落在 write 组、浏览器交互三档分裂。
// 注意 install_plugin / uninstall_plugin 是 app_control 的**动作**、不在工具目录里，
// 它们的档位语义由 pluginInstallRoute / pluginUninstallRoute 承担，表只做对账视图。
// app_autostart 同理：它是 set_setting_row 的开机自启行（opt-auto-start），由 autoStartRoute 承担。
export const TOOL_CAPABILITY_OVERRIDES = {
    read_reference: 'reference_read',
    delete_path: 'fs_delete',

    browser_navigate: 'web_read',
    browser_back: 'web_read',
    browser_forward: 'web_read',
    browser_reload: 'web_read',
    browser_snapshot: 'web_read',
    browser_screenshot: 'web_read',
    browser_wait: 'web_read',
    browser_scroll: 'web_read',
    browser_close: 'web_read',
    // 后台隐藏式只读浏览器：只读、无页面副作用，与 web_fetch 同档（显式登记，不依赖分组回退）
    hidden_browser_read: 'web_read',
    browser_batch: 'web_act',
    browser_click: 'web_act',
    browser_type: 'web_act',
    browser_press_key: 'web_act',
    browser_select: 'web_act',
    browser_hover: 'web_act',
    browser_resize: 'web_act',
    browser_evaluate: 'web_script',
};

// 工具名 + 目录 group → 能力；未知（MCP / plugin__ / 未登记）返回 null，调用方据此跳过。
export function capabilityOfTool(toolName: any, group: any) {
    const name = String(toolName == null ? '' : toolName);
    if (!name || name.startsWith('mcp__') || name.startsWith('plugin__')) return null;
    if (Object.prototype.hasOwnProperty.call(TOOL_CAPABILITY_OVERRIDES, name)) {
        return (TOOL_CAPABILITY_OVERRIDES as Record<string, string>)[name];
    }
    const key = String(group == null ? '' : group);
    if (!Object.prototype.hasOwnProperty.call(GROUP_CAPABILITY, key)) return null;
    return (GROUP_CAPABILITY as Record<string, string | null>)[key];
}

// capability × scope → 'allow' | 'ask' | 'deny' | null（未知输入返回 null，不猜）
export function resolveScopePolicy(capability: any, scope: any) {
    const row = (SCOPE_POLICY as Record<string, Record<string, string>>)[String(capability == null ? '' : capability)];
    if (!row) return null;
    const key = String(scope == null ? '' : scope);
    return AI_SCOPE_KEYS.includes(key) ? row[key] : null;
}

// 只读档的拒绝文案（只覆盖 deny 的原因；非 read 档的 deny 也走这里，但当前表只有 read 会 deny）
const CAPABILITY_LABEL = {
    fs_write: '修改工作区文件',
    fs_write_outside: '写工作区外的文件',
    fs_delete: '删除文件',
    shell_run: '执行终端命令',
    shell_dangerous: '执行高危命令',
    web_act: '操作浏览器页面（点击 / 输入）',
    web_script: '在页面里执行脚本',
    plugin_install: '安装插件',
    plugin_uninstall: '卸载插件',
    app_autostart: '修改开机自启',
    mcp_tool: '调用第三方 MCP 工具',
    session_compact: '压缩本会话上下文',
};

// 命中 deny 时返回给模型的拒绝文本；未命中返回 ''（调用方据空串放行）。
export function policyDenyText(toolName: any, capability: any, scope: any) {
    if (resolveScopePolicy(capability, scope) !== 'deny') return '';
    const label = (CAPABILITY_LABEL as Record<string, string>)[String(capability)] || '该操作';
    const name = String(toolName == null ? '' : toolName);
    return '权限档 ' + String(scope) + ' 不允许' + label + '（' + name + '）。'
        + '只读档的契约是「只查看、不修改」：要执行请先把本会话切到每次询问或更高档。';
}
