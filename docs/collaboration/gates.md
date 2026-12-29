> 真源边界：本文是 `tools/check.ps1` 的**契约**（参数 / 五步命令与 cwd / 退出码 / 输出格式 / 红灯四分类 / 跳过留痕 / 已知限制）；脚本行为本身以 `tools/check.ps1` 代码为准，本文与脚本不一致时先改脚本再同步本文。`rebuild-exe.ps1` 的语义见其脚本头注释与 [release.md](release.md)（本文不改它）。

# 门禁（`tools/check.ps1`）

## 0. 两层门禁的分工

仓库里有两个门禁入口，回答两个不同问题。**不要把它们混成一个**：

| 入口 | 回答的问题 | 步骤 | 谁用 |
|---|---|---|---|
| `tools/check.ps1`（+ 双击入口 `tools/check.cmd`） | **这次改动能不能提交 / 能不能合入** | 5 步（含 `arch:check` 与交叉编译） | 提交前、合入后、发版前；AI 会话自检 |
| `tools/rebuild-exe.ps1` | **能不能产出一个可运行的 exe** | 3 步（不含 `arch:check`）+ 构建替换 | 想双击就能用时 |

**权威口径**：`check.ps1` 是 `rebuild-exe.ps1` 测试门的**超集**（多 `arch:check` 与交叉编译两步）；两者**并列、互不调用**，`rebuild-exe.ps1` 保持原样。所以：

- 门禁红了要判定「能不能提交」→ 只看 `check.ps1`；
- `check.ps1` 绿了但想造 exe → 再跑 `rebuild-exe.ps1`，它会重跑自己的三步（重复是刻意的：构建失败不能归因到「门禁绿过」）。

## 1. 一条命令

```powershell
powershell -NoProfile -File tools/check.ps1      # 双击入口：tools/check.cmd
```

**自动化 / AI / hook 调用一律直接调 `.ps1`；确需走 `.cmd` 壳时先 `set NO_PAUSE=1`**——壳脚本在非 0 退出时会 `pause` 等按键，控制台 stdin 下会一直阻塞（双击场景才需要它停住）。

| 参数 | 作用 | 约束 |
|---|---|---|
| （无） | 全量五步，**收集全部失败**后汇总 | 默认行为 |
| `-FailFast` | 首个失败即停，汇总里标注剩余未执行步数 | 只想确认第一步（绑定类型）时用 |
| `-Skip -Reason "<原因>"` | 跳过整个门禁（仅维护者） | 两个参数必须同时给；`-Reason` **先判占位词（忽略大小写）、再判 ≥8 字符**；需二次确认输入 `skip` |
| `-Skip`（不带 `-Reason`） | —— | 退出码 **3**，不跳过 |

## 2. 五步：命令、cwd、超时、判定

| 步 | 标签 | 命令（逐字） | cwd | 超时 | 判定 |
|---|---|---|---|---|---|
| 0 | 自举 | 见 §3 | 根 | — | 缺件即**中止**，退出码 2，不进入第 1–5 步 |
| 1 | `[1/5] 绑定类型` | `node scripts/gen-backend-types.mjs --check` | 仓库根 | 无内建（实测 0.2–1.8s） | 退出码 0 |
| 2 | `[2/5] 前端分层` | `npm run -s test:arch`（分层 + 实仓 UI 基点扫描） | `frontend/` | 无内建 | 退出码 0 |
| 3 | `[3/5] Go 测试` | `go test ./... -timeout 300s` 通过后执行 `go -C tools/desktop-probe test ./... -timeout 120s` | 仓库根 | 根模块 300s，桌面执行器独立模块 120s | 两次退出码均为 0 |
| 4 | `[4/5] 前端测试` | `npm run -s test:runtime`（完整前端测试的运行部分；第 2 步已执行分层断言） | `frontend/` | **无内建超时**（见 §7） | 退出码 0 |
| 5 | `[5/5] 交叉编译` | `powershell -NoProfile -File tools/check-crossbuild.ps1`（子进程跑，避免脚本内 `exit` 影响门禁作用域） | 仓库根 | 交叉编译脚本自身逐目标无超时（实测 6s） | 退出码 0（linux/amd64、darwin/arm64、darwin/amd64 三目标全过） |

**前端单独运行**（在 `frontend/` 执行）

