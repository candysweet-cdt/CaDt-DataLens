> 真源边界：本文负责「禁用命令 → 替代动作 → 当场验证」三列、备份与 `git stash` 口径、提交风格、`git show` 自检、harness 挂载矩阵（四份外部配置 + 本应用自身）；禁令的成因与红线原文见 `AGENTS.md` §禁止操作，门禁契约见 [gates.md](gates.md)，worktree 流程见 [parallel-sessions.md](parallel-sessions.md)（本文只单向链接过去，不重复其内容）。

# git 纪律

## 0. 一句话

**未提交的改动不是可丢的东西。** 本仓库任何 git 操作都先过这一条——单文件撤销在这类仓库里等价于批量销毁，因为同一个文件上可能叠加着多个会话的未提交改动，而 `HEAD` 里没有它们。

## 1. 禁用命令 → 替代动作 → 当场验证

三列都是可执行的：第三列粘进终端就能跑，**退出码 2 = 拦截成功**。

| 禁用命令（任何形态） | 替代动作 | 当场验证 |
|---|---|---|
| `git checkout -- <文件>` | 用编辑工具按 hunk 反向改；确需整文件回退先 `cp` 到 `.cadt/tmp/backup-<时间戳>/` 并让用户确认 | `node tools/hooks/git-guard.mjs --check "git checkout -- a.js"` → `BLOCK(checkout)` / 2 |
| `git checkout <分支>` | `git switch <分支>` | `node tools/hooks/git-guard.mjs --check "git checkout master"` → `BLOCK(checkout)` / 2 |
| `git checkout -b <分支>` | `git switch -c <分支>` | `node tools/hooks/git-guard.mjs --check "git switch -c cadt/wt/x-ab12"` → `ALLOW` / 0 |
| `git checkout`（不带参数，裸形态） | 明确写出目标或改用 `git switch` | `node tools/hooks/git-guard.mjs --check "git checkout"` → `BLOCK(checkout)` / 2 |
| `git restore <文件>` | 同 `git checkout -- <文件>` 一行（编辑工具反向改 / 先备份再确认） | `node tools/hooks/git-guard.mjs --check "git restore a.js"` → `BLOCK(restore)` / 2 |
| `git restore -W <文件>` / `--worktree` / `--source=…` | 同上（带 `-W` 一律照拦） | `node tools/hooks/git-guard.mjs --check "git restore -W a.js"` → `BLOCK(restore)` / 2 |
| 缩写 `git checko` / `git rest`（含 `checkou` / `restor`） | 无（同样被拦，别试） | `node tools/hooks/git-guard.mjs --check "git checko -- a.js"` → `BLOCK(checkout)` / 2 |
| shell 包装 `bash -c "git checkout …"` / `cmd /c` / `pwsh -Command` | 无（脚本会穿进包装看内层） | `node tools/hooks/git-guard.mjs --check "bash -c \"git checkout -- a.js\""` → `BLOCK(checkout)` / 2 |
| `git restore --staged -W <文件>` | 去掉 `-W`，只撤暂存 | `node tools/hooks/git-guard.mjs --check "git restore --staged -W a.js"` → `BLOCK(restore)` / 2 |
| **（放行）**`git restore --staged <路径>` | 只撤暂存、不碰文件内容，正解 | `node tools/hooks/git-guard.mjs --check "git restore --staged a.js"` → `ALLOW` / 0 |
| **（放行）**`git reset HEAD -- <路径>` | 同上，等价形态 | `node tools/hooks/git-guard.mjs --check "git reset HEAD -- a.js"` → `ALLOW` / 0 |
| **（放行）**`git stash -u` | 整体收起全部本地改动（含未跟踪），之后 `git stash pop` 能拿回来 | `node tools/hooks/git-guard.mjs --check "git stash -u"` → `ALLOW` / 0 |
| **（放行）**`git show HEAD:<路径>` | 只读看旧版本，绝不写工作区 | `node tools/hooks/git-guard.mjs --check "git show HEAD:README.md"` → `ALLOW` / 0 |
| **（放行）**`grep "git checkout" <文件>` | 只是搜索文本，不执行 | `node tools/hooks/git-guard.mjs --check "grep \"git checkout\" AGENTS.md"` → `ALLOW` / 0 |

