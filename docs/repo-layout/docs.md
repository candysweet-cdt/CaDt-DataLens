# `docs/` 目录

> 本文件从 `docs/repo-layout.md`（仓库目录地图总入口）拆出，按需读取。
> 返回总入口：[repo-layout.md](../repo-layout.md)；其余分册：[Go 后端](go.md) · [前端](frontend.md) · [docs](docs.md)

## `docs/`
- `packaging.md`（打包与发布）、`plugins/`、`skills/`、`samples/`、`screenshots/`、`icons/`、`legal/`、`mcp-samples/`（外部工具本地来源示例：SAPI TTS / Windows OCR / whisper ASR）；三份脚本已随 exe 内嵌、可在设置 → AI → 外部工具 → MCP 服务器 → 内置示例一键安装，本目录保留用于单独分发、审查与修改（Python / whisper 模型 / OCR 引擎仍不打包）
- `reference/`：从 README 外迁的四份参考表——`shortcuts.md`（快捷键，镜像 `frontend/src/core/keybindings.ts` + `editor-keybindings.ts`，改键位改源码不改此页）、`file-types.md`（扩展名与可用视图，镜像 `frontend/src/core/formats.ts`）、`cli.md`（全部开关与 headless 子命令，镜像三段 `Usage` 常量）、`known-limits.md`（已知限制）。README 只留链接与摘要，长表不在根文档展开
- `site/`：**官网页面源文件**（2026-12-28 新增，与 CaDt-Perch 的 `docs/site/` 同一套做法）：纯静态首页 `index.html` + `site.css` + `site.js` 与文档入口页 `docs/index.html`，无构建、无外部字体 / 脚本 / 图片请求，整目录原样发布；截图在 `site/assets/screenshots/`（浅色主题 + 合成演示数据，**不与 `screenshots/` 的实机截图混用**）。页面上的下载直链是 **Gitee 钉版本**的（Gitee 的 `releases/latest/download/<文件>` 返回 404），**发版后要同步改版本号与直链**；同步清单、截图重拍注意事项与文案的事实来源见 [site/README.md](../site/README.md)。**不进 exe、不参与 `npm test` 与门禁**
- `finished-plans/`：已实施完的方案存档（167 份）。**完整清单按主题分组见 [INDEX.md](../finished-plans/INDEX.md)**（一行一份，标题沿用方案原文）；下方 `unfinished-plans/` 条目里提到的方案完成后也移入此处。
- `unfinished-plans/`：未开工/进行中的方案（当前 20 篇：6 篇未开工 + 14 篇部分已实施），**完整清单见 [INDEX.md](../unfinished-plans/INDEX.md)**（按状态分类）；已实施的方案完成即移入 `finished-plans/`，已定不实施 / 调研成品 / 议题清单 / 作者搁置的方案移入 `reports/`（如 `ai-rerank.md` 2026-12-06、`browser-context-menu.md` 与 `context-menu-customization.md` 2026-12-10、`cli-harness-p4.md` / `openidea-zed-editor-reverse-research.md` / `plugin-workspace-scope.md` 2026-12-10 移入）。**本目录只放「能开工」的东西**，别把调研与议题塞进来凑数；同一件事的子专项直接并进宿主方案，原文移入 `reports/` 存档（2026-12-10：`select-native-removal.md` 并入 `select-unified.md` §11、`code-consolidation-followups.md` 的 #4 并入 `modal-shell.md` §七）。
- `collaboration/`：团队协作与交付流程（入口 [README.md](../collaboration/README.md)）：角色写边界、git 纪律、并行隔离、门禁、发版、事故复盘、外部 PR 收口；模板在 `collaboration/templates/`
- `adapters/`：跨 harness 消息桥接的**适配器样例**（2026-12-09，方案 `unfinished-plans/cross-harness-session-bridge.md`）：`bridge-client.mjs` 是契约侧共用小库（入站只写不认领、出站单消费者读完即 ack+删，落地一律 temp+`link`），`codex-adapter.mjs` 是 Codex 适配器（`--probe` 只读探测 / `--frames` 打印 JSON-RPC 帧 / `--attach` 需显式实验开关）、`dsh-adapter.mjs` 是 dsh 适配器（`--probe` 列出可续会话 / `--attach` 用 `dsh --profile headless --session-id` 续跑并把回答按 `fromSession` 投回）。**只服务外部脚本**：不进 exe、不进 `frontend/`、不参与 `npm test` 与门禁，可独立用各家 SDK 升级
  - `dsh-desktop-mcp-adapter.mjs` 用 DSH Desktop 的回环 MCP 连接指定 GUI 会话，从其历史匹配回复并回投原 CaDt 会话。`dsh-desktop-mcp.mjs` 处理连接和协议，`dsh-desktop-mcp-adapter.test.mjs` 覆盖回复归属和发送响应丢失后的恢复。
  - `dsh-cadt-mailbox.mjs` 是可通过本目录 `npm pack` 构建的 DSH Host 命令插件。它注册手动回信的 `/cadt-send` 和模型自动回信的 `/cadt-ask`，与适配器共用 `dsh-desktop-routes.mjs` 记录和读取回信路由。
