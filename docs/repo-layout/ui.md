# 界面构成（UI Layout）

> 本文只讲**当前实际结构**：谁套着谁、有哪些开关类、加东西该加在哪。方案与沿革见 `docs/finished-plans/`，逐文件职责见 [frontend.md](frontend.md)。
>
> 全部布局状态集中在三个元素上：`#top-row`（两列关系）、`#ai-panel`（助手形态）、`#terminal-panel`（底部码头是否展开）。看懂这三个，界面就没有暗箱。

## 一、总览

### 1.1 结构图

![界面 DOM 层级结构](images/ui-structure.svg)

### 1.2 文字版

同一结构的纯文本版（便于 grep 与 diff，内容一致）：

```
#app                                flex column：头部 / 内容 / 状态栏
├── #toolbar                        菜单 · 文件名 · 面包屑 · 运行控件 · 窗口按钮
├── （弹层，见第四节）              tb-pop ×3 · find-bar · mask+panel ×6 · dialog-mask · enc-popover
├── #editor-wrap                    flex row
│   ├── #activity-bar               42px 竖条，15 个按钮（2 个默认隐藏）
│   └── #body-col                   flex column
│       ├── #top-row                flex row ← 布局状态机挂在这里
│       │   ├── #sidebar            264px，七块面板轮换
│       │   ├── #main-pane          内容区（flex column）
│       │   │   ├── #banner         提示条
│       │   │   └── #layer-host     三层互斥叠放（content-layer 裁决）
│       │   │       ├── #tabs-host  标签页与分栏树
│       │   │       ├── #welcome    零文档欢迎页
│       │   │       └── #reading-view  阅读模式
│       │   ├── #ai-dock-resize     拖宽手柄
│       │   └── #ai-panel           AI 面板（dock / fullscreen，float 走独立窗口）
│       ├── #terminal-resize        拖高手柄
│       └── #terminal-panel         底部码头，四视图共用
├── #onboarding-view                首次启动向导，与工作区互斥
└── #statusbar                      flex row
```

### 1.3 四条不变量（先读这四条）

1. **内容板块只有两个**：`#main-pane` 与 `#ai-panel`。侧栏是导航，底部码头是工具，都不是内容板块。
2. **`#layer-host` 里三层互斥叠放**（`#tabs-host` / `#welcome` / `#reading-view`），都使用 `position: absolute; inset: 0`。`editor/engine/content-layer.ts` 的 `set()` 管理内容层，`setOnboarding()` 切换独占工作区的首次启动向导。向导放在 `#app` 直属层。预留的 `#home-view` 收到 `null` 时会跳过。
3. **标签页系统在 `#tabs-host` 内部**：`.esplit`（分栏树）/ `.egroup`（一个标签组）。文件与"视图型虚拟标签页"都落在这里，类型表在 `core/tab-kinds.ts`。
4. **布局按"恰好两列可调"推导**：`编辑区宽 = #top-row 宽 − 面板宽 − 手柄宽`（`panel-factory.ts` 的 `editorPaneWidth()`）。**加第三列会推翻这条**，届时挤压/滞回收起几何要整套重算。

## 二、五个区域

### 2.1 活动栏 `#activity-bar`

宽 42px，`flex-direction: column`。按钮顺序与默认可见性：

| # | id | 提示 | 默认 |
| --- | --- | --- | --- |
| 1 | `ab-files` | 文件树 (Ctrl+B) | 显示 |
| 2 | `ab-git` | Git：变更列表 | 显示 |
| 3 | `ab-structure` | 结构 (Alt+7) | 显示 |
| 4 | `ab-app-pages` | 应用页面 | 显示 |
| 5 | `ab-database` | 数据库 | 显示 |
| 6 | `ab-maven` | Maven | **隐藏**（识别到 Maven 项目才出现） |
| 7 | `ab-memo` | 快捷便签面板 (Ctrl+Alt+T) | 显示 |
| — | `ab-sep` | 分隔线 | — |
| 8 | `ab-ai` | AI 助手 (Alt+9) | 显示 |
| 9 | `ab-chats` | AI 会话 (Alt+8) | 显示 |
| 10 | `ab-more` | 视图与工具窗口 | 显示 |
| — | `ab-sep` | 分隔线 | — |
| 11 | `ab-debug` | 调试控制台 (F12) | **隐藏**（开发者模式） |
| 12 | `ab-terminal` | 终端 (Alt+F12) | 显示 |
| 13 | `ab-git-graph` | Git 图谱 | 显示 |
| 14 | `ab-settings` | 设置 (Ctrl+,) | 显示 |
| 15 | `ab-about` | 关于 CaDt-DataLens | 显示 |

