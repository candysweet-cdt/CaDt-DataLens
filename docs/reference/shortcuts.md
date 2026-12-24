# 快捷键

> 本页是 README 外迁的参考表。
>
> 应用级键位的单一来源是 [`frontend/src/core/keybindings.ts`](../../frontend/src/core/keybindings.ts)，编辑器内文本键的单一来源是 [`frontend/src/core/editor-keybindings.ts`](../../frontend/src/core/editor-keybindings.ts)；设置页的「快捷键」表由这两份数据生成。**改键位请改源码，不要改本页**——本页只做镜像。
>
> 两张表读同一个 `settings.keyStyle`，可在设置里切换三套风格，切换即时生效：**CandySweet（默认）** / **IDEA / JetBrains** / **VS Code**。下文主表按默认风格列，风格间有差异的动作另见「三套风格的差异」。

## 应用级键位（默认 CandySweet 风格）

### 文件

| 操作 | 快捷键 |
| --- | --- |
| 新建 | `Ctrl+N` |
| 新建窗口 | `Ctrl+Shift+N` |
| 新建浏览器标签页 | `Ctrl+Alt+B` |
| 快捷便签面板 | `Ctrl+Alt+M` |
| 打开 | `Ctrl+O` |
| 保存 | `Ctrl+S` |
| 另存为 | `Ctrl+Shift+S` |
| 关闭标签 | `Ctrl+W` |
| 重新打开关闭的标签页 | `Ctrl+Shift+T` |
| 设置 | `Ctrl+,` |
| 在独立窗口打开当前文件 | `Shift+F4` |

### 编辑

| 操作 | 快捷键 |
| --- | --- |
| 撤销 | `Ctrl+Z` |
| 重做 | `Ctrl+Shift+Z`（默认风格下 `Ctrl+Y` 是「删除行」） |
| 格式化 | `Ctrl+Alt+L` |
| 查找 | `Ctrl+F` |
| 全局搜索 | 双击 `Shift` |
| 代码 / 文本视图转到行:列 | `Ctrl+G` |
| 复制光标处 JSON 路径 | `Alt+Shift+P` |
| 导航返回（跳转历史） | `Alt+←` |
| 导航前进（跳转历史） | `Alt+→` |
| 切换当前行书签 | `F11` |
| 跳到下一个书签 | `F2` |
| 跳到上一个书签 | `Shift+F2` |
| 书签总览（跨文件，`Delete` 删除选中项） | `Shift+F11` |

### 运行

| 操作 | 快捷键 |
| --- | --- |
| 运行当前文件 | `F5` |
| 停止运行 | `Shift+F5` |
| 运行项目 | `Ctrl+F5` |
| 运行面板 | `Alt+F11` |

### 视图与窗口

