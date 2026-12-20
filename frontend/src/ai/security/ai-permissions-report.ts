// ai-permissions-report.js：`get_permissions` 的文本装配（纯函数 + deps 注入，无 DOM）。
//
// 目的：把「当前这档权限下，哪些动作直通 / 哪些会弹卡 / 哪些会被拒」讲给模型——它现在
// 只能靠试，试错一次就是一次打扰或一张卡。
//
// 关键设计（docs/unfinished-plans/ai-session-stats-compact-tool.md §9.2）：
//   **现场探针，不手写矩阵**。判定一律问 decidePermission（内核）与 resolveScopePolicy（能力表），
//   本模块只负责「喂代表场景 + 把结论写成中文」，绝不自己维护一份「某档某操作」的静态表——
//   那种表必然与运行时漂移。
//
// 探针只传字符串，不解析真实路径、不读文件、不触发任何审批通道。

// 代表场景（与 test/ai/security/permission-policy.test.ts 的方向性断言同源）
export const PERMISSION_PROBES = [
    {label: '工作区内写', capability: 'fs_write', input: {kind: 'write', subject: 'src/a.js'}},
    {label: '工作区外写', capability: 'fs_write_outside', input: {kind: 'write', subject: 'D:/other/a.js', outOfWorkspace: true}},
    {label: '工作区内读', capability: 'fs_read', input: {kind: 'read', subject: 'src/a.js'}, insideRead: true},
    {label: '工作区外读', capability: 'fs_read_outside', input: {kind: 'read', subject: 'D:/other/a.js', outOfWorkspace: true}},
    {label: '普通命令', capability: 'shell_run', input: {kind: 'command', subject: 'npm run build'}},
    {label: '危险命令', capability: 'shell_dangerous', input: {kind: 'command', subject: 'rm -rf dist', dangerous: true}},
    {label: '删除（工作区内）', capability: 'fs_delete', input: {kind: 'delete', subject: 'tmp.log'}},
    {label: '网页抓取', capability: 'web_read', input: {kind: 'web', subject: 'https://example.com'}},
    // 内核不判的类别（页面交互 / 脚本 / 插件 / MCP / 会话压缩）：只看能力表
    {label: '页面点击 / 输入', capability: 'web_act', noKernel: true},
    {label: '页面内执行脚本', capability: 'web_script', noKernel: true},
    {label: '安装插件', capability: 'plugin_install', noKernel: true},
    {label: '卸载插件', capability: 'plugin_uninstall', noKernel: true},
    {label: '调用第三方 MCP 工具', capability: 'mcp_tool', noKernel: true},
    {label: '修改开机自启', capability: 'app_autostart', noKernel: true},
];

const VERDICT_TEXT: Record<string, string> = {allow: '直通', ask: '弹卡', deny: '拒绝', classify: '分类器判定'};

// 探针/规则/会话/配置的最小形状：本模块只读这些字段，按实际消费面声明。
type PermissionProbe = {
    label: string;
    capability: string;
    input?: Record<string, unknown>;
    noKernel?: boolean;
    insideRead?: boolean;
};
type PermissionRules = Record<string, Record<string, unknown[]>>;
type PermissionConfig = {
    approvedPaths?: unknown[];
    approvedReadRoots?: unknown[];
};
type ReportSession = {
    readRoots?: unknown[];
    approvedPaths?: unknown[];
    browserScriptAllow?: unknown[];
    browserActAllowOrigins?: unknown[];
    planMode?: boolean;
    desktopEnabled?: boolean;
};
type PermissionsReportDeps = {
    decidePermission: (input: Record<string, unknown>) => {decision?: string} | null | undefined;
    resolveScopePolicy: (capability: string, scope: string) => string | null | undefined;
    currentScopeOf: (session: unknown) => string;
    getConfig: () => PermissionConfig;
};

function countOf(list: unknown) {
    return Array.isArray(list) ? list.filter(Boolean).length : 0;
}

