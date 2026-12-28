# DataLens 官网源文件

CaDt-DataLens 官网页面源文件，与 CaDt-Perch 的 `docs/site/` 同一套做法：静态 HTML + CSS + 少量 JavaScript，无构建步骤、无外部字体 / 脚本 / 图片请求。

- 预览：双击 `index.html` 即可（`docs/` 链接在 `file://` 下不会自动落到 `index.html`，本地看文档页请直接打开 `docs/index.html`）；起一个静态服务器则与线上一致，例如在 `docs/site` 下执行 `python -m http.server 5198 --bind 127.0.0.1`。
- 部署：整目录原样发布即可，页面内一律相对路径，不绑定域名；服务器需按目录索引提供 `/docs/`（指向 `docs/index.html`）。
- 维护者自行发布；本目录只保存页面源文件，不包含部署脚本、凭据或服务器配置。

## 文件

- `index.html`：官网首页。顶部公告（可关闭并记住）、吸顶导航、首屏、主张、核心功能、Agent 宿主、界面预览、格式与视图表、下载、常见问题、关于项目、深色页脚。
- `docs/index.html`：文档入口页。按「入门 / 功能 / 参考 / 开发者 / 法律」分组列出仓库里的用户向文档，每张卡片链到 Gitee 上的 Markdown 正文（文档本身仍是仓库里的 `.md`，本站不复制一份）。
- `site.css`：全站样式，首页与文档页共用。默认**浅色**主题，深色主题只覆盖文件末尾的一组颜色令牌。
- `site.js`：主题切换、公告关闭、下载下拉、窄屏菜单、滚动渐入、主张逐词点亮、导航当前项、界面预览轮播。全部是渐进增强，禁用脚本时页面仍可完整阅读。
- `assets/`：
  - `icon-64.png`：应用图标（源 `build/appicon.png` 缩到 64px，导航与页脚按 32px 显示）。
  - `apple-touch-icon.png`：应用图标铺在海军蓝底上的 180px 版本。
  - `favicon.svg`、`favicon-32.png`：**简化版站点标记**（海军蓝圆角方块 + 放大镜 + 三条代码条）。应用图标细节多，16px 下糊成一团，所以 favicon 用这个简笔版本；它不是官方矢量 Logo，有正式矢量标记时直接替换。
  - `banner.png`：CandySweet 品牌横幅（与 Perch 官网同一份压缩图）。
  - `screenshots/`：官网用的程序界面截图，1380×900、**浅色主题、256 色 PNG**、全部是**合成演示数据**。不要与 `docs/screenshots/`（README 用的实机截图）混用。

## 设计

- 版式与 Perch 官网同源：吸顶导航、大圆角面板、`clamp()` 流式字号、深色页脚 + 描边水印（`DATALENS`）、滚动时模块渐入渐出、界面预览为胶囊分段 + 吸附轮播。两个站放在一起应当像同一个产品线的。
- 配色取自应用本身：强调色是应用浅色主题的强调蓝（`#2f6feb`），深色主题下取深色主题的 `#548af7`；「Agent 宿主」板块的海军蓝底与应用图标同色（`#0b1540`），标签前的三条色条是图标里三条代码条的颜色（橙 / 薄荷绿 / 长春花紫）。
- 字体是系统字体栈（与 Perch 相同），不加载外部字体。
- 在 Perch 的基础上多出的几处：主张区块（滚动到时逐词点亮）、Agent 宿主板块、窄屏的全高侧滑菜单（Perch 在窄屏直接隐藏导航）。

## 截图

`screenshots/` 里的五张来自前端的 mock 开发模式（`cd frontend && npm run dev`，场景参数 `?updatenone` 等），不读写真实磁盘，内容都是合成数据：

| 文件 | 内容 |
| --- | --- |
| `main-light.png` | 主界面：文件树 + `sample.json` 树视图 + AI 会话（读取当前文件后作答） |
| `table.png` | 表格视图：3000 行 × 9 列的订单 CSV |
| `markdown.png` | Markdown 预览：标题、引用、表格、代码高亮、列表 |
| `code.png` | 代码视图：Python 语法高亮 |
| `welcome.png` | 欢迎页：吉祥物插画、快捷键、常用入口 |

重拍时注意：mock 自带的回复都带「mock」字样、面包屑根节点是 `mock`、状态栏会提示「新版本」，这些不能进官网截图。页面上的 `width` / `height` / `alt` 随截图一起改。

## 下载链接的几条事实

- **主下载是 Gitee 钉版本的直链** `…/releases/download/v<版本>/CaDt-DataLens-<版本>-amd64-installer.exe`（v1.4.8 起资产名带版本号，避免旧客户端按固定资产名缓存旧包）。Gitee 的 `releases/latest/download/<文件>` 返回 404，所以做不到「自动跟随最新版」，发版后必须改链接。
- 发行版里只有安装包（`CaDt-DataLens-amd64-installer.exe`）和源码包，**没有独立的便携 exe**，页面上不给便携版下载链接。
- GitHub 镜像的 Releases 从 v1.4.8 起与 Gitee 同步建（两平台都在发），但页面上的下载直链仍只指向 Gitee（更新器只认 Gitee Release）；GitHub 只作为「源码镜像」出现，不给下载直链。
- 「安装包约 22 MB」是 v1.4.9 安装包的实测体积（22,771,360 字节；v1.4.8 时 22,717,040、v1.4.5 时 21,377,664）。README 里写的「约 17 MB / 便携版约 38 MB」已经过时。

## 文案的事实来源

页面上的每一条能力描述、数字与限制都取自仓库文档，改页面文案前先对照：`README.md`（功能、下载、系统要求、已知限制）、`docs/reference/file-types.md`（格式表）、`docs/reference/known-limits.md`、`docs/features/security.md` 与 `docs/legal/privacy.md`（常见问题里的隐私与密钥说明——**隐私表述必须与隐私协议一致**：软件自身不上传文件，但 AI 读取到的内容会随对话发送给用户配置的模型服务商）。

## 维护

- **发版时同步这些地方**（首页与文档页各有一份）：
  1. 公告文字与 `site.js` 里的记忆键 `datalens-notice-v<版本>`；
  2. 首屏下载主按钮与下拉第一项的直链版本号、按钮旁的 `最新版 · vX.Y.Z`；
  3. 下载区与文档页的「vX.Y.Z 发行版」链接、文档页的「当前版本」；
  4. 「关于项目」的当前版本与日期、页脚的 `vX.Y.Z`；
  5. `index.html` 里结构化数据的 `softwareVersion` 与 `datePublished`；
  6. 安装包体积若有明显变化，改「约 N MB」。
- 改版后用 1440 与 390 两种宽度检查：无横向溢出（看 `document.documentElement.scrollWidth` 是否等于视口宽）、标题断行落在词组边界、浅深主题都可读、窄屏菜单能打开且第一条不被导航栏遮住。
- 窄屏菜单层（`.menu-layer`）必须放在 `<header>` 之外：导航栏带 `backdrop-filter`，会成为固定定位后代的包含块。
- 页面不设置 `canonical`、`og:url`、`og:image`：域名确定后补上（这三项都需要绝对地址）。
- 本目录没有 404 页，是否需要取决于服务器。
