<div align="center">
  <h1>CaDt-DataLens</h1>
  <p><b>以 Agent Harness 为核心的 Windows 桌面工作空间</b></p>
  <p>本地优先 · 单 EXE 便携版 · 多格式查看与编辑</p>
  <p><a href="https://gitee.com/candysweet-cdt/CaDt-DataLens"><img src="https://img.shields.io/badge/repo-Gitee-C71D23" alt="Gitee"></a> <a href="https://github.com/candysweet-cdt/CaDt-DataLens"><img src="https://img.shields.io/badge/mirror-GitHub-181717?logo=github" alt="GitHub"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License"></a> <a href="https://gitee.com/candysweet-cdt/CaDt-DataLens/releases"><img src="https://img.shields.io/badge/download-Gitee_Releases-C71D23" alt="Download"></a> <a href="#系统要求"><img src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows" alt="Platform"></a> <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.26%2B-00ADD8?logo=go" alt="Go"></a> <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.18%2B-339933?logo=nodedotjs" alt="Node.js"></a></p>
  <p>简体中文 | <a href="README.en.md">English</a> · <a href="CHANGELOG.md">更新日志</a></p>
  <p><a href="#简介">简介</a> · <a href="#仓库地址">仓库地址</a> · <a href="#特性">特性</a> · <a href="#快速开始">快速开始</a> · <a href="#使用">使用</a> · <a href="#文档">文档</a> · <a href="#从源码构建">从源码构建</a> · <a href="#项目结构">项目结构</a> · <a href="#已知限制">已知限制</a> · <a href="#贡献">贡献</a> · <a href="#许可证">许可证</a> · <a href="#第三方组件">第三方组件</a></p>
</div>

![主界面](docs/screenshots/main-dark.png)

## 简介

在 CaDt-DataLens 里，你可以把一项任务交给智能体，在同一个窗口里查看原始数据、跟进工具执行、审阅文件改动，再接着手动编辑。

例如，排查一份导入失败的 JSON 配置时，你可以先让智能体对照样例找出字段差异，在树视图里核对原值，确认修改范围后再让它生成补丁。打开差异视图，就能逐项检查哪些值发生了变化。

**Agent Harness** 负责把这些步骤串起来。它为模型组织工作区上下文，按权限调度工具，把执行结果带回会话，供你核对和继续追问。详见[产品定位与架构设计](docs/agent-harness.md)。

无需配置模型也能独立查看和编辑文件。使用远程模型时，请求中的提示词、文件片段和工具结果会发送到所选服务。

- **技术栈**：Go + Wails v3 + 原生 TypeScript（Vite 构建），复用系统 WebView2 实现界面与内置浏览器——不打包 Chromium、不打包 Node、不做项目索引。
- **体积**：安装包约 17 MB、便携版约 38 MB（本仓库当前构建产物实测；带开发者工具的构建会更大）。
- **更新内容**：见 [CHANGELOG.md](CHANGELOG.md)。

## 仓库地址

| 平台 | 地址 | 说明 |
| --- | --- | --- |
| **Gitee（主仓库）** | <https://gitee.com/candysweet-cdt/CaDt-DataLens> | 主开发仓库；[Issues](https://gitee.com/candysweet-cdt/CaDt-DataLens/issues)、[Releases](https://gitee.com/candysweet-cdt/CaDt-DataLens/releases) 与程序内「检查更新」都以这里为准 |
| **GitHub（镜像）** | <https://github.com/candysweet-cdt/CaDt-DataLens> | 代码镜像仓库 |

## 特性

### Agent 宿主

- **默认助手**：通过推理、对话和当前会话可用的工具协助完成任务。可在「设置 → 上下文注入」里选择全局系统提示词模板，也可在会话中单独覆盖。

