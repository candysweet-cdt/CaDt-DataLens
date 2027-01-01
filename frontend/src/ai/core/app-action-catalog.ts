// app-action-catalog.ts：app_control 动作的结构化单一来源。
// 107 条动作的分组 / 摘要 / 完整描述 / 关键词都在这里；app-operations 技能索引、query_app_action
// 查询工具、动作三方对账守卫都从本模块派生，避免「改一处忘多处」。detail 逐字取自原技能表，
// 是模型判断参数与边界的唯一依据，改动前先读 ai-app-actions.test.ts 的按行断言。

export type AppActionGroup = 'window' | 'settings' | 'ai-session' | 'group' | 'external' | 'inspect';

export type AppActionSpec = {
    name: string;
    group: AppActionGroup;
    summary: string;
    detail: string;
    keywords: string[];
};

export const APP_ACTION_GROUPS: Array<{key: AppActionGroup; label: string}> = [
    {key: 'window', label: '窗口 / 标签 / 视图 / 书签'},
    {key: 'settings', label: '设置 / 主题 / 应用页面'},
    {key: 'ai-session', label: 'AI 会话 / 统计 / 权限'},
    {key: 'group', label: '群聊 / 智能体'},
    {key: 'external', label: '插件 / 外部工具 / 便签 / 桌面控制'},
    {key: 'inspect', label: '只读查询（get_*）'},
];