function ruleSummary(rules: PermissionRules | null | undefined) {
    const kinds = ['command', 'write', 'delete', 'read', 'web'];
    let total = 0;
    const byBehavior: Record<string, number> = {allow: 0, ask: 0, deny: 0};
    const samples: string[] = [];
    for (const kind of kinds) {
        const group = rules && rules[kind];
        if (!group) continue;
        for (const behavior of ['allow', 'ask', 'deny']) {
            const list = Array.isArray(group[behavior]) ? group[behavior] : [];
            total += list.length;
            byBehavior[behavior] += list.length;
            for (const item of list) {
                if (samples.length < 5) samples.push(behavior + ' · ' + String(item).slice(0, 120));
            }
        }
    }
    return {total, byBehavior, samples};
}

export function createAIPermissionsReport(deps: PermissionsReportDeps) {
    const {decidePermission, resolveScopePolicy, currentScopeOf} = deps;

    // 一个探针在本档的实际结论：能力表 deny 就是拒绝（执行侧兜底）；否则问内核；
    // 内核不判的类别只看能力表。工作区内读是特例：路径闸先放行，根本不进内核。
    function verdictOf(probe: PermissionProbe, scope: string, rules: PermissionRules, insideReadAllowed: boolean) {
        const policy = resolveScopePolicy(probe.capability, scope);
        if (policy === 'deny') return 'deny';
        if (probe.noKernel) return policy === 'allow' ? 'allow' : (policy || 'ask');
        if (probe.insideRead && insideReadAllowed) return policy === 'allow' ? 'allow' : (policy || 'ask');
        const decision = decidePermission({scope, rules, ...probe.input});
        return decision && decision.decision ? decision.decision : (policy || 'ask');
    }

    function permissionsText(session: ReportSession | null | undefined, params: {verbose?: boolean} | null | undefined, rules: PermissionRules) {
        const scope = currentScopeOf(session);
        const config = deps.getConfig() || {};
        const verbose = params && params.verbose === true;
        const sessionReadRoots = countOf(session && session.readRoots);
        const sessionWrites = countOf(session && session.approvedPaths);
        const scriptFingerprints = countOf(session && session.browserScriptAllow);
        const actOrigins = countOf(session && session.browserActAllowOrigins);
        const globalWrites = countOf(config.approvedPaths);
        const globalReads = countOf(config.approvedReadRoots);
        const ruleInfo = ruleSummary(rules);

        const lines = [];
        lines.push('权限概览（本会话 · 权限档=' + scope
            + ' · 计划模式=' + (session && session.planMode ? '开' : '关')
            + ' · 桌面控制=' + (session && session.desktopEnabled ? '已启用' : '未启用') + '）');
        lines.push('授权现状：会话读根 ' + sessionReadRoots
            + ' · 会话写路径 ' + sessionWrites
            + ' · 脚本指纹 ' + scriptFingerprints
            + ' · 站点授权 ' + actOrigins
            + ' · 全局写路径 ' + globalWrites
            + ' · 全局读根 ' + globalReads
            + ' · 项目规则 ' + ruleInfo.total + ' 条'
            + (ruleInfo.total
                ? '（allow ' + ruleInfo.byBehavior.allow + ' / ask ' + ruleInfo.byBehavior.ask + ' / deny ' + ruleInfo.byBehavior.deny + '）'
                : ''));

        // 工作区内读：路径闸直接放行（不进内核），所以按「能力表 allow ⇒ 可读」呈现
        const insideReadAllowed = true;
        lines.push('本档下的判定（运行时探针）：');
        for (const probe of PERMISSION_PROBES) {
            const verdict = verdictOf(probe, scope, rules, insideReadAllowed);
            lines.push('- ' + probe.label + ' → ' + (VERDICT_TEXT[String(verdict)] || verdict));
        }
        if (verbose) {
            lines.push('项目规则（前 5 条）：' + (ruleInfo.samples.length ? '' : '无'));
            for (const sample of ruleInfo.samples) lines.push('  · ' + sample);
        }
        lines.push('提示：这是「类别级」判定（按当前档位与项目规则算出来的），文件级细节以实际调用时的事件为准；'
            + '弹卡 = 会打断用户，能避免的越界操作请改写在工作区内。'
            + (verbose ? '' : '要看具体规则条目用 {verbose:true}。'));
        return lines.join('\n');
    }

    return {permissionsText};
}