` hidden` 用类的形式控制（`.ab-btn.hidden { display: none }`）。**"按需出现"的机制已经在这里了**——Maven 与调试就是先例，新增能力照此办理，不要默认全亮。

### 2.2 侧栏 `#sidebar`

宽 264px，`flex-direction: column`，`margin-inline-end: var(--sp-2)`。

七块面板共用这个容器，靠 `#sidebar` 的 `data-sidebar-view` 取值轮换：

| 值 | 面板元素 | 内容 |
| --- | --- | --- |
| `files` | `.sb-head` + `#sb-body` + `#sb-filter-row` | 资源（列表 / 树 两形态，`sb-mode-list` / `sb-mode-tree`） |
| `git` | `#git-panel` | 变更列表 + 提交区 |
| `structure` | `#structure-panel` | 当前文件结构大纲 |
| `chats` | `#ai-sessions-panel` | AI 会话 / 群聊列表 |
| `app-pages` | `#app-pages-panel` | 应用页面导航 |
| `database` | `#database-panel` | 数据库连接与表树 |
| `maven` | `#maven-panel` | Maven 模块与生命周期 |

机制全在 CSS（`app.css` §侧栏）：`aside[data-sidebar-view="git"] > .sb-head { display: none }` 这类规则隐藏不属于当前视图的块。**切换用 `display: none`，所以淡入动画（`ui-fade-in`）只声明一次就会在翻可见时自动重播**，不需要 JS 配合。

新增侧栏面板 = 加面板元素 + 加一组 `data-sidebar-view` 规则 + 加活动栏按钮，不需要改布局。

侧栏骨架是固定的——`.sb-head` + `#sb-filter-row` + 一个内容槽；七块面板轮换的是槽里的那一块，不是整个侧栏：

![侧栏结构](images/ui-sidebar.svg)

### 2.3 内容区 `#main-pane` / `#layer-host`

`#main-pane` 是 `flex column`。上面是 `#banner`（可关闭的提示条），下面是 `#layer-host`（`position: relative`，占满余高）。

`#layer-host` 内部三层互斥叠放，各自 `position: absolute; inset: 0`：

| 层 | 何时可见 | 谁驱动 |
| --- | --- | --- |
| `#tabs-host` | 有打开的文档时 | `updateDocChrome()` / `activateDoc()` → `setContentLayer('tabs')` |
| `#welcome` | 零文档时的欢迎页 | `showWelcome()` → `setContentLayer('welcome')` |
| `#reading-view` | 进入阅读模式时 | `reading.show()/close()` → `applyModeChanged` → `setContentLayer('reading' / 'restore')` |

**互斥是硬保证，不是约定**：唯一入口是 `editor/engine/content-layer.ts` 的 `setContentLayer()`，它把目标层之外的层全部加 `hidden`。阅读模式是"临时覆盖"——`set('reading')` 会记住进来之前的层（`base`），关闭时 `set('restore')` 回到 `base`；阅读进行中如果文档状态变了（比如用户从 AI 面板点开一个文件），只更新 `base`、不抢屏。

首次启动（`onboarding.json` 缺失、`done=false`，或 `version` 与当前 `CurrentVersion` 不符）或从帮助菜单、设置页重进时，`setOnboarding(true)` 显示向导。**改向导内容必须把 `CurrentVersion` +1**，否则走过一次的老用户永远看不到新内容。样式隐藏工作区、浮层和应用入口，标题栏的窗口按钮仍可使用。退出向导后，文档、侧栏和面板按各自的状态重新显示。

> **两个 id 于 2026-12-09 更名**（原名与"编辑器"绑在一起，但装的从来不只是编辑器）：
> `#editor` → `#tabs-host`（装的是**所有**标签页：浏览器、终端、数据库表格、编排看板、子代理详情）；
> `#editor-area` → `#layer-host`（内容层宿主）。
> 旧文档 / 插件里的这两个名字指的都是同一元素。

`#tabs-host` 内部是分栏树：`.esplit`（容器）→ `.esplit-col` / `.esplit-row`（方向）→ `.esplit-child` → `.egroup`。一个 `.egroup` = 一个标签组（标签条 + 内容面板）。

"一切皆标签页"：内容区里任何值得看或操作的东西都是一个 doc、占一个标签页。类型表在 `core/tab-kinds.ts` 的 `TAB_KINDS`，新增一类 = 表里加一项 + 各域写一个视图工厂。

`#tabs-host` 是分栏树，叶节点永远是 `.egroup`；标签条、工具区、内容宿主都长在 `.egroup` 里：

