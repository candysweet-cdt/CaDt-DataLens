---
name: pdf
description: PDF 生成与处理：合并/拆分/提取文本表格图片、Office/HTML/图片转 PDF、加水印、填表单；用 pypdf/PyMuPDF/reportlab/LibreOffice 完成
metadata:
  cadt-category: "办公"
  cadt-summary: "PDF 提取、扫描件识别、合并与制版"
  cadt-dependencies: "PyMuPDF / pypdf / OCR"
---

先区分文本、扫描和混合页。抽测首页、正文和表格页，核对阅读顺序。仅对无文本或乱码区域用可用的 ocr，复杂扫描件按工具支持选择版面识别；远程识别前确认敏感信息范围。按页保留来源，低置信数字回看原图，不猜缺字。


# PDF 处理（pdf）

仅在原生工具不满足时探测本机环境。

- 环境探测：按任务单独检查 `python -c "import pymupdf"` 或 `python -c "import pypdf"`，缺库先检查已有替代工具，经许可再按需安装。
- 提取：文本/表格/图片用 PyMuPDF 或 pdfplumber；只取几页时先看页数再决定范围。
- 合并/拆分/旋转/删页/元数据：pypdf（PdfWriter）；加密解密用 pypdf 或 pikepdf。
- 生成：结构化文档用 reportlab；中文必须注册 TTF 字体（如 `pdfmetrics.registerFont(TTFont("hei", "C:/Windows/Fonts/simhei.ttf"))`），否则中文全是黑块。
- Office→PDF：LibreOffice `soffice --headless --convert-to pdf --outdir <目录> <文件>`；HTML→PDF 可用本机 Edge：`msedge --headless --print-to-pdf="<输出>.pdf" file:///<绝对路径>`（矢量输出，勿用截图拼接）。
- 图片→PDF：Pillow `Image.save("out.pdf", save_all=True, append_images=[...])` 即可。
- 交付时报告：输出路径、页数、大小；内容有缺页/乱码要先自查再交付。

## 执行与核验

1. 处理前记录页序和旋转，明确用户页码从 1 开始，库索引通常从 0 开始。生成时嵌入可用中文字体，检查边距、页码、表头与分页。合并后核对页数、顺序、目录与表单，逐页渲染检查裁切和缺字，不能渲染时写明。签名文件保留原件并说明编辑会影响签名。

2. 优先原生工具，再查可用插件或 MCP。需要脚本时遵循 cadt-file-layout，依赖缺失先说明限制，未经许可不安装。默认保留原件，另存结果，交付路径和验证范围。

## 可选本机检查

在技能目录用 Python 运行 `scripts/check_pages.py`。传 PDF 路径，使用 PyMuPDF 逐页试渲染并报告可提取字数与旋转角。零字页回看原图，渲染成功不能代替视觉检查。
