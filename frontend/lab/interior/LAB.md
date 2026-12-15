# DataLens 微交互试验台（离线原型）

**正式的试点评测入口在 [DataLens 应用内](NATIVE.md)。这里记录前一版离线原型及完整目录。**

这是内部试点，不是新业务路由。双击当前目录的 `DataLens-Interior.html` 即可离线使用，不必启动 DataLens。建议使用近期 Chrome / Edge。开发时也可以从已有 Vite 服务器打开 `/lab/interior/`。目录支持中文名、英文名、序号和交互描述检索；快捷键 `/` 聚焦搜索框。地址栏的 `#reorder-list` 等片段可以直接定位；右上可切换深色或减弱动效。

## 体验顺序

1. **图片灯箱**：点图，滚轮、双击或按钮缩放，放大后拖动，左右箭头换图，Esc 退出并返回原控件。
2. **展开全文**：连续展开、收起并调整窗口宽度，确认文字行高不被压缩。
3. **拖拽排序**：鼠标拖把手；或在把手上按空格抓取、上下移动、空格确认、Esc 撤销；右侧按钮也能调整。
4. **复制反馈**：只有点击才会尝试将固定示例文件名写入剪贴板；浏览器不允许时显示失败，也可以主动模拟失败。
5. **异步按钮**：模拟失败、快速双击和重试，观察防重及按钮宽度。模拟连接不发送请求。

所有输入只用于演示，不要输入真实密码、验证码或其他私人数据。切换示例会释放上一个示例并重置临时状态，不读工作区，不接账号、数据库和系统快捷键。离线构建禁用网络连接；手动打开“Interior 参考”会另开官方文档。

## 覆盖清单

[Interior 官方目录](https://www.interior.dev/docs) 的名称及顺序保存在 `inventory.ts`（2026-12-15 快照）。共 63 项，54 项按核心交互目标实现，9 项另标明差异。**这不是逐像素比对或 API 等价认证**。所有示例都是 DataLens 原生实现，不调用 React / Motion。不导入第三方组件源码，不复刻其弹簧参数；数据、文件、远端活动及网络延迟均为本地示例。

| 目录编号 | 模块 | 内容 |
| --- | --- | --- |
| 01–09 · 操作反馈 | `actions.ts` | Copy Button、Loading Button、Hold to Confirm、Like Burst、Ripple、Icon Morph、Press Depth、Reaction Bar、Status Tag |
| 10–18 · 输入控件 | `actions.ts` | Floating Label、Inline Validation、Password Strength、OTP Input、Tag Input、Expanding Search、Spring Switch、Number Stepper、Shortcut Keys |
| 19–23 · 异步状态 | `data.ts` | Skeleton Swap、Progress Bar、Load More、Streaming Text、Task Steps |
| 24–28 · 提醒与协作 | `data.ts` | Live Activity、Collapsible Banner、Presence Avatars、Typing Indicator、New Items Pill |
| 29–35 · 浮层与菜单 | `navigation.ts` | Modal、Popover、Tooltip Group、Command Palette、Drawer、Context Menu、Dropdown |
| 36–41 · 导航切换 | `navigation.ts` | Tabs、Segmented Control、Accordion、Wizard Steps、Pagination、Tree View |
| 42–46 · 滚动交互 | `motion.ts` | Sticky Header、Reading Progress、Scroll Spy、Snap Carousel、Hide on Scroll |
| 47–54 · 数据展示 | `data.ts` | Sortable Table、Filter Grid、Value Flash、Poll Results、Segment Meter、Spark Bars、Quota Ring、Heat Cells |
| 55–59 · 手势操作 | `motion.ts` | Slider Detents、Swipe Deck、Reorder List、Long Press、Lightbox |
| 60–63 · 内容呈现 | `motion.ts` | Text Reveal、Logo Marquee、Blur-up Image、Show More |

### 9 项额外简化

| 编号 | 原型边界 |
| --- | --- |
| 12 | 强度分段只作四项格式反馈，不评估真实口令安全。 |
| 18 | 快捷键回显示例仅在局部焦点下响应 Shift + K；不注册系统快捷键。 |
| 21 | 滚动续页基于滚动距离及固定 32 条示例日志，不接后端游标。 |
| 24 | 实时活动胶囊只在试验区内展示。 |
| 26 | 协作头像使用本地姓名缩写，不读取账号。 |
| 27 | 按钮模拟多人键入，不会读写聊天。 |
| 32 | 命令面板用本地关键词排序，不执行宿主命令。 |
| 37 | 分段选择只用一个滑块与文字过渡，代替双层反色遮罩。 |
| 62 | 渐进载图使用内置插图模拟慢加载，不发送图片请求。 |

## 依赖、构建与验收

- 复用已有按钮、输入、复选框、开关和图标，隔离示例 CSS。动效使用原生 CSS、Web Animations API、滚动吸附和 Pointer Events。试点源码不由正式入口导入，不新增包、锁文件、CDN 或启动服务。
- `build.mjs` 使用项目现有的 esbuild 生成单 HTML，并从打包清单拦截不允许的业务和运行时依赖。只生成试点文件，不写正式 dist。若项目未来移除该构建工具，请先复核构建方式，不要新增运行时依赖。
- 在 frontend 根目录、依赖已就绪且 Node.js 支持类型擦除的环境执行（本轮 Node 24）。浏览器验收使用独立 Chrome 临时配置；需要时通过 `CADT_SMOKE_BROWSER` 指向可用浏览器。

```powershell
node node_modules/typescript/bin/tsc -p lab/interior/tsconfig.json --pretty false
node lab/interior/build.mjs
node --test lab/interior/actions-check.mjs lab/interior/data-check.mjs lab/interior/navigation-check.mjs
node lab/interior/check.mjs --vite
```

本轮通过 TypeScript 检查、5 项专项测试和完整页面验收。文件直开、回环 HTTP、Vite 入口均可用。1366 / 375 / 320 CSS 像素宽度共挂载 189 次，未检测到横向溢出。另在空临时目录构建正式入口，75 个 HTML / JS / CSS 产物仅有正式 `index.html` 一个 HTML 入口，未匹配试点标记。正式入口、包清单、锁文件前后哈希一致。

这些结果不代替真机触屏、Wails / WebView2、屏幕阅读器和实际业务验收。剪贴板测试使用替身，不改系统剪贴板；真实权限依赖浏览器策略。建议先挑选交互，再考虑把稳定行为封装到现有公用组件，避免并行维护第二套组件库。