- `npm test` 保留分层检查、两道类型检查和全部登记组。本地只允许复用 `scripts/test-result-cache.mjs` 名单内、能静态核对完整传递依赖且全部通过的同步纯单测。命中时按文件打印 `(cached)` 和用例数，Node 分组统计只包含本轮实跑。测试、依赖、运行脚本、包配置、锁文件、Node 版本或平台变化会使对应结果失效。动态加载、外部状态、未登记候选和上次未完整通过的输入均实跑。
- `npm run test:full` 强制实跑所有登记组。正式门禁直接执行 `test:arch` 和不带参数的 `test:runtime`，不读测试结果缓存。CI、覆盖率采集、设置 `NODE_OPTIONS` 或 `CADT_TEST_NO_CACHE=1` 时也禁用结果复用。独立 smoke 仍按原入口运行。
- TypeScript 分项目保存增量编译信息，运行组按最近一次成功运行的文件耗时优先启动慢文件。缓存都在 `frontend/node_modules/.cache/cadt-tests/`，删除后自动冷启动。耗时记录只影响执行顺序。
- 本地快测用 `npm run test:changed -- --plan` 预览，去掉 `--plan` 才执行。默认相对 HEAD，`--base <ref>` 改为该引用与 HEAD 的共同祖先。支持部分阅读、编辑器、AI 聊天源码和若干领域的独立测试文件。范围不明确、测试入口新增/删除/改名、共享/敏感改动或在 CI 中都跑完整前端套件。局部结果不能代替完整门禁。
- `npm run arch:check` 仍可单独检查。`npm run test:ui:low-memory` 只运行真实 DOM 交互分组，并发上限为 2，每条仍用自己的 Chromium 进程和临时配置。

**为什么第 5 步必须在**：`crossplatform_guard_test.go` 只扫固定 Windows API 符号表，结构性看不见「平台无关文件引用了只在 `*_windows.go` 定义的**仓库自有标识符**」——2026-12 的 `app_core.go` 引用 `appIconID`/`parentForCall`/`findWailsWindow` 就是三目标全红却带着四步全绿合入的（Windows 上 `go build` 永远无感）。详见 `AGENTS.md`「Go 侧」平台成对那条。

### 为什么是这个顺序（与直觉不同的三点）

1. **`gen-backend-types --check` 必须在 `npm test` 之前**：`test:runtime` 第一段是 `typecheck`，而 `tsc` 校对的是**生成出来的** `backend.d.ts`。生成器与绑定基线脱节时，`typecheck` 会吐一堆看起来毫不相关的错误，把真正的根因（绑定面变了没重跑生成器）埋在噪音里。先跑生成器检查，根因就只有一行。
2. **`test:arch` 排第 2**：在 `go test` 之前给出分层或 UI 基点违规的反馈。
3. **最慢的 `test:runtime` 放最后**：失败摘要聚焦在最后一步，且「改前端 → 只影响末尾」的迭代体感最好。

### 为什么默认「收集全部失败」而不是 fail-fast

一次给出全局红灯面，避免「修完 go 再来一次才发现前端也红」的串行往返——这与 S8「先分类」直接配套（分类需要看到全部红灯）。代价是最坏情况要等全部跑完才看到汇总。只想快速确认第一步时用 `-FailFast`。

## 3. 第 0 步：前置自举检查

任一项不满足即打印缺失清单 + 修复命令，**退出码 2**，不进入后续步骤。**退出码 2 不是测试失败**——它说的是「环境没准备好」，把它当红灯去改代码是最常见的误判。

| 检查 | 判定 | 报错文案（与脚本逐字一致） | 修复命令 |
|---|---|---|---|
| Node.js | `node -v` 解析为 ≥ 22.18 | `[0/5] 缺少 Node.js ≥ 22.18（原生类型剥离，跑 .ts 测试所需）。当前：<版本或"未找到">` | `修复：安装 Node.js 22.18+ 并加入 PATH` |
| Go | `go version` 有输出 | `[0/5] 找不到 go。需要 Go 1.26+。` | `修复：安装 Go 1.26+ 并加入 PATH` |
| 前端依赖 | `frontend/node_modules/` 存在 | `[0/5] 缺 frontend/node_modules（前端依赖未安装）。` | `修复：cd frontend && npm install` |
| 前端产物 | `frontend/dist/index.html` 存在 | `[0/5] 缺 frontend/dist（被 .gitignore 排除，但 main.go:24 以 //go:embed all:frontend/dist 编入根包——缺它 go test 会以 "pattern all:frontend/dist: no matching files found" 失败，这不是测试红灯）。` | `修复：cd frontend && npm run build` |

