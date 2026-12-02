> 真源边界：本文负责多会话同文件的判归属与排障、worktree 五段流程（创建 / 自举 / 回流 / 主根复核 / discard 前落 patch）、分支与目录命名；破坏性操作分级见 [high-risk-ops.md](high-risk-ops.md)，禁用命令与备份口径见 [git-workflow.md](git-workflow.md)，worktree 收口在方案生命周期里的位置见 [release.md](release.md)。

# 并行隔离与 worktree

并行在本仓库是**常态**不是例外：同时可能存在主根会话 + 若干 worktree 会话，主根上还有多个会话叠加的未提交改动。所以本文的每个动作都要求「别人能看懂、能验证、能后悔」。

## 0. 先判断：要不要隔离

| 情形 | 结论 |
|---|---|
| 目标文件已有**非自己的**未提交改动，且改动还在增长 | 不隔离，先按 §1 排障（隔离也解决不了「同一个文件」） |
| 要跑大量构建 / 装依赖 / 换 Node 版本，怕污染主根 `node_modules` | 用 worktree |
| 要做可能失败的实验性重构（大概率 discard） | 用 worktree |
| 只改 1–2 个文件、几行小修 | 不用 worktree（创建 + 自举 + 回流的成本远高于收益） |
| 高危 / 批量文件操作 | **先读 [high-risk-ops.md](high-risk-ops.md)**，这不是隔离问题，是沙箱问题 |

## 1. 多会话改同一文件（S4）排障五步

| 步 | 动作 | 为什么 |
|---|---|---|
| 1 | **判归属**：`git diff -- <路径>` 看有没有不是自己的 hunk；`git show HEAD:<路径>` 看基线版本 | 不知道哪些 hunk 是自己的，就一定会在某个时刻想「整份撤掉」 |
| 2 | **先备份**：`cp` 到 `.cadt/tmp/backup-<时间戳>/<相对路径>` | 唯一能后悔的入口；`.cadt/` 已被 gitignore |
| 3 | **按 hunk 改**：用编辑工具精确改自己的段落，禁止整文件重写 | 整文件重写 = 把别人的改动一起丢掉 |
| 4 | **提交前再 diff 一次**：确认别人的 hunk 仍在，且自己的改动已全在 | 中途别的会话可能又改了同一文件 |
| 5 | **新逻辑落域模块**，不往超线文件堆增量（见 `AGENTS.md` §代码规模与质量红线） | 减少下次撞车的概率 |

- **完成判据**：全程无整文件回退（[git-workflow.md](git-workflow.md) §3 四条），且 `git diff` 里原来属于别人的 hunk 一个不少。
- **失败兜底**：已经丢了 → ① 立刻停手，不要再做任何 git 写操作；② 从 `.cadt/tmp/backup-*` 与各 harness 会话记录反查；③ 按 [incidents.md](incidents.md) 写报告（数据丢失属事故阈值）。**不要**用 `git checkout` / `git restore` 试图「先回到干净状态」——那是第二次数丢失。

## 2. worktree 五段流程

| 段 | 做什么 | 完成判据 | 失败兜底 |
|---|---|---|---|
| 1 创建 | `git worktree add` 建副本与分支 | `git worktree list` 有该路径；副本内 `git status --porcelain` 为空 | 路径已存在 → 先看里面有没有别人的改动，**不许 `rm -rf`** |
| 2 自举 | `npm install` → `npm run build`（顺序写死） | `frontend/dist/index.html` 存在；`go test` 不再报 `no matching files found` | 缺 dist → 回本段补 `npm run build`，不要误判为测试红灯 |
| 3 回流 | 在副本里导出补丁并在主根 `git apply --check` | 补丁非空且 `--check` 通过 | `--check` 失败 → 剔除非本次改动的文件后重导，**不许 cp 主根文件进隔离区** |
| 4 主根复核 | 主根应用补丁 + 跑 `tools/check.ps1` | 门禁退出 0；`git diff` 只含补丁内文件 | 冲突 → 逐文件手工合并 + 备份；门禁红 → 按 [gates.md](gates.md) 分类 |
| 5 discard 前落 patch | 丢弃前先把 diff 与 status 存档 | 存档文件存在且非空；`git worktree list` 不再含该路径 | `remove` 失败（有未提交/未跟踪）→ 存档完再 `--force`，**不许 `rm -rf` 目录** |

### 段 1 · 创建

```bash
# 主题用小写英文短词，短随机 6–8 位（命名规则见 §3）
git worktree add .cadt/worktree/<主题>-<短随机> -b cadt/wt/<主题>-<短随机>
git worktree list                                  # 判据①：路径出现
git -C .cadt/worktree/<主题>-<短随机> status --porcelain   # 判据②：输出为空
```