- **AI 会话**：支持与编辑器分屏或占满工作区。分屏时 AI 面板默认停靠在左侧，可在面板右上角「…」菜单中选择「移到右侧」或「移到左侧」。开启自动压缩后，发送时若草稿和附件让上下文超限，会先尝试压缩历史，草稿保留在输入框中，压缩完成后可重新发送。长回合中途压缩后，AI 继续处理时仍能看到本轮原话、插话和已加载的图片与视频。自动预检跳过压缩时只记调试日志。手动压缩未通过预检时，原因提示 4 秒后消失。压缩进度和完成提示只在对应会话的消息区显示。压缩等待首次输出最多 120 秒，开始输出后连续 90 秒无进展或总计达到 10 分钟会超时。超时后本会话暂停自动压缩 60 秒，期间可手动重试。压缩后会根据当前任务和剩余窗口补回工具记录中的精确名称、读取区间、验证结果和作业状态。未确认结果的同一操作被再次请求时会暂停，请核对后再继续。两种布局下，会话标题、消息和输入区都收在同一个圆角面板内。将鼠标悬停在主会话标题上，点击右侧的铅笔图标即可改名。分屏宽度可在两区之间的留白处拖动。展开底部终端时，最下方的面板贴合状态栏。拖入文件时，落点高亮沿面板圆角显示。输入框聚焦时用主题强调色描边，发送按钮用白色箭头。
- **压缩范围** 已结束的历史读取若曾中断，完整的工具调用和结果会一起保留。最新工具组较大时仍可压缩前面的历史。手动压缩或本地预检超限时，只要能安全节省空间并让请求放入窗口即可。日常自动压缩仍需节省至少 5% 的窗口。子代理按上下文用量判断是否自动压缩，可续任务有新进展后也能再次手动压缩。
- **子代理回放** 从「智能体团队」打开子代理，点「执行记录」按时间查看任务、回复、工具参数与结果、文件变更和执行状态。点「更早记录」向前翻页。回放只读，重启、压缩对话或清缓存后仍可查看。记录可能包含命令、文件内容等敏感信息，保存在本机，清空或删除所属会话时一并移除。旧版只显示当时保留下来的内容。
- **子代理续跑** 续跑快照和执行记录分开保存。任务完成且记录保存成功后，应用释放该任务的磁盘快照。旧版因快照超过 1 MiB 的会话可直接打开，下次保存时自动迁移。
- **会话列表**：置顶、工作区、最近、已归档各自分区。「最近」按会话的上次运行时间倒序，打开的是原会话。点击区标题收起或展开；置顶、工作区、标签和最近会记住折叠状态。支持给会话打多个彩色自定义标签（单个 ≤20 字、每会话 ≤8 个），标签徽章自适应排在标题同行或下一行；「工作区」下方、「最近」上方在有带标签会话时出现「标签 ›」聚合区，可按标签多选筛选（任一命中 / 全部包含）。通过条目「⋯」更多菜单中的「编辑标签…」可打标签（行内不显示标签图标），标签分区头「⋯」可统一管理标签的改色、重命名和删除。
- **会话操作**：单击「新建会话」直接新建，下拉可选最近工作区、打开文件夹或使用会话沙盒。右键会话或工作区，常用操作横排在顶部。单击「复制」直接复制会话 ID，悬停可选会话路径。面板右上角「…」按「提示词与记忆」「会话数据」「助手设置」分组。
- **回复右键**：选中文字时，复制和引用所选排在最前。右键表格可复制单元格、整行、含表头的整列或整表图片。单击「复制表格」默认复制 Markdown 原文，悬停可选 Excel（TSV）、CSV、JSON 或 HTML，之后单击沿用上次格式。粘贴到 Excel 或 WPS 需要自动分列时选 TSV。
- **代码与图表**：右键代码块可全屏查看、截图、切换本块的换行和行号。「打开编辑」新建副本，不改原回复。只有当前工作区与会话工作区一致时才能存为临时文件。图表按卡片能力提供查看源码、预览和图像导出。只读模式下不提供文件写入操作。
- **辅助任务模型**：生成标题和预测下一句可共用统一模型。会话摘要默认跟随当前会话模型，开启「逐个配置」后可为三项任务分别指定模型。仅当指定模型的请求报错或超时时，右下角才会弹出提醒；跟随会话模型时不弹。
- **会话模式**：在输入区的权限菜单开启计划或隔离，或在「隐私保护」中选择 L1–L3。底栏以 12px 文字显示权限、已开启模式和模型信息。
- **WebSocket 优先**：在模型账号编辑器中按账号开启，默认关闭。适用于支持 Responses WebSocket 的网关：可填 OpenAI 兼容 Chat 标准基址或 Responses 地址，无需手填 `wss://`。远端要求 HTTPS；本机回环地址（如 `http://127.0.0.1:8787/v1`）可直连。通用网关默认声明 Responses WebSocket V2，使用进程内匿名会话标识，保留手动设置的请求头；OpenCode Go 沿用原协议。主会话和子代理分别复用连接；历史与参数匹配且上游支持时只追加新增输入。网关拒绝增量时可改发全量，握手不支持升级时回退原 HTTP 接口。首个有效输出前断线时不自动重发；冷却期内手动重试走 HTTP。首次冷却通常为 1 分钟，服务端返回 1013（稍后重试）时从 5 分钟起，连续断线逐次翻倍，最长 15 分钟；到期后由下一次兼容请求重试 WS，主动停止不触发冷却。关闭后从下一轮起生效。
- **使用统计 → 预测下一句**：右键输入区建议旁的 `Tab`，在浮层顶部选「正合我意」「方向对，需修改」，或在下方选具体问题。再次右键可查看已选项、改评或撤回。主动评价才在本地使用统计库保存预测原句。按评价原因筛选，展开可看模型、耗时和后续采纳、直发结果；导出 JSON 包含当前时段和筛选下的全部评价，默认不带原句，勾选后请检查内容再分享。评价不收集对话、草稿和实际发送正文，不自动上传。「24 小时」按请求发起时间统计，和 Token 用量一样包含当前小时及之前 23 个整点小时。升级前仅按日保存的预测效果仍计入近 7 日和近 30 日。
- **使用统计 → 请求日志**：对照实际传输（HTTP SSE、WS 全量或 WS 增量）、连接新建或复用、发送大小与首字延迟。大小只计成功请求的请求体或业务帧，不含握手和重试，不等于计费 Token；旧记录缺失的指标显示为「—」。
- **会话导航与审阅**：多轮会话可用左侧滑轨定位消息。上下滚动时自动补入相邻对话，跳转后内容不足一屏也会自动补齐。AI 思考或执行工具时，已显示的上文不会因输出变长而消失。主会话、侧边聊天和子代理共用右上角的「摘要」，分别显示各自的任务、待处理提问、团队进度和后台终端。「侧边聊天」在有侧聊运行或需要处理时自动展开，全部完成或空闲时默认收起。收起时汇总状态，展开后在每条侧聊标题旁显示与左侧会话列表一致的状态标记，点击标题即可打开对应标签页。将鼠标悬停在运行中的侧聊上，或用键盘聚焦该行，即可点击停止按钮，无需切换会话。未分屏且扣除摘要宽度后聊天区仍有至少 380px 时，摘要在右侧并排显示。分屏或宽度不足时，摘要以悬浮卡片显示。「文件变更」默认收起，展开后可按目录查看各文件累计增删行数，或切到「活动记录」逐次查看；「查看全部变更」展开所有目录。文件变更卡提供「审阅」和「全部撤销」。
- **输入控件**：文字输入、搜索、数字步进和下拉菜单聚焦时只显示一层高亮；视图与模式切换统一使用带滑动滑块的分段控件，深色 / 浅色主题各自校准选中面的层级与描边。
- **工作台感知**：AI 每轮自动拿到当前打开的全部标签页（文件、内嵌浏览器，以及计划 / 差异 / 便签 / 终端等应用视图）、活动文件、视图模式、光标行列、选区与可见行范围——说「这段」「这里」不用再解释是哪里。要看别处时：`get_editor` 取任意标签的光标 / 选区 / 可见行、`get_content` 读编辑器内存里的实时文本（含未保存修改）、`get_state` 列全部标签、`screenshot` 按板块截图核对布局。边看数据边让 AI 讲解或改写，同步开发和学习都省一遍描述。
- **应用页面**：使用统计、外部工具、插件中心、智能体、操作记录、定时任务、补丁库、接口调试、工具箱都是内容区的普通标签页，与文件标签页并列——不弹对话框、不抢焦点、可长期停留。
- **工具与基础设施**：多会话独立终端、运行、调试控制台与 Git 图谱共用底部面板，标题栏与内容区使用统一的配色，可从上方留白处拖动调节高度。支持内置搜索工具、认知索引与文件大纲自动建立。内置 Bing 默认仅直连，开启「走系统代理」后才优先使用系统代理、失败时直连；多词中文查询返回无关结果时，可自动用较短的关键词补搜一次，并注明实际搜索词。
- **MCP 与桌面控制**：内置 MCP 客户端（含可一键安装的本地 OCR / TTS / ASR 示例；来源可为本地命令或远程 URL——Streamable HTTP，支持 OAuth 2.1 登录，也可从官方 MCP Registry 搜索添加）、8 个能力槽的外部工具（搜索 / 抓取 / OCR / 语音识别 / 翻译 / 语音合成 / 生图 / 视频，每槽可放多个后端并排序，失败可自动回退，每个能力可单独设超时）与桌面控制能力——AI 可操作第三方原生窗口（截图 / 点击 / 输入 / 滚动 / 剪贴板），工具逐个授权，进入控制模式时面板顶部有常驻提示。每次控制过程在内容区有自己的标签页：按「进入 → 退出」分段，逐条列出这次调过的桌面工具（工具名与参数翻成中文），可展开看原始参数与结果、一键复制整段；插件可注册 AI 工具（单插件最多 50 个、全局最多 200 个，逐层授权后下发）。
- **自研 Go 原生桌面控制引擎**。借助 Windows 自带的 UI Automation 和 Win32 接口，AI 可以按控件名称填写表单、勾选选项，并回读状态确认操作结果。引擎内置于 DataLens 单文件程序（以独立子进程运行），运行时不需要 Python 或其他依赖；可执行命令、读写注册表这类系统操作交给带审批的命令与文件工具。应用级「启用桌面控制」默认开启（外部工具页可逐项取消工具或关掉总开关）；每个会话仍默认未启用桌面控制，需在权限面板开启或由 AI 申请授权，并进入控制模式后才会调用桌面工具。控制期间随时按 `Ctrl+Alt+F10` 立即收回控制并终止执行器。
- **持续模式**：在工作主会话的 AI 面板头部设定目标和逐条验收标准。在应用运行期间，模型未调用完成工具时会被自动应用消息按退避频率续跑，完成后显示逐项验证结果；你随时可暂停、继续或取消。重启应用后保留进度但须手动继续，不绕过权限或审批。
- **过程步骤样式**：在 AI 助手的显示设置中选「引用块」，查看紧凑的工具调用和思考进度。展开过程可逐步查看详情，收起后仍能看到失败、拒绝等结果；也可切回默认的「胶囊卡片」。中途停止在工具步骤或空回复时，轮尾操作栏仍保留在过程折叠区外。
- **轮次改动审阅**：在文件汇总卡点「审阅本轮差异」，查看 `write_file` / `edit_file` 实际保存前后的只读对比。默认每个会话在本机保留最近一份可读差异（含已有文件的修改），可在「设置 → AI → 轮次改动审阅」关闭采集或保留多轮。命令、外部工具等改动不在采集范围内；审阅不可用不影响正常保存。
- **对齐主流 harness**：生命周期钩子、子代理沙盒、worktree 隔离、多智能体群聊圆桌、定时任务与计时器、会话分叉 / 回退、模型配额外显。
- **会话顾问（仅工作会话）** 在输入栏的模型选择器中切到「顾问」，像在「全部」里一样按账号和分组选择模型。打开选择器时列表自动定位到当前模型，切到「顾问」时定位到已选顾问。选中支持调档的顾问后，可直接在底部单独调整思考强度（滑杆最低档不填充、最高档填满），选「无」可关闭顾问。在「智能体团队」里点击「顾问代理」，可按对话顺序查看主模型实际发出的问题、必要背景和顾问的回复。主模型再次咨询同一账号和模型时，顾问会接着本会话里最近的问答交流，重开会话后也能继续。每次发送前会重新应用隐私设置，输入空间不足时优先保留最近的完整问答。顾问看不到主会话的其他消息，不执行操作或审批，咨询失败或超时不影响主流程。
- **内置浏览器标签页**：在 AI 面板的「终端」里点后台浏览器即可查看，不必先打开文件；后台运行本身不会抢占编辑区。打通 harness 式的浏览器操作体验；工具栏的准星按钮（`Ctrl+Shift+.`）可在网页里点选元素（单选 / Ctrl+多选 / 拖动框选），把选择器、尺寸样式、Vue/React 组件源文件与带高亮框的截图直接交给 AI 提问或改代码——本地开发页面会优先提示模型按组件/选择器检索源码。
- **创新点**：基于 linear / ONNX 的端侧自动分类器（低分转人工审批，模型与阈值可重训）。