![内容区分栏树与标签组](images/ui-content.svg)

### 2.4 底部码头 `#terminal-panel`

**注意它在 `#body-col` 里，不在 `#main-pane` 里**——所以它横跨"侧栏 + 内容区"的下方（只在活动栏右侧），不随编辑区收起而收起。

四个视图共用一个容器，同一位置轮换：

| 视图 | 元素 | 入口 |
| --- | --- | --- |
| 终端 | `#term-body` | `toggleDockView('terminal')` / Alt+F12 |
| 运行 | `#run-view` | `toggleDockView('run')` / F5 |
| 调试 | `#debug-view` | `toggleDockView('debug')` / F12（开发者模式） |
| Git 图谱 | `#git-graph-view` | `toggleDockView('graph')` |

默认高 240px，可拖 `#terminal-resize` 调整，最大 `min(85vh, calc(100vh - 240px))`（给上方内容留至少 240px）。

一条特例：**"运行"再点一次不收起**——它承载的是运行结果，收起会让人以为结果丢了（`terminal-ui.ts` 有注释说明）。

码头与 `#top-row` 是 `#body-col` 下的上下兄弟，所以它横跨侧栏与内容区；四个视图共用一个槽轮换：

![底部码头结构](images/ui-dock.svg)

### 2.5 AI 面板 `#ai-panel`

停靠分栏形态下宽 280px ~ `max(640, 窗口宽 × 60%)`，宽度存 `settings.aiPanelWidth`。

| 形态 | 类 | 说明 |
| --- | --- | --- |
| 停靠分栏 | `#ai-panel.ai-dock` | 默认；在 `#top-row` 里作第二列 |
| 盖住内容区 | `#ai-panel.ai-fullscreen` | 从 `overlayParent` 挂载，`absolute inset: 0` |
| 独立窗口 | `body.ai-float-window` | 整个 body 换形态，`#activity-bar` 与 `#editor-wrap` 让位 |
| 占满（自动） | `#top-row.ai-dock-fill` | **面板打开且当前没有活动文件时自动进入**，不是用户手势 |

编辑区让位（收起）有三条语义，改之前必须读 `editor/engine/editor-collapse.ts` 的头注释：

1. 收起有**两个原因**——手动点收起条（`manual`）、AI 工作时自动让位（`auto`），必须分开记账；回合结束只还原"自己收起的"。
2. 自动让位有**粘性位**：用户手动展开过之后，本次让位过程内不再自动收起。
3. **会话态不持久化**：重启后 AI 面板未打开则自然回到展开态。

AI 面板内部层级——头部 / 消息区 / 贴底堆叠区三层，`#ai-messages` 是唯一滚动容器，`.ai-bottom-stack` 绝对定位浮在它上面：

![AI 面板内部结构](images/ui-ai-panel.svg)

## 三、布局状态表

这些类就是全部布局开关。**排查"界面长得不对"先看这张表**。

| 类 | 挂在哪 | 含义 | 谁设置 |
| --- | --- | --- | --- |
| `ai-dock` | `#ai-panel` | 停靠分栏 | `panel-factory.applyMode()` |
| `ai-fullscreen` | `#ai-panel` | 盖住内容区 | 同上 |
| `ai-left` | `#top-row` | 面板在左（改 order） | 面板「移到左侧」 |
| `ai-dock-fill` | `#top-row` | 面板占满、`#main-pane` 隐藏 | `refreshDockFill()`（自动） |
| `ai-editor-collapsed` | `#top-row` | 编辑区收起让位、`#main-pane` 隐藏 | `editor-collapse.setEditorCollapsed()` |
| `ai-squeeze-rail` | `#top-row` | 面板收起成竖条（可拖回） | `syncRail()` |
| `editor-collapsed` | `#statusbar` | 状态栏同步隐藏文件信息 | 同上 |
| `#onboarding-view:not(.hidden)` | `#app` | 首次设置独占工作区，拦截应用快捷键和拖放 | `content-layer.ts` 的 `setOnboarding()` |

历史残留（**只剩 remove，没有任何地方 add，不要照着写新代码**）：`ai-maximized`、`ai-snap`、`ai-float`（float 形态现在走 `body.ai-float-window`）。

## 四、层叠与独立窗口

`#app` 的直接子节点里有三类"层"：

**① 遮罩 + 面板**（同一套路：mask 一层 + panel 一层，成对 `.hidden`）