export const APP_ACTION_SPECS: AppActionSpec[] = [
    {name: 'get_state', group: 'inspect', summary: '窗口快照（标签/侧栏/终端/AI面板等）', detail: 'get_state：返回窗口快照（workspace/activeFile/tabs/editorGroups/closedTabsCount/sidebar/terminal/aiPanel/theme/codeStyle/iconTheme/fullscreen/alwaysOnTop/readOnlyMode/viewport）。viewport 是可视区 CSS 像素尺寸与 devicePixelRatio（click 的坐标口径，截图物理像素需 ÷ dpr）。aiPanel.sessions 是精简会话表（去重，合计上限 22）：**身份会话**（caller=true 你自己、active=true 面板当前查看，最多 2 条，后台唤醒时两者不同）+ **运行中会话**（state=streaming/compacting，最多 20 条），每条带 id/title/workspace/state；aiPanel.workspaces 是会话涉及的工作区去重聚合（上限 8，带 current/active 标记）。get_ai 只查调用者与面板会话，session_list 最多列 50 个可投递会话，按关键词找会话用 session_search。', keywords: ['窗口状态', '当前状态', 'get state']},
    {name: 'screenshot', group: 'window', summary: '截取整窗或指定板块的截图', detail: 'screenshot {area?}：截取整窗或指定板块，图片自动附加到对话，可直接查看；area = full（默认，整窗）/ editor（编辑区）/ sidebar（侧边栏）/ ai（AI 面板）/ terminal（终端）/ patch（当前补丁视图）/ statusbar（状态栏）。核对局部布局时优先用板块截图，比整窗更清晰。窗口最小化时先让用户恢复窗口。', keywords: ['截图', '截屏', 'screenshot', '看界面']},
    {name: 'get_settings', group: 'settings', summary: '读取当前全部设置值', detail: 'get_settings {keys?}：返回当前全部设置值（传 keys 数组只取部分）；同时返回 set_setting 可写键列表。', keywords: ['读设置', '查看设置', 'get settings']},
    {name: 'get_editor', group: 'inspect', summary: '文档详情与光标选区', detail: 'get_editor {target?}：文档详情——视图模式、编码/换行/BOM/大小、脏/只读/大文件标记、行数与字符数、光标行列、选区范围与预览、可见行范围（target = {id}/索引/路径，默认活动标签）。当前标签的光标/选区已由 <workspace_context> 每轮自动提供，查看其他标签时再调用。', keywords: ['文档详情', '编辑器状态', 'get editor']},
    {name: 'get_content', group: 'inspect', summary: '读取编辑器内存实时文本', detail: 'get_content {target?, startLine?, endLine?, maxChars?}：读取编辑器内存里的实时文本（含未保存修改，可能与磁盘上的 read_file 结果不同），默认最多 20000 字符。target 支持 {id}/索引/路径。startLine 单传读至末尾，endLine 为实际末行（越界无行时 null），requestedEndLine 是指定的末行，truncated 表示后续还有内容。', keywords: ['读当前文件', '读内存文本', 'get content']},
    {name: 'get_git', group: 'inspect', summary: 'Git 状态与变更列表', detail: 'get_git：Git 状态——dir 工作区、repoRoot 仓库根、branch、head、stale 可能过期。total = changesTotal + untrackedTotal，loaded 是缓存条数，countsPartial 表示 counts 仅统计部分变更，changes 最多 300 条，truncated 表示列表不全，activeFileState 为空可能未加载。', keywords: ['git状态', '改动列表', 'get git']},
    {name: 'get_ai', group: 'ai-session', summary: 'AI 面板状态与会话信息', detail: 'get_ai：AI 面板状态——开关/显示方式、权限档、计划模式、当前模型与配置列表、会话信息（id/标题/消息数/轮次/工作区/分组）、记忆模式与偏好数量。**返回的 session 块是「AI 面板当前查看的会话」，不一定是调用者自己所在的会话**：用户切到别的会话时你在后台，callerIsBackground=true，此时要改自己的标题请用 callerSessionId（你的会话 id），别拿 session 块里的 id。**callerSession 块才是你自己所在的会话**（id/title/group/scope/planMode/workspace/model，model 含 ref/label/model/contextWindow 或为 null）。顶层 scope/planMode/profile 属于面板查看的会话。profiles 是配置清单，modelChoices 才是 ai_new_session 可显式选择的候选（ref/model/label）；sessionGroups 是调用方工作区已有的会话分组名（新建/改分组时可复用，避免拼出近义分组）。', keywords: ['AI状态', '会话列表', 'get ai']},
    {name: 'get_session_stats', group: 'ai-session', summary: '读会话统计与用量', detail: 'get_session_stats {sessionId?}：读会话统计（只读、不弹审批、不发网络）：上下文占用与窗口（本会话＝实测锚点+增量估算，别的会话＝纯字符估算）、自动压缩阈值、消息/归档条数与角色拆分、累计用量（prompt/completion/cached/轮次/工具次数/耗时/TPS）、最近一次压缩记录、体积（字符口径，非磁盘字节）与附件数、绑定账号与模型（窗口/单次输出上限/思考档/会话上限）、子代理计数。不传 sessionId = 本会话；传了就读那个会话（id 从 session_list / session_search / get_ai 取）——**read 档只能读本会话**（传别人会被拒绝），edit/auto/full 可读任意会话，读别的会话时结果会标注工作区与「非本会话」。要压缩用 compact_session。', keywords: ['会话统计', '上下文占用', 'token', 'session stats']},
    {name: 'get_usage_stats', group: 'ai-session', summary: '读本机用量账本', detail: 'get_usage_stats {range?, top?}：读本机用量账本（只读、不发网络，数据来自本地派生统计库）：全历史合计 tokens / 请求数 / 会话数 / 活跃天数 / 连续天数、峰值日与单轮最长、按模型的区间分布（range=7d|30d，缺省 7d；top=1–10，缺省 5）。**不含金额**（没有价格表）、不含请求正文；库被清理时返回空态。只回答「这台机器花了多少」，本会话数字用 get_session_stats。', keywords: ['用量', '花了多少', 'usage']},
    {name: 'get_permissions', group: 'ai-session', summary: '读当前会话权限概览', detail: 'get_permissions {verbose?}：读当前会话的权限概览（只读）：权限档 / 计划模式 / 桌面控制、会话与全局的已授权数量（读根 / 写路径 / 脚本指纹 / 站点授权）、项目规则条数与 allow/ask/deny 分布；并给出一张「本档下会直通还是弹卡」的判定清单（工作区内/外读写、普通/危险命令、删除、网页抓取、页面交互、页面脚本、插件装/卸、MCP 工具）。用来预判某一步会不会打断用户；verbose=true 时附前 5 条规则原文。类别级结论，文件级细节以实际调用时的事件为准。', keywords: ['权限概览', 'permissions']},
    {name: 'compact_session', group: 'ai-session', summary: '压缩本会话上下文', detail: 'compact_session {instruction?, reason?}：请求压缩**本会话**上下文（归档较早消息、生成摘要、保留最近若干条），用于上下文将满但还要继续干活的场景。**不接受会话 id**：只能压自己（要压别的会话由那个会话自己调，或父代理用 agent_compact）。read 档直接拒绝；edit/auto 弹审批卡（可勾「本会话总是允许 AI 压缩」，之后同一会话免问）；full 直通。登记后等待当前工具组全部结束，再尝试压缩并继续任务。摘要请求和必要的质量重试会消耗 token。', keywords: ['压缩上下文', 'compact']},
    {name: 'get_health', group: 'ai-session', summary: '本机环境自检', detail: 'get_health：本机环境自检（只读聚合，不初始化任何子系统）：版本 / 工作区根 / 面板状态、模型配置数与当前密钥有无、新会话默认档、云分类器、app_control 与 MCP（server 与工具数）/ 插件加载错误 / 桌面控制状态、当前会话（生成中 / 排队 / 压缩 / 待批准 / 权限档）、统计库可用性，并在最后给最多两条「会真正挡住工作」的提示。适合「为什么发不出去 / MCP 怎么没工具 / 现在在忙什么」这类排障；不含密钥内容与会话正文。', keywords: ['自检', '排障', 'health']},
    {name: 'get_explorer', group: 'inspect', summary: '资源管理器状态与选中项', detail: 'get_explorer：资源管理器——可见性、视图、模式（列表/树）、根目录、当前选中项（selectionCount 为总数，selection 最多 50 条，truncated 表示截断）。', keywords: ['资源管理器', 'get explorer']},
    {name: 'get_plugins', group: 'external', summary: '已安装插件列表', detail: 'get_plugins：已安装插件列表（id / name / version / author / 描述 / 启用状态 / 扩展名）。', keywords: ['插件列表', 'get plugins']},
    {name: 'get_terminal', group: 'inspect', summary: '终端状态与缓冲区', detail: 'get_terminal {id?, lines?}：终端状态——开关、会话列表（id / 标签 / shell / 是否活动）与指定会话（默认活动）缓冲区末尾文本（默认 40 行，最多 200）。tailSessionId 为空表示未匹配会话，tailAvailable 表示缓冲区可读，truncated 表示仅返回末尾部分。', keywords: ['终端输出', 'get terminal']},
    {name: 'get_storage', group: 'inspect', summary: '存储占用报告', detail: 'get_storage：存储占用只读报告（totalItems 为扫描所得条目数，items 最多 120 条，truncated 表示截断；应用数据 / 工作区 .cadt / 临时目录的汇总与条目：字节、文件数、条目数、是否估算）；清理仍由用户在设置页操作。', keywords: ['存储占用', 'get storage']},
    {name: 'get_activity', group: 'inspect', summary: '操作留痕查询', detail: 'get_activity {limit?, sinceTs?, actions?, actor?, keyword?}：操作留痕查询（只读）——最近用户与 AI 做过的操作（打开/保存/删除/重命名/设置变更/审批/工具执行等）的逐行文本摘要；只记操作摘要不记文件内容；用户问「我刚才改了什么」或排障时优先用 sinceTs/keyword 查询。', keywords: ['操作记录', '我刚才改了什么', 'get activity']},
    {name: 'get_patch', group: 'inspect', summary: '补丁视图状态', detail: 'get_patch {target?}：补丁视图状态（只读）——目标目录、建议目录（suggestedRoot/Hits/Needed）、外部补丁标记、应用模式与勾选、逐文件 kind/status/reason、hunk 状态与落点、最近一次应用结果；尚未预检时会先自动预检。target = 索引/路径，默认活动标签。', keywords: ['补丁状态', 'get patch']},
    {name: 'patch_set_root', group: 'inspect', summary: '更换补丁目标目录', detail: 'patch_set_root {target?, root}：更换补丁目标目录并重新预检（只读，不写工作区）；root 可传绝对路径或相对工作区根的路径。目标文件缺失、建议目录出现时用这个动作切换。', keywords: ['补丁目录', 'patch set root']},
    {name: 'patch_repreview', group: 'inspect', summary: '按选项重新预检补丁', detail: 'patch_repreview {target?, ignoreWhitespace?, allowOffset?}：按选项重新预检补丁（只读）；未传的选项沿用当前值。', keywords: ['重新预检', 'patch repreview']},
    {name: 'list_light_windows', group: 'inspect', summary: '列出本主窗可见的轻量编辑窗', detail: 'list_light_windows {}：按最近聚焦排序，仅返回本主窗所辖、已就绪且本会话有权查看的元数据，不会读取正文或发起审批。', keywords: ['轻量窗', '轻量编辑', 'light windows']},
    {name: 'get_light_window', group: 'inspect', summary: '查询轻量窗当前文档和位置', detail: 'get_light_window {windowId}：查询可见文件、document 文档代数、revision 编辑版本、编码、换行、光标、选区范围、视口、只读与脏状态。没有正文；get_content 只读主窗，磁盘内容用 read_file/read_image。', keywords: ['轻量窗', '光标', '选区', 'light window']},
    {name: 'open_light_window', group: 'window', summary: '打开或复用轻量编辑窗', detail: 'open_light_window {path, line?, column?}：在本主窗下按读权限打开文件或前置已有轻量窗，行列从 1 开始。检查 opened/reused 和 window.windowId；unconfirmed 时先查询，勿自动重试。计划模式禁用。', keywords: ['轻量窗', '轻量编辑', '打开轻量窗', 'light window']},
    {name: 'focus_light_window', group: 'window', summary: '前置轻量窗并可定位行列', detail: 'focus_light_window {windowId, line?, column?}：前置本主窗下的可见轻量窗；行列从 1 开始，指定列也要传行。计划模式禁用。', keywords: ['轻量窗', '定位', 'light window']},
    {name: 'switch_light_window_file', group: 'window', summary: '在轻量窗中切换文件', detail: 'switch_light_window_file {windowId, path, line?, column?, expectedDocument?}：核验原文件与目标路径权限，建议携带 get_light_window 的 document。冲突时先核对现窗，脏修改由用户决定；needs_user/unconfirmed 不代表完成，不要自动重试。计划模式禁用。', keywords: ['轻量窗', '换文件', 'light window']},
    {name: 'close_light_window', group: 'window', summary: '请求正常关闭轻量窗', detail: 'close_light_window {windowId, expectedDocument?}：建议传当前 document。脏修改由用户决定，不能代存、丢弃或强关。仅 closed/already_closed 表示已关闭；needs_user/declined/unconfirmed 不得当作已关闭。计划模式禁用。', keywords: ['轻量窗', '关闭', 'light window']},
    {name: 'open_file', group: 'window', summary: '在标签页打开文件', detail: 'open_file {path}：在本窗口打开文件（标签页）。', keywords: ['打开文件', 'open file']},
    {name: 'open_folder', group: 'window', summary: '切换工作区目录', detail: 'open_folder {dir}：本窗口切换工作区目录（绝不会开新窗口）。', keywords: ['打开文件夹', '切换工作区', 'open folder']},
    {name: 'activate_tab', group: 'window', summary: '切换到指定标签', detail: 'activate_tab {id|index|path}：切换到某标签。id 是 get_state 的 tabs 返回的稳定唯一 id，优先用 id——多分屏、同名文件、无路径的虚拟标签（浏览器/便签/应用页面等）靠 index/path 可能选错；index（0 起）与 path 保留兼容旧调用。', keywords: ['切换标签', '激活标签', 'activate tab']},
    {name: 'close_tab', group: 'window', summary: '关闭标签', detail: 'close_tab {target}：target = active / 数字索引 / 路径 / "all" / "unmodified"；标签有未保存修改时会弹确认框，由用户决定——不要替用户强行关。批量 count 是请求关闭的标签数，pendingConfirmation 表示尚待确认。', keywords: ['关闭标签', '关标签', 'close tab']},
    {name: 'reopen_closed_tab', group: 'window', summary: '撤销最近关闭的标签', detail: 'reopen_closed_tab：撤销最近关闭的标签。requestedPath 为请求路径（无历史时 null），reopened 为本窗找到的恢复标签或 null，active 为操作后的活动标签。', keywords: ['恢复标签', '撤销关闭', 'reopen']},
    {name: 'move_tab', group: 'window', summary: '同分栏内拖动排序标签', detail: 'move_tab {source,target,before}：同分栏内拖动排序（索引或路径）。', keywords: ['移动标签', '排序标签', 'move tab']},
    {name: 'split_open', group: 'window', summary: '并排打开两个文件', detail: 'split_open {paths,side?}：把两个文件并排打开（paths = [左/上, 右/下]，可传相对工作区路径）；已分属不同分组时直接返回现状。side = right（默认）/ left / top / bottom。', keywords: ['并排', '分屏打开', 'split']},
    {name: 'split_editor', group: 'window', summary: '把标签拆到旁边新分组', detail: 'split_editor {target?,side?}：把当前（或指定）标签拆到同组旁边的新分组；原分组必须还有别的标签（否则会留下空分组，报错并提示改用 split_open）。', keywords: ['拆分编辑器', '分栏', 'split editor']},
    {name: 'move_tab_to_group', group: 'window', summary: '把标签移到指定分组', detail: 'move_tab_to_group {target,group}：把标签移到指定分组，group = 索引（0 起）或分组 id（见 get_state 的 editorGroups）。', keywords: ['移动标签到组', 'move to group']},
    {name: 'focus_editor_group', group: 'window', summary: '聚焦指定分组', detail: 'focus_editor_group {group}：聚焦指定分组（索引或 id）。', keywords: ['聚焦分组', 'focus group']},
    {name: 'merge_editor_groups', group: 'window', summary: '解散分组并合并标签', detail: 'merge_editor_groups {group?,into?}：解散某个分组（缺省当前聚焦组），标签并入另一个分组；至少保留一个分组。', keywords: ['合并分组', '解散分组', 'merge']},
    {name: 'set_view', group: 'window', summary: '切换文件视图模式', detail: 'set_view {mode}：切换当前文件视图 mode = tree / code / text / table / preview / render(SVG) / image / binary / split（不可用的视图会报错）。', keywords: ['切换视图', 'view', 'tree', 'code', 'table']},
    {name: 'goto_line', group: 'window', summary: '跳转到指定行列', detail: 'goto_line {line,column?}：当前文件跳转到行:列并整行选中。', keywords: ['跳到行', '跳转行号', 'goto line']},
    {name: 'list_bookmarks', group: 'window', summary: '列出全部书签', detail: 'list_bookmarks：列出全部书签（按文件分组，行号 1 起，附行内容片段；只覆盖打开中的标签页——书签随标签页保存）。', keywords: ['书签列表', '列出书签', 'bookmarks']},
    {name: 'add_bookmark', group: 'window', summary: '添加行书签', detail: 'add_bookmark {path?,line}：给指定文件添加行书签（path 缺省 = 当前文件；文件未打开会自动打开并切到代码视图）。', keywords: ['加书签', '添加书签', 'add bookmark']},
    {name: 'remove_bookmark', group: 'window', summary: '移除行书签', detail: 'remove_bookmark {path?,line}：移除指定文件该行的书签；该行没有书签时报错并附现有书签行。', keywords: ['删书签', '移除书签', 'remove bookmark']},
    {name: 'clear_bookmarks', group: 'window', summary: '清空文件全部书签', detail: 'clear_bookmarks {path?}：清空指定文件（缺省 = 当前文件）的全部书签。', keywords: ['清空书签', 'clear bookmarks']},
    {name: 'goto_bookmark', group: 'window', summary: '打开文件并跳到书签行', detail: 'goto_bookmark {path,line}：打开文件并跳到指定行（可跨文件）；当前文件内跳行用 goto_line。', keywords: ['跳到书签', 'goto bookmark']},
    {name: 'toggle_sidebar', group: 'window', summary: '开关侧边栏', detail: 'toggle_sidebar {view?}：开关侧边栏（同视图再点=收起）。', keywords: ['侧边栏', 'toggle sidebar']},
    {name: 'set_sidebar_view', group: 'window', summary: '切换侧边栏视图', detail: 'set_sidebar_view {view}：view = files / git / structure。', keywords: ['sidebar view', '文件树', '结构']},
    {name: 'toggle_terminal', group: 'window', summary: '开关底部终端面板', detail: 'toggle_terminal：开关底部终端面板。', keywords: ['终端', 'toggle terminal']},
    {name: 'set_dock_view', group: 'window', summary: '切换底部面板内容', detail: 'set_dock_view {view}：切换底部面板内容 view = terminal（终端）/ debug（调试控制台）/ run（运行）/ graph（Git 图谱）；面板收起时一并打开。', keywords: ['底部面板', 'dock', '调试', '运行', '图谱']},
    {name: 'toggle_ai_panel', group: 'window', summary: '开关 AI 面板', detail: 'toggle_ai_panel {open?}：开关 AI 面板。', keywords: ['AI面板', 'toggle ai panel']},
    {name: 'toggle_fullscreen', group: 'window', summary: '切换全屏', detail: 'toggle_fullscreen：切换全屏。', keywords: ['全屏', 'fullscreen']},
    {name: 'toggle_always_on_top', group: 'window', summary: '切换窗口置顶', detail: 'toggle_always_on_top：切换窗口置顶。', keywords: ['置顶', 'always on top']},
    {name: 'set_theme', group: 'settings', summary: '切换软件主题', detail: 'set_theme {theme}：只切换软件主题（界面配色），theme = dark / light 或当前已加载插件主题的 id。代码配色（token + 编辑器底色）由独立的 codeStyle 设置控制，不受此动作影响。', keywords: ['主题', '换肤', 'theme', 'dark', 'light']},
    {name: 'open_settings', group: 'settings', summary: '打开设置弹窗', detail: 'open_settings {pane?,row?}：打开设置弹窗，pane = general / editor-tabs / formats / integration / models / gen-models / ai / ai-runtime / ai-notify / permissions / permissions-classifier / permissions-advanced / persona / context / preferences / app-pages / new-file-menu / plugins / lifecycle / shortcuts / run / envvars / storage / developer / about 或 fmt-<格式> / lang-<语言>；外部工具、定时任务、智能体等应用页面不在设置弹窗里，指引时说「应用页面 → 外部工具」「应用页面 → 智能体」（可用 open_settings {pane:"app-pages"} 打开目录页）；传 row（get_settings_tree 返回的行 id）可打开设置并滚动高亮该行。', keywords: ['打开设置', '设置页', 'open settings']},
    {name: 'open_app_page', group: 'settings', summary: '打开应用页面标签页', detail: 'open_app_page {page_id}：直接打开一个「应用页面」标签页，page_id 用应用页面的纯 id（不是中文名称）：usage-stats(使用统计) / schedules(定时任务) / activity(操作记录) / external-tools(外部工具) / agents(智能体) / cognition(认知索引) / patches(补丁库)。认知索引/补丁库按当前工作区打开；已开的页面会切过去，不会重复开。这是只读导航，计划模式可用。只想打开设置里的目录页用 open_settings {pane:"app-pages"}。', keywords: ['应用页面', '使用统计', '定时任务', '操作记录', '外部工具', '智能体', '认知索引', '补丁库']},
    {name: 'get_settings_tree', group: 'settings', summary: '读取设置树', detail: 'get_settings_tree {pane?}：设置树。不带 pane 返回页清单（id / 标题 / 父组 / 行数）；带 pane 返回该页分组与行（唯一 id / 标题 / 类型 / 当前值 / 危险度 low|medium|high / 是否可写）。行 id 用于 open_settings 的 row 与 set_setting_row。', keywords: ['设置树', 'get settings tree']},
    {name: 'set_setting_row', group: 'settings', summary: '按设置树 id 写入设置', detail: 'set_setting_row {id,value}：按设置树 id 写入一项设置：低风险直接生效；中/高风险会弹动作审批卡，批准后才写；布局形态类行永久不可由 AI 写。开关写 true/false，下拉写选项 value（也认选项文案），数字受控件 min/max 约束。开机自启（opt-auto-start）按本会话权限档处理：完全权限直接生效，每次询问 / 自动两档弹审批卡，只读档拒绝。', keywords: ['设置树写入', 'set setting row']},
    {name: 'set_setting', group: 'settings', summary: '改白名单设置并即时生效', detail: 'set_setting {key,value}：改受限白名单设置并即时生效（持久化）。可写键：autoSave, showSidebar, alwaysOnTop, codeWrap, scrollStyle(standard/swift/brisk/off), codeGuides, treeGuides, treeCounts, mdLineNumbers, mdScrollSync, readOnlyMode, treeRefreshInterval(1/2/3/5/10), showCadDir(文件树/列表是否显示应用状态目录 .cadt，默认 true), sidebarFont(10-20), editorFont(10-24), treeExpandDefault(expand/collapse), openMode(tab/window), theme, codeStyle(auto / 内置代码主题 id / 已加载插件代码主题 id；只改代码配色与编辑器观感，不改界面), iconTheme(opensource / mono / plain / 已加载插件图标主题 id), sidebarWidth(160-500), terminalHeight(120-2000), aiPanelWidth(280-2000)。未知键会报错并列出可用键。**AI 面板的显示方式（停靠分屏 / 全屏 / 悬浮）与停靠侧永远不可写**：那是用户的布局偏好，只能由用户自己在面板 […] 菜单或设置页切换，任何动作（含 set_setting、toggle_ai_panel 之外的一切）都不得改动，也不要建议用户「让 AI 帮你切」。', keywords: ['改设置', 'set setting', 'autoSave', 'codeWrap']},
    {name: 'get_account_groups', group: 'settings', summary: '账号分组列表（自动轮换）', detail: 'get_account_groups：账号分组列表（自动轮换域，与群聊分组 create_group/get_groups 无关）。返回每组 id / 名称 / 成员数 / 各成员（id / 名字 / 备注 / 有无密钥 / 模型）/ 缺密钥成员数，以及未分组账号数。用户让你「看分组 / 建轮换池」时先读这里拿模板账号。', keywords: ['账号分组', '轮换池', 'get account groups']},
    {name: 'create_account_group', group: 'settings', summary: '建账号分组（自动轮换）', detail: 'create_account_group {name,template,rotation?,extra?,notes?}：以现有账号为模板建账号分组——模板 + extra 个副本（1–8，默认 1），副本复制模板的连接与模型设置但**密钥与用量配置清空**（轮换池共用一把 key 形同虚设，OAuth 登录态是按服务商存在后端的、继承即共享），由用户在 设置 → AI → 模型 逐个编辑副本填写。name 是分组名；template 是模板账号的 id 或名字（先用 get_account_groups 或 get_ai 看）；rotation 缺省 true = 组内 401/429 时自动换成员，false = 纯分类组不自动切换；notes 可选，逐成员备注数组（notes[0] 给模板、notes[1..extra] 给各副本）。**计划模式下拒绝**（会真实改 AI 配置）。', keywords: ['建账号分组', '轮换池', 'create account group']},
    {name: 'dissolve_account_group', group: 'settings', summary: '解散账号分组', detail: 'dissolve_account_group {id|name}：解散账号分组（自动轮换域）。只解除分组关系——成员账号与历史会话都保留，成员变回独立账号，不删任何数据。id 或 name 二选一定位分组（先用 get_account_groups 查看）。**计划模式下拒绝**（会真实改 AI 配置）。', keywords: ['解散账号分组', 'dissolve account group']},
    {name: 'ai_new_session', group: 'ai-session', summary: '新建 AI 会话，可指定上下文窗口和思考强度', detail: 'ai_new_session {title?,message?,focus?,scope?,model?,contextWindow?,reasoning?,group?}：新建 AI 会话。contextWindow 设置本会话上下文上限（2048～8388608 tokens，可用 "256K"、"1M"），0 恢复模型窗口。省略时新会话用模型窗口，复用空会话保留原上限。传入时 created.contextWindow 返回实际窗口，不超过模型窗口。reasoning 指定当前模型的思考强度（如 "high"，none 关闭，on 仅限有开启选项的模型），省略沿用模型设置。两项可同时指定，首条消息即生效。无效参数不会创建会话，档位不支持时返回可选值。**默认后台创建**：不打开面板、不切换面板当前会话、不碰输入区；message 非空会在新会话后台起一轮（真实触发一次模型调用）。focus=true 才抢占面板（打开并切到新会话、经输入区发消息）；当前会话还没发过消息时，focus 路径会复用并重命名该会话。**scope 权限档**：省略 = 继承调用方当前会话的档位；显式只能传更严的档（read/edit/auto/full 由严到宽，如当前 auto 可传 edit/read），传比当前更宽的会报错并说明当前档——只能继承或向下，不能自我提权。**model 模型**：省略 = 继承调用方会话的模型；显式只能从「用户允许的子代理模型」候选里选（模型名或 get_ai.modelChoices 中的 ref），候选未启用或值不在清单里会报错并附可选清单——先用 get_ai 看 callerSession.model 和 modelChoices。**group 会话分组**：自由填（≤24 字，空串 = 未分组），与调用方工作区已有分组仅差大小写/空白时自动归一到已有名字，不会切出近义分组；已有分组见 get_ai 的 sessionGroups。这是面板里全新的独立会话；与 spawn_agent 的子代理（同一会话任务树里的临时协作者）不同——要面板新会话用本动作，要并行子任务才用 spawn_agent。', keywords: ['新建会话', '开新会话', '新会话', 'new session', '上下文窗口', 'contextWindow', '思考强度', 'reasoning']},
    {name: 'ai_switch_session', group: 'ai-session', summary: '切换 AI 会话', detail: 'ai_switch_session {id}：切换 AI 会话。', keywords: ['切换会话', 'switch session']},
    {name: 'ai_rename_session', group: 'ai-session', summary: '重命名会话标题', detail: 'ai_rename_session {title,id?}：重命名 AI 会话标题。**不传 id 改的是调用者自己所在的会话**（后台会话也安全，不会误改面板当前查看的会话）；改其他会话时 id 从 get_ai 的会话信息或跨会话搜索结果获取；title 非空、超 60 字符截断。当前会话改名即时生效，其他会话改名后下次打开用新标题。', keywords: ['重命名会话', '改标题', 'rename session']},
    {name: 'ai_set_session_group', group: 'ai-session', summary: '改会话自定义分组', detail: 'ai_set_session_group {group,id?}：改会话的自定义分组（≤24 字，空串 = 移出分组归「未分组」）。**不传 id 改的是调用者自己所在的会话**（后台会话也安全）；改其他会话传 id（从 get_ai 或 session_list 取）。分组名与工作区已有分组仅差大小写/空白时自动归一到已有名字。要建带分组的新会话用 ai_new_session 的 group 参数。', keywords: ['会话分组', 'set session group']},
    {name: 'get_agents', group: 'group', summary: '智能体列表与可用模型', detail: 'get_agents：智能体（群聊成员）列表——id / 名字 / 模型（ref 与展示名）/ 职责 / 分组 / 主持人标记 / 启用状态，并附全部可用模型清单（ref + 展示名）。用户让你「建一个智能体 / 加个群成员」时先看这里。', keywords: ['智能体', '群成员', 'get agents']},
    {name: 'create_agent', group: 'group', summary: '新建智能体', detail: 'create_agent {name,model,role?,group?,persona?,style?,chair?,color?,temperature?,slowTier?,enabled?}：新建智能体（群聊成员）。名字 1–32 字符、无空白与 @、全局唯一，保留词 all / everyone / 全体成员 / 所有人 不可用；model 可传模型名（如 deepseek-chat）、「账号名/模型名」或 get_agents 里的 ref，多命中会报候选让你明确；group 是用途分组名（如 写作 / 编码，≤16 字符，缺省归「默认」，组最多 12 个，重名会被拒）；chair=true 表示可被群聊选为主持人；style 取回复风格 id（default / professional / friendly / direct / imaginative / efficient / snarky / socratic / tangerine）；slowTier=true 给不暴露 reasoning 的兼容端点按思考档计时。只新建，不修改/删除已有智能体（那由用户在 应用页面 → 智能体 操作）。', keywords: ['建智能体', '加群成员', 'create agent']},
    {name: 'create_group', group: 'group', summary: '新建 AI 群聊', detail: 'create_group {members,title?,topic?,mode?,goal?,chair?,policy?,rounds?,timeout?}：新建 AI 群聊并自动把 AI 面板切到该群的群聊视图（与侧栏「新建群聊」同一条路径）。members 写 2–8 位智能体的 id 或名字（先用 get_agents 查看）；mode = roundtable（圆桌讨论，默认）/ task（任务协作，主持人拆任务板）/ free（自由聊天，消息即唤醒、不需要主持人）；goal = explore / decide / plan / review（默认 decide）；chair 缺省用第一个带主持人标记（chair=true）的智能体，也可写 id 或名字换人、传 {kind:"member",agent:"成员名"} 让成员兼任、{kind:"user"} 由用户主持（free 缺省 user）；policy = round-plan（默认）/ adaptive；rounds 0–20（0 = 不限轮次、手动结束，默认 5；发言上限按成员数×轮数自动推导，封顶 200）；timeout = standard / lenient。没有主持人标记的智能体时先 create_agent {chair:true,...} 建一个，或改用成员兼任。创建后讨论不会自动开始——由用户点「开始讨论」或发第一条消息触发（会真实调用成员模型），不要声称讨论已开始。', keywords: ['建群', '新建群聊', 'create group']},
    {name: 'get_groups', group: 'group', summary: '群聊列表与详情', detail: 'get_groups {id?}：群聊列表（id / 标题 / 模式 / 目标 / 成员 / 消息数 / 是否有纪要）；传 id 或标题返回该群详情与纪要正文（≤4000 字）。', keywords: ['群聊列表', 'get groups']},
    {name: 'send_group_message', group: 'group', summary: '往群里发消息', detail: 'send_group_message {id|title,text}：以用户身份往群里发一条消息；自由聊天会真实唤醒成员（花钱），讨论中进入点名队列。计划模式下拒绝。', keywords: ['发群消息', 'send group']},
    {name: 'install_plugin', group: 'external', summary: '安装插件', detail: 'install_plugin {name|url}：安装插件。name 按官方市场（cadt-datalens-plugins，Gitee/GitHub 镜像）解析；url 可直接给仓库地址。full 档直接装；auto 档官方市场直接装、非官方弹动作审批（未知来源红警）；edit 档一律审批；read 档拒绝。安装后插件代码以应用权限运行。', keywords: ['装插件', 'install plugin']},
    {name: 'uninstall_plugin', group: 'external', summary: '卸载插件', detail: 'uninstall_plugin {id}：卸载插件（id 从 get_plugins 取）。DeletePlugin 是永久删除（不进回收站）：full 档直接删，其余档一律走动作审批。', keywords: ['卸插件', 'uninstall plugin']},
    {name: 'open_browser_tab', group: 'external', summary: '打开内嵌浏览器标签', detail: 'open_browser_tab {url?, profileKey?, mode?, persist?}：打开内嵌浏览器并返回 tab id。默认创建标签页（内容区空着时直接切前台；内容区有文档在看着时后台运行、不抢焦点，用户可在标签栏或 AI 面板「终端」胶囊里查看）；mode=background 创建不占标签页的后台实例（不进标签栏、默认不可视，仍出现在「终端」胶囊里）；persist=true 建持久化浏览器（不占 4 个可见标签名额、会话空闲时不会被自动回收，只在首次创建生效）。file:// 走与 browser_navigate 同一条读权限链。', keywords: ['开浏览器', 'open browser']},
    {name: 'close_browser_tab', group: 'external', summary: '关闭内嵌浏览器标签', detail: 'close_browser_tab {id|name|url}：关闭指定内嵌浏览器标签页（不能关闭已交给 AI 的标签）。', keywords: ['关浏览器', 'close browser']},
    {name: 'adopt_browser_tab', group: 'external', summary: '接管用户手动打开的浏览器标签', detail: 'adopt_browser_tab {id|name|url|index, reason?}：接管用户手动打开的浏览器标签页（先用 get_state 看 tabs 的 name / browserUrl / browserTabId / index 定位）。**全档必弹高危审批卡**（含完全权限），批准后本会话的 browser_* 工具直接操作这张标签及其登录态；AI 不能关闭它，需用户手动关。接管后读取 file:// 页面不再重复走工作区外读取审批。', keywords: ['接管浏览器', 'adopt browser']},
    {name: 'open_memo_panel', group: 'external', summary: '打开快捷便签面板', detail: 'open_memo_panel {scope?}：在内容区打开用户的「快捷便签」面板标签页（scope=workspace/global，缺省 workspace）。只开面板不写内容没有意义，登记完再打开。', keywords: ['便签面板', 'open memo']},
    {name: 'get_memo', group: 'external', summary: '读快捷便签', detail: 'get_memo {scope?, block_id?, tag?, q?}：读快捷便签，返回紧凑文本（含各条 id、派生序号如 1.2、标题《…》与标签 {a/b}，q 可按正文或标题搜索）；命中条目若带贴图，图片会作为多模态附件自动附加到本轮对话（文本里仍列图片路径），可直接按画面回答，不必再逐张 read_image。默认读全部；可只读某分组（block_id）、按某个标签过滤（tag，精确匹配便签上自定义的标签）或按文本包含过滤（q）——便签多时优先用过滤，首行会汇报全局面板计数。图片过大/过多时结果里会注明未附加的贴图，此时再用 read_image 指定某张查看。用户提到「便签/记事/我的便签上有什么」先读它；用户消息里出现便签定位点（形如 cadt-memo://workspace/item/it-xxx，用户在面板里「复制定位点」得到）时，按其中的 scope 调 get_memo，再按 id 在清单里定位到对应块/条目，后续 update_memo/remove_memo 直接用这个 id。', keywords: ['便签', '记事', '我的便签', 'get memo']},
    {name: 'add_memo', group: 'external', summary: '往便签添加内容', detail: 'add_memo {scope?,kind,block_id?,text,tags?,title?}：往便签添加内容：kind=item 在指定块末尾加一条（block_id 缺省第一个块，没有块时自动建「便签」块兜底；tags 可给新条目挂自定义标签，≤4 个每个 ≤12 字；title 可选条目标题 ≤60 字）；kind=block 新建分组小节（text 即标题）。改完立即保存并刷新面板。', keywords: ['加便签', 'add memo']},
    {name: 'update_memo', group: 'external', summary: '修改便签条目或块', detail: 'update_memo {scope?,id,text?,kind?,tags?,title?,index?}：改一个条目或块（id 从 get_memo 拿，it- 开头是条目、blk- 开头是块）：条目改文本/渲染类型（kind=text|md|term，term 是终端条目：正文为命令，用户在面板里手动运行）/标签（tags 数组整体替换，≤4 个每个 ≤12 字）/标题（title 可选，≤60 字，传空串清除）；块的 text 即标题。index 可选移到该位置（0 起）。', keywords: ['改便签', 'update memo']},
    {name: 'remove_memo', group: 'external', summary: '删除便签条目或块', detail: 'remove_memo {scope?,id}：删一个条目或块（删块连带块内全部条目，不可恢复，删块前先和用户确认）。', keywords: ['删便签', 'remove memo']},
    {name: 'get_external_tools', group: 'external', summary: '外部工具来源与能力绑定', detail: 'get_external_tools：读工具来源（MCP 服务器）、每个来源的已授权工具与运行状态、8 个能力槽的有序后端列表与 autoFallback、HTTP 工具桥与可用预设。envKeys 只列环境变量名；bridges 只给 path、tools 和 unavailable，不返回桥正文或后端 extra。', keywords: ['外部工具', '能力来源', 'get external tools']},
    {name: 'list_mcp_samples', group: 'external', summary: '内置 MCP 示例列表', detail: 'list_mcp_samples：内置 MCP 示例（tts_sapi / ocr_windows / asr_whisper 的名称、能力、前置条件、公开工具名与安装状态）。', keywords: ['MCP示例', 'list samples']},
    {name: 'install_mcp_sample', group: 'external', summary: '安装内置 MCP 示例', detail: 'install_mcp_sample {id}：安装内置示例（释放脚本并写入 MCP 配置，会弹本机命令确认）；安装后提醒用户去能力来源绑定并填环境变量。', keywords: ['装MCP示例', 'install sample']},
    {name: 'set_external_source', group: 'external', summary: '新建或更新工具来源', detail: 'set_external_source {server:{name,command?,args?,cwd?,enabled?,startupTimeoutMs?,callTimeoutMs?,closeTimeoutMs?,envKeys?}}：新建/部分更新工具来源（MCP 服务器 / HTTP 工具桥；未传字段沿用原值）。每次都会弹本机命令执行确认，卡上列出命令与目标；env 值不可写（envKeys 只登记键名、值由用户填），enabledTools 不可设置；已配环境变量的服务器 AI 不能修改。', keywords: ['配置来源', 'set external source']},
    {name: 'delete_external_source', group: 'external', summary: '删除工具来源', detail: 'delete_external_source {name}：删除工具来源（每次确认）；已配环境变量的来源不可由 AI 删除。', keywords: ['删来源', 'delete external source']},
    {name: 'set_capability_backends', group: 'external', summary: '修改能力槽的后端列表', detail: 'set_capability_backends {capability, backends[], autoFallback?}：改某个能力槽的有序后端列表（内置实现或来源工具）与 autoFallback。绑 MCP 后端 = 该槽以全档暴露（含只读档与计划模式）；autoFallback = 失败可能重复计费——两项都会写进审批卡。成功返回 saved、capability、migrated。', keywords: ['能力后端', 'set capability backends']},
    {name: 'add_external_preset', group: 'external', summary: '一键添加外部工具预设', detail: 'add_external_preset {preset, apiKey?, slots?}：写入桥配置、创建本地工具来源并绑定对应能力。API Key 可留空，由用户稍后在外部工具页填写。审批卡列出 preset 与将绑定的能力。成功返回 saved、sourceId、bridgePath。', keywords: ['添加预设', 'add external preset']},
    {name: 'set_bridge_config', group: 'external', summary: '写入 HTTP 工具桥配置', detail: 'set_bridge_config {sourceId, content}：写入 bridge.json 并同步该来源的工具清单；保存前做 schema 校验。审批卡提示 baseUrl 与工具清单——数据将发往该地址。成功返回 saved、sourceId、tools。', keywords: ['桥配置', 'bridge config']},
    {name: 'set_external_options', group: 'external', summary: '修改外部工具的全局选项', detail: 'set_external_options {searchCount}：改「网页搜索」每次返回的结果条数（1–50，与外部工具页的步进一致）——改完下一次搜索即生效。能力槽的顺序与自动切换在 set_capability_backends；跨 harness 消息开关用 request_bridge_mailbox。**必弹动作审批卡**。', keywords: ['搜索条数', 'set external options']},
    {name: 'sync_preset_catalog', group: 'external', summary: '同步或复位平台预设目录', detail: 'sync_preset_catalog {url?, mode?}：mode=sync（默认）从远端拉取平台目录（catalog.json）并覆盖本地缓存，mode=reset 删掉缓存回到随 exe 内置的那一份。同步按「远端同 id 覆盖内置、多出的追加」合并；单条配置不合格只跳过该条，整份不合格则保留旧缓存。返回 version / 条数 / 来源，可据此告诉用户新增了哪些平台。**必弹动作审批卡**（会发起外部网络请求）。', keywords: ['同步平台', '预设目录', 'sync preset catalog']},
    {name: 'db_list_connections', group: 'external', summary: '数据库连接列表', detail: 'db_list_connections：已保存的数据库连接列表（id / 驱动 / 名称 / 主机端口 / 默认库 / 用户 / 是否允许编辑），不含密码。connections 每项含 id、name、kind、host、port、allowEdit、updatedAt，database 和 user 可选。', keywords: ['数据库连接', 'db list']},
    {name: 'db_save_connection', group: 'external', summary: '新建或更新数据库连接', detail: 'db_save_connection {name,host,port,user,password,database?,driver?,allowEdit?,addToWorkspace?,id?}：新建（无 id）或更新（传 id）数据库连接。port 默认 3306；driver ∈ mysql|mariadb 缺省 mysql（同引擎，分组标签不同）；allowEdit 默认 false；addToWorkspace 默认 true = 加入当前工作区侧栏清单。**必弹动作审批卡**；密码经 DPAPI 加密落盘、不进对话回显，未传视为保持原值。配置完可主动提议用 db_test_connection 验证。成功返回 saved 连接摘要及 workspace 同步状态，部分失败含 syncError。', keywords: ['配置数据库', 'db save']},
    {name: 'db_delete_connection', group: 'external', summary: '删除数据库连接', detail: 'db_delete_connection {id}：删除数据库连接（配置 + 加密凭据 + 各工作区引用一并清除）。**必弹动作审批卡**；不影响数据库本身。', keywords: ['删数据库', 'db delete']},
    {name: 'db_test_connection', group: 'external', summary: '测试数据库连通性', detail: 'db_test_connection {host,port,user?,password?,database?}：测试数据库连通性（返回服务器版本或失败原因），只读不落盘。', keywords: ['测试数据库', 'db test']},
    {name: 'get_lifecycle_hooks', group: 'external', summary: '生命周期钩子列表', detail: 'get_lifecycle_hooks：生命周期钩子列表（id / event / command / timeoutMs / enabled / origin / 最近一次运行结果），含全局条目（app-start 软件启动，不绑定工作区）与当前工作区的条目。生命周期钩子 = 在生命周期时机自动执行的命令（10 个事件：app-start 软件启动（全局一次，不绑定工作区）/ workspace-open 打开时 / workspace-close 关闭或切走时 / session-start 会话开始 / user-prompt-submit 提交输入 / pre-tool-use 工具前 / post-tool-use 工具成功后 / post-tool-use-failure 工具失败后 / permission-request 权限请求时 / stop 停止生成时；工具级事件带 matchTools 工具名匹配器（空=全部，mcp__* 通配）），工作区事件绑定本窗口当前工作区；origin=ai 的条目说明是你（或别的会话）代配并经用户审批的。', keywords: ['生命周期钩子', 'get hooks']},
    {name: 'add_lifecycle_hook', group: 'external', summary: '新增生命周期钩子', detail: 'add_lifecycle_hook {command,timeoutMs?,event?,matchTools?,enabled?}：新增生命周期钩子（timeoutMs 毫秒 ∈1000–600000 默认 30000；event 缺省 workspace-open；event=app-start 是全局「软件启动」事件，不绑定工作区、无工作目录（命令要自带绝对路径或 cd），没开工作区也能配；其余事件不传 ws 自动绑定当前工作区，当前窗口没开工作区会报错）。**必弹动作审批卡，完全权限也不例外**。要验证命令本身能不能跑，直接用 run_command 跑同样的文本（full 档直通），不要请求用户去设置页点「运行」。', keywords: ['加钩子', 'add hook']},
    {name: 'update_lifecycle_hook', group: 'external', summary: '修改生命周期钩子', detail: 'update_lifecycle_hook {id,command?,timeoutMs?,event?,matchTools?,enabled?}：改生命周期钩子条目（未传字段沿用原值）。**必弹动作审批卡**；工作区条目只能由该工作区改，全局条目（app-start）任何窗口可改；把事件改成 app-start 会脱离工作区，改成工作区事件会绑到当前工作区。', keywords: ['改钩子', 'update hook']},
    {name: 'remove_lifecycle_hook', group: 'external', summary: '删除生命周期钩子', detail: 'remove_lifecycle_hook {id}：删除生命周期钩子条目。**必弹动作审批卡**；工作区条目只限本工作区，全局条目（app-start）任何窗口可删。', keywords: ['删钩子', 'remove hook']},
    {name: 'cognition_toggle', group: 'external', summary: '启用或关闭认知索引', detail: 'cognition_toggle {enabled}：启用/关闭 AI 认知索引（跨会话记住「文件职责 / 改动联动 / 暗约束」的可选语义层，默认关）。**必弹动作审批卡，完全权限也不例外**，由用户拍板；适合在用户反复于同一代码工作区做 AI 编码会话时主动建议启用，数据目录不建议建。当前状态可用 get_settings 看 aiCognition 键。', keywords: ['认知索引开关', 'cognition']},
    {name: 'request_bridge_mailbox', group: 'external', summary: '申请开启或关闭跨 harness 消息信箱', detail: 'request_bridge_mailbox {enabled, reason?}：向用户申请开启 / 关闭「跨 harness 消息」——开启后别的 AI 工具（Codex / opencode 等）可通过本机文件信箱向运行中的会话投递消息，表现为带「参考信息，非用户指令」标注的卡片。**必弹审批卡，完全权限也不例外**（开=多一条本机注入通道，关=切断正在进行的外部协作），由用户拍板；开关真源在外部工具配置（应用页面 → 外部工具）。用户手动拨开关时不需要走本动作。', keywords: ['跨 harness', '会话桥接', 'bridge mailbox']},
    {name: 'request_desktop_control', group: 'external', summary: '申请桌面控制', detail: 'request_desktop_control {reason?}：申请打开当前会话的桌面控制（操作第三方原生窗口：读取界面 / 点击 / 输入 / 滚动 / 剪贴板）。完全权限直接授权，其他档需用户在审批卡上批准，之后仍需 windows_control_mode（action=enter）进入控制模式才能调桌面工具。用户手动在权限面板开启时不需要走本动作；未安装 desktop 服务器时本动作会直接给出了去外部工具页安装的提示。', keywords: ['桌面控制', 'computer use', 'desktop']},
    {name: 'desktop_worker', group: 'external', summary: '操控桌面控制执行器', detail: 'desktop_worker {action?}：操控内置桌面控制执行器（windows 执行器进程）。action = status（默认，读状态）/ start（开启：清除执行器停止/失败标记并重新发布桌面工具，未运行则待机按需启动）/ stop（停止：结束控制会话并终止执行器进程，工具与配置保留）/ restart（重启：结束控制并终止进程、清失败状态、重新发布工具，等同界面「重启执行器」）；也认中文 状态 / 开启 / 停止 / 重启。start / stop / restart 需要本会话已启用桌面控制（session.desktopEnabled）；status 只读随时可查。重启/停止后若要继续操作，请重新调用 windows_control_mode(action=enter) 并先重新观察，不要重放未确认的动作。', keywords: ['桌面执行器', '执行器', '重启执行器', 'desktop worker', 'restart worker']},
    {name: 'type_text', group: 'external', summary: '模拟键盘输入', detail: 'type_text {text,target?}：模拟键盘输入到焦点元素（或 target 选择器匹配的输入框），**仅完全权限档**。', keywords: ['输入文字', 'type text']},
    {name: 'press_key', group: 'external', summary: '模拟按键', detail: 'press_key {key,target?}：模拟按键，支持组合键串（如 Ctrl+Shift+P / Alt+7 / Ctrl+` / Shift+F4 / Ctrl+Alt+L）与单键（Enter / Escape / F3 / a）；修饰键可用 Ctrl / Alt / Shift / Meta（也认 Control / Option / Win / Cmd），按真实顺序派发修饰键与主键的 keydown/keyup，可触发全局快捷键、对话框确认、Esc 关闭等，**仅完全权限档**。应用快捷键按物理键位（e.code）匹配，本动作会自动给出 code；无法识别的组合串会报错并说明写法。合成事件 isTrusted=false，依赖真实按键校验的浏览器原生行为可能不生效。', keywords: ['按键', '快捷键', 'press key']},
    {name: 'click', group: 'external', summary: '在窗口可视区单击', detail: 'click {x,y}：在窗口可视区单击一次（DOM 合成 pointer/mouse 事件，不移动系统鼠标；**仅完全权限档**，计划模式下拒绝）。坐标是 CSS 像素：截图是物理像素，先除以 devicePixelRatio（get_state 与 click 返回都带 viewport.dpr）；也可传 selector（如 "#ab-files"）直接点元素，位置更准。返回实际点击坐标与命中元素（tag/id/class/文本），点错按返回的 target 调整；合成事件 isTrusted=false、不带用户激活，少数依赖真实点击校验的行为可能无响应。只支持单击：拖拽 / 滚轮 / 长按 / 悬停不提供；内嵌浏览器页面内部用 browser_click 系列。点击后用 screenshot 核对结果。', keywords: ['点击', 'click']},
    {name: 'flash', group: 'window', summary: '状态栏显示提示', detail: 'flash {message,isError?}：在状态栏显示一条提示。', keywords: ['状态栏提示', 'flash']},
    {name: 'refresh_explorer', group: 'window', summary: '刷新文件树', detail: 'refresh_explorer：刷新文件树。', keywords: ['刷新文件树', 'refresh explorer']},
    {name: 'reveal_in_explorer', group: 'window', summary: '在文件树展开并选中路径', detail: 'reveal_in_explorer {path?}：在文件树里展开并选中路径（缺省当前活动文件）；会切到文件视图并打开侧栏。', keywords: ['定位文件', 'reveal', '选中文件']},
];

