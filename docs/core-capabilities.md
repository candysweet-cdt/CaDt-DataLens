# core 通用能力清单：写新代码前先查这里

> 2026-11-23 两轮代码收敛后建立。目的：把「通用能力该放哪、禁止重复形态」写成一张可查的表，配合护栏测试（见下）把「靠人记得」变成「机制兜底」。
>
> **使用约定**：写任何工具函数前先扫一眼这张表——如果 core 已有，直接 import，不要再写一份。新增通用能力时，先建 core 模块 + 测试，再把本表对应行补上。

## 已有通用能力（写新代码前先查）

| 能力 | 唯一来源 | 何时用 | 禁止的重复形态 |
|---|---|---|---|
| HTML 转义 | `core/escape.ts` `escapeHtml` | 拼 `innerHTML` 的文本/属性，5 实体全转 | 业务模块里再写 `function escapeHtml`（护栏 `utility-duplication-guard` 拦） |
| 字节/时间人可读 | `core/humanize.ts` `formatBytes` / `formatFullTime` / `relativeTime` | 体积、时长、相对时间展示 | 局部 `formatBytes`/`humanBytes`/`aiFormatBytes`/`relativeTime` 实现（委托包装可保留旧名） |
| 色值人可读 | `core/humanize.ts` `formatColorHex` / `formatColorRgb`（2026-12-20 从取色器下沉） | 像素色值的 `#RRGGBB` / `rgb(r, g, b)` 展示——取色器（`editor/tools/image-pick.ts` 转调）与截图放大镜共用 | 业务模块里再写 `formatColorHex`；截图域不能为此跨域 import `editor/` |
| 画布 / Blob 编码 | `core/image-clipboard.ts` `canvasToPngBlob` / `blobToDataURL` / `blobToPngBlob`（2026-12-20 补前两个） | 把画布编码成 PNG Blob、把 Blob 读成 data URL 交给绑定（截图导出） | 局部再包一层 `canvas.toBlob` Promise 或手写 `FileReader.readAsDataURL` |
| 图标 | `core/icons.ts` `iconSvg` | 所有通用 UI 图标 | 内联 `<svg>`、局部图标表、MDL2 码位（`icon-guard` 拦） |
| 表单控件 | `core/ui/form-controls.ts` `createSwitch/createCheckbox/createSelect/createInput/createTextarea/createNumber/createSlider/createPathInput` | 动态创建控件（数字步进 / 滑杆含 segments 分段 / 路径+浏览按钮） | 裸 `<input>/<select>/<textarea>`（`form-controls-factory` 拦） |
| 弹层注册 | `core/ui/public.ts` `attachDismissibleLayer`（新代码一律走这个门面，2026-12-20；`core/ui/overlay-stack.ts` 的 `overlayStack.open` 是它的实现，存量文件直接 import） | 对话框/模态/popover/菜单/灯箱 | 自挂全局 Esc 监听（`overlay-esc-guard` 拦）；自挂 document 外点关闭监听（`outside-click-guard` 拦）；**新代码深引 `core/ui/*` 实现文件**（ui-scan 的 deep-import 口径：UI 债务是多重集，存量有预算、新增即红） |
| 浮层定位 | `core/ui/popover-position.ts` `placePopover` | 锚点浮层的视口钳制/翻转 | 局部手写 `Math.max(8, Math.min(rect.left, ...))` |
| 对话框拖动 | `core/ui/dialog-drag.ts` `createDialogDrag` | 对话框头部拖动 | 埋在某个业务模块里的 `startDialogDrag` |
| 拖拽排序 | `core/ui/drag-reorder.ts` `createDragReorder` | 列表 / 标签条的拖动重排（起拖快照几何、drop 消费意图、边缘自动滚动；同尺寸用 shift 让位，尺寸不一的用 line 插入线） | 各域手写 dragstart/dragover/drop + margin 让位 + 用实时 `getBoundingClientRect()` 判定落点（让位动画会把目标从指针下推开，造成抖动与错位） |
| DOM 工厂 | `core/dom.ts` `el` | 建元素+类名+文本 | 局部 `function el(tag, cls, text)`（及其任意变体：标签名来自第一个形参即算，护栏 `utility-duplication-guard` 的结构性判定拦；别名导入写 `import {el as domEl}` 就行） |
| 短 id | `core/id.ts` `newId` / `randomIdSuffix` | 会话/书签/抽屉等短 id | `Date.now().toString(36) + Math.random()...` 手拼 |
| JSON 容错解析 | `core/json/json-safe.ts` `parseJson` | 读 localStorage/磁盘 JSON，失败回 fallback | `try { JSON.parse(x \|\| '[]') } catch {}` 内联 |
| localStorage 读写 | `core/kv-store.ts` `kvGet/kvSet/kvGetJson/kvSetJson/kvRemove` | 键值持久化（不认识业务 key） | 散落的 try/catch 读写（settings 三条同步通道除外） |
| 持久化键名 | `core/storage-keys.ts` 键名常量 + `draftLSKey/wsDraftLSKey/windowSessionKeyOf/schedFireKey` | 任何 localStorage / 快照键的**定义**与拼接 | 业务模块里写字面量键或自己拼前缀（护栏 `storage-key-guard` 拦）；camelCase 的**设置字段**不是键，不进这里 |
| 文本剪贴板 | `core/clipboard.ts` `copyTextToClipboard` | 复制文本（先 Go 绑定后 Web API） | 局部 `copyText` / 裸 `navigator.clipboard.writeText` |
| 路径归一 / 比较 | `core/path-key.ts` `legacyPathKey` / `fsPathEquals` / `fsPathContains` / `relativeToFsRoot` | 文件系统路径的 key 生成、相等判断、目录段包含、求相对路径 | 内联 `replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase()`；手写 `startsWith(root + '/')`（护栏 `path-key-guard` 拦） |
| 窗口模式 / 会话根判定 | `core/root-scope.ts` `isMultiWorkspace` / `sessionHasWorkspace` | 判断单/多工作区窗口、会话是否有工作区归属（三态） | 直接读 `window.__harnessWindow`（护栏 `root-scope-guard` 拦） |
| 会话状态判定 | `ai/session/ai-session-scope.ts` `isArchived/isSideChat/isUnboundSession/isWorkspaceEligibleSession` | 单个维度的会话谓词（归档 / 支线 / 不绑工作区 / 可作候选） | 手写 `isTransientSession(x) \|\| isNoWorkspaceSession(x)`、裸真值判 `archivedAt` / `sideOf` |
| 会话忙 / 起轮门禁 | `ai/session/ai-session-scope.ts` `createSessionBusyProbe` / `canStartTurn` / `canSendMessage` | 任何「这个会话忙不忙 / 现在能不能起一轮 / 发送按钮该不该禁用」 | 手写 `streamOf(id) \|\| compactOf(id)`；四处各写一套发送门禁（UI / 内核 / 编辑重发 / 队列冲刷口径必须同源） |
| 附件 → 起轮载荷分组 | `ai/chat/ai-quote.ts` `groupAttachmentsForTurn` | 把附件拆成 `images` / `videos` / `texts`（媒体分组、引用与 null 不进文本附件），喂给 `startSessionTurn` | 手动发送 / 排队冲刷 / 原地编辑各写一份 `filter(kind === 'image')` 分组（2026-11-27 收口，护栏 `ai-quote.test.ts`） |
| 可过滤下拉 | `core/ui/combo-select.ts` `createComboSelect` | 输入过滤 + 候选面板的 combobox（过滤复用 `core/ui/completion.ts` 的 `scoreMatch`、副标题降权；面板 body 挂载 + placePopover；外点/Esc 归 overlay-stack） | 复制 settings-select 的 Portal DOM、自挂外点/Esc 监听、再写一份过滤打分 |
| 胶囊徽标 | `core/ui/badge.ts` `createBadge` | 五档语义色小标记（`.mi-badge` + tone 类，基类即 accent 档） | 新写一份同形异名徽标 CSS 类；业务代码手拼 `mi-badge` 加色值 |
| 单选分段控件 | `core/ui/segmented-control.ts` `createSegmentedControl` | 二/多选一的视图或模式切换（中性浮起滑块、可选图标/徽标、tabs/radio 语义、键盘导航） | 各域自绘 `seg/segment` 按钮组、手写 active 切换与滑块动画；文档标签页、菜单、独立开关不在此列 |
| 空状态占位 | `core/ui/empty-state.ts` `renderEmptyState` | 「无会话/无文件/无结果/无记录」占位（icon 圈 + 标题 + 提示 + 可选动作按钮） | 各域手绘空态 DOM、新写一份 empty 样式类 |
| 进度条 | `core/ui/progress.ts` `createProgressBar` | 轨道 + 填充的完成度条（0–100 钳制、同值不重排、同步 `aria-valuenow`；标签文案与行布局留给调用方自拼） | 各域再写一套 track/fill 的空 div 并手改 `style.width`（批量转换、桌面安装进度与更新下载已收编。阅读模式的 `.rd-progress-*` 不算重复：它吃阅读模式专属配色、轨道还能点击跳转，是另一种东西） |
| 网页元素拾取脚本 | `editor/views/browser-element-pick-script.ts` `buildPickScript` / `buildPollScript` | 内置浏览器的拾取态（高亮框 + 信息卡 + iframe/shadow 深入 + 多选/框选 + `postMessage` 回传） | 另写一份注入脚本；改回传前缀却不同步 `internal/browser/browser_pick_windows.go` 与测试 |
| 拾取载荷归一化 | `ai/chat/ai-element-attachment.ts` `normalizeElementPayload` / `elementAttachmentOf` | 页面 → 模型边界的白名单重建（字段截断、picks ≤8、本地/外部站点提示） | 把页面的 `postMessage` 对象直接塞进附件或 `<element_reference>` |
| 活 HTML 卡片（沙箱 iframe） | `core/render/widget-live.ts` `buildLiveSrcdoc` / `stripLinkHints` / `mountLiveHtml`（CSP 与 CDN 白名单在 `core/render/visual-spec.ts` 的 `liveHtmlCsp` / `LIVE_HTML_CDN`） | 让 AI 输出的 HTML 跑脚本：源码原样进 `sandbox="allow-scripts"` 的 srcdoc iframe，CSP meta 是文档第一个元素；只在可见时挂载。`stripLinkHints` 剥掉 CSP 管不到的资源提示（`prerender` / `preconnect` / `dns-prefetch`）与 `<meta http-equiv>`，用 DOMParser 而不是正则 | 自己拼 `iframe.srcdoc`、自写 CSP meta、自挂 `message` 监听收卡片消息、用正则剥 `<link>`（会被 `<link/href=…>` 绕过）；`html` 围栏必须经 `enhanceWidgets` 进这条管线（Go 侧 `internal/runtimeguard` 是 `/wails/runtime` 的版本无关边界，2026-12-20） |
| 卡片内主题样式 | `core/render/visual-spec.ts` `liveThemeCss` | 给不透明源的 iframe 文档注入主题：把 SHADOW_STYLE 引用到的变量按计算样式读出来（`var()` 已展开，带 `color-scheme`），`:host` 改写为 `:root` | 另抄一份色板、在 iframe 里读宿主 CSS 变量（继承不过去） |
| 可视化卡片取图 / 滚动拼接截图 | `core/render/widget-image.ts` `widgetImageBlob` / `svgImageBlob` · `core/render/widget.ts` `widgetSvgSource` · `core/render/scroll-capture.ts` `captureScrolled` | 右键「复制为图像」的取图口径：拿得到 SVG 的卡片（静态 svg / 引擎产物 / 动态卡快照）经 `svgToDataUrl` 矢量光栅化（2 倍、长边与总像素封顶、垫当前背景色）；活 HTML 卡 / 图集 / 静态 html 卡走窗口区域截图（后端 `CaptureAppScreenshotRegion`），比可截带高的由 `captureScrolled` 滚动拼接成整图（物理像素对齐、落位留 2 行余量防吸附缺行、结束还原滚动位置；`suspend` / `resume` 用来暂停宿主里会跟滚动对着干的逻辑） | 自己 `drawImage` 拼 SVG、引入 `html2canvas` 一类的库、只截可见部分了事；跨源 iframe 的像素页面拿不到，只有后端窗口截图能截 |

