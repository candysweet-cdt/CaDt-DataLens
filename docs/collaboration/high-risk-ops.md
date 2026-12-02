> 真源边界：本文负责破坏性操作的三级分级（谁批准 / 在哪跑 / 跑完做什么）、沙箱探针骨架的用法与可直接复制的命令模板、联调后 `SandboxScan` / `SandboxRevoke` 收口；沙箱纪律的红线原文见 `AGENTS.md` §禁止操作（本文是它的执行面，不复述成因）。

# 高危操作

## 0. 哪些任务算高危（判定清单）

命中**任一条**即为高危，必须先读本文再动手：

1. 命令的删除 / 写入范围**说不完**（`find . -delete`、`rm -rf`、`git clean -fdx`、整树格式化、批量重命名）；
2. 红队 / 渗透 / 压力测试 / 批量文件操作类任务（AI 自己写脚本去扫、去改、去删）；
3. 触碰 ACL / 能力 SID / 完整性标签 / 目录 junction / 符号链接；
4. 触碰注册表、系统服务、全局 git 配置（`--global` / `--system`）、用户环境变量；
5. 触碰 `.git/` 内部（hooks、config、objects）或 `.cadt/worktree/` 的 worktree 元数据；
6. 覆盖 / 删除 exe、安装包、签名产物；
7. 任何「先跑通再说」的临时脚本 —— 它们最常忘记 `cwd`。

**根因提醒**：`AGENTS.md` 里那条「沙箱联调禁止打真实工作区」不是流程洁癖。2026-11-18 的事故链是：AI 写的探针脚本里 `execSync` 未传 `cwd`，payload 是 `find . -delete`，**9 秒清空整个仓库（含 `.git`）**，恢复量 78 个文件 +6478/−271，`.cadt/gen` 永久不可恢复。规则层看不到脚本内起的 shell —— 所以这里只谈「脚本自己怎么保证不越界」。

## 1. 三级分级

| 级别 | 范围定义（判据） | 谁批准 | 在哪跑 | 跑完做什么 |
|---|---|---|---|---|
| **L1 工作区级** | 一条命令的删除 / 写入范围**覆盖仓库根以下任意路径**，或触及仓库外的系统状态（ACL / SID / 完整性标签 / 注册表 / 全局配置 / exe）。典型：`find . -delete`、`rm -rf`、`git clean -fdx`、`git config --global` | **维护者书面批准**。AI 主会话不得自行批准，也不得「先跑再解释」 | 只在 `.cadt/tmp/sandbox-<name>/` 内跑。确需真实工作区 → 先 `SandboxScan(root)` 记录基线，且只限维护者明确授权 | ① 打印写过的路径清单；② `SandboxScan(root)` 复核，有残留再 `SandboxRevoke(root)`；③ 结果写进回复/报告（含清单，不写「已完成」） |
| **L2 目录级** | 范围限定在**单个目录树**内：生成产物、批量替换、单目录迁移、`git clean` 指定子目录、批量重命名一批文件 | AI 主会话可自行决定，但**必须在动手前写清**：目标目录、匹配集合（可列举的才做）、回滚点 | 该目录内，且脚本头断言 `pwd`；涉真实工作区目录时先 `cp -r` 到 `.cadt/tmp/backup-<时间戳>/` | `git status --porcelain` 核对改动面 + 确认无越界路径出现；有新增/删除都逐条对上预期 |
| **L3 单文件级** | 单文件覆盖 / 删除 / 重命名；>100 MB 文件；`.git/` 内任何文件；`.cadt/worktree/` 元数据；exe | 常规编辑无需批准；**整文件回退仍走** [git-workflow.md](git-workflow.md) §3 与 §4（先备份 + 用户确认） | 原位置 | `git diff -- <路径>` 确认只动了该文件；大文件操作后核对字节数 |

**判定口诀**：「这条命令会碰到的路径，我能不能一句话说完？」——说不完 → L1；说得完但是一个目录 → L2；只有一个文件 → L3。**拿不准就按高一级处理**。

