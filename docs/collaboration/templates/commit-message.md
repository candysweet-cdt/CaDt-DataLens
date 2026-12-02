> 真源边界：本文提供提交信息片段（conventional commits + 中文 + 单主题 + `gate-skip` footer）；提交纪律的正文见 [../git-workflow.md](../git-workflow.md) §5，文档 / PR 红线见 `AGENTS.md` §文档与提交。

# 提交信息模板

做成「片段文档」而不是 `.gitmessage`：后者要改本机 `git config commit.template`，属本机状态、不可入库、换机器即失效，且 hook 不读它。片段零配置成本，复制即用。

## 模板（复制这段）

```text
<type>(<scope>): <中文摘要>

<为什么改：一句话说清动机与判据。>
<影响面：动了哪些层/域，用户可见与否。若做过同款模式扫描，在此写结论。>

Refs: docs/finished-plans/<方案文件名>.md
gate-skip: <原因>
```

`gate-skip:` 行只在真跳过过 `tools/check.ps1` 时保留，否则整行删掉（不留空行占位）；没有方案文档时 `Refs:` 整行删掉，涉及事故的改成 `Refs: docs/reports/incident-<日期>-<主题>.md`。

## 逐字段说明

| 字段 | 规则 | 反例 |
|---|---|---|
| `type` | 只能 `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `perf`；拿不准 `feat` 还是 `refactor` 就问「用户能感知到区别吗」 | `update`、`修改` |
| `scope` | 一个词，写**受影响的域**，不写文件名 | `ai-panel.js`（文件不是域） |
| 摘要 | 中文、≤50 字、不加句号、动词开头 | `修复了一些问题`、`bug fix` |
| 正文 | 写**为什么**与影响面，不写「改了哪个函数」（那是 diff 的活） | `改动了 3 个文件` |
| `Refs:` | 方案或事故报告的相对路径，可多条 | `Refs: 见聊天记录` |
| `gate-skip:` | 必须与 `tools/check.ps1 -Reason` 的原因一致 | `gate-skip: 稍后补` |

## 单主题判据

一个提交只做一件事。**判据**：能不能用一句不含「和」「以及」「顺带」「顺便」的话描述它；不能就拆。拆分顺序：先按「可独立 revert 的重构批次」拆 → 再按「代码 / 测试 / 文档」拆（文档通常不跟 PR 走）→ 最后才按文件拆（按文件拆通常是没想清楚主题）。

## `gate-skip` footer

- 触发条件：维护者用 `tools/check.ps1 -Skip -Reason "<原因>"` 跑过（两个参数必须同时给）；脚本会打印可粘贴的 `gate-skip: <原因>` 与 `gate-skip-who: <user.name>`。
- 校验：`git log -1 --format=%B` 里必须有一行以 `gate-skip:` 开头。
- 这是**软约定**（可伪造），作用只是让「跳过」在 `git log` 里可检索、复盘时能被翻出来；不写不会自动报警。

## 完整示例

```text
fix(search): 修正 ToLower 偏移导致的切片越界

makeSearchSnippet 用 ToLower 后的下标去切原文，遇到非 ASCII 长度变化的字符越界 panic；
改为按原文下标切分后再转小写。同款模式已全仓扫过：internal/search 一处、sessionindex 一处，
均已修；其余 6 处 ToLower 用法经检查只做比较不切片。

Refs: docs/reports/incident-2026-11-23-search-panic-crash.md
```

> 返回入口：[../README.md](../README.md)