- **完成判据**：上面两条命令的实际输出符合预期（不是「我觉得建好了」）。
- **失败兜底**：目录已存在时先 `git -C <路径> status --porcelain` 看有没有别人的改动——有就换名字新建，**绝不删已有副本**；分支已存在就用一个新的短随机。

### 段 2 · 自举（顺序写死，不能乱）

```bash
cd frontend && npm install
npm run build        # 必需：产物被 //go:embed 编进根包；已在 frontend/ 里，不要再 cd
```

> 两行按顺序粘进同一个 shell：第二行**不再写 `cd`**，否则会进到 `frontend/frontend` 找不到 `package.json`。

**为什么必须是这个顺序、只有这两步**：

1. `frontend/node_modules` 缺了，`npm run build` 无从谈起 → 先 `install`；
2. `frontend/dist/` 被 `.gitignore` 排除，**fresh worktree 里没有**，而根包 `main.go` 用 `//go:embed all:frontend/dist` 把它编进 exe → 不 build 就 `go test`，会以 `pattern all:frontend/dist: no matching files found` 失败。**这不是测试红灯，是没自举**（门禁把它归为退出码 2）。
3. **本仓库没有 `wailsjs/` 也没有 `bindings/`**：前端经 `Call.ByName` 动态调用后端方法（`build/Taskfile.yml` 的 `build:frontend` 注释已写明「本项目不使用生成绑定」）。所以自举链**没有「生成绑定」这一步**。若将来恢复 bindings 生成，正确命令是 `wails3 generate bindings -ts`（Wails v3；v2 的命令名在这里不适用）。
4. `wails3 generate syso` 也不需要——它只在**构建 exe** 时才要（`tools/rebuild-exe.ps1` 的职责），跑测试不需要。

- **完成判据**：`[ -f frontend/dist/index.html ]` 为真；`go test ./... -timeout 300s` 的失败信息里不再出现 `no matching files found`。
- **失败兜底**：`npm install` 失败 → 检查网络与 Node 版本（需 ≥ 22.18）；**不要**把主根的 `node_modules` 整份 `cp` 过来（不同目录的二进制与路径缓存不保证一致，会引入更诡异的错）。

### 段 3 · 回流（在副本里导出补丁）

```bash
# 在副本里：先让未跟踪文件也进 diff，否则导出的补丁会漏新文件
git -C .cadt/worktree/<x> add -N .          # 只是标记意图添加，不提交
git -C .cadt/worktree/<x> diff > .cadt/tmp/wt-<x>-<时间戳>.patch
# 在主根：先 dry-run
git apply --check .cadt/tmp/wt-<x>-<时间戳>.patch
```

- **完成判据**：补丁非空（`wc -l` > 0）且 `git apply --check` 退出 0。
- **失败兜底**：`--check` 报冲突 → 按文件重导（`git diff -- <单个路径>`）后逐个应用；**仍然不许**把主根文件 `cp` 进隔离区「重做 diff」——那会把别人的改动一起混进补丁（2026-11-19 实际发生过）。

### 段 4 · 主根复核

```bash
git apply --3way .cadt/tmp/wt-<x>-<时间戳>.patch
git status --porcelain                       # 判据①：多出来的文件 = 补丁里的文件
powershell -NoProfile -File tools/check.ps1   # 判据②：退出 0
```

- **完成判据**：门禁退出 0（或按 [gates.md](gates.md) 完成跳过留痕）；`git diff` 里**没有**非本次主题的改动。
- **失败兜底**：`--3way` 冲突 → 备份后逐文件手工合并；门禁红 → 按 [gates.md](gates.md) 四类分诊，别把「环境未自举」当「补丁有问题」。

### 段 5 · discard 前落 patch 备份

**顺序不能反**：先存档，再删副本。

```bash
git -C .cadt/worktree/<x> status --porcelain > .cadt/tmp/wt-<x>-discard-<时间戳>.status.txt
git -C .cadt/worktree/<x> diff > .cadt/tmp/wt-<x>-discard-<时间戳>.patch
git worktree remove .cadt/worktree/<x>          # 有未提交改动时会拒绝
git worktree remove --force .cadt/worktree/<x>  # 已存档后才允许
git branch -D cadt/wt/<x>                       # 确认补丁已回流或确认不要了
git worktree list                               # 判据③：不再含该路径
```

- **完成判据**：两个存档文件都存在（patch 非空）；`git worktree list` 不再含该路径。
- **失败兜底**：`remove` 报「contains modified or untracked files」→ 说明还有东西没回流，**先回段 3**；确认要放弃才 `--force`。`rm -rf` 目录属工作区级破坏性操作（[high-risk-ops.md](high-risk-ops.md) §1），不做。

## 3. 命名约定（强制，只对新 worktree 生效）