| 面板 | 用途 | 快捷键 |
| --- | --- | --- |
| `#quick-switch` | 快速切换（主题 / 视图 / 字体） | Ctrl+` |
| `#palette-panel` | 命令面板 | Ctrl+Shift+P |
| `#gs-panel` | 全局搜索 | 双击 Shift |
| `#jp-panel` | JSONPath 查询 | — |
| `#diff-panel` | 文件比较 | — |
| `#js-panel` | JSON Schema 校验 | — |

**② 轻量弹层**：`#project-pop` / `#git-branch-pop` / `#run-config-pop`（标题栏 chip 弹出的 `.tb-pop`）、`#find-bar`（查找条）、`#enc-popover`（编码选择）、`#dialog-mask`（模态对话框，内含设置页与各类确认框）。

**③ 独立窗口**：用 `body.<mode>-only` 换掉整个 chrome，一个窗口只服务一个视图。

| body 类 | 窗口内容 | 入口 |
| --- | --- | --- |
| `terminal-only` | 单个终端全屏 | 终端「在新窗口打开」 |
| `memo-only` | 快捷便签 | 便签独立窗口 |
| `monitor-only` | 系统监视 | 监视窗口 |
| `diff-only` | 单独的文件比较 | 比较窗口 |
| `light-only` | 轻量查看 | 灯箱 / 快速预览 |
| `preview-only` | 预览 | 预览窗口 |
| `console-only` | 调试控制台 | 开发者模式 |
| `ai-float-window` | AI 面板独立窗 | 面板「独立窗口」 |

**这些类只在独立窗口加，绝不要在主窗口挂**——它们会把工具栏、侧栏、状态栏整片 `display: none`。

## 五、新增东西该放哪

| 想加的东西 | 落点 | 代价 / 注意 |
| --- | --- | --- |
| 新的文件类型视图（表格 / 树 / 预览） | 格式引擎 + `mode-switch` | 不要新建板块 |
| 新的"全屏内容视图"（图表、看板、子代理详情） | `core/tab-kinds.ts` 加一项 + 视图工厂 | 复用标签页系统，最省 |
| 新的侧栏工具（大纲、书签、TODO） | `#sidebar` + `data-sidebar-view` 加值 + 活动栏按钮 | 布局不用改 |
| 新的底部工具（日志、问题列表） | `toggleDockView` 加分支 | 四视图共用一个容器，同一时刻只显示一个 |
| 一次性全屏内容视图（开始页、示例库） | `#layer-host` 加层 + `createContentLayer` 注册 | 由 `content-layer.ts` 控制互斥 |
| 插件管理 / 插件市场 | 应用页面「插件中心」（`APP_PAGES` 的 `plugins`） | DOM 停在 index.html 的 `#plugin-park`，由 `mountCenter`/`unmountCenter` 搬运；设置侧栏入口用 `data-open-app-page`，**不要**塞回设置对话框（弹窗高度把列表压成三格是迁出的直接原因） |
| 首次启动向导 | `#app` 直属层 | 通过 `setOnboarding()` 独占工作区 |
| 常驻的"第三列" | 不建议 | 要重推挤压/滞回收起几何；若坚持，必须与 AI 面板互斥 |
| 一次性交互（选择、确认、向导卡） | `#dialog-mask` 下的对话框 | 别做成常驻面板 |
| 一个独立的小窗口 | `body.<mode>-only` | 加 CSS 隐藏列表 + `shell/windows/` 加模式 |

### 5.1 "一次性全屏视图"为什么加在 `#layer-host` 里

`#layer-host` 的内容层跟随编辑区布局。首次启动向导作为 `#app` 独立子层，显示区域覆盖整个工作区。

**加层只需三步**，因为互斥已经收进一个主人：

1. `index.html` 的 `#layer-host` 里加一个 `<div id="xxx-view" class="hidden">`；
2. `main.ts` 把它传给 `createContentLayer({...})`；
3. 需要显示时调 `setContentLayer('xxx')`，要退回时调 `setContentLayer('restore')`（或在新增枚举值里给它一个 `base`）。

如果这层是"临时盖上去、底下还要继续可用"（比如新手引导卡），别走 `setContentLayer`——那会把底下的层一并隐藏。那种情况直接给元素加 `hidden` 开关即可，`z-index` 自己管。

![工作区内容层与首次启动向导](images/ui-layer-host.svg)

反过来，如果把它做成 `#top-row` 的第三个子项，就要连带改写 `editorPaneWidth()`、`dockContainerWidth()`、滞回收起判定与 5 个状态类——这是"第三列很贵"的具体出处。

## 六、容易踩的坑