## 语义相近但**不算**重复（别误合并）

- `ai/core/ai-persona.ts` 的 `escapeXmlText`、`bridge/memo/memo-docx.ts` 的 `escapeXml`：给模型/docx 的 XML 转义（只转 `& < >`），非 HTML innerHTML
- `plugin/context/plugin-context.ts` 的 `escapeAttr` / `escapeClosingTag`：插件上下文防注入，非 HTML
- `core/render/layout-render.ts` / `core/render/wordcloud-render.ts` 的 SVG 文本转义：图表产物
- `core/render/markdown.ts` 用的 `markdownRenderer.utils.escapeHtml`：markdown-it 自带，安全链的一部分
- `editor/structure/structure.ts` 的 `parseJson`：JSON 语法高亮 tokenizer，不是容错解析
- **路径归一的「同形不同义」（2026-11-26 普查确认，不要合并）**：
  - `ai/session/ai-session-scope.ts` 的 `normalizePath` / `workspaceKey`：解析 `.`/`..`、保留 scheme 与盘符；输出是 Go `WorkspaceBucketKey` 的 sha256 输入，改一字符就换磁盘分桶（有跨语言测试锁死）
  - `ai/security/ai-wipeguard.ts` 的 `normalizeWsKey`：UNC `//` 与 scheme 口径与上面**故意不同**，是 wipeguard per-root 状态表的 key
  - `ai/tools/ai-file-tools.ts` 的 `normalizeLocalFilePath` / `resolveWithinRoot`：安全边界，越界必须**拒绝**而非静默归一（`..` 语义与 `legacyPathKey` 相反）
  - `core/json/jsonpath.ts` 的 `jsonPathKey`：JSONPath 段转义（`['a\\b']`），与文件系统无关，只是形态像
  - `ai/settings/ai-cognition.ts` 的 `normalizeRelKey`、`ai/security/ai-permissions.ts` 的 `writeRuleSubject`：相对 key / glob subject，套绝对路径 key 会改变 `**` 匹配语义
