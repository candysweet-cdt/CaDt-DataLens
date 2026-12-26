# 命令行

> 本页是 README 外迁的参考表。
>
> 参数解析在 `internal/launchargs`，headless 子命令在 `internal/convertcli` / `internal/patchcli` / `internal/installercli` / `internal/agentcli` / `internal/mcpbridge`。`--help` 打印的文本由各段 `Usage` 常量拼接，`cli_help_guard_test.go` 对源码开关字面量与帮助文本做双向对账——**新增开关必须写进对应 `Usage` 常量**，漏写门禁会红。

```bat
CaDt-DataLens.exe [文件[:行[:列]]...] [开关]
CaDt-DataLens.exe <headless 子命令>
```

安装版的命令名是 `datalens.exe`；设置中注册用户 PATH 后，在新终端输入 `datalens` 即可。下文使用便携构建的文件名。PowerShell 直接运行当前目录中的文件时用 `.\CaDt-DataLens.exe`。脚本应等待命令结束，分开捕获标准输出、错误输出和进程退出码。仅打开窗口时适合后台启动。

使用 `agent --help`、`mcp-bridge --help`、`--convert --help` 或 `--check-patch --help` 查看对应帮助。未知开关、无效行列参数以退出码 2 拒绝，不启动窗口。`--quit` 单独使用。

## 打开定位

```bat
CaDt-DataLens.exe "D:\data\sample.json:42"
CaDt-DataLens.exe "D:\data\sample.json:42:8"
CaDt-DataLens.exe "D:\data\sample.json" --line 42
CaDt-DataLens.exe --line 42 "D:\data\sample.json"
CaDt-DataLens.exe -g "D:\data\sample.json:42"
CaDt-DataLens.exe --light "D:\data\sample.json:42:8"
CaDt-DataLens.exe --full "D:\data\sample.json"
```

| 开关 | 说明 |
| --- | --- |
| `文件[:行[:列]]` | 打开文件并定位；行、列从 1 开始，列可省略；传目录则按工作区打开 |
| `--line N` / `-l N` | 行号，作用于紧随其后的那个路径（其后无路径时作用于最后一个路径） |
| `--column N` / `-c N` | 列号，作用域同上 |
| `--goto` / `-g` | VS Code 风格标记，仅作兼容，可省略 |

- 默认用完整界面打开；「常规 → 外部单文件打开方式」仅影响单个已有文件，不影响目录、多文件、裸启动或专用入口。轻量窗在源码中定位，图片等按只读处理；完整界面定位时切到代码视图（CSV 为文本视图）并整行选中。
- 可一次传多个文件；图片与二进制文件忽略行号。
- **不存在的路径不会被静默丢弃**：窗口照常置前并提示「打开失败」，打错路径时拿得到明确反馈。

## 定点打开与窗口形态

| 开关 | 说明 |
| --- | --- |
| `--light` | 仅对一个存在的本地文件显式打开轻量编辑窗；可指定行、列。与 `--full`、`--new-window` 和专用入口互斥。 |
| `--full` | 使用完整界面，覆盖「常规 → 外部单文件打开方式」设置；与 `--new-window` 可组合。 |
| `--new-window` | 强制新窗口（默认复用已有窗口加标签页） |
| `--open-settings=<pane>` | 直接打开设置页指定 pane（如 `--open-settings=ai`、`models`、`run`） |
| `--ai-session=<id>` | 打开指定 AI 会话；运行中转发到会话所属工作区的窗口 |
| `--memo=<locator>` | 打开便签定位点，格式 `cadt-memo://<workspace\|global>/<block\|item>/<id>`（在便签面板对分组 / 条目右键「复制定位点」得到）。折叠块会自动展开并高亮 |
| `--ai-float` | 只开 AI 浮窗 |
| `--debug-console` | 只开调试控制台 |
| `--harness` | 主窗口按 harness 形态启动（不恢复上次工作区，工作区由会话各自绑定） |
| `--tray` | Windows 登录后在通知区启动；仅可单独使用。已有实例时显示主窗口，不打开调用方目录。其他平台正常显示主窗口。 |
| `--quit` | 优雅退出已运行的实例（无实例时静默退出，不闪窗） |
| `--screenshot` | 立即截一轮屏幕截图（Windows）；仅可单独使用。程序已在运行时转发给运行实例；没在运行时先在后台起来（托盘形态，托盘不可用则正常显示主窗口）再截——方便启动器 / AutoHotkey 绑定。热键与保存目录在「设置 → 截图」里改 |
| `--version` / `-v` | 打印版本号 |
| `--help` / `-h` | 打印完整参数帮助（含下文 headless 子命令用法） |