详见 [Agent 宿主能力](docs/features/agent-host.md)。

### 数据查看与开发

- **Windows 系统托盘**。主窗口启动后，通知区会一直保留 CaDt-DataLens 图标。多个主窗口共用一个图标，单击可找回主窗口，右键可截图或退出。点击窗口的 × 仍按关闭设置处理。

- **格式**：JSON / JSONL、YAML、XML / SVG、CSV / TSV、TOML、INI、Markdown、几十种代码语言、PDF、STL / OBJ 三维模型、Office 文档与压缩包、图片 / 视频 / 音频与二进制，完整清单见 [支持的文件类型](docs/reference/file-types.md)。
- **视图**：同一文件可在树视图、代码视图（Ace：语法高亮 / 折叠 / 括号匹配）、纯文本、结构大纲（代码大纲按函数 / 分节列出，点击跳转）、预览、百万行级虚拟滚动表格、SQL 查询之间自由切换。PDF 可翻页、适配宽度与缩放；3D 模型可拖动旋转、滚轮缩放；Office 文档与压缩包以只读文档视图打开。
- **项目逻辑图（试用）** 在项目树「临时文件」下方展开「项目逻辑图」，可以新建或打开并关联 `.dlmap`。试读[上下文压缩](docs/skills/dlmap/examples/compact-full.dlmap)时，选「回执丢失」再点「导读」，即可查看关联代码和测试。用 Alt+左返回图。恢复工作区会话时会记住场景和滚动位置。点「让 AI 建图」打开独立标签页，按问题检索主根或已授权的成员根，发送前逐段核对。源码改名后可查找相同片段并确认新位置。关联图保存回原文件，若只想在本机试改，请先创建工作区副本。详见[试用说明](docs/features/project-logic-map.md)。
- **编辑与窗口**：支持代码补全、列选择（矩形选区）、行操作（排序 / 去重 / 反序 / 拼接）、粘性上下文条、查找历史（`Alt+↑` / `Alt+↓`）、代码截图、多窗口多标签、临时文件（新建 → 临时文件：选语言即选扩展名、免起名、自动落 `.cadt/scratch/` 并持续保存）、Git 图谱和写作 / 阅读模式。编辑器右键菜单顶部横排剪切、复制、粘贴和全选；选中多行可编辑代码可用「行操作」，列选择、折叠、书签和文件操作在「更多操作」里。悬停展开子菜单；单击「代码截图」默认复制图片，之后沿用上次选择的复制或导出方式。单击「折叠」折叠当前代码块，单击「书签」切换当前行书签。编辑区单独显示或分屏时都使用圆角外框，可在侧栏与内容区之间的留白处拖动调节侧栏宽度。
- **应用内右键菜单**：文件树、标签页、输入框、AI 消息和便签将常用操作放在顶部图文栏，短菜单按内容收窄。悬停有箭头的命令可展开子菜单；标出默认项的命令也可单击直达。内容区和终端标签页单击「关闭」只关当前标签，批量关闭须在子菜单中明确选择。
- **屏幕截图** 全局热键（默认 `Ctrl+Alt+X`，可改绑）、菜单 / 命令面板 / 托盘 / `--screenshot` 都能触发，所有显示器同时冻结。热键注册成功后，应用会为每块屏预建空白窗口，触发截图时才抓取画面。支持自动识别窗口、放大镜取色，以及矩形、椭圆、直线与虚线、单头与双头箭头、画笔、荧光笔、序号标、多行文字、马赛克与模糊、橡皮擦。画笔和荧光笔可以从上一笔末端接着画。按 `V` 切换到选择工具可移动或缩放笔迹。按住 `Shift` 可画正方形、正圆或沿 45° 的倍数画线和箭头。拖动选区边缘会保留标注，选中标注后可直接换色或用方向键微调。按 `Enter` 或双击选区即可复制，还支持保存、钉在桌面（贴图可缩放、调不透明度）、延迟截图、记住上次选区和截入鼠标指针。在「外部工具」里给 OCR 能力槽配了后端时可直接识别文字。截图还能发给 AI 输入区（不自动发送）或在应用内以图片标签页打开。
- **自动保存**：开启后，停止编辑约 1 秒即写盘，编辑焦点保持原位。中文输入法确认候选词后重新计时，CSV/TSV 表格在单元格提交后保存。
- **开发工具**：数据工具箱（时间戳 / Base64 / URL / Hex / Unicode / JWT / Cron / JSON↔YAML）、接口调试页（收藏集 / 环境变量 / cURL 导入 / 响应对比）、正则测试器（Worker 隔离防回溯卡死）、批量转换队列、CSV / TSV 列级脱敏导出、文件哈希（MD5 / SHA 系）、JSON 光标路径复制与光标导航历史（`Alt+←` / `Alt+→`）、图片信息与取色器。
- **可扩展**：插件可注册新格式、新视图与主题。