缺件时的输出（以缺 `frontend/dist` 为例，逐字）：

```text
[0/5] 缺 frontend/dist（被 .gitignore 排除，但 main.go:24 以 //go:embed all:frontend/dist 编入根包——缺它 go test 会以 "pattern all:frontend/dist: no matching files found" 失败，这不是测试红灯）。
       修复：cd frontend && npm run build
环境未自举：未进入任何测试步骤（不要把上面的编译错误当成测试红灯）。
结果：UNBOOTSTRAPPED   退出码：2   用时：0.0s
完整日志：<仓库根>\.cadt\tmp\check-<yyyyMMdd-HHmmss>.log
```

**为什么必须检查 `frontend/dist`**：`frontend/dist/` 被 `.gitignore` 排除，但根包 `main.go` 用 `//go:embed all:frontend/dist` 把它编进 exe。fresh clone / fresh worktree 里没有它，`go test ./...` 会以 `pattern all:frontend/dist: no matching files found` 失败——这条错误长得像编译错误，实质是「没自举」。所以门禁在开跑前就把它挡住，并明确写「这不是测试红灯」。

**不检查 `wailsjs`、不检查 `wails3`**：本仓库**不使用**生成的绑定——`frontend/` 下没有 `wailsjs/`、没有 `bindings/`，前端经 `Call.ByName` 动态调用后端方法（`build/Taskfile.yml` 的 `build:frontend` 注释已写明）。`wails3 generate syso` 只有**构建 exe** 时才需要，属 `rebuild-exe.ps1` 的职责，门禁不碰。
**若将来恢复绑定生成**，正确命令是 `wails3 generate bindings -ts`（Wails v3）；Wails v2 时代那个名字里带 `generate` 的旧命令在本仓库（v3）不适用，别照抄旧文档。

## 4. 输出契约

每步固定一行，末尾固定汇总块。样例（文本逐字照抄脚本输出格式）：

```text
[1/5] 绑定类型     node scripts/gen-backend-types.mjs --check     ... PASS (0.2s)
[2/5] 前端分层     npm run -s test:arch                           ... PASS (0.8s)
[3/5] Go 测试    go test ./... -timeout 300s                    ... FAIL (67.3s)
[4/5] 前端测试     npm run -s test:runtime                        ... PASS (63.0s)

──────── 门禁汇总 ────────
结果：FAIL   退出码：1   用时：130.8s
失败步骤：3
  · [3/5] Go 测试 → 日志：<仓库根>\.cadt\tmp\check-20261203-002229.log（第 26 行起）
分诊提示（S8，分类见 docs/collaboration/gates.md）：
  · 若报 "no matching files found" / "cannot find package" → 环境未自举（退出码应为 2；若为 1 请检查 dist）
  · 若报 "新增 N 条" / "基线" → 基线漂移，按基线纪律处理，不要直接改数字
  · 若报 "Unable to deserialize cloned data" / 超时 → 可能为已知上游 bug，降并发只降概率
  · 其余 → 真失败，改代码
完整日志：<仓库根>\.cadt\tmp\check-20261203-002229.log
```

**多失败时的格式**：`失败步骤：` 行用 ` / ` 连接步骤号（例 `失败步骤：1 / 4`），并为每个失败步骤各给一行 `  · [n/4] 标签 → 日志：…（第 N 行起）`。标签列宽由脚本按 `{标签,-8}` 补位（CJK 字符按**单字符**计），所以 `Go 测试`（5 字符）后面是 4 个空格、`绑定类型`（4 字符）后面是 5 个——**不要按显示宽度二次对齐**，否则样例与真实输出会差 1–2 个空格。

四条硬规则：

