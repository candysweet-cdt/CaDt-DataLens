# `docs/` 目录

> 本文件从 `docs/repo-layout.md`（仓库目录地图总入口）拆出，按需读取。
> 返回总入口：[repo-layout.md](../repo-layout.md)；其余分册：[Go 后端](go.md) · [前端](frontend.md) · [docs](docs.md)

## `docs/`
- `packaging.md`（打包与发布）、`plugins/`、`skills/`、`samples/`、`screenshots/`、`icons/`、`legal/`、`mcp-samples/`（外部工具本地来源示例：SAPI TTS / Windows OCR / whisper ASR）；三份脚本已随 exe 内嵌、可在设置 → AI → 外部工具 → MCP 服务器 → 内置示例一键安装，本目录保留用于单独分发、审查与修改（Python / whisper 模型 / OCR 引擎仍不打包）
- `reference/`：从 README 外迁的四份参考表——`shortcuts.md`（快捷键，镜像 `frontend/src/core/keybindings.ts` + `editor-keybindings.ts`，改键位改源码不改此页）、`file-types.md`（扩展名与可用视图，镜像 `frontend/src/core/formats.ts`）、`cli.md`（全部开关与 headless 子命令，镜像三段 `Usage` 常量）、`known-limits.md`（已知限制）。README 只留链接与摘要，长表不在根文档展开
- `finished-plans/`：已实施完的方案存档（115 份）。**完整清单按主题分组见 [INDEX.md](../finished-plans/INDEX.md)**（一行一份，标题沿用方案原文）；下方 `unfinished-plans/` 条目里提到的方案完成后也移入此处。
- `unfinished-plans/`：未开工/进行中的方案（目前：`ai-rerank.md`、`pdf-xlsx-docx-preview.md`（PDF / xlsx / docx 预览，三期分报体积）、`multi-instance-sync.md`（P1–P5 已实施、群聊复用与手工双窗口验收待做））；已实施的方案完成即移入 `finished-plans/`（`desktop-mcp.md`（Windows 桌面操作 MCP：P1/P3/P4/P2 落地 + 实机回归通过，2026-11-22 归档移入）、`turn-fold-redesign.md`（轮次折叠：轮级折叠头 + 已答提问卡并入过程流已落地，治本整轮容器方向经实测否决、归档，2026-11-22）；2026-11-18 整理移入：`memo-panel.md`、`ai-group-chat.md`、`git-worktree.md`、`subagent-sandbox.md`、`bookmarks-app-control.md`、`auto-cache-cleanup.md`；`workspace-wipe-guard.md`（2026-11-19 移入，已实施）；`wails-v3-migration.md` / `wails-v3-event-filtering.md` / `multi-window-session-reuse.md`（2026-11-20 Wails v3 P0–P3 完成移入：一进程多窗口、事件桥、windowreg/newwindow/wailsjs 删除）；`tab-registry.md`（2026-11-22 成文当日实施并移入：「一切皆标签页」的 `TAB_KINDS` 注册表 + `createVirtualTabDoc` 工厂 + `doc.tabUnmount` 统一卸载契约）；群聊 G5 增强等后续范围如开工另立新方案）
- `collaboration/`：团队协作与交付流程（入口 [README.md](../collaboration/README.md)）：角色写边界、git 纪律、并行隔离、门禁、发版、事故复盘、外部 PR 收口；模板在 `collaboration/templates/`
- `icon-guidelines.md`
- `reports/optimization-proposals.md`：体积与性能优化提案（含实测体积基线）
- `reports/external-file-viewers.md`：外部文件预览选型评估（open-file-viewer / kkFileView），**结论为两者均不引入**（2026-11-21 从 `unfinished-plans/` 归档到此——决策已定、不会再产生实施动作；PDF/xlsx/docx 预览另见 `unfinished-plans/pdf-xlsx-docx-preview.md`）
- `reports/cross-platform.md`：跨平台可行性评估（2026-11-17 成文，2026-11-21 从 `unfinished-plans/` 归档到此）——结论 macOS 是唯一值得做的第二平台、Linux 不做 GUI，评估完成但移植未开工未批准；已完成的三处交叉编译修复 + 两道护栏（静态扫描 / check-crossbuild）留作依据，将来若立项移植另立新方案
- `reports/ai-segmented-compact.md`：分段压缩方案（2026-11-18 成文，2026-11-22 复评后从 `unfinished-plans/` 归档）——**结论为不实施**：方案的两个死因已被 2026-11-19 的「超窗兜底」（`startCompact` 按窗口比例截断转录，摘要请求一定发得出去）绕过，会话死锁已解；遗留的旧摘要被截断缺陷已单独修复，过时文案一并清理
- `reports/user-delegate-agent.md`：用户委托代理（让另一个模型代点审批）方案与复评（2026-11-22 从 `unfinished-plans/` 归档）——**结论为不做**：白名单里唯一安全的「只读探索 / 项目 allow 重复命令」在 auto 档已自动放行，净价值为 0；必弹点还在变多（4 天从 4 处到 7 处），委托红线表要永久跟随。**动手改审批链前值得一读**：§2 三条铁律（信息隔离 / 元权限不可委托 / 可撤销留痕）与 §三 可委托边界表是任何授权类需求的第一道过滤器。其中唯一零风险产出（操作留痕 actor 失真）已单独实施
- `reports/incident-2026-11-18-workspace-wipe.md`：**工作区被清空事故的完整取证与恢复记录**（2026-11-18 21:00，AI 红队会话的探针脚本 `find . -delete` 删掉整个仓库含 `.git`）。含事故链、行号级证据、三个 harness 的排除过程、恢复核查与取证命令。**动手改命令执行 / 沙箱 / 审批链之前先读第五节**——它记录了「规则层拦得住、但脚本内 `execSync` 完全绕过规则层」这个结构性盲区。
- `reports/incident-2026-11-27-sandbox-low-label.md`：**沙箱 standing Low 标签污染工作区事故**（提权联调把 Low 标签贴到仓库根，仓库内 exe 全变 Low，vite build 报 Access denied）。含 ACL/令牌取证、路径与进程对照实验、清理与构建复核；第六节记录 P0/P1 闭环（方向④私有写根、启动自检、特权启用、联调纪律）。**改沙箱写根 / ACL / 完整性标签前先读**。