注意 `--memo` 与 `--open-settings` / `--ai-session` 一样**用等号传值**（`--memo=cadt-memo://…`），不是空格。

## 转发与多窗口路由

- 程序已在运行时，GUI 参数经单实例转发到现有窗口并定位。
- **多窗口时文件按所属工作区路由**到对应窗口：祖先链逐级向上与已登记工作区键精确匹配取最深命中（嵌套工作区内层窗口拿子目录文件），无归属投主窗口。窗口工作区由前端实时登记。
- 裸启动（无参数）以当前目录为工作区打开；双击 exe 启动走欢迎页。

## headless：格式转换 `--convert`

隐藏窗口复用前端格式层，处理完直接退出。

```bat
CaDt-DataLens.exe --convert <输入...> --to/-t <格式> [--out/-o <文件|目录> 或 --stdout] [--force]
```

| 开关 | 说明 |
| --- | --- |
| `--to` / `-t` | 目标格式：`json` / `jsonl`（`ndjson`） / `yaml`（`yml`） / `xml` / `csv` / `toml` / `ini` |
| `--out` / `-o` | 已存在目录时按原文件名批量输出；为文件路径时只允许单个输入 |
| `--stdout` | 把单个输入的转换内容写到标准输出，可重定向或接管道 |
| `--force` | 允许覆盖已有输出，但同批任务仍不得写到同一目标 |

```bat
CaDt-DataLens.exe --convert a.json --to yaml
CaDt-DataLens.exe --convert logs\*.jsonl --to csv --out dist\
CaDt-DataLens.exe --convert config.yaml --to json --stdout
CaDt-DataLens.exe --convert config.yaml --to json --stdout > config.json
```

- `--stdout` 与 `--out` 互斥。输出目录须已存在，末尾带路径分隔符始终表示目录。输入先按字面路径匹配，再展开通配符。
- 输出重名会在写入前整批拒绝，Windows 下忽略大小写。未指定 `--force` 时，预检之后才出现的目标文件也不会被替换。
- JSON / JSONL 互转保留原始数字字面量，包括嵌套的长整数。若转到其他格式时检测到不安全整数或数值舍入，报错并跳过该文件，不擅自改成字符串。
- 退出码：`0` 成功、`1` 转换或写入失败、`2` 参数或预检错误。运行期单项失败后继续其余任务；批次可能已有成功的输出。

## headless：补丁 `--check-patch` / `--apply-patch` / `--revert-patch`

不启动窗口、不依赖 AI，处理完直接退出。

```bat
CaDt-DataLens.exe --check-patch  x.patch [--dir/-d D:\repo] [--json]
CaDt-DataLens.exe --apply-patch  x.patch [--dir/-d D:\repo] [--partial|--atomic] [--only 文件,文件] [--ignore-whitespace] [--allow-offset] [--json] --yes/-y
CaDt-DataLens.exe --revert-patch <补丁id> [--dir/-d D:\repo] [--on-conflict abort|stash] [--json] --yes/-y
```

| 开关 | 说明 |
| --- | --- |
| `--dir` / `-d` | 目标仓库目录。保持旧行为：检查和应用默认使用补丁所在目录，撤销默认使用当前目录；建议三者显式指定相同的 `--dir` |
| `--partial` / `--atomic` | 部分应用 / 原子应用（要么全成功要么全回滚） |
| `--only 文件,文件` | 仅应用指定文件；清单不能为空，路径必须存在于补丁中 |
| `--ignore-whitespace` | 忽略空白差异 |
| `--allow-offset` | 允许 hunk 偏移匹配 |
| `--on-conflict abort\|stash` | 仅撤销时有效，默认 `abort` |
| `--json` | 以 JSON 输出报告 |
| `--yes` / `-y` | 确认执行（写操作必填） |

