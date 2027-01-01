// ai-action-specs.js：动作审批规格注册表（title / risk / warnings / 记住策略的单一真源）。
//
// 目的：同一个「动作审批卡」的文案与风险等级此前散在 12 个构造点（main.js / db / panel / 子代理 /
// 生命周期钩子），改一处文案要翻 5 个文件。注册表把**静态部分**集中，动态部分由调用方传 vars。
//
// 三条硬约束（docs/unfinished-plans/permission-policy-table.md §10.2）：
//   ① 未登记 fail-closed：buildActionApprovalSpec 对未登记的 action 直接抛错，不用默认 medium 蒙过去；
//   ② 风险只能按数据上调，登记值是下限——调用方要更高风险时在这里取高者（后续批次启用）；
//   ③ 敏感字段白名单：需要绕过 target 截断的字段（如脚本全文）必须显式登记在 passThrough。
//
// 本批（§10.3 第 1 步）只迁入已集中的 3 个生命周期钩子动作，其余按迁移顺序跟进。

const RISK_IDS = ['low', 'medium', 'high'];
const WARNINGS_MAX = 6;

// 规格字段可以是静态值或 (vars) => 值；vars 是调用方传入的动态上下文。
type SpecValue = string | ((vars: Record<string, unknown>) => unknown) | unknown;
type ActionSpec = {
    action?: SpecValue;
    risk?: SpecValue;
    source?: SpecValue;
    title?: SpecValue;
    target?: SpecValue;
    oldValue?: SpecValue;
    newValue?: SpecValue;
    locate?: SpecValue;
    warnings?: SpecValue;
    rememberLabel?: SpecValue;
    rememberPayload?: SpecValue;
    remember?: string;
    passThrough?: string[];
};

function resolveValue(value: SpecValue | undefined, vars: Record<string, unknown>): unknown {
    return typeof value === 'function' ? value(vars) : value;
}