| 操作 | 快捷键 |
| --- | --- |
| 文件侧边栏 | `Ctrl+B` / `Alt+1` |
| 结构视图 | `Alt+7` |
| 群聊侧栏 | `Alt+8` |
| 终端 | `Alt+F12` |
| 调试控制台（开发者模式） | `F12` |
| 关闭底部面板（终端 / 调试 / 运行 / Git 图谱） | `Shift+Esc` |
| 快速切换（主题 / 视图 / 字体） | `` Ctrl+` `` |
| 命令面板 | `Ctrl+Shift+P` |
| JSON 查询 | `Ctrl+Shift+J` |
| 编辑器字号 | `Ctrl+滚轮` |
| 全屏 / 退出全屏 | 菜单操作（无键位） |

### AI 助手

| 操作 | 快捷键 |
| --- | --- |
| 打开 / 关闭 AI 面板 | `Alt+9` |
| 发送 / 换行 | `Enter` / `Shift+Enter` |
| 停止生成（输入区聚焦时） | 双击 `Esc` |
| 切换为 `Ctrl+Enter` 发送 | 设置 · AI 助手 |

### 文件树

| 操作 | 快捷键 |
| --- | --- |
| 打开 / 展开 | 双击 |
| 展开 / 收起目录 | 单击箭头 |
| 多选 | `Ctrl+单击` |
| 连续选择 | `Shift+单击` |
| 追加范围选择 | `Ctrl+Shift+单击` |
| 重命名 | 右键菜单（无键位） |
| 复制选中项 | `Ctrl+C` |
| 剪切选中项 | `Ctrl+X` |
| 粘贴 | `Ctrl+V` |
| 删除选中项 | `Delete` |

### 树视图节点

| 操作 | 快捷键 |
| --- | --- |
| 展开 / 收起节点 | `Ctrl+=` / `Ctrl+-` |
| 全部展开 / 收起 | `Ctrl+Shift+=` / `Ctrl+Shift+-` |

## 三套风格的差异

只列风格间键位不同的动作，其余动作三套一致。

| 动作 | CandySweet（默认） | IDEA / JetBrains | VS Code |
| --- | --- | --- | --- |
| 设置 | `Ctrl+,` | `Ctrl+Alt+S` | `Ctrl+,` |
| 重做 | `Ctrl+Shift+Z` | `Ctrl+Shift+Z` | `Ctrl+Y` / `Ctrl+Shift+Z` |
| 格式化 | `Ctrl+Alt+L` | `Ctrl+Alt+L` | `Alt+Shift+F` |
| 全局搜索 | 双击 `Shift` | 双击 `Shift` | `Ctrl+P` / `Ctrl+Shift+F` |
| 导航返回 | `Alt+←` | `Ctrl+Alt+←` | `Alt+←` |
| 导航前进 | `Alt+→` | `Ctrl+Alt+→` | `Alt+→` |
| 运行当前文件 | `F5` | `Shift+F10` | `F5` |
| 停止运行 | `Shift+F5` | `Ctrl+F10` | `Shift+F5` |
| 运行面板 | `Alt+F11` | `Alt+F11` | `Ctrl+J` |
| 文件侧边栏 | `Ctrl+B` / `Alt+1` | `Alt+1` | `Ctrl+B` |
| 结构视图 | `Alt+7` | `Alt+7` | `Ctrl+Shift+O` |
| 终端 | `Alt+F12` | `Alt+F12` | `` Ctrl+` `` |
| 快速切换 | `` Ctrl+` `` | `` Ctrl+` `` | `` Ctrl+Shift+` `` |
| 命令面板 | `Ctrl+Shift+P` | `Ctrl+Shift+A` | `Ctrl+Shift+P` |

## 编辑器内文本键

只在代码 / 文本视图（Ace）内生效，与应用级键位不冲突。

| 动作 | CandySweet（默认） | IDEA / JetBrains | VS Code |
| --- | --- | --- | --- |
| 复制行 / 选区 | `Ctrl+D` | `Ctrl+D` | `Ctrl+Shift+Alt+↓` |
| 删除行 | `Ctrl+Y` | `Ctrl+Y` | `Ctrl+Shift+K` |
| 多选下一个匹配 | 不启用（保留 Ace 原生 `Ctrl+Alt+→`） | 不启用 | `Ctrl+D` |
| 选中所有匹配 | 不启用 | 不启用 | `Ctrl+Shift+L` |
| 向上复制行 | `Ctrl+Alt+↑` | `Ctrl+Alt+↑` | `Ctrl+Shift+Alt+↑` |
| 向下复制行 | `Ctrl+Alt+↓` | `Ctrl+Alt+↓` | 由「复制行 / 选区」承担 |
| 切换大小写 | `Ctrl+Shift+U` | `Ctrl+Shift+U` | 不启用 |
| 切换行注释 | `Ctrl+/` | `Ctrl+/` | `Ctrl+/` |
| 切换块注释 | `Ctrl+Shift+/` | `Ctrl+Shift+/` | `Ctrl+Shift+A` |
| 代码补全（候选弹层） | `Ctrl+Space` / `Alt+/` | `Ctrl+Space` / `Alt+/` | `Ctrl+Space` / `Alt+/` |

`Ctrl+Space` 常被 Windows 中文输入法占作中英切换，所以另给 `Alt+/` 作为备用触发键。

## 全局热键（进程级）

由 Go 侧注册（Windows 走 `RegisterHotKey`），应用未在前台时也能触发。可在 **设置 → 快捷键 → 全局快捷键** 中开关总开关、重新录制每个动作的键位、清除或恢复默认；组合键被其他程序占用、或与其它动作重复时，该行会显示警告提示。配置保存在 `config.json` 的 `globalHotkeys` 段（屏幕截图的快捷键仍沿用 `capture` 段，并统一参与冲突检测）。

| 默认快捷键 | 动作 |
| --- | --- |
| `Ctrl+Alt+W` | 显示 / 隐藏主窗口 |
| `Ctrl+Alt+A` | 呼出 AI 浮窗 |
| `Ctrl+Alt+T` | 主窗口置前并打开终端面板（没有主窗口时改为开一个主窗口） |
| `Ctrl+Alt+D` | 呼出调试控制台 |
| `Ctrl+Alt+X` | 屏幕截图 |

## Git

标题栏 Git 弹层里的动作键位：

| 操作 | 快捷键 |
| --- | --- |
| 更新项目 | `Ctrl+T` |
| 提交（打开提交面板） | `Ctrl+K` |
| 推送 | `Ctrl+Shift+K` |
| 新建分支 | `Ctrl+Alt+N` |

## 终端内

| 操作 | 快捷键 |
| --- | --- |
| 复制选中内容 | `Ctrl+C`（有选中时）/ `Ctrl+Shift+C` |
| 粘贴 | `Ctrl+Shift+V`（`Ctrl+V` 不拦截） |
| 中断前台程序 | `Ctrl+C`（无选中时） |
| 打开链接（hover 有下划线） | `Ctrl+单击`（用系统默认程序打开） |
| 复制 / 粘贴 / 清屏 | 终端内右键菜单 |

## 其他鼠标手势

| 操作 | 手势 |
| --- | --- |
| 标签栏横向滚动 | 鼠标滚轮悬停在标签栏 |
| 调整 AI 助手字号 | `Ctrl+滚轮`（AI 面板内） |
| 多光标（添加 / 列光标） | `Alt+单击` / 中键拖动 |