**这张表的真源是脚本**：禁用项与 `tools/hooks/git-guard.mjs` 的 `BLOCKED_SUBCOMMANDS` 逐条对应；表中每条都已实测（见下节）。新增一条禁用命令的正确流程是「先在 `BLOCKED_SUBCOMMANDS` 加一条 → 用 `--check` 验证 → 回来加一行表」，不是先写文档。

## 2. 实测记录（`--check` 逐条跑过）

环境：Windows / Git Bash / Node 22.23.4。命令形态与输出均照抄，别改写判读。

| # | 命令 | 输出 | 退出码 | 判定 |
|---|---|---|---|---|
| 1 | `--check "git checkout -- a.js"` | `BLOCK(checkout)  git checkout -- a.js` | **2** | 拦截成功 |
| 2 | `--check "git restore a.js"` | `BLOCK(restore)  git restore a.js` | **2** | 拦截成功 |
| 3 | `--check "git restore --staged a.js"` | `ALLOW  git restore --staged a.js` | **0** | 放行正确 |

**`退出码 2 = 拦截成功`**，不是失败、不是脚本坏了。任何批量自检脚本如果把 2 当「失败」处理，跑出来会全红并把真实结果埋掉——写自检时把 0 与 2 都算「行为符合预期」，只有意外的退出码（或其他退出码）才是异常。

批量自检的写法（判定「行为是否符合预期」，而不是「退出码是否为 0」）：

```js
// 期望 BLOCK 的用例：退出码必须是 2；期望 ALLOW 的用例：退出码必须是 0
const expectBlock = ['git checkout -- a.js', 'git restore a.js', 'git checko -- a.js'];
const expectAllow = ['git restore --staged a.js', 'git switch -c cadt/wt/x-ab12', 'git stash -u'];
// 只有「期望 BLOCK 却拿到 0」或「期望 ALLOW 却拿到 2」才算红
```

## 3. 什么算「整文件回退」

判定与命令名无关，与**效果**有关。满足任一条即为整文件回退：

1. 把工作区某个文件的**全部内容**替换成 `HEAD` / 某次提交 / 某个 stash 的版本；
2. 把文件删除或从索引里整体撤掉工作区副本（`git rm --cached` 之外会删文件的形态）；
3. 用 `>` / `Set-Content` / `Copy-Item` 把别的版本整份覆盖到该文件上（**这才是最容易绕开 hook 的形态**，hook 看不到内容写）；
4. 在 shell 包装里做上述任一动作。

**不**算整文件回退：只撤暂存（`git restore --staged`）、只看旧版本（`git show`）、按 hunk 反向修改、新建独立备份副本。

## 4. 备份与 `git stash -u` 口径

| 场景 | 做法 | 判据 |
|---|---|---|
| 要动**别人的**未提交改动所在的文件 | 先 `cp` 到 `.cadt/tmp/backup-<时间戳>/<原相对路径>`，再改；备份路径写进提交信息 | `ls .cadt/tmp/backup-<时间戳>/` 能看到该文件 |
| 要临时切去做别的事，本地改动不想提交 | `git stash -u`（必须带 `-u`，否则未跟踪文件留在工作区） | `git stash list` 有一条，`git status` 干净 |
| 取回 | `git stash pop`（成功才丢 stash 记录） | `git stash list` 少一条，`git diff` 内容回来 |
| 冲突解不开 | **不要** `git checkout --theirs` / `--ours`（照拦）；改为 `git stash pop` 失败后手工合并，或先 `cp` 备份再重来 | 无整文件回退、备份齐全 |
| 确实要丢弃某处改动 | 由**用户自己**在终端执行，或用户临时移除规则；AI 不代劳 | 用户明确回复同意 |