1. 步骤标签、命令文本、`PASS`/`FAIL`、耗时**四要素不得省略**——粘给 AI 时靠它们定位。
2. **退出码语义固定**：`0` 全绿 / `1` 有步骤真失败 / `2` 环境未自举 / `3` 跳过参数不合法。
3. 汇总块**最后一行永远是日志绝对路径**；失败步骤那几行给出行号起点（拿不到行号时退化为 `grep -n` 提示，绝不编造）。
4. 脚本**不得**因为某步通过就打印结论性判断，也不得自动修复任何东西——门禁只判定，不写入。

## 5. 红灯四分类（S8 的执行面）

红灯不是一类东西。**先分类，再动手**；分类记录写进提交信息或回复。

| 类别 | 判定特征 | 正确动作 | 禁止动作 |
|---|---|---|---|
| **真失败** | 测试断言失败、类型错误指向真实逻辑、`arch:check` 报「新增 N 条」 | 改代码，补齐守卫测试 | —— |
| **基线漂移** | `arch:check` 报违规条数 > 基线；`gen-backend-types --check` 报 d.ts 与生成结果不一致（且绑定面确实改了） | 重跑生成器 `node scripts/gen-backend-types.mjs` 并提交；`arch` 基线只减不增，上调必须在基线常量上方写明原因 | 直接改基线数字让红灯变绿；改守卫测试的期望值 |
| **环境未自举** | 出现 `no matching files found`、`cannot find package`；退出码为 2 | 按 §3 的修复命令做（`npm install` / `npm run build`） | 把它当测试失败去改代码；`git checkout` 恢复 `dist`（它本来就不在版本库里） |
| **已知上游 bug** | `Unable to deserialize cloned data`、超时后无任何失败断言 | 降低并发**只降低概率**；记录发生时间；必要时用 `-FailFast` 缩短往返 | 把它当「偶发，重跑就行」长期忽略；接管道「看看能不能绕过」 |

### 基线纪律（`arch:check` / 绑定类型）

- 基线文件是 `frontend/arch-baseline.json`（逐边 `key/rule/from/to/reason`），当前「扫描 750 条跨分区边，违规 25 条（基线 25，新增 0）」。
- **只减不增**：修掉一条违规就把基线同步减一；需要新增例外时，在基线条目里写 `reason`，并在提交信息里说明为什么这个方向依赖是可接受的。
- 绑定基线是 `testdata/app_bindings_baseline.txt`，`gen-backend-types.mjs --check` 校验 `backend.d.ts` 与它一致。**改了后端绑定面就必须重跑生成器并提交生成的 d.ts**——这一条不改，`npm test` 的 `typecheck` 会以一堆无关错误收场。

## 6. 跳过机制（`gate-skip`）

| 要素 | 规则 |
|---|---|
| 参数 | `-Skip -Reason "<原因>"`，两个必须同时给 |
| 原因校验①（**先判**） | **占位词**：去首尾空白后，若等于 `test` / `skip` / `todo` / `fix` / `稍后` / `待补`（**忽略大小写**）→ 报「不能是占位词」，退出码 3 |
| 原因校验②（**后判**） | **长度**：≥8 个字符，否则报「至少 8 个字符（当前 N 个）」，退出码 3 |
| 身份校验 | `git config user.name` 必须等于 `OraSkyC`，否则退出码 3 |
| 二次确认 | 打印警告块后读一行，必须输入 `skip`；空输入/其他输入 → 退出码 3（stdin 被重定向时 ReadLine 立即返回空，不会卡住） |
| 落痕 | ① 警告与 footer 写入 transcript；② 打印可直接粘贴的 `gate-skip: <原因>` 与 `gate-skip-who: <user.name>`；③ 校验方式：`git log -1 --format=%B` 里必须有以 `gate-skip:` 开头的行 |
| 成功跳过的退出码 | `0`（不是绿，只是「本次未运行」）；汇总行为 `结果：SKIPPED   退出码：0` |

> **顺序不能反**：占位词全部短于 8 个字符，若先判长度，占位词分支永远不可达——`-Reason "test"` 会报成「至少 8 个字符」，占位词规则等于没写（2026-12-03 复核实测发现，已在 `tools/check.ps1` 修正为先占位词后长度）。

成功跳过时脚本打印（footer 在前，汇总行在后，可原样粘进发布记录）：

```text
──────── 门禁已跳过（gate-skip）────────
请把下面两行放进本次提交信息：
gate-skip: <原因>
gate-skip-who: <user.name>
…
结果：SKIPPED   退出码：0
```

