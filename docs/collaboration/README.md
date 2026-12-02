> 真源边界：本文负责「场景 → 文档」的导航、规范冲突时的优先级、本目录与 `AGENTS.md` 的边界；每类场景怎么做、怎么验见同目录对应文档，禁止操作的禁令原文与成因见 `AGENTS.md` §禁止操作（本文不复述）。

# 团队协作与交付流程（总入口）

本目录是 `AGENTS.md` 里协作与交付条款的**展开与执行面**：`AGENTS.md` 只留红线、约束与一段指针；「怎么做、怎么验、挂在哪」放这里，按场景读取，不随每轮上下文注入。

适用对象是**维护者 1 人 + 多个并行 AI 会话 / worktree**。不覆盖多人评审轮转（团队里没有第二个「人」），也不给外部贡献者加流程——外部 PR 只走 [external-pr.md](external-pr.md) 的 4 步收口。

## 新会话 5 分钟速览

第一次接手本仓库只看这一节，读完即可动手。目标：能独立跑通一次门禁、不踩三条硬规则。

### ① 唯一门禁（提交前必跑）

```powershell
powershell -NoProfile -File tools/check.ps1      # 双击入口：tools/check.cmd
```

四步串联：`gen-backend-types --check` → `arch:check` → `go test ./... -timeout 300s` → `npm test`。
退出码语义：`0` 全绿 / `1` 有步骤真失败 / `2` 环境未自举 / `3` 跳过参数不合法。

**退出码 2 不是失败，是「先去自举」**——缺 `frontend/dist` 就 `cd frontend && npm run build`（`frontend/dist` 被 `//go:embed all:frontend/dist` 编进根包，缺它 `go test` 会报 `pattern all:frontend/dist: no matching files found`），缺 `node_modules` 就 `cd frontend && npm install`。完整契约、红灯四分类见 [gates.md](gates.md)。

### ② 三条硬规则（违反即返工）

| # | 规则 | 依据 |
|---|---|---|
| 1 | 不做整文件回退：`git checkout` 任何形态、不带 `--staged` 的 `git restore`（含缩写与 shell 包装）一律不许 | `AGENTS.md` §禁止操作 + [git-workflow.md](git-workflow.md) |
| 2 | 不把未提交改动当可丢的东西：确需整文件回退先 `cp` 备份到 `.cadt/tmp/`，并让用户确认 | 2026-11-21 多会话叠加改动被一次回退清零 |
| 3 | 高危操作先隔离：红队 / 渗透 / 批量文件操作只在 `.cadt/tmp/sandbox-*` 里跑，脚本头断言 `pwd`、`execSync` 必传 `cwd` | 2026-11-18 `find . -delete` 9 秒清空仓库 |

### ③ 场景索引

不确定读哪份就查下一节的表。最高频的两个：**S8 门禁红**（每次提交都会遇到红）与 **S4 多会话同文件**（当前常态）。

## 场景 → 文档映射（S1–S10）

列固定为 6 列，判据列都必须能用一条命令或一次肉眼核对判定；判不出来的判据不算判据。

| 场景 | 一句话触发 | 主文档 | 配套（模板/脚本） | 完成判据（可判定） | 失败兜底 |
|---|---|---|---|---|---|
| **S1 新功能** | 产生用户可见能力 / 触碰绑定面 / AI 工具注册表 / 依赖 | [gates.md](gates.md) + [release.md](release.md) §方案归档收口 | — | 门禁全绿 + 方案已归档 + INDEX 条目数 = 目录 `.md` 数 − 1 | 先写方案再动码 |
| **S2 小修** | 不触绑定面 / 版本号 / 超线文件 | [git-workflow.md](git-workflow.md) | [templates/commit-message.md](templates/commit-message.md) | 改动面测试通过 + `git show` 的 diff 与描述一致 | 降级为 S1 |
| **S3 Bug** | 可复现缺陷 | [git-workflow.md](git-workflow.md) + [incidents.md](incidents.md)（阈值节） | — | 复现命令由红转绿 + 同款模式全仓扫描结论写进提交信息 | 曾致用户可见故障 → 按 S7 写报告 |
| **S4 多会话同文件** | 目标文件已有非自己的未提交改动 | [parallel-sessions.md](parallel-sessions.md) | — | 全程无整文件回退、他人改动零丢失 | 先备份再确认，见 `git-workflow.md` §4 |
| **S5 外部 PR 合入** | merge 任意 PR | [external-pr.md](external-pr.md) | `.github/pull_request_template.md` | 4 步全做完 + 事实复核逐条打勾 | 未复核不得发版 |
| **S6 发布** | 改 `appVersion` / 发版 | [release.md](release.md) | `tools/rebuild-exe.ps1`、`tools/build-installer.ps1` | `TestVersionFilesInSync` 通过 + 验签打印 `Successfully verified` + 便携版可启动 | 回滚版本号，不跳过检查 |
| **S7 事故** | 数据丢失 / 崩溃 / 环境损坏 / 发布回归 / 用户可见功能静默失效 | [incidents.md](incidents.md) | [templates/incident-report.md](templates/incident-report.md) | 证据链 + 未闭环清单 + 每条教训有文档落点 | 无落点的复盘视为未完成 |
| **S8 门禁红** | `tools/check.ps1` 非 0 退出 | [gates.md](gates.md) | `tools/check.ps1` | 归类记录（真失败 / 基线漂移 / 未自举 / 上游 bug） | 禁止「调基线 / 降并发 / 接管道」当修复 |
| **S9 换 harness** | 新增/更换 AI harness，或改 `BLOCKED_SUBCOMMANDS` | [git-workflow.md](git-workflow.md) §四 harness 挂载矩阵 | `tools/hooks/git-guard.mjs` | 四件套核对完毕 + `--check` 当场验证 | 不能配 deny 就写明「仅单层防护」 |
| **S10 方案归档** | 方案开工 / 实施完成 | [release.md](release.md) §方案归档收口 | — | INDEX 条目数 = 目录 `.md` 数 − 1 | 补漏项，别改自述数字 |

