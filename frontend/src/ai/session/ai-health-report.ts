// ai-health-report.js：`get_health` 的文本装配（deps 注入，无 DOM）。
//
// 目的：把「环境现在什么状态」一次性讲清楚，替代模型逐个试（MCP 连没连、密钥有没有、
// 桌面控制开没开、压缩是不是卡着）——这些信息原本只能靠用户回答。
//
// 三条纪律：
//   ① 只读：不初始化任何东西（不 refresh MCP、不触发生效、不写盘），拿到的快照就是现状；
//   ② 不泄密：密钥只说「已配置 / 缺失」，不出现任何前缀或长度；
//   ③ 缺失即说缺失：某项拿不到就写「不可用」，不猜、不编默认值。

function textOf(value: unknown) {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

async function safe<T>(call: (() => T | Promise<T>) | undefined, fallback: T): Promise<T> {
    if (typeof call !== 'function') return fallback;
    try {
        const value = await call();
        return value == null ? fallback : value;
    } catch (e) {
        return fallback;
    }
}

// 健康报告只读快照：所有回调都可能缺失/抛错（safe 兜底），按实际消费面声明。
type HealthSession = unknown;
type HealthConfig = {
    profiles?: unknown[];
    defaultScope?: string;
    autoClassifier?: boolean;
    mcpServers?: Record<string, unknown>;
};
type HealthProfile = {name?: string; apiKey?: string};
type HealthMcpState = {enabled?: boolean; servers?: Array<{toolCount?: number}>};
type HealthRuntime = {busy?: boolean; queued?: number; compacting?: boolean; approvals?: number};
type HealthSnapshot = {error?: string};
type AIHealthReportDeps = {
    getConfig?: () => Promise<HealthConfig> | HealthConfig;
    getVersion?: () => Promise<string> | string;
    sessionRoot: (session: HealthSession) => Promise<string> | string;
    profileOf: (session: HealthSession) => Promise<HealthProfile | null> | HealthProfile | null;
    currentScopeOf: (session: HealthSession) => Promise<string> | string;
    panelOpen: () => Promise<boolean> | boolean;
    appControlOn: () => Promise<boolean> | boolean;
    getMcpState: () => Promise<HealthMcpState | null> | HealthMcpState | null;
    getPluginLoadErrors: () => Promise<unknown[]> | unknown[];
    desktopState: (session: HealthSession) => Promise<Record<string, boolean>> | Record<string, boolean>;
    sessionState: (session: HealthSession) => Promise<HealthRuntime | null> | HealthRuntime | null;
    getUsageSnapshot: (range: string) => Promise<HealthSnapshot | null> | HealthSnapshot | null;
};

export function createAIHealthReport(deps: AIHealthReportDeps) {
    async function healthText(session: HealthSession) {
        const config = (await safe(deps.getConfig, {})) || {};
        const version = textOf(await safe(deps.getVersion, ''));
        const root = textOf(await safe(() => deps.sessionRoot(session), ''));
        const profiles = Array.isArray(config.profiles) ? config.profiles : [];
        const profile = (await safe(() => deps.profileOf(session), null)) || null;
        const hasKey = !!(profile && textOf(profile.apiKey));
        const scope = textOf(await safe(() => deps.currentScopeOf(session), '') || '');
        const lines = [];

        // ① 运行环境
        lines.push('运行环境：CaDt-DataLens ' + (version ? 'v' + version.replace(/^v/, '') : '(版本不可用)')
            + ' · 工作区 ' + (root || '未绑定（AI 不能读写文件）')
            + ' · 面板 ' + (await safe(() => deps.panelOpen(), false) ? '已打开' : '未打开'));

        // ② AI 配置
        const configBits = [profiles.length + ' 个模型配置'];
        if (profile) configBits.push('当前 ' + (textOf(profile.name) || '(未命名)') + ' · 密钥' + (hasKey ? '已配置' : '缺失'));
        else configBits.push('当前会话没有可用配置');
        configBits.push('新会话默认档 ' + (textOf(config.defaultScope) || 'edit'));
        configBits.push('云分类器 ' + (config.autoClassifier === true ? '开' : '关'));
        lines.push('AI 配置：' + configBits.join(' · '));

        // ③ 工具面
        const toolBits = ['app_control ' + (await safe(() => deps.appControlOn(), false) ? '开' : '关')];
        const mcp = (await safe(() => deps.getMcpState(), null)) || null;
        if (mcp && Array.isArray(mcp.servers)) {
            const tools = mcp.servers.reduce((sum: any, server: any) => sum + (Number(server && server.toolCount) || 0), 0);
            toolBits.push('MCP ' + (mcp.enabled === false ? '总闸关闭' : mcp.servers.length + ' 个 server / ' + tools + ' 个工具'));
        } else {
            toolBits.push('MCP 状态不可用');
        }
        const loadErrors = (await safe(() => deps.getPluginLoadErrors(), [])) || [];
        toolBits.push('插件加载错误 ' + (Array.isArray(loadErrors) ? loadErrors.length : 0));
        const desktop = (await safe(() => deps.desktopState(session), null)) || {};
        toolBits.push('桌面控制 ' + (!desktop.installed ? '未安装'
            : !desktop.enabled ? '已安装未启用'
                : desktop.active ? '控制中' : '已启用（未进入控制模式）'));
        lines.push('工具面：' + toolBits.join(' · '));

        // ④ 当前会话
        const runtime = (await safe(() => deps.sessionState(session), null)) || {};
        lines.push('当前会话：' + (runtime.busy ? '生成中' : '空闲')
            + ' · 排队 ' + (Number(runtime.queued) || 0) + ' 条'
            + ' · 压缩 ' + (runtime.compacting ? '进行中' : '无')
            + ' · 待批准 ' + (Number(runtime.approvals) || 0)
            + (scope ? ' · 权限档 ' + scope : ''));

        // ⑤ 存储 / 统计
        const snapshot = await safe(() => deps.getUsageSnapshot('7d'), null);
        lines.push('统计库：' + (!snapshot ? '绑定不可用'
            : snapshot.error ? '读取失败（' + textOf(snapshot.error) + '）' : '可用'));

        // ⑥ 只给「会真正挡住工作」的提示，最多两条
        const hints = [];
        if (profile && !hasKey) hints.push('当前模型配置没有密钥：发请求会直接失败，先去设置 → AI 配置里补上。');
        if (mcp && mcp.enabled !== false && Array.isArray(mcp.servers) && mcp.servers.length === 0 && (config.mcpServers && Object.keys(config.mcpServers).length)) {
            hints.push('配置了 MCP server 但快照里 0 个：可能还在启动或启动失败，去设置 → MCP 看状态灯。');
        }
        if (Array.isArray(loadErrors) && loadErrors.length) hints.push('有插件加载失败：设置 → 插件里能看到失败原因。');
        if (!root) hints.push('本会话未绑定工作区：文件类工具不可用，先打开文件夹。');
        if (hints.length) lines.push('提示：' + hints.slice(0, 2).join(' '));

        lines.push('口径：本机只读诊断（不初始化、不 refresh、不写盘）；不含任何密钥内容与会话正文。');
        return lines.join('\n');
    }

    return {healthText};
}