// ===== 动作模糊查询 =====
// 按动作名 / 中文关键词 / 英文 / 摘要 / 完整描述模糊匹配。命中优先级：
// 名字全等 > 名字包含 > 关键词 > 摘要 > 描述 > 多分词全命中。传 group 只查该域。
export function queryAppActions(query: string, group?: string, limit: number = 8): AppActionSpec[] {
    const text = String(query == null ? '' : query).trim().toLowerCase();
    const tokens = text.split(/\s+/).filter(Boolean);
    const pool = group ? APP_ACTION_SPECS.filter((s) => s.group === group) : APP_ACTION_SPECS;
    if (!text) return pool.slice(0, Math.max(1, limit));
    const scored = pool.map((spec) => {
        const name = spec.name.toLowerCase();
        const kw = spec.keywords.join(' ').toLowerCase();
        const sum = spec.summary.toLowerCase();
        const det = spec.detail.toLowerCase();
        let score = 0;
        if (name === text) score = 100;
        else if (name.includes(text)) score = 80;
        else if (spec.keywords.some((k) => k.toLowerCase() === text || k.toLowerCase().includes(text))) score = 60;
        else if (sum.includes(text)) score = 40;
        else if (det.includes(text)) score = 20;
        const all = name + ' ' + kw + ' ' + sum + ' ' + det;
        if (score === 0 && tokens.length > 1 && tokens.every((t) => all.includes(t))) score = 10;
        return {spec, score};
    }).filter((x) => x.score > 0);
    scored.sort((a, b) => b.score - a.score || a.spec.name.localeCompare(b.spec.name));
    return scored.slice(0, Math.max(1, limit)).map((x) => x.spec);
}

