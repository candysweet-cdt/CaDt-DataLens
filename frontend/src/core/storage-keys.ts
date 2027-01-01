// core/storage-keys.js：持久化键名的唯一登记处（localStorage 键 + 动态键构造器）。
//
// 为什么集中：改造前同一件事有四种命名风格并存——`datalens-xxx`、`cadt.xxx.v1`、
// `cadt-xxx`，还有一批无前缀的 camelCase。散落的真实代价不是「不好看」，而是
// 「按名单枚举键」的地方永远对不全：设置页清缓存、仓库外数据清理、导出、重置、
// 多窗口间的认领标记，各写各的字面量，加一个键就要在 N 个地方补一次。
//
// 边界（别在这里扩张）：
//   - 这里只登记**键名字面量**与**键名构造器**。读取/写入的容错（隐私模式抛错、配额满）
//     仍归 core/kv-store.js——那层刻意不认识任何业务键，也不做清理/过期策略。
//   - camelCase 的**设置字段**（如 dbWorkspaceDatabases / runActiveProfile）不是 localStorage
//     键，它们住在 SETTINGS_KEY 那一份快照里，不登记在这。
//   - 只有名字长得像键的东西更不登记：技能名（cadt-gen-models）、CSS 类
//     （cadt-cmpl-icon）、对话框默认文件名（cadt-ai-config.json）、窗口事件名
//     （cadt-plugins-loaded）、插件组织名（cadt-datalens-plugins）、id 前缀（newId('datalens-')）。
//     守卫 test/core/storage-key-guard.test.ts 逐条列了这些同前缀但不同语义的字面量。
//
// 命名约定：新键写成 `cadt.<域>.<名称>.v<版本>`。**存量键不改名**——改名等于清空用户本地
// 数据，要动必须配迁移（参考 ai-session-store 的 migrated-at / migrated-ids 那对键）。
// 版本号进键名（而非键内数据）的前提是「读到旧版本就当没有」，不能做增量升级。

// ---------------- 应用设置快照 ----------------
// 设置项总快照：设置页 / 菜单 / 跨窗口同步都只写这一个键（applySettings / persistSettingsLight /
// applyRemoteSettings 三条通道，见 AGENTS.md 的设置同步硬规范）。
export const SETTINGS_KEY = 'datalens-settings';

// ---------------- AI 助手 ----------------
// 会话真源在磁盘（ai-sessions 目录），下面几个键是「指向 / 迁移状态 / 模式开关」这类索引信息。
export const AI_STYLE_SAMPLES_KEY = 'cadt.ai.style.v1';
export const AI_BEHAVIOR_SAMPLES_KEY = 'cadt.ai.suggestion.behavior.v1';
export const AI_CONFIG_KEY = 'datalens-ai';
export const AI_SESSIONS_KEY = 'datalens-ai-sessions';
export const AI_STORAGE_MODE_KEY = 'datalens-ai-storage';
export const AI_CONFIG_MODE_KEY = 'datalens-ai-config';
export const AI_SESSION_MIGRATED_AT_KEY = 'datalens-ai-sessions-migrated-at';
export const AI_SESSION_MIGRATED_IDS_KEY = 'datalens-ai-sessions-migrated-ids';
// 输入区草稿：按会话存（键名带会话 id）。附件可能含大体积 dataURL，只走内存不落盘。
export const AI_DRAFT_KEY_PREFIX = 'datalens-ai-draft:';
// 工作区级草稿槽：空会话「没发就切走」会被删掉，草稿按归一化工作区路径暂存，下次在该
// 工作区新建会话时回填。不与上一行的会话草稿槽混用：一是「哪个会话」，一是「哪个工作区」。
export const AI_WS_DRAFT_KEY_PREFIX = 'datalens-ai-draft-ws:';
// 排队消息的重启恢复快照（队列本体是内存，重启即丢）。
export const AI_MSG_QUEUE_KEY = 'datalens-ai-msg-queue';
// 任务清单一轮的「当前条」徽标状态。
export const AI_TODOS_BADGE_KEY = 'datalens-ai-todos-current-badge';
// 仅保存陪伴提示的冷却时间与当日提醒次数，不记录输入和活跃轨迹。
export const AI_MASCOT_RHYTHM_KEY = 'cadt.ai.mascot-rhythm.v1';
// 沿用离线语音插件的键，已有服务商上传授权随内置入口继续生效。
export const VOICE_UPLOAD_ORIGIN_KEY = 'cadt.offline-voice-input.upload-origin';
// 定额查询结果的短缓存（额度查询有网络开销与频率限制）。
export const AI_USAGE_CACHE_KEY = 'cadt.ai-usage-cache.v2';
// 模型选择器的收藏键列表与最近使用键列表（元素均为 `accountId|entryId` 组合键）。
export const AI_MODEL_FAVORITES_KEY = 'cadt.ai.model-favorites.v1';
export const AI_MODEL_RECENT_KEY = 'cadt.ai.model-recent.v1';
// 子代理 preset 能力确认记录（能力快照方案 §6.3）：动态键构造器，后缀是
// encodeURIComponent(插件id).encodeURIComponent(presetId).encodeURIComponent(工作区)。
export const AI_AGENT_PRESET_GRANT_KEY_PREFIX = 'cadt.ai.agent-preset-grant.';