// 规格项：action / risk / title / warnings 必填；target / oldValue / newValue / source 可选。
// 允许函数形态：风险与文案都可以跟随 vars（如「官方来源 = medium，未知来源 = high」）。
export const ACTION_APPROVAL_SPECS = {
    add_lifecycle_hook: {
        action: 'add_lifecycle_hook',
        risk: 'high',
        source: '设置 → 生命周期',
        title: (v: any) => '新增生命周期钩子（' + v.name + '）',
        target: (v: any) => v.command,
        oldValue: () => '（无）',
        newValue: (v: any) => v.newSummary,
        warnings: (v: any) => [
            '批准后该命令将在「' + v.when + '」（' + v.name + '）时自动执行，无需再次审批',
            '命令以本机权限运行，请确认内容与来源可信',
        ],
        remember: 'none',
        passThrough: [],
    },
    update_lifecycle_hook: {
        action: 'update_lifecycle_hook',
        risk: 'high',
        source: '设置 → 生命周期',
        title: (v: any) => '修改生命周期钩子（' + v.name + '）',
        target: (v: any) => v.command,
        oldValue: (v: any) => v.oldSummary,
        newValue: (v: any) => v.newSummary,
        warnings: (v: any) => [
            '批准后该命令将在「' + v.when + '」（' + v.name + '）时自动执行，无需再次审批',
            '命令以本机权限运行，请确认内容与来源可信',
        ],
        remember: 'none',
        passThrough: [],
    },
    remove_lifecycle_hook: {
        action: 'remove_lifecycle_hook',
        risk: 'high',
        source: '设置 → 生命周期',
        title: (v: any) => '删除生命周期钩子（' + v.name + '）',
        target: (v: any) => v.command,
        oldValue: (v: any) => v.newSummary,
        newValue: () => '（删除）',
        warnings: (v: any) => ['删除后该命令不再随「' + v.when + '」事件自动执行'],
        remember: 'none',
        passThrough: [],
    },

    // —— 主进程 app_control 高危动作（P4 第 2 步迁移；文案与迁移前逐字一致）——
    adopt_browser_tab: {
        action: 'adopt_browser_tab',
        risk: 'high',
        title: () => 'AI 请求接管你的浏览器标签页',
        target: (v: any) => v.url || v.name || v.id,
        newValue: () => '本会话的 browser_* 工具将直接操作这张标签页及其登录态',
        warnings: () => [
            'AI 将直接读取并操作这张标签的当前页面，包括你已登录的账号内容（邮箱 / 后台 / 网银等）',
            'AI 的点击与脚本会在你的登录态下执行，可能改变页面数据；请确认页面内容允许 AI 查看和操作',
            '接管后 AI 不能关闭这张标签，需要你手动关闭；file:// 页面不再重复走工作区外读取审批',
        ],
        // 理由由 AI 自己写：没写就明确告诉用户「未说明理由」，不要伪装成用户授权
        source: (v: any) => (v.reason ? 'AI 申请理由：' + v.reason : 'AI 主动申请（未说明理由）'),
        remember: 'none',
        passThrough: [],
    },
    set_setting: {
        action: 'set_setting',
        // 设置树每行自带 risk / riskReason（settings-tree.js 是单一真源）：这里**原样跟随**，
        // 不设下限——加下限会让「低风险行」突然多一张卡，属行为变更，需单独拍板。
        risk: (v: any) => v.risk,
        source: (v: any) => '设置 → ' + v.paneLabel,
        title: (v: any) => '修改设置：' + v.title,
        target: (v: any) => v.path,
        oldValue: (v: any) => v.oldValue,
        newValue: (v: any) => v.newValue,
        warnings: (v: any) => [v.riskReason].filter(Boolean),
        locate: (v: any) => v.locate,
        remember: 'none',
        passThrough: [],
    },
    cognition_toggle: {
        action: 'cognition_toggle',
        risk: 'medium',
        source: () => 'app_control · cognition_toggle',
        title: (v: any) => (v.enabled ? '启用' : '关闭') + ' AI 认知索引',
        target: () => '设置 → AI → 上下文与记忆 / 认知索引（ai-opt-cognition）',
        oldValue: (v: any) => v.oldValue,
        newValue: (v: any) => v.newValue,
        warnings: (v: any) => (v.enabled
            ? ['启用后 AI 会话每会话注入一份路径地图（≤1–2K token，只注一次），并在改动代码后被期待维护 .cadt/cognition/ 认知卷；可选启用功能，工作区本地纯文本，可随时关闭或删除']
            : ['关闭后 AI 不再注入认知索引、不再维护认知卷；已写的 .cadt/cognition/ 保留在工作区（可在 设置 → 存储与清理 清除）']),
        locate: () => ({pane: 'ai', row: 'ai-opt-cognition'}),
        remember: 'none',
        passThrough: [],
    },
    install_plugin: {
        action: 'install_plugin',
        // 官方来源 medium / 未知来源 high：风险随来源数据变化，不是常量
        risk: (v: any) => (v.official ? 'medium' : 'high'),
        source: (v: any) => v.url,
        title: (v: any) => '安装插件：' + v.label,
        target: (v: any) => (v.marketName ? v.marketName + ' · ' : '') + v.url,
        oldValue: () => '未安装',
        newValue: (v: any) => (v.marketName ? v.marketName + (v.version ? ' v' + v.version : '') : '来自仓库地址'),
        warnings: (v: any) => [
            '插件代码以与应用相同的权限运行，可读写本机文件、执行命令',
            v.official
                ? '来源：官方插件市场（cadt-datalens-plugins）'
                : '未知来源：不是官方插件市场（cadt-datalens-plugins），请只在你信任时继续',
        ],
        remember: 'none',
        passThrough: [],
    },
    uninstall_plugin: {
        action: 'uninstall_plugin',
        risk: 'high',
        source: () => '已安装插件（本地）',
        title: (v: any) => '卸载插件：' + (v.name || v.id),
        target: (v: any) => (v.name || v.id) + '（' + v.id + '）',
        oldValue: (v: any) => '已安装' + (v.version ? ' v' + v.version : ''),
        newValue: () => '已卸载（永久删除）',
        warnings: () => [
            '插件代码会被永久删除，不进回收站',
            '依赖该插件扩展的格式 / 命令 / 主题会立即失效',
        ],
        remember: 'none',
        passThrough: [],
    },

    // —— 数据库连接（P4 第 3 步；db/db-app-actions.js）——
    db_save_connection: {
        action: 'db_save_connection',
        risk: 'medium',
        title: (v: any) => (v.hasId ? '更新' : '新建') + '数据库连接：' + v.name,
        target: (v: any) => v.host + ':' + v.port + (v.database ? '/' + v.database : ''),
        oldValue: (v: any) => (v.hasId ? '已有连接（更新配置）' : '未配置'),
        // 密码**不进 spec**：approval 会随 toolMessage 落进会话 JSONL，只写「谁 @ 哪台机器」
        newValue: (v: any) => v.user + '@' + v.host + ':' + v.port
            + (v.allowEdit ? ' · 允许编辑' : ' · 只读')
            + (v.addToWorkspace ? ' · 加入当前工作区' : ''),
        warnings: () => [
            '密码将经 DPAPI 加密存储在本机，不会回传到对话',
            '连接仅用于本应用的数据库浏览面板',
        ],
        remember: 'none',
        passThrough: [],
    },
    db_delete_connection: {
        action: 'db_delete_connection',
        risk: 'high',
        title: (v: any) => '删除数据库连接：' + (v.name || v.id),
        target: (v: any) => (v.host ? v.host + ':' + v.port + (v.database ? '/' + v.database : '') : v.id),
        oldValue: () => '已配置',
        newValue: () => '删除（配置 + 加密凭据 + 工作区引用）',
        warnings: () => ['保存的密码（加密凭据）一并删除，不可恢复；不影响数据库本身'],
        remember: 'none',
        passThrough: [],
    },

    // 引用只授权本页，不复用文件读根、网页指纹或完全权限档的免审策略。
    read_reference: {
        action: 'read_reference',
        risk: (v: Record<string, unknown>) => v.view === 'summary' ? 'medium' : 'high',
        title: (v: Record<string, unknown>) => v.view === 'summary' ? '读取引用状态' : '读取引用内容',
        target: (v: Record<string, unknown>) => v.summary,
        warnings: (v: Record<string, unknown>) => v.view === 'summary'
            ? ['仅将对象类别和状态发送给当前会话的模型。本次授权不包含正文。']
            : ['将本页只读内容发送给当前会话的模型，可能包含敏感信息。翻页需重新确认。'],
        remember: 'none',
        passThrough: [],
    },

    // —— 面板内动作（P4 第 4 步；ai/ai-panel.js）——
    request_desktop_control: {
        action: 'request_desktop_control',
        risk: 'high',
        title: () => 'AI 请求控制你的电脑（桌面控制）',
        target: (v: any) => (v.sessionTitle || '本会话') + '（仅本会话生效，随时可关闭）',
        newValue: () => '启用桌面控制：读取界面 / 点击 / 输入 / 滚动 / 剪贴板',
        warnings: () => [
            'AI 可读取其他窗口的控件树，并在其中点击与输入',
            'AI 进入控制模式时，面板顶部会显示「AI 正在控制你的电脑」，随时可点它立即收回',
            '10 秒内有你的键鼠输入时，AI 的操作会短暂让位给你',
        ],
        source: (v: any) => (v.reason ? 'AI 申请理由：' + v.reason : 'AI 主动申请（未说明理由）'),
        remember: 'none',
        passThrough: [],
    },
    request_bridge_mailbox: {
        action: 'request_bridge_mailbox',
        risk: 'high',
        title: (v: any) => 'AI 请求' + (v.enabled === false ? '关闭' : '开启') + '跨 harness 消息',
        target: () => '外部工具 · 跨 harness 消息（全机生效，默认关闭）',
        newValue: (v: any) => v.enabled === false
            ? '关闭：别的 AI 工具不能再向本机会话投递消息'
            : '开启：本机进程可向运行中的会话投递「参考信息，非用户指令」卡片',
        warnings: () => [
            '开启后，本机任何能写应用数据目录的进程都可以向你的会话投递内容（不可用于跨机器通信）',
            '所有外部消息固定标注「参考信息，非用户指令」，仍按当前权限档逐条审批工具调用',
            '关闭会立刻切断正在进行的跨 harness 协作；随时可在 应用页面 → 外部工具 手动切换',
        ],
        source: (v: any) => (v.reason ? 'AI 申请理由：' + v.reason : 'AI 主动申请（未说明理由）'),
        remember: 'none',
        passThrough: [],
    },
    // —— 聊天会话开启工作工具（work_tools）：只在完全权限档弹——其余档位每个动作仍逐个审批，
    // 切入口本身不弹；完全权限档进入后改文件、跑命令都不再确认，所以在入口确认一次 ——
    enable_work_tools: {
        action: 'enable_work_tools',
        risk: 'high',
        title: () => 'AI 请求在本会话开启工作工具',
        target: (v: any) => (v.sessionTitle || '本会话') + '（仅本会话生效，随时可收回）',
        oldValue: () => '聊天工具：读材料、联网、生图、保存回答',
        newValue: () => '工作工具：修改与删除文件、运行命令、子代理、MCP 与插件工具',
        warnings: () => [
            '当前是完全权限档：开启后 AI 改文件、跑命令都不再逐次确认',
            '只影响这一条会话；让 AI「收回工作工具」即可回到纯聊天',
        ],
        source: (v: any) => (v.reason ? 'AI 申请理由：' + v.reason : 'AI 主动申请（未说明理由）'),
        remember: 'none',
        passThrough: [],
    },
    browser_background_access: {
        action: 'browser_background_access',
        risk: 'high',
        title: () => 'AI 请求在本会话后台浏览器中执行全部操作',
        target: (v: any) => (v.sessionTitle || '本会话') + '的浏览器标签页' + (v.target ? ' · ' + v.target : ''),
        newValue: () => '导航 / 点击 / 输入 / 按键 / 选择 / 视口调整 / 页面脚本 / 截图全部直接执行',
        warnings: () => [
            '只对 AI 自己创建的标签页生效；你手动打开或交给 AI 接管的标签页仍逐次询问',
            '标签页使用本会话的独立浏览器数据目录，可能含你登录过的站点',
            '操作可能在你未观看时发生（后台标签页保持离屏渲染）',
            '授权包含页面脚本（browser_evaluate）：脚本可读取页面数据并操作 DOM',
            '项目域名规则仍然生效：命中 Web(deny) 的地址照样会被拒绝',
        ],
        source: () => '勾选后本会话不再重复询问；可在 AI 面板「终端」胶囊或设置里撤销',
        remember: 'session',
        rememberLabel: '本会话允许后台浏览器全部操作（含页面脚本）',
        passThrough: [],
    },
    browser_evaluate: {
        action: 'browser_evaluate',
        risk: 'high',
        // 脚本全文走 scriptText（不经 target 的截断）：展示的必须与执行的是同一段
        title: () => 'AI 请求在页面执行脚本',
        target: (v: any) => '共 ' + v.scriptLength + ' 字符，全文见下方「脚本」栏',
        warnings: () => [
            '将在本会话的浏览器标签页里执行这段 JavaScript，脚本可读取页面数据并操作 DOM',
            '脚本内容来自 AI，可能不可信：请逐字核对，确认没有敏感数据外发或破坏性操作后再批准',
        ],
        source: () => '本会话允许相同脚本后，相同脚本不再重复询问',
        remember: 'session-fingerprint',
        rememberLabel: '本会话允许相同脚本',
        passThrough: ['scriptHash', 'scriptText'],
    },
    browser_act: {
        action: 'browser_act',
        risk: 'medium',
        title: () => 'AI 请求操作你的浏览器页面',
        target: (v: any) => (v.origin || '(未知站点)') + ' · ' + v.toolName + (v.summary ? ' · ' + v.summary : ''),
        newValue: () => '在页面里执行交互（点击 / 输入 / 按键 / 选择 / 视口调整）',
        warnings: () => [
            '页面可能是你的登录态：操作会以你的身份提交表单、改变账号数据',
            '部分站点点击会产生扣费或不可撤销的提交，请确认目标元素正确',
            'AI 输入的内容不显示在这里（只给字数）；敏感字段请让它先说明再执行',
        ],
        source: () => '勾选「本会话允许操作该站点」后，同一站点在本会话不再询问',
        remember: 'session-origin',
        rememberLabel: '本会话允许操作该站点',
        rememberPayload: (v: any) => v.origin,
        passThrough: [],
    },

    // —— 子代理预设授权（P4 第 5 步；ai/agent/ai-subagents.js）——
    'agent-preset-grant': {
        action: 'agent-preset-grant',
        risk: 'high',
        title: () => 'AI 请求授予子代理 preset 写入能力',
        target: (v: any) => v.once ? '内置角色「' + v.presetName + '」' : 'preset「' + v.presetName + '」（插件 ' + v.owner + '）',
        newValue: (v: any) => '工作区写入：' + v.rootsText,
        warnings: (v: any) => v.once ? [
            '仅授权本次子代理及其续跑，范围内文件修改不再逐次审批。拒绝后仅作只读调查。',
            v.presetId === 'host.editor' ? '禁止执行命令' : '允许在工作区沙箱内执行命令',
        ] : [
            '该 preset 的子代理可以直接修改授权范围内的文件（不再逐次审批）',
            '可写范围由插件声明：' + v.rootsText,
            '拒绝后本次子代理按只读运行；确认按 插件 + preset + 工作区 记住一次，preset 声明改动后需重新确认',
        ],
        source: (v: any) => '主代理派单点名 preset：' + v.presetId,
        remember: 'none',
        passThrough: [],
    },

    // —— 会话压缩（A 批 P1；ai/session/ai-session-insight.js 登记、轮末执行）——
    compact_session: {
        action: 'compact_session',
        risk: 'medium',
        title: () => 'AI 请求压缩本会话上下文',
        target: (v: any) => '本会话' + (v.instruction ? ' · 焦点：' + v.instruction : ''),
        newValue: () => '归档较早消息并生成摘要，保留最近若干条',
        warnings: () => [
            '压缩会把较早的消息归档（可在「已归档」里翻回），并生成一份摘要顶替它们',
            '生成摘要要调用一次模型，消耗 token、通常十几秒',
            '批准后在本轮结束时执行，不会打断当前生成；结果下一轮才生效',
        ],
        source: (v: any) => (v.reason ? 'AI 申请理由：' + v.reason : 'AI 主动申请（未说明理由）'),
        remember: 'session',
        rememberLabel: '本会话总是允许 AI 压缩',
        passThrough: [],
    },
};

