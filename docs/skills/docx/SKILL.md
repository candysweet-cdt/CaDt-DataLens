---
name: docx
description: 创建、编辑、提取 Word (.docx/.doc) 文档，以及 docx↔pdf/Markdown 转换；用 python-docx/pandoc/LibreOffice 完成
metadata:
  cadt-category: "办公"
  cadt-summary: "Word 文档提取、编辑、模板与转换"
  cadt-tools: "read_file"
  cadt-dependencies: "python-docx / LibreOffice"
---

优先 read_file 读取 docx 的标题、段落和表格，核对截断。只读摘要不需要安装软件。旧 doc 先转换副本。中文正式文档只排版时用 chinese-formal-document-format。


# Word 文档处理（docx）

仅在原生工具不满足时探测本机环境。

- 环境探测：`python -c "import docx"`；缺库先检查已有替代工具，经许可再按需安装；提取文本可用 pandoc（`pandoc -f docx -t markdown 文件`）。
- 创建：优先 python-docx；标题用内置 Heading 样式（不要手工加粗模拟），中文正文常见 宋体/微软雅黑 小四或五号，行距约 1.3；列表、表格、页眉页脚均有现成 API。
- 编辑：原文件只读，输出到 `<原名>_updated.docx`；用户明确要求原地改时先复制 `<原名>_backup.docx` 备份。
- 提取/分析：pandoc 转 Markdown 最快；需要逐段落/表格结构时用 python-docx 遍历。
- 转换：docx→PDF 用 LibreOffice（`soffice --headless --convert-to pdf --outdir <目录> <文件>`）；.doc→.docx 同理（`--convert-to docx`）。没装 LibreOffice 先向用户说明并征得同意再安装，不要拿 Word/WPS 凑合。
- 中文引号在 Python/JS 字符串里注意转义；长文档先 read_file 采样再动手，不要凭空编造内容。
- 写工作区文件会走审批；交付时报告输出文件路径。

## 执行与核验

1. 处理模板先盘点节、样式、页眉页脚、合并单元格、域和修订。局部替换注意文字跨多个 run，避免用整段赋值抹掉链接和字符格式。表格重复标题行，长表检查跨页，标题与下段同页。不能保留批注或修订时先说明。

2. 复开文件按段落、表格与页眉核对，纯排版比较规范化前后的文字、数字及标点。可渲染时检查封面、分页、密集表格、末页与字体，报告未检查项。

3. 优先原生工具，再查可用插件或 MCP。需要脚本时遵循 cadt-file-layout，依赖缺失先说明限制，未经许可不安装。默认保留原件，另存结果，交付路径和验证范围。

## 可选本机检查

在技能目录用 Python 运行 `scripts/check_text.py`。依次传原稿和排版稿，使用 python-docx 比较正文与表格段落文字。首处差异按段落序号报告并返回 1，页眉、脚注和版面另验。
