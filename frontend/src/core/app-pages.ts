// app-pages.js：应用页面注册表——「可以开成内容区标签页的功能页」的单一来源。
//
// 「一切皆标签页」的第二族：第一族是「一个具体业务对象」（一个子代理、一条会话、一个便签面板），
// 这一族是「一个功能页面」（使用统计、定时任务…）。它们原本嵌在设置对话框里，但本质是
// 浏览 / 管理数据的重面板——要长时间停留、要看大量内容、要能和别的标签页并列对照，
// 被模态框困住只会「关掉就丢状态」。
//
// 本表只回答「有哪些页、叫什么、什么图标、怎么分组」；**内容渲染仍归原域**
// （settings/settings-pane-usage-stats.js 等），避免 core/ → 域 的反向依赖。
// 视图工厂在 bridge/bridge-app-page-view.js，按 id 分派到各域的 mount。
//
// 新增一个应用页面 = 本表加一项 + 该域提供 mount(root) 入口 + 视图工厂登记一行。

// Opt-in evaluation builds only. These tools and their menu entry tree-shake from shipped builds.
export const INTERIOR_EVALUATION = import.meta.env?.VITE_CADT_INTERIOR_EVAL === '1'
    || import.meta.env?.DEV === true;
export const INTERIOR_PAGE_ID = 'interior-evaluation';

type AppPage = {
    id: string;
    label: string;
    icon: string;
    group: string;
    desc: string;
    visibleWhen?: string;
    perWorkspace?: boolean;
};


// group 名刻意不与设置侧栏 section（界面与编辑 / 安全与权限 / 集成与自动化 / 维护与诊断）撞名：
// 同一词在两处指代不同集合会让用户困惑。这里按「页面对象」命名，侧栏按「作用域」命名。
export const APP_PAGES: readonly AppPage[] = [
    // 编排：跨会话按依赖图执行的生产线（不是群聊讨论、也不是子代理临时工）。
    // 看板是长时间停留、要并列对照的重面板，因此是一个应用页面 + 独立虚拟标签族。
    {id: 'orchestration', label: '编排', icon: 'branch', group: 'AI 工具', perWorkspace: true, desc: '按工作区的批次依赖、文件所有权、验收/终审与仲裁生产线'},
    {id: 'external-tools', label: '外部工具', icon: 'globe', group: 'AI 工具', desc: 'AI 联网能力来源矩阵、服务提供商、MCP 服务器与桌面控制'},
    {id: 'agents', label: '智能体', icon: 'agents', group: 'AI 工具', desc: '群聊（圆桌讨论）成员管理：模型绑定、人设与职责'},
    // 认知索引的数据物理上就在各个工作区里（.cadt/cognition），
    // 所以按工作区开多份才有意义——用户能并排看两个仓库的索引，而不是来回切换再点刷新。
    {id: 'cognition', label: '认知索引', icon: 'tree', group: 'AI 工具', visibleWhen: 'aiCognition', perWorkspace: true, desc: '浏览工作区认知索引：路径地图、条目 FRAS 详情与治理状态'},
    // 插件中心：原「设置 → 插件」整页迁出。插件列表被设置弹窗的高度压成「最多三格内滚」，
    // 而它本身是启停 / 权限 / 删除 / 市场浏览并列的重面板——正是本表的适用判据。
    // 设置侧栏仍留一个入口（data-open-app-page），点它开这个标签页。
    // 「扩展」分组：插件与数据 / 接口工具页（docs/unfinished-plans/http-debug-client.md、codec-toolbox.md）
    {id: 'plugins', label: '插件中心', icon: 'puzzle', group: '扩展', desc: '已安装插件的启停与权限、插件市场的浏览安装与更新'},
    {id: 'http-client', label: '接口调试', icon: 'http', group: '扩展', desc: '发送 HTTP 请求并调试接口，响应以 JSON / 表格 / JSONPath 视图打开'},
    {id: 'codec-toolbox', label: '工具箱', icon: 'toolbox', group: '扩展', desc: '时间戳 / Base64 / URL / Hex / Unicode / JWT 等轻量转换'},
    {id: 'usage-stats', label: '使用统计', icon: 'chart', group: '记录', desc: 'Token 用量、热力图、模型分布与请求日志'},
    {id: 'schedules', label: '定时任务', icon: 'clock', group: '记录', desc: '按时间自动触发会话，可查看下次运行与最近结果'},
    {id: 'activity', label: '操作记录', icon: 'history', group: '记录', desc: '按月的操作留痕，可按来源与关键词筛选、导出'},
    // 补丁库的数据物理上就在各个工作区里（.cadt/patches），同认知索引按工作区开多份才有意义。
    {id: 'patches', label: '补丁库', icon: 'git', group: '记录', perWorkspace: true, desc: '.cadt/patches 的补丁列表、审阅与删除'},
    {id: 'tool-diagnostics', label: '工具诊断', icon: 'diagnose', group: '记录', desc: '最近工具调用的参数归一、校验错误码与重试/熔断记录'},
];