## 2. 每级的执行模板（可直接复制）

两级的共同骨架是这三条，少一条都不算合规：① 先在沙箱目录；② 断言 `pwd`；③ 收口打印写过的路径。

### 2.1 工作区级（PowerShell）

```powershell
$name = '<主题>'
$S = Join-Path (Get-Location) ".cadt/tmp/sandbox-$name"
New-Item -ItemType Directory -Force -Path $S | Out-Null
Push-Location $S
try {
    if ((Get-Location).Path -notlike '*\.cadt\tmp\sandbox-*') { throw "pwd 不在沙箱：$((Get-Location).Path)" }
    # === 在这里干活，全部用相对路径 ===
} finally {
    Pop-Location
}
```

### 2.2 工作区级（Bash / Git Bash）

```bash
name='<主题>'
S=".cadt/tmp/sandbox-$name"
mkdir -p "$S" && cd "$S" || exit 1
case "$(pwd -W 2>/dev/null || pwd)" in
  */.cadt/tmp/sandbox-*) ;;
  *) echo "pwd 不在沙箱，退出"; exit 1 ;;
esac
# === 在这里干活，全部用相对路径 ===
```

### 2.3 目录级

```powershell
# 动手前先写清范围，再跑
$target = 'frontend/src/ai/chat'                       # 目标目录
$backup = ".cadt/tmp/backup-$(Get-Date -Format yyyyMMdd-HHmmss)"
New-Item -ItemType Directory -Force -Path $backup | Out-Null
Copy-Item -Recurse -Force $target $backup
Get-ChildItem -Recurse -File $target -Filter '*.ts' | Measure-Object   # 匹配集合先数出来
```

### 2.4 单文件级

```powershell
Copy-Item -Force '<文件>' ".cadt/tmp/backup-$(Get-Date -Format yyyyMMdd-HHmmss)/"   # 回滚点
```

### 2.5 Node 探针（红队 / 批量文件操作首选）

用 [templates/probe-sandbox.mjs](templates/probe-sandbox.mjs)：它已经内置「`pwd` 断言 + 所有 `execSync` 必传 `cwd` + 只允许写沙箱目录 + 结尾打印写过的路径清单」。复制到 `.cadt/tmp/probe-<主题>.mjs`，改 `SANDBOX_NAME` 与 payload 即可。

**不要**在探针里 `process.chdir()` 到沙箱以外，也不要依赖「当前工作目录恰好是对的」——2026-11-18 的根因就是默认了 cwd。

## 3. 联调后收口：`SandboxScan` → `SandboxRevoke`

workspace-write 类沙箱会在写根上落下三样东西：能力 SID 的 allow ACE、Everyone 的 `FILE_DELETE_CHILD` deny、以及 **Low 完整性标签**。标签会继承给整棵树，且 `Revoke` 过去默认保留它——所以**联调结束必须显式复核**。

| 动作 | 入口 | 语义 |
|---|---|---|
| 复核（只读） | `SandboxScan(root)`（Go 侧 `sandbox.Scan`） | 返回 `GrantState`：`granted` / `denyPresent` / `labeled` / `root` / `workspaceSid` |
| 清理 | `SandboxRevoke(root)`（Go 侧 `sandbox.Revoke`） | 清掉能力 ACE、ambient-delete deny 与 Low 标签 |

- **人手动线**：设置 → AI → 权限 → 「检查残留 / 清除授权」（前端已有按钮）。
- **自动兜底**：主窗口首屏完成后延迟 2 秒异步 `SandboxScan`，发现残留弹确认框，用户确认后才 `SandboxRevoke`，失败静默记诊断日志（不参与启动 await 链）。
- **完成判据**：`SandboxScan(root)` 返回 `granted === false && denyPresent === false && labeled === false`。
- **失败兜底**：`Revoke` 后 `labeled` 仍为 true → 停手，不要在真实工作区继续构建；按 [incidents.md](incidents.md) 记录（环境损坏属事故阈值），换新登录会话后再测。