// ---------------- 窗口与会话（shell） ----------------
// 标签页 / 分组 / 分屏布局快照。两个槽：普通窗口一个、harness 窗口一个——单槽时 harness 的
// 空工作区布局会污染普通窗口的下次启动（读取侧对空 workspace 不做归属校验）。
export const WINDOW_SESSION_KEY = 'cadt.session.v1';
export const WINDOW_SESSION_HARNESS_KEY = 'cadt.session.harness.v1';
// 多工作区窗口首开标记（sessionStorage，同窗重载用于区分「新开窗」与「页面刷新」）。
export const WINDOW_BOOTED_KEY = 'cadt.window.booted';
// 按工作区保存的环境（软切换 / 新窗口打开另一工作区时恢复该工作区上次的布局）。
// 跨窗口工作区外观/成员变更通知通道。只传失效通知，不写 localStorage。
// 插件主题首帧快照（独立窗口启动脚本在主题系统加载前读取）。
export const THEME_SNAPSHOT_KEY = 'datalens-theme-snapshot';
export const WORKSPACE_PROFILE_CHANNEL = 'cadt.workspace.profiles-changed.v1';
export const WORKSPACE_SESSIONS_KEY = 'cadt.workspace-sessions.v1';
// 浏览器标签页的恢复快照 + 「哪个窗口持有」标记（多窗口下同一批标签页只恢复一次）。
export const BROWSER_TABS_KEY = 'cadt.browser-tabs.v1';
export const BROWSER_TABS_OWNER_KEY = 'cadt.browser-tabs.owner';
// 用户主动保存的「命名标签会话」（多快照，与上面的单槽自动恢复并存、互不覆盖）。
// 单键内数组结构，上限与淘汰在 shell/named-session-store.js；不参与自动保存链。
export const NAMED_TAB_SESSIONS_KEY = 'cadt.tab-sessions.v1';
// 「关闭工作区」隐藏集合（会话列表层语义）：全局、跨重启保持、跨窗口同步。
export const HIDDEN_WORKSPACES_KEY = 'cadt.hiddenWorkspaces.v1';
// 会话列表工作区分组排序方式（'name' 按名称 / 'recent' 按最近活动 / 'custom' 自定义顺序）：
// 分区头排序图标切换，跨重启保持。独立分区键；多窗口同时折叠不同分区不会覆盖彼此。
export const SESSION_SECTION_FOLD_PREFIX = 'cadt.sessionSectionFold.v1:';
export const SESSION_WORKSPACE_SORT_KEY = 'cadt.sessionWorkspaceSort.v1';
// 自定义顺序表（排序方式为 'custom' 时生效）：工作区归一 key 的序列，按住组头拖动时整表覆盖。
// 只存当时可见的工作区；不在表里的（新打开的）排在表内工作区之后，见 compareWorkspaceGroups。
export const SESSION_WORKSPACE_ORDER_KEY = 'cadt.sessionWorkspaceOrder.v1';
// 状态栏消息中心的历史列表。
export const MESSAGE_CENTER_KEY = 'datalens-message-center';
// 最近打开的文件（欢迎页 / 菜单入口）。
export const RECENT_FILES_KEY = 'datalens-recent';
// 已经自动弹过更新对话框的版本号（每个版本只自动弹一次，避免每次启动都打断用户）。
export const UPDATE_PROMPT_VERSION_KEY = 'cadt.update.promptedVersion.v1';
// 插件市场的可更新列表缓存（24h 一次启动检查 + 设置入口角标 + 已提示过的 (插件, 版本)）。
// 只存 id / name / version / installedVersion，不存市场整表。
export const PLUGIN_UPDATE_CHECK_KEY = 'cadt.plugin-update-check.v1';

// ---------------- 菜单默认子项 ----------------
// 主从菜单的「上次选择」：父项声明 defaultSubKey（稳定 id）后，引擎按此键前缀
// 拼出完整键（前缀 + 编码后的菜单 id），值是被记住的子项 id。完整键按
// 前缀枚举清理即可，不必逐个登记（同 AI_DRAFT_KEY_PREFIX 的口径）。
export const MENU_DEFAULT_SUB_KEY_PREFIX = 'cadt.menu.defaultSub.';

// ---------------- 各视图的局部状态 ----------------
// 便签面板的 scope 选择（工作区 / 全局）。
export const MEMO_SCOPE_KEY = 'cadt-memo-scope';
// 底部后台终端的分割比例。
export const BGTERM_SPLIT_KEY = 'datalens-bgterm-split';
// Git 图谱面板的分栏宽度与信息面板高度。
export const GITGRAPH_PANE_WIDTHS_KEY = 'cadt.gitgraph.paneWidths';
export const GITGRAPH_INFO_HEIGHT_KEY = 'cadt.gitgraph.infoH';
// 阅读模式的阅读进度。
export const READING_STATE_KEY = 'datalens-reading-state';
// 写作模式的「今日已写」计数。
export const WRITING_DAILY_KEY = 'datalens-writing-daily';
// 上一次「一键清缓存」的时间（存储页据此显示下次可清理时间）。
export const AUTO_CLEAN_LAST_KEY = 'datalens-storage-autoclean-last';

