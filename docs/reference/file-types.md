# 支持的文件类型

> 本页是 README 外迁的参考表。
>
> 扩展名与格式驱动的单一来源是 [`frontend/src/core/formats.ts`](../../frontend/src/core/formats.ts)；视频 / 音频容器与 Go 侧 `internal/fileio` 的魔数表保持同表（那边同时看 `ftyp` / `EBML` 与 `RIFF-WAVE` / `fLaC` / `OggS` / `ID3` 头）。**改扩展名请改源码，不要改本页**。

## 结构化数据

| 类型 | 扩展名 | 可用视图 |
| --- | --- | --- |
| JSON | `.json` `.jsonc` `.json5` | 树视图 / 代码视图 / 文本视图 |
| JSONL | `.jsonl` `.ndjson` | 树视图 / 代码视图 / 文本视图 |
| YAML | `.yaml` `.yml` | 树视图 / 代码视图 / 文本视图 |
| XML | `.xml` `.svg` | 树视图 / 代码视图 / 文本视图 |
| CSV | `.csv` `.tsv` | 表格视图 / 树视图 / 文本视图 |
| TOML | `.toml` | 树视图 / 代码视图 / 文本视图 |
| INI / Properties | `.ini` `.properties` `.cfg` | 树视图 / 代码视图 / 文本视图 |

## 标记与补丁

| 类型 | 扩展名 | 可用视图 |
| --- | --- | --- |
| Markdown | `.md` `.markdown` `.mdx` | 预览 / 代码视图 / 文本视图 |
| 补丁 | `.patch` `.diff` | 补丁视图（结构化 hunk + 应用 / 撤销）/ 代码视图（diff 高亮 + 整行底色）/ 文本视图 |

## 代码

代码类格式不解析成结构树（`rawOnly`），各自独立成组是为了让状态栏显示正确的语言名、并给每种语言自己的默认缩进。

| 类型 | 扩展名 | 默认处理 |
| --- | --- | --- |
| Python | `.py` `.pyw` `.pyi` | 代码视图（缩进默认 4 空格） |
| Go | `.go` `.mod` `.work` `.sum` | 代码视图（缩进默认 Tab） |
| Web 前端 | `.html` `.htm` `.xhtml` `.css` `.scss` `.less` `.js` `.mjs` `.cjs` `.jsx` `.ts` `.tsx` `.mts` `.cts` `.vue` | 代码视图（HTML 另有预览 / 分屏） |
| C / C++ | `.c` `.h` `.cpp` `.cc` `.cxx` `.c++` `.hpp` `.hh` `.hxx` `.ino` | 代码视图 |
| Java / Kotlin / C# 等 | `.java` `.kt` `.kts` `.cs` `.swift` `.scala` `.groovy` `.gradle` `.nf` | 代码视图 |
| Shell / Batch | `.sh` `.bash` `.zsh` `.ksh` `.bat` `.cmd` `.ps1` `.psm1` `.psd1` | 代码视图 |
| Ruby / PHP / Lua 等 | `.rb` `.php` `.phtml` `.pl` `.pm` `.t` `.r` `.lua` `.m` `.mm` `.dart` `.sc` | 代码视图 |
| SQL | `.sql` | 代码视图 |
| 纯文本 | `.txt` `.log` `.conf` `.mak` `.mk` `.cmake` `Dockerfile` `.proto` `.graphql` `.gql` `.plist` `.gitignore` `.gitattributes` `.gitmodules` | 代码视图 |

## 媒体

| 类型 | 扩展名 | 可用视图 |
| --- | --- | --- |
| 图片 | `.png` `.jpg` `.jpeg` `.jfif` `.gif` `.bmp` `.webp` `.ico` `.tif` `.tiff` `.avif` `.heic` `.heif` `.psd` `.raw` `.cr2` `.nef` `.arw` `.dng` | 图片视图 / 二进制视图 |
| 视频 | `.mp4` `.m4v` `.webm` `.mov` `.mkv` | 视频视图 / 二进制视图 |
| 音频 | `.wav` `.mp3` `.ogg` `.oga` `.opus` `.flac` `.m4a` `.aac` `.weba` | 音频视图 / 二进制视图 |

视频 / 音频只收 WebView2 能解码的容器；播放失败会自动回退到二进制视图。

## 其他

| 类型 | 扩展名 | 默认处理 |
| --- | --- | --- |
| 任意扩展名 | — | 文本按纯文本；含 NUL / 大量控制字符按只读十六进制 |

## 通用说明

- **结构大纲**：结构化数据与代码文件另有结构大纲面板（`Alt+7`）做节点导航。
- **插件扩展**：插件可注册新格式、新视图与主题，见 [插件开发指南](../plugins/README.md)。
- **文件大小阈值**：超过 10 MB 只读打开，超过 100 MB 拒绝打开。
- **媒体上限**：图片预览上限 32 MB；图片 / 媒体字节视图只展示前 1 MB。
- **示例数据**：[`docs/samples/`](../samples/README.md) 按格式提供可直接打开的合成示例。