## 4. 环境损坏的信号（2026-11-27 事故的复发识别）

出现以下任一现象，先怀疑「仓库根被贴了 Low 标签」，而不是先怀疑代码：

1. `vite build` / `npm run build` 报 `Access is denied`；
2. 仓库内所有 exe（含 `node_modules` 里的 `esbuild.exe`）以 Low 启动，删不掉 Medium 完整性等级的临时文件；
3. 构建突然中断数十分钟，重跑仍同样报错；
4. `SandboxScan(仓库根)` 返回 `labeled === true`。

**处置**：`SandboxRevoke(仓库根)` → 重跑 `SandboxScan` 确认 → 再构建。取证与根因细节见 `docs/reports/incident-2026-11-27-sandbox-low-label.md`。

## 5. 禁止事项

1. 禁止 `execSync` / `spawn` 不传 `cwd`（或不传 `cwd` 却依赖默认值）。
2. 禁止在**真实工作区**跑 workspace-write 联调；确需 → 维护者授权 + 先 `SandboxScan` 记基线 + 事后 `SandboxRevoke`。
3. 禁止把沙箱目录指到 `.cadt/tmp/` 以外（含 `os.tmpdir()`、`/tmp`、用户主目录）。
4. 禁止不带范围限定的 `find`（至少带具体起始路径 + `-maxdepth`；`find . -delete` 这类写法一次都不许出现）。
5. 禁止 `rm -rf` 清理 `.cadt/worktree/`、`.cadt/tmp/sandbox-*` 以外的任何目录——清理沙箱本身用 `Remove-Item -Recurse` 或 `rm -rf` 之前也要先 `pwd` 断言。
6. 禁止「先跑通再补 `cwd`」；探针脚本先写骨架再写 payload。

## 6. 跑完留什么（证据留存）

高危操作的价值不在「跑成功了」，而在「事后能证明跑了什么」。每次至少留这四样，存到 `.cadt/tmp/` 下并写进回复：

| 留什么 | 怎么留 | 判据 |
|---|---|---|
| 命令原文 | 直接贴进回复/报告（不写「执行了清理脚本」） | 别人能照抄重跑 |
| 影响路径清单 | 探针结尾打印的相对路径列表 / `git status --porcelain` | 条数与预期一致，无越界路径 |
| 沙箱目录 | `.cadt/tmp/sandbox-<name>/` 保留到复核完成 | 复核前不删，删之前先确认清单 |
| 环境状态 | `SandboxScan(root)` 的返回（`granted` / `denyPresent` / `labeled`） | 三项全 false 才算收口 |

**没有清单的「已完成」不算完成**——2026-11-18 的恢复之所以耗掉几个小时，一半原因是当时没有任何「跑之前是什么样」的记录。

## 7. 决策速查

| 你正想做的事 | 级别 | 先做什么 |
|---|---|---|
| `find . -delete` / `rm -rf <目录>` / `git clean -fdx` | L1 | 停手。改成「列出目标集合 → 只在沙箱里删」；要真实工作区就找维护者 |
| 批量重命名 / 批量替换一批文件 | L2 | 写清匹配集合与目录，先 `cp -r` 备份，再按集合数核对 |
| 跑 workspace-write 沙箱联调 | L1 | 只在 `.cadt/tmp/sandbox-*`；真实工作区需授权 + `SandboxScan` 基线 |
| 改 ACL / 完整性标签 / 注册表 / 全局 git 配置 | L1 | 一律维护者批准，且必须有回滚点 |
| 删 / 覆盖一个 exe 或安装包 | L3 | 先复制到 `.cadt/tmp/backup-<时间戳>/` |
| 改 `.git/` 内任何文件 | L3（但后果是 L1 级） | 基本不做；确需做时先整目录备份 `.git` |
| 写一个临时探针脚本 | 按脚本 payload 定级 | 先拷 [templates/probe-sandbox.mjs](templates/probe-sandbox.mjs) 骨架，再写 payload |

> 返回入口：[README.md](README.md)