/**
 * 按 id 取页面元数据；未知 id 返回 null。
 * @param {string} id
 * @returns {AppPage|null}
 */
export function appPageOf(id: string): AppPage | null {
    const key = String(id || '');
    // Deliberately not listed among stable application pages. Open through Help on evaluation builds.
    if (INTERIOR_EVALUATION && key === INTERIOR_PAGE_ID) {
        return {id: INTERIOR_PAGE_ID, label: '组件交互评测', icon: 'toolbox', group: '评测', desc: '当前控件与交互候选的示例比较'};
    }
    const builtin = APP_PAGES.find((page) => page.id === key);
    if (builtin) return builtin;
    // 插件页：由宿主经 setPluginPageResolver 注入，core 不 import shell（依赖单向）
    return extraPageOf ? extraPageOf(key) || null : null;
}

// 插件页 resolver（由 main.js 启动时接上 plugin/plugin-pages.js 的合并结果）。
// 不写进 APP_PAGES 静态表：那会让 core 反向依赖 shell 域。

let extraPageOf: ((id: string) => AppPage | undefined) | null = null;

let extraPageList: (() => AppPage[]) | null = null;
/** @param {(id: string) => AppPage|undefined} resolver @param {() => AppPage[]} list */
export function setPluginPageResolver(resolver: (id: string) => AppPage | undefined, list: () => AppPage[]) {
    extraPageOf = typeof resolver === 'function' ? resolver : null;
    extraPageList = typeof list === 'function' ? list : null;
}

/**
 * 计算应用页面标签页的标题。
 *
 * 全局页恒为页面名；perWorkspace 页在多工作区下带仓库名——同一个「认知索引」可能开着两三份，
 * 标题不带仓库名就分不清哪个是哪个。单工作区不加后缀（只有一个仓库，加了是噪音）。
 * @param {AppPage|null} page
 * @param {string} workspaceRoot 该标签绑定的工作区
 * @param {boolean} multi 当前是否多工作区窗口
 * @returns {string}
 */
export function appPageTabTitle(page: AppPage | null, workspaceRoot: string, multi: boolean): string {
    const label = page ? page.label : '';
    if (!page || !page.perWorkspace || !multi) return label;
    const base = String(workspaceRoot || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
    return base ? label + ' · ' + base : label;
}

/**
 * 按注册表顺序分组（菜单 / 设置页目录共用同一份分组结果）。
 * @param {Record<string, any>} [settings] 当前设置对象（活引用即可，调用时现取值）；
 *   传了才对带 visibleWhen 的页面做条件过滤，不传时条件页一律隐藏。
 * @returns {{group: string, pages: AppPage[]}[]}
 */
export function appPageGroups(settings?: Record<string, any>): { group: string; pages: AppPage[]; }[] {
    const out = [];
    const all = extraPageList ? [...APP_PAGES, ...extraPageList()] : APP_PAGES;
    for (const page of all) {
        if (page.visibleWhen && !(settings && settings[page.visibleWhen] === true)) continue;
        const last = out[out.length - 1];
        if (last && last.group === page.group) last.pages.push(page);
        else out.push({group: page.group, pages: [page]});
    }
    return out;
}