详见 [数据查看与开发](docs/features/data-viewing.md)。

### 一键运行与数据库

- 智能扫描本机解释器与编译器，`F5` 直接运行 Python / Node / Go / Java / C / C++ 等十余种语言，含自研 CaDt 语言（`.cdt` 语法高亮、编译器扫描与运行）。
- 支持 stdin 交互、报错路径点击跳行、ANSI 颜色、退出码与耗时显示，以及 GBK 转码。
- 内置 Maven 工具窗口（生命周期 / 依赖 / 插件 / 模块树，执行任意 goal，解析 effective-pom 与生效 settings），以及 SQLite / MySQL / MariaDB / Redis 数据库客户端（默认只读、受控写入、DDL 两阶段确认）。

详见 [一键运行与数据库](docs/features/run-and-database.md)。

### 数据安全

- **patch 补丁机制**：改动可审阅、可回滚；环境变量自动注入，敏感值不落明文。
- **工具参数与诊断**：原来省略的字段仍可省略。`worktree_manage.provider` 和前后台命令的 `shell` 可用 `auto`，`session_list.state` 可用 `all`。`ask_user` 用 `timeoutSec=-1` 和 `timeoutAction=default` 继承设置，0 秒仍表示本次不限时。派单时空字符串 `reasoning` 沿用目标模型默认值。布尔选项请传真正的布尔值，例如 `replaceAll=false`。
- **工具诊断页**：按模型、会话或工具筛选当前窗口的近期记录，查看请求协议、严格模式、声明及必填字段、实际返回字段和失败码。全填率的分母仅含带可选参数且有声明记录的调用。参数全填本身不代表失败。诊断只保存在内存，字段对照来自客户端发送前的请求，无法反映网关后续转换。旧会话不回填。
- **子代理模型**：在「设置 → AI 助手 → 子代理 → 允许主代理自选模型」中按账号勾选候选模型。列表加宽显示长模型名，并随窄窗口收缩。
- **子代理问答** 在会话中显示子代理的问题、备选项和主代理回复原文。点「回放」可重看这段对话，点「原文」可核对调用参数和投递回执。回放不会重新发送消息。
- **子代理隔离**：`spawn_agent` 默认 `isolation=none`、`provider=auto`。需要独立副本时选 `isolation=worktree`，强制目录快照再选 `provider=snapshot`。创建时跳过 Git 确认忽略的未跟踪文件，保留链接检查、16 MiB 单文件及 256 MiB 总量限制。快照预检明确拒绝后，同一轮相同隔离方式的重复派单会提前熔断。
- **新会话上下文窗口** 在 `ai_new_session` 的 `params` 中可同时传 `{"contextWindow":"256K","reasoning":"high"}`。上限支持 2048～8388608 tokens 和 K/M 写法，`0` 恢复模型窗口。省略时新会话使用模型窗口，复用空会话保留原上限。指定后可从 `created.contextWindow` 查看实际生效的 token 数，最大为模型窗口。
- **会话思考档位**：`spawn_agent` 和 `ai_new_session` 可传 `reasoning`，省略沿用模型设置；`none` 关闭，`on` 仅限有独立开启选项的模型，强度按模型菜单指定（如 `high`）。选择只对目标会话的当前模型生效，切换模型即解除。
- **权限与沙箱**：四档权限配审批链，新会话默认为「自动审批」档；子代理命令跑在 Windows 受限令牌沙箱中，失败即拒。
- **操作留痕**：打开 / 保存 / 删除 / 设置变更 / 标签与视图切换 / AI 工具执行与审批摘要按月落本机 `activity/*.jsonl`，可筛选、导出，不记文件正文与密钥。
- **数据库**：默认只读，危险语句两阶段确认。
- **多窗口**：多个窗口共享同一工作区时，关闭其中一个窗口，其余窗口继续接收目录变更。
- **工作区数据生命周期**：工作区数据可在项目内 `.cadt` 与应用数据目录之间往返切换，自动识别上次保留的旧副本并先备份再替换；旧副本被外部修改时展示文件级差异由用户选择保留哪一侧；移除工作区配置后重新选择原目录可恢复原有数据或创建全新工作区，也可在 设置 → 存储与清理 → 工作区数据 中管理历史备份与重新关联。

详见 [数据安全与权限](docs/features/security.md)。

### 截图

> 全部为本机 Windows 11 实机截图（暗色为主，含一套浅色主题）；点击图片可看原图。

浅色主题用浅灰侧栏衬托白色内容区，深色主题采用石墨灰底和较亮的正文。会话列表用不同深浅的底色标出当前会话和它在“最近”中的引用。深色主题的实心主按钮使用亮蓝底配白字，危险按钮和停止键共用亮红底配白色前景。