**这是软约定，可伪造，不是安全边界。** `user.name` 谁都能改，脚本只能拦住「非维护者被提醒后仍然照做」这种情形。真正的防线是复盘时 `git log` 里能检索到 `gate-skip:`，以及 [incidents.md](incidents.md) 把反复跳过变成条款。

`rebuild-exe.ps1 -SkipTest` **保持原样**：它只跳构建前的测试门，不代表「可以提交」，也不产生 `gate-skip` 留痕义务。

## 7. 已知限制（诚实登记，别假装没有）

| 限制 | 说明 | 为什么不现在修 |
|---|---|---|
| **`npm test` 无内建超时** | 第 4 步不包 `Start-Process -Wait`、不包 job（那会破坏输出直通与退出码语义）。卡住时人工 `Ctrl+C`，然后按 §5 归类（多半是「已知上游 bug」或「环境未自举」）。 | 加超时就要改输出通道，代价大于收益；卡死频率低且有人在场 |
| **假定 Windows 桌面会话** | `go test ./...` 含无 build tag 守卫的集成用例（`envvars_integration_test.go`、`sandbox_workspace_guard_test.go` 均在根包），需要桌面 / WebView2 环境——与 `rebuild-exe.ps1` 是同一前提。 | 加 `-short` 会悄悄降低覆盖面；上 CI 是另一个方案 |
| **两入口 timeout 不一致** | `check.ps1` 用 300s（4 步里的第 3 步），`rebuild-exe.ps1` 用 4m（240s）。 | `rebuild-exe.ps1` 不改（本方案硬约束）；差异登记在此，两边都够用 |
| **`rebuild-exe.ps1` 用 `Tee-Object` 落日志** | 既有行为，本方案不改。**新入口不复制这一手法**：`check.ps1` 全程不接管道，日志由 `Start-Transcript` 在宿主层记录到 `.cadt/tmp/check-<yyyyMMdd-HHmmss>.log`。 | 改它会动到构建产线的既有行为 |
| **首次落地时 `npm test` 全绿耗时未实测** | 本门禁落地时工作区有其他并行会话的未提交改动，`[4/5]` 在 `typecheck` 阶段即红（22.0s 处失败）。干净树上的全量耗时需首次全绿时回填此表。 | 不能为了「测出绿灯」去动别人的未提交改动 |

**为什么全程不接管道**（这是硬约束不是风格偏好）：① 测试/构建命令接管道会把子进程 stdout 变成块缓冲，失败信息顺序错乱、剪贴板内容被污染；② 本机 Node 22.23.x 的 stdout 帧解析缺陷（`Unable to deserialize cloned data`）经管道会显著抬高触发概率；③ 退出码要直接取自 `$LASTEXITCODE`，管道会插一层中间进程。日志改用 `Start-Transcript`，它记录的是宿主层输出，不改变子进程句柄类型。

## 8. 实现边界（改这个脚本时不要越界）

1. **不加自动修复**：不自动 `npm install`、不自动 `npm run build`、不自动重跑生成器——只报错 + 给命令。自动修复会让门禁变成「顺手构建器」，与 `rebuild-exe.ps1` 职责重叠。
2. **不改 `rebuild-exe.ps1`**，也不把 `arch:check` 塞进它（保构建速度）。
3. **不接管道的例外只有 `rebuild-exe.ps1` 自己**（既有行为），新代码不许复制。
4. **参数只加不减**：新增开关必须同时更新本文 §1 与 §4，并保证退出码语义不变。
5. **契约变更走同一次提交**：改命令文本 / 退出码 / 输出行格式 → 同一次提交里同步本文，否则下一次评审必然对不上。
6. **`tools/check.ps1` 必须保持 UTF-8 带 BOM**：PowerShell 5.1 按 ANSI（GBK）读无 BOM 的 `.ps1`，中文注释与字符串会被解成乱码并直接触发语法错误（`rebuild-exe.ps1` 同样带 BOM，照抄这个约定）。`tools/check.cmd` 相反：**ASCII-only + CRLF**（`cmd.exe` 用 OEM 代码页解析批处理）。

## 9. 与其他文档的关系