`.cadt/` 已被 `.gitignore` 排除，备份放这里不会污染工作区，也不会被误提交。

## 5. 提交风格

- **格式**：`<type>(<scope>): <中文摘要>`，`type` 取 `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `perf`；摘要用中文、不超过 50 字、句尾不加句号。
- **单主题**：一个提交只做一件事。判据是「能不能用一句不含『和』『以及』『顺带』的话描述它」——不能就拆。重构类改动一批一 commit，保证可单独 revert。
- **正文**：写**为什么改、影响面**，不写「改了 A 文件的 B 函数」（那是 diff 的事）。
- **引用**：涉及方案的写 `Refs: docs/finished-plans/<方案>.md`；涉及事故的写 `Refs: docs/reports/incident-<日期>-<主题>.md`。
- **跳过门禁**：真跳过过 `tools/check.ps1` 的，末行加 `gate-skip: <原因>`（维护者专属，见 [gates.md](gates.md) §跳过机制）。
- 模板与反例：[templates/commit-message.md](templates/commit-message.md)。

## 6. `git show` 自检（提交前必做一次）

目的：让「提交描述」与「实际 diff」对账，避免 d5ad6ac 那类「描述说 A、实际改了 B」的带病提交。

1. `git status --porcelain` —— 确认暂存内容就是你想提交的，**没有夹带**别人的改动或无关文件；
2. `git show --stat HEAD`（提交后）或 `git diff --cached --stat`（提交前）—— 文件数与你预期一致；
3. `git show HEAD -- <关键文件>` —— 关键改动逐 hunk 看过；
4. 三条都能用一句话对上提交信息里的摘要与正文要点 → 通过。
5. 对不上就 `git commit --amend` 改描述，或拆成两个提交；**不要**用回退来「让 diff 变干净」。

## 7. harness 挂载矩阵（S9 + 本应用自身）

四份外部配置挂的是**同一个守卫**（`tools/hooks/git-guard.mjs`），第五个消费者是本应用自己的 agent（命令执行链接同一个脚本）。各层防护层数不同。下表为当前实际状态，改任何一份都要回来同步这张表。

| harness | 配置文件 | hook 层 | deny 层 | 结论 |
|---|---|---|---|---|
| **WorkBuddy / CodeBuddy** | `.workbuddy/settings.json` | **有**：`PreToolUse`，matcher `Bash\|PowerShell\|Shell\|Terminal\|RunCommand`，`type: command` 直接跑 node | **有**：`permissions.deny` **5 项**——`Bash(git checkout:*)`、`Bash(git checkout)`、`Bash(git.exe checkout:*)`、`Bash(git restore:*)`、`Bash(git restore)` | 双层；`checkout` 与 `restore` 两面 deny 与 hook 都覆盖 |
| **Claude Code** | `.claude/settings.json` | **有**：同上（与 `.workbuddy/settings.json` 当前**逐字节相同**） | **有**：同上 5 项（两份文件逐字节一致） | 双层；同上 |
| **Cursor** | `.cursor/hooks.json` | **有**：`beforeShellExecution`，`failClosed: true`，读 stdout 的 JSON 决策（`{"permission":"deny"}` / `{"permission":"allow"}`） | **无**：该配置格式没有 `permissions.deny` 键位 | **仅单层防护**。不要在这里伪造 deny 键——写了等于给自己假安全感 |
| **ZCode** | `zcode.json`（仓库根） | **有**：`hooks.enabled: true` + `PreToolUse`，`type: process`（`command: node` + `args` 数组，免 shell 引号问题），`"${ZCODE_PROJECT_DIR}"` 定位 | **无**：`process` 型 hook 没有 deny 层 | **仅单层防护**；另有已知行为：项目钩子要在 ZCode 客户端**信任工作区**后才注册，未信任时日志报 `config_project_hooks_pending_trust` 且**静默放行** |
| **CaDt-DataLens（本应用 agent）** | 脚本随版本内嵌；启用面在**本机** `%APPDATA%\CandySweet\CaDt-DataLens\config.json` 的 `gitGuard` | **有**：`run_command` / `background_command` 起进程前调 `GitGuardCheck`（`internal/gitguard` + `frontend/src/ai/security/ai-git-guard.ts`），stdin 负载与外部 harness 同形状 | **无独立 deny 层**：拦截即「进程不启动」，没有第二套名单可绕过 | **仅单层防护，但位置更硬**：判定在审批**之后**，用户点了同意也拦；守卫跑不起来（缺 Node / 脚本坏 / 超时 / 异常退出）同样不启动。**默认不启用**，且没有前端写通道（见 §7.1） |

两条读表纪律：

1. **「仅单层防护」不是待修的缺陷**，是这两家的配置能力上限——如实写、不虚构键位。
2. deny 与 hook 覆盖的**不是同一批符号**：deny 只匹配 `Bash(...)` 形态的工具名，PowerShell 类工具、脚本内起 shell 都不在 deny 覆盖面；反过来 hook 看穿 shell 包装。两者是并联，不是冗余。

### 7.1 本应用挂载点：启用条件与覆盖缺口

**启用条件**（默认全关，谁都不影响）。只有 `%APPDATA%\CandySweet\CaDt-DataLens\config.json` 里登记过的仓库根才会跑检查：

```json
{
  "gitGuard": {
    "roots": ["D:\\OraSkyC\\Project\\CandySweet\\CaDt-DataLens"],
    "nodeExe": "",
    "timeoutMs": 3000
  }
}
```

- `roots`：命令工作目录**或**会话作用域根命中其一时才检查（只按 cwd 判，把工作目录指到仓库外就能绕开启用面）。取**最深**命中，嵌套仓库各按自己的登记状态判。
- `nodeExe`：留空按 PATH 找 `node`；填了就必须存在——静默回落会让「以为在用 A 实际在用 B」变成排障黑洞。
- `timeoutMs`：守卫子进程预算，钳制在 300–15000 ms，默认 3000 ms。
- **没有写通道是刻意的**：不设 `SetGitGuard` 绑定、不给设置页开关。这道闸要拦的就是模型执行的命令，若开关也能被页面 JS / 插件 / 模型拨动，它就等于没有。关掉它只能由用户本人改这个文件。
- 脚本本体随版本内嵌，运行时释放在 `<appdata>/guards/git-guard.mjs`，**每次检查比对内容**，被改坏（含被 AI 自己的写工具改过）就自愈重写——否则「守卫规则文件」是一个可以悄悄改成永远 `exit 0` 的东西。

**覆盖缺口**（与 §1 表格的判定口径无关，纯粹是执行口没接上）：

| 缺口 | 现状 |
|---|---|
| 交互式 `terminal`（内置终端 `send` / 用户自己开的终端） | **不检查**。terminal 走同一审批链，但送进去的是任意输入文本、没有「一条完整命令」的边界 |
| 脚本内部再起 shell（AI 写的 `.mjs` / `.py` / `.sh` 里 `execSync` / `subprocess`） | **不检查**——同 §2 的已知盲区，守卫只看送进 `run_command` 的命令文本 |
| 其他执行口（插件命令 `RunCommandSync`、`StartCommand`、生命周期钩子、`--convert` 等 headless 子命令） | **不检查**。前两个是宿主/插件的信任面，与 agent 不同威胁模型 |
| 用户直接在自己的终端里执行 | **不检查**，本来也不该由应用拦人 |

判定细节（三条口径，测试见 `frontend/test/ai/security/ai-git-guard.test.ts` 与 `internal/gitguard/gitguard_test.go`）：退出码 0 = 只表示「本检查通过」，2 = 拒绝命令，其余（含 Node 缺失、脚本不可用、超时）在**已启用的根下**一律按拒绝处理并给出类别；回给模型的文案只含固定类别与清理过的首行诊断，**不回显命令原文、不转 stderr 全文**（原文里可能有令牌与整段内联脚本）。

## 8. 新增 harness / 改 `BLOCKED_SUBCOMMANDS` 的 4 步

1. **挂 hook**：在**该 harness 自己的配置**里挂同一个脚本（PreToolUse 事件、matcher 覆盖 shell 类工具），不要新写第二份守卫。
2. **补 deny**：能配 `permissions.deny` 就配；不能配就在上表「deny 层」列写「无」并注明原因，**不许伪造**。
3. **核对判定口径**：`grep "git checkout"` 不拦、`git log --grep=` 不拦、`Write`/`Edit` 正文不判——新增 harness 后这三条要仍然成立。
4. **当场验证**：用 §1 三列表里的命令逐条跑 `--check`，再把该 harness 自己的触发路径试一次（真发一条被拦命令，确认提示回给了模型）。

## 9. 与 PR 红线的关系

- 「PR 不带共享文档」这条红线在 `AGENTS.md` §文档与提交（原因与例外都在那里），本文不复述；本地合入方补文档是红线**要求**做的事，别读反。
- 外部 PR 合入后的 4 步收口见 [external-pr.md](external-pr.md)。

## 10. 日常安全命令白名单

这些命令只读或只动暂存，随时可跑——判归属、取证、核对都靠它们，不需要任何批准：

| 命令 | 用途 |
|---|---|
| `git status --porcelain` | 当前改动面（机器可读，比 `git status` 好贴进报告） |
| `git diff -- <路径>` | 某文件的未暂存改动（判归属第一步） |
| `git diff --cached --stat` | 已暂存改动的文件清单（提交前对账） |
| `git show HEAD:<路径>` | 某文件的 `HEAD` 版本（只读，绝不写工作区） |
| `git log -L <行区间>:<路径>` / `git blame <路径>` | 某段代码的来历（谁在哪次提交引入） |
| `git stash list` | 已收起的改动清单（确认有东西可 `pop`） |
| `git worktree list` | 并行副本清单（判「这个路径是不是别人的工作区」） |
| `git apply --check <补丁>` | 补丁能否干净应用（dry-run，不写任何文件） |
| `node tools/hooks/git-guard.mjs --check "<命令>"` | 某条命令是否会被拦（只判定，不执行） |

## 11. 撤销某处改动的六种具体手法

「想回退」先分类，别伸手去够 `checkout`：

| 我想… | 具体做法 | 别用 |
|---|---|---|
| 撤销我刚写的几行 | 编辑工具里改回去 / 编辑器 undo | 整文件带回 `HEAD` |
| 只撤暂存、保留工作区内容 | `git restore --staged <路径>` 或 `git reset HEAD -- <路径>` | `git restore <路径>`（连工作区一起改） |
| 看一眼某文件以前的样子 | `git show HEAD:<路径>`、`git diff HEAD -- <路径>` | 回退过去「看完再改回来」——中间的并发改动会丢 |
| 暂时收起全部改动去干别的事 | `git stash -u` → 回来 `git stash pop` | 手存 `.bak` 后回退（`.bak` 不会自动回来） |
| 确认某行是谁写的 | `git blame <路径>`、`git log -L <行>:<路径>` | 猜，然后整文件撤掉 |
| 要一个干净工作区开工 | `git stash -u`（可恢复） | `git checkout .` / `git restore .`（一次销毁所有会话的改动） |

## 12. 常见误判与正解

| 误判 | 事实 | 正确动作 |
|---|---|---|
| 「`git stash` 也是丢改动」 | `stash` 可 `pop` 回来；只有 `stash drop` / `stash clear` 是销毁 | 收起 `git stash -u`，取回 `git stash pop`；不确认要丢就别 `drop` |
| 「`git diff` 会写文件」 | 纯只读 | 放心用它判归属 |
| 「`git apply -R` 是撤销补丁，不算回退」 | 反向应用 = 把内容整段改回去，效果同类 | 先 `cp` 备份 + 用户确认；来源不可信的补丁不要 `-R` |
| 「`git clean -fd` 只删未跟踪文件，很安全」 | 未跟踪文件也是别人会话的产物（临时脚本、`.cadt/tmp/` 中间件） | 属工作区级破坏性操作，走 [high-risk-ops.md](high-risk-ops.md) |
| 「`git checkout <分支>` 只是切分支」 | 切分支会改写工作区里与目标分支不同的文件 | 切分支一律 `git switch` |
| 「文件被改坏了我先回退再重做」 | 回退后别人的改动一起消失，重做只剩自己那份 | 备份 → 按 hunk 反改 → 再 `git diff` 核对 |
| 「hook 拦了说明我的操作一定有问题」 | hook 只做模式匹配，会误判（如命令里恰好含该词） | 读 stderr 的「被拦的命令」，改写成非回退形态 |

## 13. hook 拒绝时怎么读懂它

拦截时 stderr 是固定结构，按顺序读三段即可：

| 段 | 内容 | 你该做什么 |
|---|---|---|
| 首行 | `⛔ 已阻止：整文件回退类 git 命令（git checkout / git restore）` | 别重试；换同义形态也会被拦 |
| 「命中的是」+「被拦的命令」 | 判定命中的子命令 + 实际要执行的那一行 | 若这行与你想跑的不一致，说明命令拼接出了问题（典型：变量为空导致命令退化） |
| 「替代做法」 | 五条替代路径（`git switch` / 按 hunk 改 / `--staged` / `stash -u` / `show`） | 直接照做；仍不确定就让用户自己执行 |

**不要做的事**：加 git 别名（`git co`）重试、把命令写进脚本文件再跑、切到另一个 harness 重试。前两条能绕过 hook 但绕过不了纪律；第三条只会在别的 harness 里静默放行（Cursor / ZCode 仅单层防护，见 §7）——结局是同一份数据丢失。

## 14. 三个真实反例

- **描述说 A、diff 是 B**（d5ad6ac 教训）：提交信息写「修搜索越界」，diff 里夹带无关样式改动。用 §6 第 2 步的文件数核对就能拦住。
- **描述里写不存在的符号**（PR #5）：CHANGELOG 里写 `InvokeSync`（实为 `InvokeAsync`）、提到并不存在的 `browser.OwnsWindow`。凡描述里点名 API 的，提交前 grep 一次确认它真的存在。
- **「顺手修个错别字」进同一个 commit**：单主题被破坏，将来 revert 得连错别字一起回滚。拆成两个提交。

## 15. FAQ

**Q：`git reset --hard` 也该禁吧？**
A：属同一族，目前不在 `BLOCKED_SUBCOMMANDS` 里（脚本只硬编码了 `checkout` / `restore`）。要加就在脚本表里加一条再用 `--check` 验证，别在文档里先写后不实现。在它被加进去之前，按同一条纪律自觉遵守：**范围说不完的 git 命令都先备份**。

**Q：别人的 hook 没拦我，是不是就没事？**
A：不。Cursor / ZCode 只有 hook 层、没有 deny 层；未信任工作区时 ZCode 还会静默放行。判定依据永远是 `--check` 的结果，而不是「刚才没报错」。

**Q：`git stash -u` 会不会把别人的改动也收走？**
A：会——stash 是全工作区的。所以 stash 前后都要 `git status --porcelain` 存档，`pop` 回来要再核对一次。别人正在跑长任务时不要 stash。

**Q：为什么不在提交时自动跑门禁（pre-commit hook）？**
A：门禁要跑 `go test` + 前端全量，几十分钟级的场景会让提交变成阻塞操作；且门禁脚本是 PowerShell，跨 harness 的 hook 层统一不了。约定是「提交前手动跑 `tools/check.ps1`」，靠 §6 自检与复盘兜底。

**Q：`frontend/dist` 我在 `.gitignore` 里看到被排除，为什么要管它？**
A：它被根包 `//go:embed all:frontend/dist` 编进 exe，缺它 `go test` 报 `no matching files found`。这是「环境未自举」，不是测试红灯（[gates.md](gates.md) 的退出码 2）。

> 返回入口：[README.md](README.md)