| 主界面（浅色主题） | AI 助手 + 内置浏览器标签页 |
| --- | --- |
| ![主界面（浅色）](docs/screenshots/main-light.png) | ![AI 助手 + 内置浏览器](docs/screenshots/ai-browser.png) |
| **AI 会话 / 聊天侧栏**：「会话 | 聊天」分段，聊天会话与群聊分区上下排布；聊天模式默认只带聊天工具，可视化规则常驻、不必先加载技能；配图倾向分较多 / 适中 / 较少 / 禁用四档，在权限菜单里按会话切换，禁用后不画图、围栏只按代码显示；要改文件或跑命令时 AI 会先切换到工作工具。切换后工具目录和使用提示随下一次请求更新，不改变权限档。状态行有箭头时可展开过程，对勾表示已完成且没有可展开的步骤 | **表格视图**：百万行级虚拟滚动，逐列筛选与列统计 |
| ![AI 助手面板](docs/screenshots/ai-panel.png) | ![表格视图](docs/screenshots/table-view.png) |
| **数据库客户端**：SQLite / MySQL / MariaDB / Redis，默认只读 + 受控写入 | **Maven 工具窗口**：生命周期、依赖、插件、模块与运行输出 |
| ![数据库](docs/screenshots/database.png) | ![Maven](docs/screenshots/maven.png) |
| **代码运行面板**：`F5` 直接跑，ANSI 颜色、GBK 转码、报错可点 | **Git 图谱**：泳道拓扑、ref 树、提交详情与差异 |
| ![代码运行](docs/screenshots/run-panel.png) | ![Git 图谱](docs/screenshots/git-graph.png) |
| **接口调试**：多方法、环境变量、cURL 导入、收藏与历史 |  |
| ![接口调试](docs/screenshots/api-client.png) |  |
| **使用统计**：Token 热力图 / 每日趋势 / 模型占比 | **操作记录**：用户与 AI 的状态改变类操作留痕 |
| ![使用统计](docs/screenshots/usage-stats.png) | ![操作记录](docs/screenshots/activity-log.png) |
| **外部工具**：8 个能力槽，多后端排序与失败回退 | **桌面控制**：AI 操作第三方原生窗口，工具逐个授权 |
| ![外部工具](docs/screenshots/external-tools.png) | ![桌面控制](docs/screenshots/desktop-control.png) |
| **端侧自动分类器**：ONNX 语义判定 + 阈值，低分转人工审批 | **代码大纲**：结构视图列出函数与分节，点击跳转 |
| ![端侧自动分类器](docs/screenshots/local-classifier.png) | ![代码大纲](docs/screenshots/code-outline.png) |
| **临时文件**：新建 → 临时文件，选语言即选扩展名，免起名自动保存 | **纯编辑区**：收起 AI 面板后的全宽代码视图 |
| ![临时文件](docs/screenshots/new-file-menu.png) | ![纯编辑区](docs/screenshots/editor.png) |

## 快速开始

### 下载与安装

