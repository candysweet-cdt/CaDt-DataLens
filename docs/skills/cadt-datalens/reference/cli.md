# CaDt-DataLens 命令行完整参考

面向 AI agent 与脚本调用。Windows 使用同一份 exe；打开 GUI 时后台启动，命令行任务则等待结束并读取退出码。

## 启动方式（避免阻塞）

打开文件或工作区的 GUI 进程可能长期运行，只有此类操作建议使用：

- PowerShell：`Start-Process -FilePath "<exe>" -ArgumentList "<文件>",...`
- CMD：`start "" "<exe>" <文件>...`
- Bash：`<exe> <文件>... &`

若已通过应用「设置 → 系统集成 → 注册 datalens 命令」把 exe 目录加入用户 PATH，`<exe>` 可直接写 `datalens`（对注册之后新开的终端生效）。

## 参数一览

| 参数 | 简写 | 说明 |
| --- | --- | --- |
| `<路径>` | — | 文件或目录，可传多个；目录以左侧文件树打开。**不存在的路径不再被静默忽略**：窗口照常置前并提示「打开失败」，调用方（含 agent）能从界面拿到失败信号 |
| `--line <N>` | `-l <N>` / `--line=<N>` | 跳转到第 N 行并整行选中（作用于紧随其后的路径；若之后没有路径则作用于最后一个路径） |
| `--column <N>` | `-c <N>` / `--column=<N>` | 在行内再定位列（1 起）；可单独使用，也可与 `--line` 组合 |
| `--goto` | `-g` | 兼容 VS Code 风格的标记参数，本身无效果 |
| `--new-window` | — | 强制开新窗口；缺省时单窗口模式复用已开窗口的标签页 |
| `--open-settings=<pane>` | — | 打开设置页指定 pane（如 `models`、`ai`、`run`） |
| `--ai-session=<id>` | — | 打开指定 AI 会话；程序已在运行时转发到**会话归属工作区**的窗口 |
| `--memo=<locator>` | — | 打开便签定位点（`cadt-memo://<workspace\|global>/<block\|item>/<id>`，面板右键「复制定位点」得到） |
| `--ai-float` | — | 只开 AI 浮窗 |
| `--debug-console` | — | 只开调试控制台 |
| `--quit` | — | 优雅退出已运行的实例（收齐各窗口 ack 或超时）；无实例时静默退出 |
| `--screenshot` | — | 立即截一轮屏幕截图（Windows，单独使用）；已有实例时转发，没在运行时先在后台起来再截 |
| `--help` | `-h` | 打印完整参数帮助 |
| `--version` | `-v` | 打印版本号 |

无可见窗口的命令：`--convert`（格式互转）、`--check-patch` / `--apply-patch` / `--revert-patch`（补丁）、`agent`（单次回合、列模型、配置诊断）。`mcp-bridge` 是持续使用标准输入输出的工具桥，由客户端管理生命周期。详见各自的 `--help`。

转换的 `--stdout` 与 `--out` 互斥，批次重名即使带 `--force` 也拒绝。补丁检查和应用默认使用补丁所在目录，撤销默认使用当前目录；请显式传入相同的 `--dir`。

未知开关会报错，行号/列号开关必须使用正整数。

## `文件:行:列` 语法

`a.json:42` → 第 42 行；`a.json:42:8` → 第 42 行第 8 列。

仅当整个参数作为路径不存在时才按 `:行(:列)` 拆分（末段必须是正整数）。拆出的路径也不存在时同样进打开目标——报错提示里是干净的文件名（不带 `:42` 后缀）；Windows 文件名不允许冒号，不会被误拆。

## 单实例与多窗口

- 默认「单窗口标签页」模式：程序已在运行时，新调用把**文件**转交给已有窗口（追加标签页并置前），本进程随即退出。
- **文件投递按所属工作区路由（多窗口时）**：文件位于某个已开主窗口的工作区内（祖先链逐级向上、精确匹配取最深命中）→ 标签页开在那个窗口；不属于任何已开工作区 → 投主窗口。同一工作区禁止双开。
- **目录遵循「一目录一窗口」**：转交目标为目录时——接收窗口没有打开目录则本窗口打开；与接收窗口目录相同则提示已打开；不同目录自动开独立新窗口。
- `--new-window` 强制新窗口。

## 打开行为

- **格式**：JSON/JSONC/JSON5、JSONL/NDJSON、YAML、XML/SVG、CSV/TSV、Markdown、TOML、INI/Properties/conf/cfg、纯文本/日志、常见代码文件、图片（PNG/JPEG/GIF/BMP/WebP/ICO/TIFF/AVIF）、未知二进制（只读 hex）。
- **默认视图**：JSON 系→树视图；CSV/TSV→表格视图；Markdown→预览；txt/log/conf→记事本式文本；图片→图片视图；其余代码→代码视图；均可在界面右上切换。
- **大文件**：>10 MB 只读；>100 MB 拒绝打开。
- **编码**：自动识别 UTF-8/GBK，可手动切换；保存时按原编码与 EOL 写回。
- **未保存确认**：关闭有修改的文件会弹确认框，agent 无需处理。

## 示例

```powershell
# 打开当前目录下的配置并定位到 errors 数组第 3 条
Start-Process -FilePath "D:\tools\datalens.exe" -ArgumentList "D:\mod\blueprint.json","--line","120"

# 同时打开多个蓝图
Start-Process -FilePath "D:\tools\datalens.exe" -ArgumentList "a.json","b.jsonl","D:\mod\blueprints"

# 强制新窗口对比两个文件
Start-Process -FilePath "D:\tools\datalens.exe" -ArgumentList "--new-window","old.json"
Start-Process -FilePath "D:\tools\datalens.exe" -ArgumentList "--new-window","new.json"
```

## 退出码

仅打开 GUI 时不能用后台启动成功推断文件已打开。转换、补丁与 Agent 自动化都应等待进程退出，区分 stdout 和 stderr；0 表示成功、2 表示参数错误。补丁应用和撤销缺确认返回 4，JSON 的 `checked` 只表示检查成功，`applied` 才是已应用。Agent 还区分配置错误（3）、超时（5）等，详见 `agent --help`。