- `shell/message-center.ts` 的局部 `relativeTime`：面板专用 `MM-DD HH:mm` 紧凑格式，与 core 口径不同（已加注释）
- `shell/palette/palette-model.ts` 的 `fuzzyScore`：命令面板口径（整串 > 任意位置 > 子序列 + 中文冒号组前缀拆分），服务全屏面板形态；与 `core/ui/completion.ts` 的 `scoreMatch`（前缀>驼峰>子串>fuzzy，锚点下拉用）**不要互并**（2026-11-28 全仓扫查确认）
- `core/ui/combo-select.ts` 的 `.fc-combo-empty`：下拉面板内一行轻提示，不是页面级空态——别换成 `renderEmptyState` 的大块占位（icon 圈放进窄面板反而突兀）
- 交互芯片（`.dbg-chip` / `.mcfg-chip` / `.ai-pill` / `.ai-paste-pill` 等，可点/可移除）与方形首字徽标（`.ws-project-badge` / `.pp-badge`，avatar 形态）：不是 `createBadge` 的语义色胶囊，勿收编
- AI 技能文档内嵌的 `.badge ok|no|warn`（`ai/core/ai-constants.ts`）：渲染给模型看的技能 HTML 文档，非应用 UI

## 护栏测试（新代码违反即红）