## 冲突时以谁为准

按下面的顺序取高优先级，**从高到低**：

1. `AGENTS.md` 的红线——禁止操作、代码规模与质量红线、维护者专属文件软约定、文档与提交红线；
2. [roles.md](roles.md) 的写边界——谁能改什么、谁对什么最终负责；
3. 场景文档——[git-workflow.md](git-workflow.md) / [parallel-sessions.md](parallel-sessions.md) / [high-risk-ops.md](high-risk-ops.md) / [gates.md](gates.md) / [release.md](release.md) / [incidents.md](incidents.md) / [external-pr.md](external-pr.md)；
4. 模板——[templates/](templates/) 下的片段与 `.github/` 下的平台模板。

判据一句话：**「禁止什么」以 `AGENTS.md` 为准；「怎么做、怎么验」以本目录为准。**
两处说法不一致时按上面的顺序取高优先级，并在**同一次提交里**把低优先级那处的措辞改掉——不要留两套说法等 AI 在弱版本上做决定。

## 与 `AGENTS.md` 的边界

判定规则（迁移方向是单向的，禁止反向复制）：**「禁止什么」留在 `AGENTS.md`；「怎么做、怎么验、挂在哪」迁到本目录。**

| 内容 | 唯一真源 | 本目录的引用方式 |
|---|---|---|
| 禁止 `git checkout` / `git restore` 的禁令与成因 | `AGENTS.md` §禁止操作 | `git-workflow.md` 只写「命令 → 替代 → 验证」三列，成因不复述 |
| 代码规模与质量红线（文件行数、分层、命名、`package main` 只能在根） | `AGENTS.md` §代码规模与质量红线 | 本目录只写 `见 AGENTS.md §代码规模与质量红线`，零复述 |
| 维护者专属文件清单 | `AGENTS.md` §通用 | `roles.md` 只写角色 × 能/不能/负责，清单处写「见 `AGENTS.md` §通用」 |
| 版本号真源与同步字段 | `AGENTS.md` §文档与提交 | `release.md` 只写顺序与命令，字段清单链接过去 |
| `docs/` 目录地图 | `docs/repo-layout/docs.md` | 本目录所有文档链该文件；本目录自身也在那里登记一行 |
| 工具脚本清单（`tools/` 有什么） | `docs/repo-layout.md` §其他 | `gates.md` 写用法与契约，不抄目录描述 |
| 门禁命令集、输出契约、红灯四分类、基线纪律 | [gates.md](gates.md) | `AGENTS.md` 指针段只写 1 行命令 |
| 门禁脚本行为 | `tools/check.ps1`（**代码即真源**） | `gates.md` 只写契约（参数 / 退出码 / 输出行格式），不贴实现 |
| 四 harness 挂载矩阵 | [git-workflow.md](git-workflow.md) §挂载矩阵 | `docs/repo-layout.md` §其他 保留一句概述 |
| worktree 命名与五段流程 | [parallel-sessions.md](parallel-sessions.md) | `git-workflow.md` 不重复，只单向链接 |
| 破坏性操作分级与沙箱骨架 | [high-risk-ops.md](high-risk-ops.md) + [templates/probe-sandbox.mjs](templates/probe-sandbox.mjs) | `parallel-sessions.md` 只写「高危任务先读 high-risk-ops」 |
| 事故阈值与报告字段 | [incidents.md](incidents.md) + [templates/incident-report.md](templates/incident-report.md)（成对，模板是字段真源） | `release.md` 只写「发布后回归按 incidents 写报告」 |
| 外部 PR 红线原文 | `AGENTS.md` §文档与提交 | `external-pr.md` 写「合入后 4 步」，红线处链接 |
| PR / Issue 模板字段 | `.github/pull_request_template.md`、`.github/ISSUE_TEMPLATE/*`（唯一） | `docs/collaboration/templates/` **不放** PR/Issue 副本（防双份真源） |
| 方案 ↔ INDEX 同步规则 | [release.md](release.md) §方案归档收口 | 本表 S10 行直接指向 |