export function isRegisteredActionSpec(name: any) {
    return Object.prototype.hasOwnProperty.call(ACTION_APPROVAL_SPECS, String(name == null ? '' : name));
}

// 生成可直接交给 requestActionApproval 的规格；未登记即抛错（fail-closed）。
export function buildActionApprovalSpec(name: unknown, vars: Record<string, unknown> | null | undefined) {
    const key = String(name == null ? '' : name);
    if (!isRegisteredActionSpec(key)) {
        throw new Error('未登记的动作审批：' + key + '（新增高危动作必须在 ai-action-specs.js 的 ACTION_APPROVAL_SPECS 里登记）');
    }
    const spec: ActionSpec = (ACTION_APPROVAL_SPECS as Record<string, ActionSpec>)[key];
    const v = vars && typeof vars === 'object' ? vars : {};
    const risk = resolveValue(spec.risk, v);
    if (!RISK_IDS.includes(risk as string)) {
        throw new Error('动作审批风险等级非法：' + key + ' → ' + risk + '（只能是 low / medium / high）');
    }
    const out: Record<string, unknown> = {action: resolveValue(spec.action, v) || key, risk};
    if (spec.source) out.source = String(resolveValue(spec.source, v) || '');
    const resolvedTitle = resolveValue(spec.title, v);
    const title = String(resolvedTitle == null ? '' : resolvedTitle).trim();
    if (!title) throw new Error('动作审批缺少 title：' + key);
    out.title = title;
    for (const field of ['target', 'oldValue', 'newValue'] as const) {
        if (!spec[field]) continue;
        const value = resolveValue(spec[field], v);
        out[field] = value == null ? '' : String(value);
    }
    // locate 是「设置 → 某页某行」的定位（审批卡上给一个跳转入口），对象形态、可选
    if (spec.locate) {
        const locate = resolveValue(spec.locate, v) as {pane?: unknown; row?: unknown} | null | undefined;
        if (locate && locate.pane) out.locate = {pane: String(locate.pane), row: String(locate.row == null ? '' : locate.row)};
    }
    // 键顺序保持与迁移前一致（action → risk → source → title → target → oldValue → newValue
    // → warnings → remember）：方便用 JSON 字符串做「逐字一致」快照，也便于人眼 diff。
    out.warnings = ((resolveValue(spec.warnings, v) as unknown[] | undefined) || [])
        .map((item) => String(item == null ? '' : item).trim())
        .filter(Boolean)
        .slice(0, WARNINGS_MAX);
    if (spec.rememberLabel) {
        const label = resolveValue(spec.rememberLabel, v);
        if (label) out.rememberLabel = String(label);
    }
    if (spec.rememberPayload) {
        const payload = resolveValue(spec.rememberPayload, v);
        if (payload != null && payload !== '') out.rememberPayload = String(payload);
    }
    // passThrough：需要原样带给审批卡的字段（如 browser_evaluate 的脚本全文与指纹），
    // 不经 target 的 2000 字截断——展示的必须与执行的是同一段。
    for (const key of spec.passThrough || []) {
        if (v[key] !== undefined) out[key] = v[key];
    }
    out.remember = spec.remember || 'none';
    return out;
}