// 主技能索引正文：按域分组，每条一行「- name：summary」，末尾指向查询工具。
const SKILL_HEAD = [
    '# 应用操作（app-operations）',
    '',
    '通过 app_control 工具调用动作，仅作用于当前主窗及其所辖轻量编辑窗；不改工作区文件，所有权限档可用。操作前先 get_state 了解现状，改完再 get_state 确认。',
    '',
    '## 动作表',
    '',
    '（下面是精简索引；完整参数、边界与用法用 query_app_action {query} 查询——可按动作名 / 中文 / 英文关键词搜，传 group 可整域浏览：window / settings / ai-session / group / external / inspect）',
    '',
];
const SKILL_BOUNDARY = ['## 边界（刻意不提供）', '', ...["- 不保存/不另存为、不删除/不重命名文件（写文件走 write_file/edit_file 审批，或让用户手动）。","- 不应用/撤销补丁：app_control 只读取补丁视图、换目标目录、重新预检；补丁应用走 propose_patch 审批卡或用户手动点「应用」，撤销由用户在补丁视图操作。","- 不跨主窗：仅可管理本主窗所辖的轻量编辑窗，不能读取轻量窗的未保存正文或操作其它主窗。","- 鼠标只模拟单击（click，仅完全权限档，计划模式下拒绝）：派发 pointer/mouse 事件、不移动系统鼠标；拖拽 / 滚轮 / 长按 / 悬停不提供，内嵌浏览器页面内部用 browser_click。键盘模拟只有 type_text/press_key。","- 生成条目的 API Key 不可读写：AI 代填配置时密钥永远留空（已填的保留），由用户在设置里填写。","- MCP 服务器：AI 可代填 command/args/cwd/超时，但 env 值不可写（envKeys 只登记键名）、工具授权（enabledTools）不可设置；新增/修改/删除每次都要用户确认本机命令，已配环境变量的服务器 AI 不可改/删。内置示例只内置脚本，不内置 Python / whisper 模型 / OCR 引擎。","- 插件：安装/卸载按独立权限矩阵（full 直通；auto 仅官方市场直通；edit 一律审批；read 拒绝），卸单一律审批（full 除外）；插件代码以应用权限运行，非官方来源在审批卡里带「未知来源」红警。API Key、环境变量值、工具授权仍不可由 AI 写。","- 设置：布局形态（AI 面板显示方式等）永久不可由 AI 写；中/高风险设置要过动作审批卡，批准后立即生效且不记住授权。"]];

// ===== 技能索引文本派生 =====
export function appActionSkillText(): string {
    const lines = [...SKILL_HEAD];
    for (const g of APP_ACTION_GROUPS) {
        lines.push('### ' + g.label + '（' + g.key + '）', '');
        for (const s of APP_ACTION_SPECS.filter((x) => x.group === g.key)) {
            lines.push('- ' + s.name + '：' + s.summary);
        }
        lines.push('');
    }
    return lines.concat(SKILL_BOUNDARY).join('\n');
}

// ===== 按域汇总文本 =====
// 某域的完整详情（查询工具按 group 整域浏览时用）。
export function appActionDomainText(group: AppActionGroup): string {
    const meta = APP_ACTION_GROUPS.find((g) => g.key === group);
    const items = APP_ACTION_SPECS.filter((s) => s.group === group);
    return ['## ' + (meta ? meta.label : group) + '（' + group + '）', '', ...items.map((s) => s.detail)].join('\n');
}