每次只允许一个补丁动作和一个补丁文件或 ID。`--json` 在成功或失败时都写一个对象，`exit_code` 与进程退出码一致。`status` 为 `checked`（仅检查）、`applied`、`reverted`、`confirmation_required`、`invalid_args` 或 `failed`。可应用不代表已写入，缺少确认时返回 4 并报告 `applied: 0`。成功应用后可用 `revert_id` 撤销。

退出码：`0` 成功、`1` 有文件未应用、`2` 参数 / 路径错误、`3` 内部错误、`4` 缺少 `--yes`、`5` 回滚失败。

## headless：HTTP 工具桥 `mcp-bridge`

把一份声明式桥配置（`bridge.json`）以 stdio MCP 暴露给本应用或任意 MCP 客户端。通常由「外部工具 → 一键添加预设」自动生成来源，不需要手工运行。

```bat
CaDt-DataLens.exe mcp-bridge --config "C:\Users\me\AppData\Roaming\CaDt-DataLens\bridge.json"
```

- 配置层：`baseUrl`、`auth`（Key 从环境变量读，主程序用 dpapi 解密后注入）、`tools.<name>`；请求 `json` / `multipart`（多文件），响应 `json` / `binary` / `products`，执行同步或异步（提交 + 轮询 + 取产物）。异步工具额外派生 `<name>__status` / `<name>__cancel`。
- 桥不保存任务状态：job 由主程序持有，桥重启后按 `jobId` 继续查远端。
- `baseUrl` 只支持 https（本机回环可用 http）；错误如实透传，不做静默重试。
- 预设随 exe 分发（`internal/mcpbridge/presets/`），核心代码没有任何厂商分支。

## headless：AI 无头执行 `agent`

独立隐藏实例跑一轮回合，跑完直接退出——不建可见窗口、不注册单实例、不参与转发，也不复用正式实例的 WebView2 用户数据目录。

```bat
CaDt-DataLens.exe agent "<prompt>" [--cwd D:\repo] [--timeout 120] [--json]
CaDt-DataLens.exe agent --stdin [--profile <账号id>] [--model <模型id>] [--json]
CaDt-DataLens.exe agent --list-models
CaDt-DataLens.exe agent --show-config [--json]
CaDt-DataLens.exe agent "<prompt>" --resume <会话id|latest> [--fork-session]
```

| 开关 | 说明 |
| --- | --- |
| `prompt` / `--stdin` | 二选一。位置参数按一条 prompt 解析；`--stdin` 从标准输入读到 EOF（UTF-8）。都为空或同时给出视为参数错误 |
| `--cwd <dir>` | 会话作用域根，必须是已存在的目录；缺省为当前目录。路径工具一律按该根判越界 |
| `--profile <账号id>` | 指定 AI 配置账号；省略 = 用设置里的默认账号 |
| `--model <模型id>` | 指定模型；也可写完整引用 `"账号\|模型"`（此时不要再给 `--profile`）。**管道符必须引号包住**，否则 cmd / PowerShell 会把它当管道 |
| `--list-models` | 列出可用模型引用后退出（不建窗口、不建私有目录）。文本模式一行一个，可直接喂给 `--model`。与 `--show-config` 互斥。首次未配置账号返回 3，并提示如何添加账号；`--json` 输出 `config_error` |
| `--permission-mode read\|auto\|full` | 缺省 `read`（只读三工具）。`edit` **在无头形态被拒收**：该档位每次写入都弹审批卡，没人点就会干等到超时；要写用 `auto`。`auto` / `full` 必须 `--yes`，`full` 另需环境变量 `CADT_AGENT_ALLOW_FULL=1` |
| `--yes` | 写档的显式确认（缺 → 退出码 4） |
| `--allow-commands` | `auto` 档是否开放 `run_command` 的独立开关（写与跑命令分开确认） |
| `--timeout <秒>` | 1..86400，缺省 120；**stdin 等待、启动与回合共用这一个墙钟期限** |
| `--show-config` | 打印配置来源诊断后退出（不建窗口、不跑回合）。每个来源给路径 / 是否存在 / 解析错误 / 优先级 / 生效键 / 被谁盖掉；**只列键名与条目名，值与凭据一律不输出**；一条配置坏了不影响其余来源照算 |
| `--resume <会话id\|latest>` | 在**既有持久会话**上追加一轮：`latest` = 本工作区最近更新的那条。运行结束**不删除**该会话（这是用户的记录）。只能续跑属于 `--cwd` 工作区的会话；档位不得比该会话已有档位更宽；会话正被别的窗口 / 运行持有时返回 `session_busy`（退出码 6），不抢租约 |
| `--fork-session` | 必须是 `--resume` 的修饰：先把命中的会话分叉（消息 / 授权路径 / 读写根 / 分组都继承），再在分叉上跑；源会话一字不动，分叉保留 |
| `--json` / `--output-format text\|json` | 缺省 `text`（成功只写最终答复，失败 stdout 为空）；`json` 写一个终态对象 |