| 护栏 | 管什么 |
|---|---|
| `test/core/utility-duplication-guard.test.ts` | escapeHtml / formatBytes 只在 core 定义 |
| `test/core/outside-click-guard.test.ts` | document 级外点关闭走 overlayStack |
| `test/core/overlay-esc-guard.test.ts` | 全局 Esc 走 overlayStack |
| `test/core/icon-guard.test.ts` | 图标走 iconSvg |
| `test/core/form-controls-factory.test.ts` | 控件走 form-controls 工厂 |
| `test/core/test-manifest.test.ts` | 新测试必须登记进 `npm test` |
| `test/core/storage-key-guard.test.ts` | 持久化键名只在 `core/storage-keys.ts` 定义（同前缀但非键的字面量逐条登记原因，只减不增） |
| `test/core/backend-constants-parity.test.ts` | 前后端同一件事的阈值逐项相等（run_command 超时 / MCP 超时 / 补丁上限 / 会话读取 / DB 行数 / 快照节拍 / 视频 / search 分页） |
| `test/core/event-contract-guard.test.ts` | 事件契约双向对账：前端订阅的必须有发射方、Go 发射的必须有消费者（预留项逐条登记原因，有发射方后自动红） |

**基线规则**：存量豁免按文件计数，只允许调小、不许调大；新文件出现命中直接失败。想让护栏变绿的正确做法是**用对的 core 能力**，不是加豁免。
