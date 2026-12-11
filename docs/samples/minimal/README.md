# 最小体积示例文件

手写最小合法结构生成的示例（非 Office/WPS 默认模板产物），用于测试查看器的格式识别与打开路径。全部内容为合成文本（`Hello … minimal`），不代表真实项目数据。

| 文件 | 大小 | 内容 |
| --- | --- | --- |
| `hello.pdf` | 584 B | 单页 PDF（Helvetica 一行字） |
| `hello.zip` | 156 B | 单个 `hello.txt` |
| `hello.docx` | 1279 B | 两段文字 + 1×2 表格 |
| `hello.xlsx` | 1597 B | `Sheet1` 两行（文本 + 数字） |
| `hello.pptx` | 4300 B | 一页幻灯片，标题文本框 |
| `hello.tar` | 10240 B | 单个 `hello.txt`（tar 固定 10240 B 块） |
| `hello.tar.gz` | 134 B | 同上，gzip 压缩 |
| `hello.txt.gz` | 58 B | 单文件 gzip |
| `empty.7z` | 32 B | 空归档（仅签名头） |
| `empty.rar` | 12 B | 空归档（RAR5 签名 + 主头块） |

重新生成：在仓库根运行 `python scripts/make-minimal-samples.py`（脚本已随仓库分发，输出到本目录）。
