> 真源边界：本文负责发布顺序、版本号同步的命令链、门禁跳过留痕、发布后回写、方案归档收口（S10）；版本号真源与 7 个同步字段的**原文**在 `AGENTS.md` §文档与提交（本文只给顺序与命令，字段清单链接过去不复述），打包清单原文在 `docs/packaging.md` §7。

# 发布与归档

## 0. 版本号：一个真源，一次同步

- **唯一真源**：`app_core.go` 的 `appVersion`。**先改这里，别处一个字都不要手改。**
- **同步命令**：`node scripts/sync-version.mjs` 把它写到其余产物上。
- **校验**：单测 `TestVersionFilesInSync` 校验全部 **7 个字段**（字段清单见 `AGENTS.md` §文档与提交）。
- **不同步的后果**：exe 里显示一个版本、安装器文件名里另一个、Windows 文件属性里第三个——用户报障时你无法判断他跑的是哪个构建。

判据：`go test -run TestVersionFilesInSync ./...` 通过（或门禁 `[3/4]` 绿）。

## 1. 发布顺序（不能跳步，也不能换序）

| 步 | 动作 | 命令 | 判据 |
|---|---|---|---|
| 1 | 改版本号真源 | 编辑 `app_core.go` 的 `appVersion` | 只改了这一个值，没有顺手改别的文件 |
| 2 | 同步到产物 | `node scripts/sync-version.mjs` | `git status` 里出现的版本文件与 7 字段清单一致 |
| 3 | 跑门禁 | `powershell -NoProfile -File tools/check.ps1` | 退出码 0（或按 §2 完成跳过留痕） |
| 4 | 构建 exe | `tools/rebuild-exe.ps1` | 它自己的测试门通过 + `datalens.exe` 已替换 |
| 5 | 出安装包 | `tools/build-installer.ps1` | 验签打印 `Successfully verified` |
| 6 | 走打包清单 | `docs/packaging.md` §7（8 项，含 Win10 / Win11 各验一次） | 8 项逐条打勾，不是「大概试了」 |
| 7 | 回写文档 | 见 §3 | 用户可见变更进文档，方案归档完成 |

**为什么门禁必须在构建之前**：`rebuild-exe.ps1` 的测试门只跑三步（不含 `arch:check`），且失败时提供「跳过测试强行构建」的菜单。先跑 `check.ps1` 能保证「进构建这一步时，分层与绑定类型已经是对的」，避免构建出一个门禁不允许提交的 exe。

## 2. 门禁跳过留痕（发布场景）

发布**不建议跳过**门禁。确需跳过时（例如门禁红的原因是已知上游 bug），流程是：

1. 维护者执行 `powershell -NoProfile -File tools/check.ps1 -Skip -Reason "<原因>"`，二次确认输入 `skip`；
2. 把脚本打印的 `gate-skip: <原因>` 与 `gate-skip-who: <user.name>` 放进**本次提交信息**（契约见 [gates.md](gates.md) §6）；
3. 发布记录里写明「本次跳过了哪一步、为什么、下次怎么补」，并在 [incidents.md](incidents.md) 的阈值判断下决定要不要开一份报告。

- `user.name == OraSkyC` 是**软约定，可伪造，不是安全边界**——它的价值在于 `git log` 可检索，而不是拦住谁。
- `rebuild-exe.ps1 -SkipTest` 与本文无关：它只跳构建前测试门，不构成「可提交」的依据，也不产生 `gate-skip` 义务。

## 3. 发布后回写

| 回写对象 | 写什么 | 判据 |
|---|---|---|
| `CHANGELOG.md` | 用户可见变更（按版本分段），一条一句人话 | 每条都能在代码或方案文档里找到对应改动 |
| `README.md` 对应小节 | 用户可见能力（新格式支持、新入口、行为变化） | 与 CHANGELOG 描述一致，不出现代码内部术语 |
| 方案文档 | 相关方案移入 `docs/finished-plans/` 并更新 `INDEX.md`（见 §4） | §4 的判据 |
| 事故报告 | 发布回归 → 按 [incidents.md](incidents.md) 写 | 有证据链与未闭环清单 |

**红线别读反**：作为 PR 提交出去的改动**不带**共享文档（`AGENTS.md` §文档与提交）；但**合入方在本地补写 CHANGELOG / README / 归档方案，恰恰是红线要求做的事**。两者不矛盾：红线约束的是「PR 里夹带」，不是「本地不许写」。

## 4. 方案归档收口（S10）

方案的生命周期只有两个动作点，都在发布 / 合入收口里：

```
docs/unfinished-plans/<方案>.md  --实施完成-->  docs/finished-plans/<方案>.md  +  INDEX.md 一条
```

- **移动与登记必须在同一次操作里完成**，不允许「先移过去，明天再补索引」——那就等于没记。
- **INDEX 条目标题沿用方案原文的 H1**，不自行改写措辞（改写会让 `grep` 与历史链接全部对不上）。

**判据（一条命令，必须相等）**：

```bash
grep -c "^- \[" docs/finished-plans/INDEX.md                                  # INDEX 里的链接条目数
ls docs/finished-plans/*.md | grep -v INDEX.md | wc -l                        # 目录里的方案数
```

两者的差值恒为 **0**（`INDEX.md` 自身不计数）。若不等：