| 对象 | 格式 | 例 |
|---|---|---|
| 分支 | `cadt/wt/<主题>-<短随机>` | `cadt/wt/ai-tool-registry-a7f2k1` |
| 目录 | `.cadt/worktree/<主题>-<短随机>`（与分支同名） | `.cadt/worktree/ai-tool-registry-a7f2k1` |

- `<主题>`：小写英文短词或连字符短语，能一眼看出在做什么（`ai-tool-registry`、`search-fix`）；
- `<短随机>`：6–8 位小写字母数字，避免与别人的同名撞车。

**只对新 worktree 生效，存量不改名**：当前存在的 `cadt/wt/mb7-mb16-risky-vlmnzrbw` **保持原名**——它仍有工作在跑，改名会让并行会话的分支引用与 worktree 元数据一并失效，收益为 0、风险不为 0。它的不合格之处记录在此作为反面样例：`mb7-mb16-risky` 是区间编号（看不出在做什么），后半段纯随机，不可读。

## 4. 已知失败模式（2026-11-19 三轮 M1/M3/M5 实测）

| 失败模式 | 现象 | 本流程怎么防 |
|---|---|---|
| 「导出即完成」不成立 | 导出报成功，主根其实没进 | 段 4 的 `git status --porcelain` 判据（按文件核对，不按「脚本说成功」） |
| 部分应用最危险 | `applied=9 skipped=4`，剩下 4 个以为改了 | 段 3 的 `git apply --check` + 段 4 逐文件核对 |
| 全量失败 | 第二次导出报「没有任何文件可直接应用」 | 段 5：discard 前先落 patch，避免白做 |
| 补丁混入别人改动 | 把主根文件 `cp` 进隔离区重做 diff | 段 3 明令禁止；补丁按路径重导 |
| 「applied=5」但关键文件没进 | `ai-panel.js` 实际未落地，主根手工补齐 | 段 4 判据要求核对**文件清单**，不只看条数 |

## 5. 禁止事项

1. 禁止把主根文件 `cp` 进隔离区「重做 diff」。
2. 禁止未导出补丁就 discard / `worktree remove --force`。
3. 禁止在隔离区改共享文档、版本号、内置技能定义（回流必冲突；这些是维护者专属，`见 AGENTS.md §通用`）。
4. 禁止在 worktree 里跑高危批量操作——隔离副本不是沙箱，删除范围照样能越过副本（[high-risk-ops.md](high-risk-ops.md)）。
5. 禁止用 `rm -rf` 清理 worktree 目录或 `.cadt/worktree/`。

## 6. 回流的三种导出方式

| 方式 | 命令 | 适用 | 注意 |
|---|---|---|---|
| 工作区 diff | `git -C <wt> add -N . && git -C <wt> diff > p.patch` | 最常用；未提交改动全部导出 | `add -N` 必须在 `diff` 之前，否则**新文件漏出** |
| 提交后 diff | `git -C <wt> diff master...<分支> > p.patch` | 副本里已经分多次提交 | 会包含提交历史里的全部改动，需先确认没有夹带无关提交 |
| format-patch | `git -C <wt> format-patch master --stdout > p.patch` | 要保留提交信息与作者 | 主根用 `git am` 应用；冲突时 `git am --abort` 比手工解更安全 |

三种方式都只导出**副本里相对主根基线**的内容——目标永远是「主根的现状 + 这份补丁」，而不是「主根变回写补丁时的样子」。

## 7. 磁盘与依赖成本（决定要不要开副本）

| 项 | 成本 | 处置 |
|---|---|---|
| `node_modules` | 每个副本一份，数百 MB 级 | 开副本前先确认磁盘余量；不要 `cp -r` 主根的那份（二进制与路径缓存不保证一致） |
| `frontend/dist` | 必须每个副本各 build 一次 | 属段 2 的自举步骤，不要从主根拷 |
| Go 构建缓存 | 共享 `GOCACHE`，不额外占副本空间 | 无需处理 |
| 副本长期不清理 | 分支与目录越堆越多，`git worktree list` 难读 | 段 5 收尾；超过一周没动的副本当天清 |

## 8. 判据速查（打印出来贴在旁边）

| 阶段 | 一条命令给出判据 |
|---|---|
| 创建后 | `git worktree list` + `git -C <wt> status --porcelain`（应为空） |
| 自举后 | `[ -f frontend/dist/index.html ]` + `go test` 不再报 `no matching files found` |
| 回流前 | `git apply --check p.patch` 退出 0 |
| 主根复核 | `powershell -NoProfile -File tools/check.ps1` 退出 0 |
| discard 前 | `.cadt/tmp/wt-<x>-discard-<时间戳>.patch` 非空 |
| discard 后 | `git worktree list` 不再含该路径 |

> 返回入口：[README.md](README.md)