- 红线的原文（禁止操作）在 `AGENTS.md`，本文不复述；
- 门禁红之后怎么改代码 / 怎么备份 → [git-workflow.md](git-workflow.md)；
- 发版前跑门禁的顺序与子步骤 → [release.md](release.md)；
- 门禁红导致的发布回归、环境损坏 → 按 [incidents.md](incidents.md) 写报告；
- 门禁红时想「跳过」→ 先读本文 §6，再读 [roles.md](roles.md)（谁能跳）。

## 10. 落地实测记录（本次实测，可复跑）

| 场景 | 怎么跑 | 实测结果 |
|---|---|---|
| 全量（当前工作区有其他会话未提交改动） | `powershell -NoProfile -File tools/check.ps1` | 退出码 **1**：`[1/5]` FAIL（`frontend/src/types/backend.d.ts 与生成结果不一致`——并行会话改了后端绑定面未重跑生成器）、`[2/5]` PASS、`[3/5]` PASS、`[4/5]` FAIL（**受并行会话的未提交改动影响**）。**本行的具体失败项与错误条数会随并行会话变化，不要拿条数对账**——判据只看「退出码 + 五步红灯分布」，其余以你复跑的输出为准；干净树复跑后回填本节 |
| 缺 `frontend/dist` | 把 `frontend/dist` 移走后运行 | 退出码 **2**，打印 `[0/5] 缺 frontend/dist…` 与 `修复：cd frontend && npm run build`，不进入任何测试步骤 |
| `-FailFast` | `… -FailFast` | 停在 `[1/5]`，汇总含「（-FailFast：剩余 4 步未执行）」，退出码 **1** |
| 跳过参数不合法 | `… -Skip` | 退出码 **3**，`[跳过参数不合法] -Skip 必须同时给出 -Reason "<原因>"。` |
| 跳过二次确认中止 | `… -Skip -Reason "<≥8 字的原因>"` 后直接回车 | 退出码 **3** |
| 合法跳过 | 同上，确认时输入 `skip` | 退出码 **0**，打印 `gate-skip: <原因>` 与 `gate-skip-who: OraSkyC` |

**必须诚实登记的空白**：「全绿退出 0」这条在本次落地时**无法验证**——当前工作区有其他并行会话的未提交改动，`[1/5]` 与 `[4/5]` 的红都指向那些改动，不是门禁本身。干净树上首次全绿时，把总耗时回填到 §7 的「首次落地时 `npm test` 全绿耗时未实测」一行。

## 11. 红了一步，怎么最快定位

| 想知道 | 怎么做 |
|---|---|
| 哪几步红了 | 看汇总块的 `失败步骤：` 行 |
| 某步从日志第几行开始 | 汇总块已给行号起点；拿不到时用 `grep -n "\[3/4\]" <日志>` |
| 只看第一步 | 加 `-FailFast`（其余步骤不执行，汇总会标注） |
| 失败摘要 | `Get-Content <日志> -Tail 60` |
| 单跑某一步 | 直接跑 §2 表里的命令，**注意 cwd**（`arch:check` 与 `npm test` 在 `frontend/`） |
| 是不是环境问题 | 看退出码：`2` = 未自举；`1` = 真失败 |

## 12. 把红灯信息粘给 AI 的正确姿势

1. 粘**汇总块全文**（含结果、退出码、失败步骤、日志路径）——只粘最后一行等于没给上下文；
2. 粘失败步骤的**首段错误**（含文件与行号），整屏输出会把根因埋掉；
3. **说明当前工作区是否有其他会话的未提交改动**——否则 AI 会把别人的半成品当成这次要修的 bug；
4. 附上复跑命令（`[n/4]` 行的命令文本 + cwd），让 AI 能自己验证而不是靠猜。

## 13. 为什么没有 GitHub Actions

本方案的适用范围是「维护者 1 人 + 多个并行 AI 会话」，门禁必须在本机跑：`go test ./...` 含无 build tag 守卫的集成用例，需要 Windows 桌面 / WebView2 环境。上 CI 要么维护一套跑不了的 Linux 环境，要么多一台自托管 Windows runner，与本轮「零依赖、体积第一」的取向冲突。

**挂起不是忘记**：将来若要上 CI，先按 §7「假定 Windows 桌面会话」这条限制设计 `-short` 与 build tag，再改工作流文件；在那之前，任何人都不许把「CI 会兜住」当成跳过本门禁的理由。

> 返回入口：[README.md](README.md)