- `icon-guidelines.md`
- `reports/optimization-proposals.md`：体积与性能优化提案（含实测体积基线）
- `reports/cli-harness-p4.md`：CLI harness P4 对外协议候选与评审议题（MCP stdio / ACP 探针 / stream-json / 受限写入放开），2026-12-10 从 `unfinished-plans/` 移入——**是议题清单不是方案**，每项要立项时先评审访问与授权模型再做连通性探针
- `reports/openidea-zed-editor-reverse-research.md`：OpenIDEA / Zed 编辑器十专题反向调研（2026-12-04 成文，2026-12-10 从 `unfinished-plans/` 移入）——调研已完成、方案未批准未开工；与 `cross-platform.md` 同型，将来若立项另立新方案
- `reports/plugin-workspace-scope.md`：插件启用分工作区 / 全局方案（2026-11-29 定稿，2026-12-10 从 `unfinished-plans/` 移入）——**方向已批准但作者明确要求搁置**；重启时先按新路径重写第 2 节（`frontend/src/plugin/plugins.ts`、`settings/panes/settings-pane-plugins.ts`、`internal/plugins/hooks.go`）
- `reports/external-file-viewers.md`：外部文件预览选型评估（open-file-viewer / kkFileView），**结论为两者均不引入**（2026-11-21 从 `unfinished-plans/` 归档到此——决策已定、不会再产生实施动作；格式预览与 AI 提取分层另见 `finished-plans/format-preview-and-ai-extraction.md`（2026-12-10 已实施归档；原 `unfinished-plans/pdf-xlsx-docx-preview.md` 于 2026-12-10 重写并改名））
- `reports/cross-platform.md`：跨平台可行性评估（2026-11-17 成文，2026-11-21 从 `unfinished-plans/` 归档到此）——结论 macOS 是唯一值得做的第二平台、Linux 不做 GUI，评估完成但移植未开工未批准；已完成的三处交叉编译修复 + 两道护栏（静态扫描 / check-crossbuild）留作依据，将来若立项移植另立新方案
- `reports/ai-segmented-compact.md`：分段压缩方案（2026-11-18 成文，2026-11-22 复评后从 `unfinished-plans/` 归档）——**结论为不实施**：方案的两个死因已被 2026-11-19 的「超窗兜底」（`startCompact` 按窗口比例截断转录，摘要请求一定发得出去）绕过，会话死锁已解；遗留的旧摘要被截断缺陷已单独修复，过时文案一并清理
- `reports/user-delegate-agent.md`：用户委托代理（让另一个模型代点审批）方案与复评（2026-11-22 从 `unfinished-plans/` 归档）——**结论为不做**：白名单里唯一安全的「只读探索 / 项目 allow 重复命令」在 auto 档已自动放行，净价值为 0；必弹点还在变多（4 天从 4 处到 7 处），委托红线表要永久跟随。**动手改审批链前值得一读**：§2 三条铁律（信息隔离 / 元权限不可委托 / 可撤销留痕）与 §三 可委托边界表是任何授权类需求的第一道过滤器。其中唯一零风险产出（操作留痕 actor 失真）已单独实施
- `reports/incident-2026-11-18-workspace-wipe.md`：**工作区被清空事故的完整取证与恢复记录**（2026-11-18 21:00，AI 红队会话的探针脚本 `find . -delete` 删掉整个仓库含 `.git`）。含事故链、行号级证据、三个 harness 的排除过程、恢复核查与取证命令。**动手改命令执行 / 沙箱 / 审批链之前先读第五节**——它记录了「规则层拦得住、但脚本内 `execSync` 完全绕过规则层」这个结构性盲区。
- `reports/incident-2026-11-27-sandbox-low-label.md`：**沙箱 standing Low 标签污染工作区事故**（提权联调把 Low 标签贴到仓库根，仓库内 exe 全变 Low，vite build 报 Access denied）。含 ACL/令牌取证、路径与进程对照实验、清理与构建复核；第六节记录 P0/P1 闭环（方向④私有写根、启动自检、特权启用、联调纪律）。**改沙箱写根 / ACL / 完整性标签前先读**。