在 [Gitee Releases](https://gitee.com/candysweet-cdt/CaDt-DataLens/releases) 下载最新发行版（GitHub 镜像：[candysweet-cdt/CaDt-DataLens](https://github.com/candysweet-cdt/CaDt-DataLens)）。仓库源码可能超前于最新发行版，稳定使用请以 Releases 为准；程序内「检查更新」读取的也是 Gitee Releases。

| 形态 | 说明 |
| --- | --- |
| **安装包**（`*-installer.exe`） | NSIS 打包，按当前用户安装到 `%LOCALAPPDATA%\Programs\CaDt-DataLens`，**无需管理员权限**。自动检测并静默安装 WebView2 运行时；安装时可勾选文件关联、资源管理器右键菜单、Agent Skill、用户 PATH、桌面快捷方式（默认全部勾选，均写入 HKCU，不需要的可取消）。覆盖安装沿用上次安装目录；卸载撤销注册表集成，但保留 `%APPDATA%\CandySweet\CaDt-DataLens` 下的配置与安装目录下的 `plugins\`。 |
| **便携版**（单 exe） | 不写任何注册表，配置仍在 `%APPDATA%\CandySweet\CaDt-DataLens`。文件关联、右键菜单、PATH、Agent Skill 都可在程序内「设置 → 系统集成」按需开启。 |

### 系统要求

- Windows 10 / 11（需要 WebView2 Runtime；Windows 11 自带，Windows 10 若缺失，安装包会自动补装）。
- 不需要管理员权限，不需要另装 Node / Chromium / 数据库 / 解释器（运行代码功能按需使用本机已装的解释器）。

### 首次启动

**试一次只读分析**　配置好模型后，按 `Alt+9` 打开 AI 面板，把两份非敏感的 JSON 样例拖入输入区，试着问「请只比较这两份配置，按字段路径列出缺失项和类型差异，不修改文件」。对照原文核实其中一项，再决定下一步。

1. 双击 exe 进入欢迎页，拖入文件或 `Ctrl+O` 打开；也可以直接把文件路径作为命令行参数传入（见 [命令行](docs/reference/cli.md)）。
2. `Ctrl+Shift+P` 打开命令面板，`Alt+9` 开关 AI 面板，`F5` 运行当前文件。
   分屏时，双击标签可收起 AI 面板，双击 AI 标题栏空白处可收起编辑区。再次双击可恢复分屏。若已开启「双击关闭」，双击标签仍会关闭该页。
3. 想把 `.json` 等类型默认交给本程序：Windows 11 需要在「打开方式」里手动选择一次并勾选「始终」。

## 使用

### 命令行

```bat
CaDt-DataLens.exe "D:\data\sample.json:42:8"
CaDt-DataLens.exe --convert config.yaml --to json --stdout > config.json
CaDt-DataLens.exe --ai-session=<id>
CaDt-DataLens.exe --open-settings=general
```

同一进程的多个编辑窗口共用一个独立设置窗。首次打开时先显示与当前主题一致的骨架屏，设置页就绪后自动替换；加载超过 5 秒时，可点击「重新加载」。关闭只隐藏窗口，直到退出应用才释放。再从任一编辑窗口打开，设置窗会跟随该窗口的工作区并跳转到指定页面。

轻量编辑：右键文件树文件或文件标签 → 更多 →「在轻量编辑窗口打开」。每窗独立编辑一份磁盘文件，不带入主窗未保存的内容。默认外部打开仍进入完整界面，可在设置 → 通用 →「外部单文件打开方式」改为轻量；也可以在命令行临时指定。Markdown 在轻量窗按源码编辑。主窗 AI 可列出、查询、打开、定位、切换和关闭本窗所辖且会话有权访问的轻量窗，不自动读取未保存正文。

支持打开定位（`路径[:行[:列]]`、`--line` / `--column` / `--goto`）、定点打开（`--open-settings` / `--ai-session` / `--memo`）、窗口形态（`--light` / `--full` / `--new-window` / `--ai-float` / `--debug-console` / `--harness` / `--quit` / `--screenshot`），以及 headless 子命令（`--convert` 格式互转、`--check-patch` / `--apply-patch` / `--revert-patch` 补丁、`--integrate` / `--unintegrate` 系统集成、`agent` AI 无头执行（`--resume` 续跑、`--fork-session` 分叉后运行）、`mcp-bridge` HTTP 工具桥）。完整参数与退出码见 [命令行参考](docs/reference/cli.md)。

### 支持的文件类型

JSON / JSONL、YAML / XML / SVG、CSV / TSV、TOML、INI / Properties、Markdown、补丁、几十种代码语言、图片 / 视频 / 音频与二进制；未识别的二进制按纯文本或只读十六进制展示。完整扩展名与可用视图见 [支持的文件类型](docs/reference/file-types.md)。

AI 回复中的 HTML 围栏卡片按内容自然展开；SVG、Mermaid、ECharts 等图表保留单层内联预览，点右上角全屏后可缩放、拖拽平移或一键适应窗口。

AI 回复中的 `html` 围栏默认是可交互的：卡片里的按钮、输入框、切换可以直接操作。页面在沙箱中运行：发不出 fetch 这类请求、访问不到应用，库只能来自白名单 CDN，卡里的链接只在你点击时才交给系统浏览器。`html static` 保持静态卡片，也可以在 AI 设置的聊天显示区关闭「HTML 卡片交互」。应用窗口里由网页触发的下载一律取消，不再直接写进下载目录（应用自己的导出、保存走文件对话框，不受影响）。

在聊天里试试「把正弦和余弦画在一张图上，用滑块调节正弦曲线的振幅」。AI 回复里的 `plot` 围栏会直接显示函数图。悬停读数，点击图例显隐曲线，拖动画面平移，点图后滚轮缩放（也可按住 Ctrl 滚动）。键盘方向键可平移，加减键可缩放，Home 重置视图和参数。

```plot
y = a*sin(x)
y = cos(x)
x = [-2pi, 2pi]
y = [-3.5, 3.5]
a = 1 [-3, 3, 0.1]
```

每行写一个等式，最多 6 条曲线和 6 个单字母参数。上例的 `a` 初值为 1，范围从 −3 到 3，步长 0.1 可省略。横轴默认范围为 `[-5, 5]`，省略纵轴范围时按初始曲线估算，调参后点「适应纵轴」可重新计算。支持 `+ - * / ^`、`pi`、`e`、弧度制三角函数、`exp`、`ln`、`log`（自然对数）、`log2`、`log10`、`sqrt` 和 `abs` 等。图像按有限采样点绘制，高频振荡或极窄的间断处可放大查看。

要画三维曲面，可以让 AI「用 plot3d 画 z = a sin(√(x²+y²))，给振幅加滑块」。拖动画面旋转，悬停查看网格上的近似坐标。点击画面后滚轮缩放，也可用加减按钮。点「线框」切换显示方式，双击画面或按 Home 恢复初始视角和参数。

```plot3d
z = a*sin(sqrt(x^2+y^2))
x = [-10,10]
y = [-10,10]
a = 1 [0,3,0.1]
```

每个 `plot3d` 围栏画一张曲面。x、y 默认范围均为 `[-5,5]`，可另写 `z = [-3,3]` 固定高度范围。曲面按 100×100 网格单元采样，各轴独立缩放，过窄的峰谷可能漏采。WebGL 不可用时保留线框。导出的 SVG 内嵌当前视角的 PNG 快照。

AI 主回答还支持在 `model interactive` 中旋转模型，在 `echarts interactive` 中切换图例、缩放区间。在 AI 的聊天显示设置中，「图表卡片交互」同时控制函数图与 ECharts，关闭后保留静态图。模型交互可单独关闭。全屏和「保存当前画面」使用当前状态的静态 SVG，「另存源码」保留原始声明，文件放在当前工作区 `.cadt/answers/`。模型的「独立预览」不与卡片同步视角。没有工作区也可以复制源码。

Markdown 的「即时编辑」视图沿用预览的排版，标题、粗体、斜体、行内代码和简单列表可随输入更新。正文回车后可在新段落直接续写，光标超出可见区域时页面随光标滚动。点击 Markdown 表格的单元格可直接编辑，按 `Tab` 换到下一格。代码围栏等复杂块可点击修改源码，切到「代码视图」后可以接着撤销。

## 文档

| 文档 | 内容 |
| --- | --- |
| [数据查看与开发](docs/features/data-viewing.md) | 格式与视图、编辑与文件、外观、多文件 |
| [一键运行与数据库](docs/features/run-and-database.md) | 运行代码、数据库客户端 |
| [Agent 宿主能力](docs/features/agent-host.md) | 生命周期钩子、AI 助手全量能力 |
| [数据安全与权限](docs/features/security.md) | 本地化、权限、补丁、worktree、沙箱、保守处理 |
| [快捷键参考](docs/reference/shortcuts.md) | 三套键位风格、全局热键、终端与 Git 键位 |
| [支持的文件类型](docs/reference/file-types.md) | 扩展名与可用视图、文件大小阈值 |
| [命令行参考](docs/reference/cli.md) | 全部开关、headless 子命令、退出码 |
| [已知限制](docs/reference/known-limits.md) | 平台、文件、多窗口、运行代码、沙箱边界 |
| [上手教程](docs/tutorial.md) | 搜索排除表、生命周期钩子、JSONPath、便签定位点、认知索引等专题 |
| [插件开发指南](docs/plugins/README.md) | 插件契约、信任模型、随仓库分发的样例 |
| [离线语音输入插件](docs/plugins/examples/offline-voice-input/README.md) | 在 AI 输入框旁点麦克风直达插件市场，安装后在 Windows x64 离线转写简体中文和英文 |
| [内置 Agent Skill](docs/skills/README.md) | 随仓库分发的技能清单 |
| [示例数据](docs/samples/README.md) | 按格式提供的合成示例，可直接打开 |
| [仓库目录地图](docs/repo-layout.md) | 逐文件 / 逐包职责与暗约束 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

## 从源码构建

前置条件：

- Windows 10 / 11（需要 WebView2 Runtime）
- Go 1.26+
- Node.js 22.18+（原生类型剥离，前端测试直接跑 `.ts` 所需）
- Wails CLI v3.1.0+（`wails3`，用于生成 Windows 图标 / 清单 / 版本资源）

```bash
go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0
# 主仓库（Gitee）或 GitHub 镜像，二选一
git clone https://gitee.com/candysweet-cdt/CaDt-DataLens.git
# git clone https://github.com/candysweet-cdt/CaDt-DataLens.git
cd CaDt-DataLens
cd frontend && npm install && npm run build && cd ..   # 首次克隆必做：dist 被 gitignore，缺它 go:embed 编译失败
powershell -ExecutionPolicy Bypass -File tools/rebuild-exe.ps1
```

- `tools/rebuild-exe.ps1` 先跑 Go + 前端测试门，再构建 `build/bin/CaDt-DataLens.exe` 并替换仓库根目录的便携副本 `datalens.exe`；`wails3 doctor` 可检查环境。
- 提交前的全量门禁是 `powershell -NoProfile -File tools/check.ps1`（双击入口 `tools/check.cmd`）。
- 安装包：`tools\build-installer.cmd`（需 NSIS 3 与 signtool），产物 `build/bin/CaDt-DataLens-<版本>-amd64-installer.exe`。
- 构建变体：加 `-IncludeMCP` 会编译进 v3 内置 MCP server（外部 agent 经 Streamable HTTP 驱动应用界面，含 `js_eval` 等重权能工具），令牌与端点写入 `<应用数据目录>\mcp-server.json`；**标准构建完全不含该端点**。
- 只调前端时可用 mock 数据在浏览器里跑：`cd frontend && npm run dev`，打开 `http://localhost:5173/`，mock 场景参数如 `?jsonl` `?yaml` `?csv` `?large` `?gbk`（走 `mock://samples/`，不读写真实磁盘）。
- AI 默认使用结构化输入框。在正文中输入 `/`，点击技能或按 Tab、Enter 插入胶囊，写完再发送。只有开头完整匹配的系统命令（如 `/compact`）会执行；不选技能时，斜杠文本按原文发送。按键盘 Tab 或点击预测末尾的 `Tab` 都能采纳下一句，不会直接发送。
- 在工作会话或「聊天」下的单聊菜单中选择「在标签页中打开」，可在面板和标签页中编辑同一份草稿。单聊使用精简输入框，点击统计栏左侧的权限按钮可调整当前聊天的配图倾向。单聊在主面板和标签页都隐藏「持续模式」，仅在开启工作工具后显示「摘要」。未开启工作工具时，「更多」菜单隐藏 Git 操作、过程显示设置、技能管理和会话数据，悬浮窗可直接新建聊天。工作会话、单聊、侧边聊天和子代理共用消息区和输入框。子代理可接收补充指示，模型和权限由派单时的配置决定。
- 工作会话发送第一条消息后即可新建侧聊，无需等待回复完成。空会话、归档和只读会话隐藏新建入口。清空主会话后仍可打开已有侧聊。
- 标签页中的会话需要回答问题、处理审批或填写环境变量时，底部输入框会切换为对应表单。处理结束后恢复原草稿。子代理的审批仍由原派单会话处理。
- 归档主会话后，整组会话只读。恢复主会话时，之前单独归档的侧聊仍留在「已归档」。单独归档或删除侧聊不影响主会话和其他侧聊。
- 删除主会话时，已保存的侧聊转为独立会话，保留历史和当前归档状态。未保存的侧聊草稿及附件会在确认删除后丢弃。
- 工作侧聊默认名为「侧边聊天」，用第一条有效提问命名一次。侧聊可派自己的子代理，不能再用 `/side` 或在新会话中分支。子代理继续派单时受能力快照和层级限制。上翻历史后，点击「回到底部」可恢复跟随新内容。
- 左侧会话列表只自动展开当前聚焦主会话的侧聊：有运行、待处理、错误或完成未读等状态时展开，全部完成或空闲且无未读时默认收起；离开主会话时收起，收起后仍汇总状态标记。点击会话时间右侧的分支图标和数量，可手动展开或收起，切换主会话后恢复自动判定；搜索时仍展开匹配的侧聊。悬停或聚焦主会话后，点击右侧「…」可新建侧聊。侧聊与主会话共用聊天字体，各自维护权限和任务清单。有任务时，点击输入框上方的进度条目可展开清单。侧聊右上角的更多菜单可查看继承历史，发送消息后还可将侧聊转为独立会话。
- 标签页和主面板共用「AI 宽度」设置，自动档最大宽度为 920px，单聊沿用 800px 上限。生成期间输入框保留日常占位文案，排队、插话和抢占快捷键仍可用。
- AI 回答和会话监控支持行内公式 `\(…\)`、`$…$` 和独立公式 `\[…\]`、`$$…$$`。过宽的独立公式可横向滚动。`math` 围栏闭合后排版，`tex`、`latex` 围栏保留源码。
- 在 **设置 → AI 助手 → 输入框** 切换富文本或纯文本。行内附件、引用与技能、链接与路径、应用对象引用、开发与扩展、预览、文本标注按组列出，各项可单独设置。图片可选行内缩略图、行内单行胶囊或上方附件栏。关闭富文本保留子项选择。
- 单独粘贴网址、Markdown 链接、文件、目录、行列范围、Git 提交号、Issue / PR 链接、便签定位点等会显示为胶囊。手打或混在句子里的链接仍能直接编辑。右键 **显示原文** 可随时恢复富元素；需要逐字修改时选 **转为纯文本**。路径引用不自动附加文件或扫描目录。
- 输入 `@` 只显示可用前缀，不扫描文件。输入 `@se` 按 Tab 补为 `@session:`，再输入关键词搜索会话。用方向键选择，按 Tab、Enter 或点击插入引用，保留前后文。空格路径用 `@dir:"资料 目录"`。点击 `src/a.ts:12-30` 可选中整段，`src/a.ts:12:3-30:5` 精确到列，终列不含。按住 Shift 用左右键可逐个选中胶囊。
- 用 `@file:`、`@dir:`、`@session:` 限定路径或会话，或用 `@patch:`、`@plan:`、`@git:`、`@agent:`、`@term:`、`@job:`、`@browser:` 引用当前工作区里可用的对象。支持的来源可右键引用、复制定位点或拖入输入框。计划和分支可选择当前或固定版本。点开只看详情，不应用补丁、不切分支、不执行任务、不访问网页。
- 对象定位点 `cadt-ref://` 可在本地粘贴、查看和复制，**不等于同意模型读取**。从应用内选入的对象只发送类别和本次编号，不附正文。普通工作主会话要用 `read_reference` 查看状态或只读片段时，每次都要你确认。粘贴、手打、重启后恢复的定位点不能授权；需要读取请重新选入。
- JSON、代码、日志等可折叠预览，右键代码块选 **编辑代码块**，保存后原位更新，可撤销。颜色、时间戳和正则可悬停查看。网页只在主动选择 **预览网页（联网）** 后抓取纯文本；本地媒体和文档沿用现有查看器。插件标记默认关闭，见[富元素说明](docs/finished-plans/composer-entities.md)。
- 一次粘贴一个完整的本地会话 ID，输入框会显示带标题的会话胶囊。点击跳转，右键可复制 ID 或转回纯文本。标题只在本地显示；发给模型的会话引用只有编号和 ID，不附带目标会话的标题、摘要或正文。手打、分次粘贴、混合文本和未匹配的 ID 保持原样。新消息的气泡和原地编辑按正文位置还原行内内容。
- 同一条消息里，按首次出现顺序给图片编号。鼠标悬停在缩略图上或用键盘聚焦时显示图号。右键图片选「再次引用」，或在输入框右键选「引用已附图片」。行内缩略图模式下，重复粘贴或再次引用同一张图，每处都显示缩略图并复用图号：先看图 1、再看图 2、最后回到图 1，正文显示三张，实际只发两张。按最终图片格式和编码内容精确判重，不合并看起来相似的图片。纯文本模式的手写图号不会自动改写。
- 模型请求用[短标记和引用清单](docs/finished-plans/composer-semantic-references.md)对应会话、图片、文件引用、选区、文件附件、长文本、消息引用和技能，不会因这份清单自动打开文件或读取会话。重启后恢复的草稿或排队消息若提示缺图，请移除提示并重新附图再发送。
- 文件、图片、折叠的长文本和消息引用可在正文中拖动，右键可预览、复制、移除或定位来源；拖入图片会先显示加载占位。代码、链接、文件路径和常用 Markdown 标记保留原文高亮；Ctrl+点击打开链接或定位文件。重启后草稿中仅剩文字的附件需要重新附加。前端调试时可加 `?richComposer=0` 临时切回原输入框。

## 项目结构

```text
CaDt-DataLens/
├── main.go  app_core.go  app_window.go  app_infra.go  app_dialogs.go
│                       应用核心与生命周期（版本号真源在 app_core.go 的 appVersion）
├── host.go  embed_assets.go
│                       宿主接线：Wails 运行时兼容层 + 各引擎依赖注入 + 三份 go:embed
├── window_host.go  window_factory.go  window_geometry.go  window_close.go  window_aux.go
│                       窗口宿主：注册表与跨窗投递、建窗、几何记忆、托盘与退出、辅助窗与热键
├── platform_windows.go  platform_other.go
│                       平台 glue（成对出现，_other 桩同样要能编译）
├── convert_cli.go  bridge_app.go  app_lifecycle.go  app_field_bindings.go  devtools_support_windows*.go
│                       CLI、绑定壳、生命周期与开发者工具变体
├── internal/          纯引擎，100 余个包（AI / 存储 / 检索 / 终端 / 补丁 / 沙箱 / 数据库 / MCP / 窗口…），
│                       零 Wails 框架依赖，依赖只走 New(Deps) 构造注入
├── frontend/          原生 TypeScript 前端：src/main.ts 是组合根，其余按域进
│                       core/ editor/ ai/ shell/ settings/ bridge/ terminal/ explorer/ reading/ …
├── docs/              功能文档、参考表、插件与技能、示例数据、截图
├── tools/  scripts/   门禁、一键重建、安装包与签名、跨 harness 命令守卫、模型训练脚本
├── build/             Wails 构建资源、NSIS 脚本、build/bin 产物
└── testdata/  third_party/   守卫基线与本地补丁依赖（go-webview2）
```

逐文件 / 逐包职责与暗约束见 [docs/repo-layout.md](docs/repo-layout.md)（Go 后端 / 前端 / docs 三份分册）。

## 已知限制

- 仅面向 Windows；macOS / Linux 只保证能交叉编译，未做验收。
- 文件超过 10 MB 只读打开、超过 100 MB 拒绝打开；图片预览上限 32 MB，媒体字节视图只展示前 1 MB。
- 多窗口是同一进程内的多个原生窗口：共享设置，但不自动同步已打开的文件列表；同时运行多个实例时，便签与 AI 会话有写权租约。
- 运行代码只跑当前单文件，不是完整交互终端，也不会自动安装依赖。
- **AI 子代理命令沙箱是误操作兜底，不是隔离保证**：读操作与网络不受限，硬链接别名可绕过能力 SID；规则层也看不到 AI 自写脚本内部起的 shell。

完整清单与细节见 [已知限制](docs/reference/known-limits.md)。

## 贡献

欢迎提 Issue 与 PR。

- **提 Issue**：用 [.github/ISSUE_TEMPLATE](.github/ISSUE_TEMPLATE) 里的模板。缺陷报告要求写清复现步骤、版本与环境，并**对同款模式做全仓扫描**（避免只修一处）；功能请求要求说明触碰哪一层、是否新增依赖与验收标准。
- **提 PR**：
  - 先跑通门禁 `powershell -NoProfile -File tools/check.ps1`（只判定不修复；确需跳过由维护者用 `-Skip -Reason`）。
  - 提交信息用 conventional commits + 中文描述，一次提交一个主题。
  - **红线：作为 PR 提交出去的改动不带 `CHANGELOG.md` / `README.md` / `docs/` 等共享文档**——这类文件是全局共享的，PR 改动几乎必然与本地改动冲突。PR 合并后由合入方在本地补写文档；PR 本身是纯文档改动（勘误 / 补充）时不在此列。
- **维护者专属文件**（软约定，非维护者请先交给维护者拍板）：`CHANGELOG.md`、`README.md`、版本号真源与同步产物、内置技能 `docs/skills/**/SKILL.md`、AI 工具与 MCP 定义文件。

## 许可证

项目代码基于 **Apache License 2.0** 开源，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

- 第三方组件的完整许可说明见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
- 内置字体使用 SIL Open Font License 1.1，详见 [frontend/public/fonts/OFL.txt](frontend/public/fonts/OFL.txt)。
- jsoneditor 使用 Apache License 2.0，详见 [frontend/public/vendor/LICENSE.jsoneditor](frontend/public/vendor/LICENSE.jsoneditor) 与 [NOTICE.jsoneditor](frontend/public/vendor/NOTICE.jsoneditor)。
- 主题中的产品名称（Darcula、IDEA 等）仅用于标识配色来源，本项目与 JetBrains 无隶属关系。

## 第三方组件

| 许可 | 组件 |
| --- | --- |
| MIT | [Wails v3](https://github.com/wailsapp/wails) · [js-yaml](https://github.com/nodeca/js-yaml) · [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) · [Papa Parse](https://github.com/mholt/PapaParse) · [markdown-it](https://github.com/markdown-it/markdown-it) · [KaTeX](https://katex.org/) · [@vscode/markdown-it-katex](https://github.com/microsoft/vscode-markdown-it-katex) · [go-pty](https://github.com/aymanbagabas/go-pty) |
| Apache-2.0 | [jsoneditor](https://github.com/josdejong/jsoneditor) · [DOMPurify](https://github.com/cure53/DOMPurify) |
| BSD-3-Clause | [Ace editor](https://ace.c9.io/) 语言模式 · [highlight.js](https://highlightjs.org/) · [smol-toml](https://github.com/squirrelchat/smol-toml) |
| OFL-1.1 | [Inter](https://github.com/rsms/inter) · [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) · [Fira Code](https://github.com/tonsky/FiraCode) |
| 懒加载（`public/vendor/`） | ECharts 6 · ELK.js 0.12 · mermaid · pdf.js · three.js · 词云两件 · xterm —— 许可文本在 [frontend/public/vendor/licenses/](frontend/public/vendor/licenses/) 与各库目录内 |

Go 侧依赖的完整版本清单见 [go.mod](go.mod) / [go.sum](go.sum)。

<div align="center">
  <img src="frontend/public/brand/banner-light.png" width="60%" alt="CandySweet">
  <p>
    <sub>OraSkyC · CandySweet</sub><br>
    <sub>Copyright © 2026 CandySweet · All Rights Reserved</sub>
  </p>
</div>