- 终态对象带 `model_ref` 与 `permission`，脚本可断言「这次到底用了什么配置」；取不到时字段整条消失，不写空串。
- 工具面按档位收口且**两道**：`read` = `list_dir` / `read_file` / `search_text`；`auto` / `full` 另加 `write_file` / `edit_file`，`--allow-commands` 再加 `run_command`。执行入口还会复查工具名与路径越界（越界返回拒绝文案而不是静默）。
- **无头写档：唯一受控出口是 `--resume`**。全新运行仍固定只读；`--resume` 指向一条**会话档位本身就是 `auto` / `full`** 的持久会话时，无头请求的档位只要不比它更宽就放行——写权限来自用户此前在面板里对该会话的授权动作，命令行自己升不上去（编排的「不能比发起会话更宽」防线原样生效）。
- **配置诊断**（`--show-config`）的信封形如 `{"version":1,"type":"config","repo_root":"…","workspace":"…","sources":[{id,path,exists,readable,bytes,parseError?,precedence_rank,wins_for_keys,shadowed_keys,contributes,encrypted?}],"memory_files":[{path,source,scope_path,exists,entries,outside_project}],"warnings":[...]}`；JSON 字段名是脚本契约，改名要用例先行。
- **命令通道仍受 Git 守卫**：`--allow-commands` 放进去的 `run_command` / `background_command` 与 GUI 面板走同一条链——若命令工作目录或会话根命中 `config.json` 的 `gitGuard.roots`，起进程前会先跑 `tools/hooks/git-guard.mjs`，拦截或守卫不可用都表现为「工具返回拒绝文案、进程没起」。无头形态没有第二套豁免，也不提供从命令行关掉它的开关（见 `docs/collaboration/git-workflow.md` §7.1）。
- JSON 终态对象：`{"version":1,"type":"result","run_id":"…","status":"ok","exit_code":0,"elapsed_ms":7457,"model_ref":"账号|模型","permission":"read","answer":"…"}`；失败时以脱敏限长的 `message` 取代 `answer`。诊断只写 stderr，不进协议字段。
- 退出码：`0` 成功、`1` 回合失败、`2` 参数错误、`3` 启动/配置/内部错误、`4` 档位未显式确认、`5` 超时或被中断、`6` 越权、需要人工输入或会话被占用（`session_busy`）。
- 每次运行在 `<应用数据>/cli-runs/cadt-agent-<run_id>/` 建私有目录（含本次的 WebView2 数据）。退出时的删除会因 WebView2 子进程未散而失败，因此**下次启动回收** mtime 超过 1 小时的旧目录——单次运行留一次残留是预期行为。一次性会话本身用 `AISessionDelete` 删除，实测不留副本；`--resume` / `--fork-session` 落到的会话**不走这条删除路径**。

## headless：系统集成 `--integrate` / `--unintegrate`

由安装包调用，与程序内「设置 → 系统集成」共用同一套逻辑。

```bat
CaDt-DataLens.exe --integrate=assoc,menu
CaDt-DataLens.exe --unintegrate=all
```

| 集成项 | 作用 |
| --- | --- |
| `assoc` | 文件关联 |
| `menu` | 资源管理器右键菜单 |
| `path` | 用户 PATH |
| `skill` | Agent Skill |
| `all` | 展开为以上四项 |

系统集成单独调用；参数为空、集成项未知或混用其他模式，均在执行前拒绝并返回 2。