// ---------------- dev 模式（mock 后端的本地存根） ----------------
// 只在 `npm run dev` 的 mock 后端里用，不进真实构建路径。
export const MOCK_DB_CONNECTIONS_KEY = 'datalens-mock-db-connections';
export const MOCK_SAVE_KEY = 'datalens-mock-save';

// ---------------- 动态键构造器 ----------------
// 定时任务某次触发的认领标记键（多窗口去重：广播各窗口都收到，只有一个能写成功）。
export const SCHED_FIRE_KEY_PREFIX = 'datalens-sched-fire-';

// 守卫 test/core/storage-key-guard.test.ts 用这张表判断「拼接出来的键是从哪个前缀来的」，
// 新增构造器时一并登记，否则守卫认不出它的前缀。

export const DYNAMIC_KEY_PREFIXES: readonly string[] = Object.freeze([
    AI_DRAFT_KEY_PREFIX,
    AI_WS_DRAFT_KEY_PREFIX,
    SCHED_FIRE_KEY_PREFIX,
    // 子代理 preset 能力确认记录（能力快照方案 §6.3）：完整键 = 前缀 + owner:presetId:工作区:声明摘要，
    // 拼接与摘要逻辑在 ai/agent/ai-agent-preset-registry.js 的 grantKey（构造器不进本文件：
    // 它认识业务形状，超出这里的「键名字面量 + 纯拼接」边界）
    AI_AGENT_PRESET_GRANT_KEY_PREFIX,
    MENU_DEFAULT_SUB_KEY_PREFIX,
]);

// ---------------- 接口调试 ----------------
// 应用页面「接口调试」的请求历史 + 收藏（单键，LRU 上限 200 在 http-history.js 里钳制；
// 敏感头落盘前已脱敏——真值不进 localStorage，见 devtools/http/http-history.js）。
export const HTTP_HISTORY_KEY = 'cadt.http.history.v1';

// @ts-check 下 builder 的入参一律先归一成字符串：调用方传 null / undefined / 数字都能拼出稳定的键
// （历史上出现过 undefined 拼进键名，读回来的键与写的不一致 → 状态看起来「没保存」）。
/** @param {unknown} value */
function keyPart(value: unknown) {
    return value == null ? '' : String(value);
}

// 主从菜单「上次选择」的完整键：前缀 + 编码后的菜单 id（id 里带 : / 空格时不串台）。
/** @param {string} menuId */
export function menuDefaultSubKey(menuId: string) {
    return MENU_DEFAULT_SUB_KEY_PREFIX + encodeURIComponent(keyPart(menuId));
}

// 某个会话的输入草稿键。
/** @param {string} sessionId */
export function draftLSKey(sessionId: string) {
    return AI_DRAFT_KEY_PREFIX + keyPart(sessionId);
}

// 某个工作区（已归一化的 workspaceKey）的草稿槽键。
/** @param {string} workspaceKey */
export function wsDraftLSKey(workspaceKey: string) {
    return AI_WS_DRAFT_KEY_PREFIX + keyPart(workspaceKey);
}

// 窗口布局快照槽：多工作区（harness）窗口与普通窗口分开存。
/** @param {boolean} isMultiWorkspace */
export function windowSessionKeyOf(isMultiWorkspace: boolean) {
    return isMultiWorkspace ? WINDOW_SESSION_HARNESS_KEY : WINDOW_SESSION_KEY;
}

// 定时任务某次触发的认领标记键（多窗口去重：广播各窗口都收到，只有一个能写成功）。
/** @param {string} scheduleId @param {number} [runNo] */
export function schedFireKey(scheduleId: string, runNo?: number) {
    return SCHED_FIRE_KEY_PREFIX + keyPart(scheduleId) + '-' + keyPart(runNo || 0);
}
// 命令面板的「最近使用」命令（shell/palette/palette.ts）：按完整 label 记，最多 8 条。
export const PALETTE_RECENT_KEY = 'cadt.palette.recent.v1';
// 编辑器查找条的历史查询（editor/find-bar.ts）：最近 20 条，去重前置。
export const FIND_HISTORY_KEY = 'cadt.find.history.v1';
// 数据脱敏导出（editor-csv-view.js / mask-export.js）：上次每列的规则选择，
// 值按「扩展名 + 列名序列摘要」分档记忆（方案 §3.2 / §6，不同文件结构不互相污染）。
export const MASK_RULES_KEY = 'cadt.mask.rules.v1';
// 会话自定义标签的颜色偏好字典（Record<tagName, 0..7>）：仅颜色偏好，标签真源在会话 meta.json
export const SESSION_TAG_COLORS_KEY = 'cadt.sessionTagColors.v1';
