// tab-kinds.js：内容区虚拟标签页类型的单一来源。
//
// 「一切皆标签页」的落地约定：内容区里任何值得人看或操作的东西都是一个 doc、
// 占一个标签页。doc 分两类——
//   1. 文件标签页：path ≠ null（磁盘文件 / 未保存新文档）
//   2. 虚拟标签页：path === null，又分两族
//      · 视图型（本表登记的那几类）：doc 上有标记位，createDocEditor 建自定义面板，
//        没有 doc.editor；本模块只回答「这是哪一类」，视图实现仍在各域（避免反向依赖）
//        （别在此处写死类数：类数以下面 TAB_KINDS 的数组长度为准，写数字必过期）
//      · 文本型：openVirtualDoc 产出（untitled + viewKind），复用通用编辑器
//
// 放在 core/ 而不是 editor/：editor/ 与 bridge/ 是同级的两个域、互相不 import
// （见 AGENTS.md 依赖单向），而两边都要认这几类标签页——core/ 是它们共同的纯函数层。
//
// 新增一类虚拟标签页 = 本表加一项 + 各域写一个视图工厂 + （按需）补 bridge 创建点，
// 不再需要同步 createDocEditor / viewOptionsFor / buildGroupTab 图标链 / appTabViewOf
// 四个地方各自的 if 链（漏一处不会报错，只会静默降级）。
//
// 本模块是纯数据 + 纯函数：不下 DOM、不 import 任何域模块
// （唯一例外是 core/app-pages.js——它同样是纯数据表，同层不构成反向依赖）。

import {appPageOf} from './app-pages.ts';

type TabKind = {
    marker: string;
    kind: string;
    icon: string;
    label: string;
    resolve?: (doc: Record<string, any> | null) => { icon?: string; label?: string; } | null;
};


export const TAB_KINDS: readonly TabKind[] = [
    {marker: 'browser', kind: 'browser', icon: 'browser', label: '浏览器'},
    {marker: 'memo', kind: 'memo', icon: 'memo', label: '快捷便签'},
    {marker: 'bgTerm', kind: 'terminal', icon: 'terminal', label: '后台终端'},
    // 状态只占一个图标位。没有运行快照时沿用团队图标。
    {marker: 'agentView', kind: 'agent', icon: 'agents', label: '子代理详情',
        resolve: (doc) => {
            switch (doc?.agentViewSpec?.state) {
                case 'running': return {icon: 'refresh'};
                case 'done': return {icon: 'circle-check'};
                case 'error': return {icon: 'circle-x'};
                case 'stopped': return {icon: 'stop'};
                case 'interrupted': return {icon: 'warn'};
                default: return null;
            }
        }},
    {marker: 'agentTeam', kind: 'team', icon: 'agents', label: '智能体团队'},
    {marker: 'sideChat', kind: 'sidechat', icon: 'sidechat', label: '支线对话'},
    // 输入区展开编辑：composer 长文的大编辑面，与输入区双向同步（真源仍在 composer）。
    // marker 值 = sessionId（每会话至多一个展开页，去重靠它）；视图工厂在 bridge 域。
    {marker: 'composerExpand', kind: 'composerExpand', icon: 'expand-diagonal', label: '展开编辑'},
    {marker: 'groupMember', kind: 'groupmember', icon: 'group', label: '群聊成员'},
    // 编排看板的独立标签页（也作为应用页面入口存在）：doc.orchestrationSpec 指定聚焦的编排。
    {marker: 'orchestration', kind: 'orchestration', icon: 'branch', label: '编排',
        resolve: (doc) => ({icon: 'branch', label: (doc && doc.orchestrationSpec && doc.orchestrationSpec.title) || '编排'})},
    // 应用页面（使用统计 / 外部工具 / 定时任务 / 操作记录 / 补丁库…）：一个类型按 doc.appPage 细分，
    // 图标与标签从 core/app-pages.js 的注册表取。视图工厂在 bridge 域。
    {marker: 'appPage', kind: 'apppage', icon: 'doc', label: '应用页面',
        resolve: (doc) => {
            const page = appPageOf(doc && doc.appPage);
            return page ? {icon: page.icon, label: page.label} : null;
        }},
    // 数据库（侧栏会话树打开，方案 §11.8）：数据表网格每表一个标签（表名做标签，
    // 图标按表/视图细分）；查询控制台每会话一个。视图工厂在 db 域。
    // marker 字段保持去重 key 字符串，域数据在 dbTableSpec / dbConsoleSpec（bridge 创建点）。
    {marker: 'dbTable', kind: 'dbTable', icon: 'view-table', label: '数据表',
        resolve: (doc) => {
            const t = doc && doc.dbTableSpec;
            if (!t) return null;
            return {icon: t.kind === 'view' ? 'eye' : 'view-table', label: t.table || doc.name};
        }},
    {marker: 'dbConsole', kind: 'dbConsole', icon: 'terminal', label: '查询控制台',
        resolve: (doc) => ({icon: 'terminal', label: (doc && doc.dbConsoleSpec && doc.dbConsoleSpec.title) || '查询控制台'})},
    // Redis 键查看器（方案 §11.13）：每个键一个标签；图标按值类型细分
    {marker: 'dbRedisKey', kind: 'dbRedisKey', icon: 'key', label: '键查看器',
        resolve: (doc) => {
            const t = doc && doc.dbRedisKeySpec;
            if (!t) return null;
            return {icon: 'key', label: t.key || doc.name};
        }},
    // AI 回答里 ```model 围栏的「预览」：只读 3D 视图（可旋转缩放）。
    // 视图工厂在 editor 域（editor-model-view.ts），正文由 doc.modelText 携带。
    {marker: 'modelPreview', kind: 'modelPreview', icon: 'view-3d', label: '3D 预览'},
    // 桌面控制（Computer Use）：每会话一个标签页，marker 值 = sessionId。
    // 段列表与操作流水在 ai/desktop/ai-desktop-ops-view.ts，标签页创建点在 bridge 域。
    {marker: 'desktopOps', kind: 'desktopOps', icon: 'cursor', label: '桌面控制'},
    {marker: 'dlmapStudio', kind: 'dlmapStudio', icon: 'sparkles', label: 'AI 建图'},
    // 截图（屏幕截图「在应用内打开」）：每张图一个标签页，marker 值 = 内存仓里的 token。
    // 视图工厂与创建点都在 bridge 域（bridge-capture-image-view.ts），图不落盘；标签名就是 doc.name（去扩展名后的截图名）。
    {marker: 'captureImage', kind: 'captureImage', icon: 'image', label: '截图',
        resolve: (doc) => (doc && doc.captureImageSpec ? {icon: 'image', label: doc.name || '截图'} : null)},
];