1. **`display: none` 时量宽会得 0**：`#main-pane` 在 `ai-dock-fill` / `ai-editor-collapsed` 下是隐藏的，`getBoundingClientRect()` 返回 0。别把它当"编辑区被挤没了"，要走反推兜底（`editorPaneWidth()` 已处理）。
2. **收起必须分原因记账**：手动收起的不许被 AI 回合结束顶开，反之亦然。混成一个布尔值就会出现"我跟它抢布局"的观感。
3. **侧栏切换不用 JS 播动画**：`display: none` → 可见时浏览器从头重播动画，只声明一次就够。
4. **`#terminal-panel` 不受 `#top-row` 状态影响**：它归 `#body-col`，编辑区收起后终端仍占着高度。收起动作里要补 `fitActiveTerm()`，否则终端尺寸不更新。
5. **`ai-dock-fill` 是自动判定**：面板打开 + 无活动文件 = 占满。想加"有文件也占满"要先改这条判据，别在调用方硬塞类。
6. **活动栏按钮的 `hidden` 是类不是属性**：`.ab-btn.hidden { display: none }`，用 `classList` 操作。
7. **`#banner` 会改变 `#layer-host` 的圆角**：`#banner:not(.hidden) + #layer-host { --layer-drop-top-radius: initial }`（CSS 相邻兄弟选择器，插队会断）。
8. **向导的界面互斥由可见性驱动**：样式以 `#onboarding-view:not(.hidden)` 为条件收起工具区，窗口捕获监听以同一状态拦截应用快捷键。侧栏与面板继续持有各自的设置。

## 七、代码位置

| 关注点 | 文件 |
| --- | --- |
| 全部结构 | `frontend/index.html`（`#app` 起） |
| 公共组件底子 | `frontend/src/styles/components/`（按钮 / 表单控件 / 下拉 / 弹窗 / 菜单提示 / 状态原子） |
| 主布局 / 侧栏 / 码头 / 状态栏 | `frontend/src/styles/app.css` |
| AI 面板形态与 `#top-row` 状态 | `frontend/src/styles/ai.css` |
| 底部码头与终端 | `frontend/src/styles/terminal.css` |
| 弹层与独立窗口 | `frontend/src/styles/overlay.css` |
| AI 面板形态与挤压手势 | `frontend/src/ai/compose/panel-factory.ts` |
| 编辑区收起 | `frontend/src/editor/engine/editor-collapse.ts` |
| 内容区层主人（互斥裁决） | `frontend/src/editor/engine/content-layer.ts` |
| 首次启动向导 | `frontend/src/onboarding/onboarding-view.ts`（按使用模式切换步骤）、`preview.ts`（首屏示意图）、`frontend/src/styles/onboarding.css` |
| 向导完成状态 | `internal/onboarding/store.go`（`AppData/onboarding.json`）；绑定壳在 `app_infra.go` 的 `GetOnboarding` / `SetOnboarding` |
| 码头视图切换 | `frontend/src/terminal/terminal-ui.ts` |
| 标签页类型表 | `frontend/src/core/tab-kinds.ts` |
| 独立窗口模式 | `frontend/src/shell/windows/aux-window-modes.ts`、`dev-window-modes.ts` |
| 快捷键单一来源 | `frontend/src/core/keybindings.ts` |

## 八、本文档的配图约定

本文的图是**独立 SVG 文件**（`images/*.svg`），正文用 `![](images/xxx.svg)` 引用。三条理由，都是踩出来的：

1. **不能依赖本项目的 CSS 变量**。文档会在各种阅读器里被打开（应用预览、VS Code、GitHub、导出 HTML），`--surface-3` 这类 token 只在应用内存在，换个地方就没了颜色。SVG 自带配色与尺寸，哪儿都能显示。
2. **不能写成 ` ```html ` 围栏**。围栏里的可视化语言只在 `env.aiWidgets` 为真时渲染（`core/render/markdown.ts` 的 `renderMarkdownCodeBlock`），该开关只由 AI 面板注入，文档预览里会退化成一段高亮代码。
3. **裸 HTML 块也不合适**。它虽然能渲染（`env.allowHtml` 在编辑器预览 / 预览窗 / 阅读模式传 `true`），但块内不能有空行（CommonMark 在空行处截断），且行内 `style` 在 GitHub 会被净化掉。

改图直接改 SVG：坐标手写（`<rect>` + `<text>`），配色维持现状——叶块 `#e9edf2`、容器 `#ffffff` / `#fbfcfd`、描边 `#dadee4`、强调 `#eaf2fe` + `#7ba7e3`、正文 `#24292f`、次要 `#6b7280`。新增图沿用同一套，别把解释性长句塞进图里。
