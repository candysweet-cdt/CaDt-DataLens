# 命令行

> 本页是 README 外迁的参考表。
>
> 参数解析在 `internal/launchargs`，headless 子命令在 `internal/convertcli` / `internal/patchcli` / `internal/installercli`。`--help` 打印的文本由这三段 `Usage` 常量拼接，`cli_help_guard_test.go` 对源码开关字面量与帮助文本做双向对账——**新增开关必须写进对应 `Usage` 常量**，漏写门禁会红。

```bat
CaDt-DataLens.exe [文件[:行[:列]]...] [开关]
CaDt-DataLens.exe <headless 子命令>
```

## 打开定位

```bat
CaDt-DataLens.exe "D:\data\sample.json:42"
CaDt-DataLens.exe "D:\data\sample.json:42:8"
CaDt-DataLens.exe "D:\data\sample.json" --line 42
CaDt-DataLens.exe --line 42 "D:\data\sample.json"
CaDt-DataLens.exe -g "D:\data\sample.json:42"
```

| 开关 | 说明 |
| --- | --- |
| `文件[:行[:列]]` | 打开文件并定位；行、列从 1 开始，列可省略；传目录则按工作区打开 |
| `--line N` / `-l N` | 行号，作用于紧随其后的那个路径（其后无路径时作用于最后一个路径） |
| `--column N` / `-c N` | 列号，作用域同上 |
| `--goto` / `-g` | VS Code 风格标记，仅作兼容，可省略 |

- 打开后切到代码视图（CSV 为文本视图）并整行选中。
- 可一次传多个文件；图片与二进制文件忽略行号。
- **不存在的路径不会被静默丢弃**：窗口照常置前并提示「打开失败」，打错路径时拿得到明确反馈。

## 定点打开与窗口形态

| 开关 | 说明 |
| --- | --- |
| `--new-window` | 强制新窗口（默认复用已有窗口加标签页） |
| `--open-settings=<pane>` | 直接打开设置页指定 pane（如 `--open-settings=ai`、`models`、`run`） |
| `--ai-session=<id>` | 打开指定 AI 会话；运行中转发到会话所属工作区的窗口 |
| `--memo=<locator>` | 打开便签定位点，格式 `cadt-memo://<workspace\|global>/<block\|item>/<id>`（在便签面板对分组 / 条目右键「复制定位点」得到）。折叠块会自动展开并高亮 |
| `--ai-float` | 只开 AI 浮窗 |
| `--debug-console` | 只开调试控制台 |
| `--harness` | 主窗口按 harness 形态启动（不恢复上次工作区，工作区由会话各自绑定） |
| `--quit` | 优雅退出已运行的实例（无实例时静默退出，不闪窗） |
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
CaDt-DataLens.exe --convert <输入...> --to/-t <格式> [--out/-o <文件|目录>] [--stdout] [--force]
```

| 开关 | 说明 |
| --- | --- |
| `--to` / `-t` | 目标格式：`json` / `jsonl` / `yaml` / `xml` / `csv` / `toml` / `ini` |
| `--out` / `-o` | 已存在目录时按原文件名批量输出；为文件路径时只允许单个输入 |
| `--stdout` | 把单个输入的转换内容写到标准输出，可重定向或接管道 |
| `--force` | 直接输出到文件时默认拒绝覆盖，加该开关才覆盖 |

```bat
CaDt-DataLens.exe --convert a.json --to yaml
CaDt-DataLens.exe --convert logs\*.jsonl --to csv --out dist\
CaDt-DataLens.exe --convert config.yaml --to json --stdout
CaDt-DataLens.exe --convert config.yaml --to json --stdout > config.json
```

退出码：`0` 成功、`1` 转换失败、`2` 参数错误。

## headless：补丁 `--check-patch` / `--apply-patch` / `--revert-patch`

不启动窗口、不依赖 AI，处理完直接退出。

```bat
CaDt-DataLens.exe --check-patch  x.patch [--dir/-d D:\repo] [--json]
CaDt-DataLens.exe --apply-patch  x.patch [--dir/-d D:\repo] [--partial|--atomic] [--only 文件,文件] [--ignore-whitespace] [--allow-offset] [--on-conflict abort|stash] [--json] --yes/-y
CaDt-DataLens.exe --revert-patch <补丁id> [--dir/-d D:\repo] --yes/-y
```

| 开关 | 说明 |
| --- | --- |
| `--dir` / `-d` | 目标仓库目录（缺省为当前目录） |
| `--partial` / `--atomic` | 部分应用 / 原子应用（要么全成功要么全回滚） |
| `--only 文件,文件` | 只处理指定文件 |
| `--ignore-whitespace` | 忽略空白差异 |
| `--allow-offset` | 允许 hunk 偏移匹配 |
| `--on-conflict abort\|stash` | 冲突处理策略 |
| `--json` | 以 JSON 输出报告 |
| `--yes` / `-y` | 确认执行（写操作必填） |

退出码：`0` 成功、`1` 有文件未应用、`2` 参数 / 路径错误、`3` 内部错误、`4` 缺少 `--yes`、`5` 回滚失败。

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

集成项列表为空（如 `--integrate=`）会报错退出，不会静默成功。