/**
 * doc → 类型项；不是视图型虚拟标签页时返回 null。
 * @param {Record<string, any>|null} doc
 * @returns {TabKind|null}
 */
export function tabKindOf(doc: Record<string, any> | null): TabKind | null {
    if (!doc) return null;
    for (const spec of TAB_KINDS) {
        if (doc[spec.marker]) return spec;
    }
    return null;
}

/**
 * 是否屏蔽文件视图下拉（浏览器 / 终端 / 便签这类没有「文本 / 树 / 预览」可言）。
 * 文本型虚拟标签页（计划文档 / 差异）**不**屏蔽——.md 计划文档该有预览选项。
 * @param {Record<string, any>|null} doc
 */
export function suppressesViewOptions(doc: Record<string, any> | null) {
    return !!tabKindOf(doc);
}

/**
 * doc → 类型元信息（kind / icon / label），已应用 resolve 细分。
 * 不是视图型虚拟标签页时返回 null。
 * @param {Record<string, any>|null} doc
 * @returns {{kind: string, icon: string, label: string}|null}
 */
export function tabMetaOf(doc: Record<string, any> | null): { kind: string; icon: string; label: string; } | null {
    const spec = tabKindOf(doc);
    if (!spec) return null;
    const override = typeof spec.resolve === 'function' ? spec.resolve(doc) : null;
    return {
        kind: spec.kind,
        icon: (override && override.icon) || spec.icon,
        label: (override && override.label) || spec.label,
    };
}

/**
 * 标签图标名；不是视图型虚拟标签页时返回空串（调用方回落 createFileIcon）。
 * @param {Record<string, any>|null} doc
 */
export function tabIconName(doc: Record<string, any> | null) {
    const meta = tabMetaOf(doc);
    return meta ? meta.icon : '';
}

/**
 * 类型名 → 类型项；未知类型返回 null。
 * @param {string} kind
 * @returns {TabKind|null}
 */
export function tabKindByName(kind: string): TabKind | null {
    return TAB_KINDS.find((spec) => spec.kind === kind) || null;
}

/**
 * 关闭这个浏览器 doc 时是否「退回后台」（实例离屏保留）而不是真关（BrowserClose）。
 *
 * 关闭语义按来源分两类：
 *   · AI 会话自建的浏览器标签页（doc.aiSessionId 非空）——标签页只是会话实例的一个视图。
 *     AI 以 `mode=background` 建的无标签实例被用户「终端」胶囊点开（bridge 的
 *     materializeBrowserTab 打 browserBgMaterialized）也算这一类。关闭 = 收起视图，
 *     实例离屏保留、会话 browserTabId 不动，AI 下一次 browser_* 继续在同一实例上
 * （修订：此前只有 materialize 的实例退回后台，AI 以 tab 模式后台创建的
 *     标签页关闭会被真关，用户的「点开看一眼再关掉」直接把 AI 正在用的浏览器销毁，
 *     AI 下次调用只能重建一个 about:blank，页面全丢）。
 *   · 用户自己的标签页 / 个人浏览器、以及用户交给 AI 接管的标签（adopt 时打
 *     browserAITakenOver）——真关，释放 WebView2。
 *
 * AI 主动关闭（close_browser_tab 工具 / 动作）不经过这条判据：closeDocNow 的
 * opts.closeBrowserInstance 会强制真关。
 */
export function shouldStowBrowserDocOnClose(doc: Record<string, any> | null | undefined): boolean {
    if (!doc || !doc.browser) return false;
    if (doc.browserBgMaterialized === true) return true;
    return !!String(doc.aiSessionId || '').trim() && doc.browserAITakenOver !== true;
}