## 本目录文件

| 文件 | 回答什么问题 |
|---|---|
| [roles.md](roles.md) | 4 角色各能/不能做什么？谁对什么最终负责？软约定与硬边界在哪切分？hook 为什么不是安全机制？ |
| [git-workflow.md](git-workflow.md) | 禁用命令的替代动作？什么算整文件回退？备份口径？提交风格与 `git show` 自检？四份 harness 配置差在哪？ |
| [parallel-sessions.md](parallel-sessions.md) | 多会话改同一文件怎么排障？何时该用 worktree？自举顺序为什么不能乱？回流判据与 discard 保底？ |
| [high-risk-ops.md](high-risk-ops.md) | 哪些操作算破坏性？分几级、谁批准、在哪跑、跑完做什么？沙箱探针怎么固定？ |
| [gates.md](gates.md) | 唯一入口是什么？跑哪些不跑哪些？输出契约？四类红灯各做什么？为什么不能接管道？ |
| [release.md](release.md) | 版本真源在哪、同步什么？发布顺序？谁能跳过门禁、留什么痕？发布后回写什么？ |
| [incidents.md](incidents.md) | 什么算事故？取证留哪几类？报告字段？未闭环怎么跟踪？教训落到哪？ |
| [external-pr.md](external-pr.md) | 外部 PR 能带什么不能带什么？合入后本地做哪 4 件事？事实复核查什么？ |
| [templates/](templates/) | 事故报告 / 提交信息 / 沙箱探针三个可复制模板 |

## 维护本目录的约定

1. **先加表、再写正文**：新增一类场景先在本页映射表加一行（6 列填满，「完成判据」必须可判定），再去写正文文档；加不出可判定判据的场景，说明还没想清楚。
2. **首行真源边界跟着内容一起改**：每份文档首行都是 `> 真源边界：本文负责 X；Y 见 <路径>。` 评审时先看这一行与新内容是否一致——不一致说明越界了。
3. **兄弟文档互链最多 2 条且方向唯一**：`git-workflow.md → parallel-sessions.md` 允许，反向只在本文映射表里出现；其余一律经本文中转（星形拓扑）。
4. **模板只能被正文引用，模板内不引用其他模板**。
5. **约束性原文不得复制到第二份文档**：只允许链接 + 一句转述；转述与原文冲突时以本页「与 `AGENTS.md` 的边界」表里的真源为准。

## 按角色选读

| 你是谁 | 先读 | 再读 |
|---|---|---|
| 维护者 | 本页「冲突时以谁为准」 | [release.md](release.md) + [incidents.md](incidents.md)（拍板与复盘都在这里） |
| AI 主会话（本轮第一件事） | 本页「新会话 5 分钟速览」 | [gates.md](gates.md) + [git-workflow.md](git-workflow.md) |
| AI 子会话 / 子代理 | [roles.md](roles.md) 的「AI 子会话 / 子代理」一节 | 任务涉及的场景文档 |
| worktree 隔离会话 | [parallel-sessions.md](parallel-sessions.md) 全文 | [high-risk-ops.md](high-risk-ops.md)（如果任务涉及批量改文件） |

## 常见问题

**Q：只有 3 分钟，只读一样东西，读哪份？**
读本页「三条硬规则」+「场景 → 文档映射」两张表。前者避免不可逆损失，后者让你知道去哪找细节。

**Q：文档和实际情况不符（命令跑不通、判据对不上）怎么办？**
先按「唯一真源」判断该改哪边：命令行为以脚本为准（`tools/check.ps1`、`tools/hooks/git-guard.mjs`），禁止什么以 `AGENTS.md` 为准。改就改真源那一侧，并在同一次提交里把文档同步过来——**不要**两份都改一半。

**Q：本目录会越写越多吗？**
不会，靠三道约束：① 文件清单固定（9 份正文 + 3 份模板），新增场景先加映射表一行；② 「约束性原文不得复制」；③ 首行真源边界必须与内容一致，越界即评审驳回。

**Q：能不能把这里的规则抄进 `AGENTS.md` 一份？**
不能。`AGENTS.md` 只留红线与本节指针；复制就产生第二个真源，AI 会在弱版本上做决定（见「与 `AGENTS.md` 的边界」表）。