1. 先确认是「漏登记」还是「多登记」（`diff` 两边清单，不要靠猜）；
2. 漏登记 → 补一条，标题沿用原文 H1；
3. 多登记 → 删掉指向已不存在文件的条目；
4. **不要**直接改 INDEX 头部的自述数字来「对齐」——数字是结论不是真源，真源是目录。

## 5. 发布失败与回滚

| 失败点 | 处置 | 不做的事 |
|---|---|---|
| 门禁红 | 按 [gates.md](gates.md) §5 四类分诊 | 跳过检查「先发再说」；直接改基线数字 |
| 版本不同步（`TestVersionFilesInSync` 红） | 回到 §0：只改真源，重跑 `sync-version.mjs` | 手改产物文件「对齐」 |
| `rebuild-exe.ps1` 构建失败 | 看脚本给出的失败摘要；需要时复制到剪贴板交给 AI 修复 | 用旧的 `datalens.exe` 冒充新版本 |
| 安装包验签失败 | 不发。修证书 / 重签后重跑 | 发未验签的包 |
| 发布后发现用户可见回归 | 按 [incidents.md](incidents.md) 写报告；必要时回滚版本号并重新发版 | 只改 CHANGELOG 描述掩盖问题 |

**回滚的最小动作是「回滚版本号 + 重新发布」**，不是「回滚整个仓库」。回滚时同样跑一遍 §1 的 1→7 步——少任何一步都会让下一次发布更难判读。

## 6. 发布前的并行会话检查

发版时工作区必须**只含你自己的改动**：编进 exe 的是工作区当前状态，别人的半成品会一起进包，而 CHANGELOG 里不会留下任何记录。

| 检查 | 命令 | 判据 |
|---|---|---|
| 工作区是否只有你的改动 | `git status --porcelain` | 每一行都能对上本次发布；对不上的先问，不要「顺手带上」 |
| 是否有并行 worktree 在跑 | `git worktree list` | 有活跃副本时先确认它不在改同一批文件（见 [parallel-sessions.md](parallel-sessions.md)） |
| 别人未提交改动会不会被编进 exe | `git diff --stat` 逐文件看 | 会 → 停手：等对方收尾，或把本次发布挪进 worktree 隔离 |

- **完成判据**：`git status --porcelain` 的每一行你都能说出「这是我为了什么改的」。
- **失败兜底**：发现别人的改动混在里面 → **不要** `git stash` 别人的东西（`stash` 是全工作区的，见 [git-workflow.md](git-workflow.md) §4）；停手并通知对方。

## 7. 发布前检查清单（逐条打勾，缺一条不发）

- [ ] 只改了真源 `appVersion`，没有顺手改别的文件；
- [ ] `node scripts/sync-version.mjs` 跑过，`git status` 里出现的版本产物与 7 字段清单一致；
- [ ] `tools/check.ps1` 退出码 0（或 `gate-skip:` 已进提交信息）；
- [ ] `rebuild-exe.ps1` 产出的 `datalens.exe` 能启动（双击一次，别只看「构建成功」）；
- [ ] 安装包验签打印 `Successfully verified`；
- [ ] `docs/packaging.md` §7 的 8 项全打勾，含 **Win10 / Win11 各验一次**；
- [ ] `CHANGELOG.md` 与 `README.md` 已回写用户可见变更；
- [ ] 相关方案已归档，INDEX 条目数 = 目录 `.md` 数 − 1。

清单的用途不是流程装饰：**每一条都对应一次真实发布事故**（版本没同步、exe 没启动、只在 Win11 验过、CHANGELOG 写了不存在的 API）。

## 8. 发布记录写在哪

一处就够，别写三个地方：

| 位置 | 写什么 |
|---|---|
| 发布提交信息 | `<type>(release): <版本号> <一句话>` + 正文写「跳过了哪些检查（如有）/ 在哪台机器验的」 |
| `CHANGELOG.md` 对应版本段 | 用户可见变更（见 §3） |
| 需要复盘时 | 另写 `docs/reports/incident-<日期>-<主题>.md`（[incidents.md](incidents.md)） |

## 9. 发布当天的时间安排（现实建议）

- **先跑门禁，再看版本号**：门禁红时改版本号等于把两件事的失败原因混在一起；
- `[3/4] go test` 与 `[4/4] npm test` 是耗时大头（本机实测 60s 级），发布前预留 **3 分钟以上**，别在发布会前 5 分钟开始；
- 构建 + 出包 + 双系统验证按 15–30 分钟预留（含安装、卸载、便携版启动各一次）。

## 10. 禁止事项

1. 禁止手改任何版本产物（清单见 `AGENTS.md` §通用「版本号」）——只改真源 + 跑 `node scripts/sync-version.mjs`。
2. 禁止在发布提交里夹带无关改动（重构、格式、错别字）——发布提交必须能单独 revert。
3. 禁止跳过 `docs/packaging.md` §7 的 8 项清单（含 Win10 / Win11 各验一次）。
4. 禁止用 `git checkout` / `git restore` 撤销发布过程中的任何改动（见 `AGENTS.md` §禁止操作）。
5. 禁止在归档时改写 INDEX 条目标题，或改动 INDEX 头部数字而不改条目。

> 返回入口：[README.md](README.md)
