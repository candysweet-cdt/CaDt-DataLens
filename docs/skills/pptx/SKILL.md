---
name: pptx
description: PowerPoint 幻灯片制作与版式检查。先用 read_file 按页提取文字并核对截断。
metadata:
  cadt-category: "办公"
  cadt-summary: "PowerPoint 幻灯片制作与版式检查"
  cadt-tools: "read_file"
  cadt-dependencies: "python-pptx"
---

# PowerPoint 幻灯片制作与版式检查

1. 先用 read_file 按页提取文字并核对截断。明确受众、时长、要推动的决定。仅做摘要时保留页码；制作时先列每页结论、证据、图形和来源。

2. 复用现有模板的母版、占位符、比例及主题。新建可用本机 python-pptx，默认宽屏。首页给结论，主体一页一论点，末页给行动项。优先可编辑的标题、图表与表格，图表写单位和时间范围，图片区等比裁切，长表拆页重复表头。

3. 对保留动画、嵌入对象和备注有要求的文件，先验证工具能否无损往返。另存后逐页提取标题对账，检查越界、重叠、缺字、裁切、对比度和页脚。可用本机渲染器转 PDF 看缩略图，再放大密集页，修复后重渲染。只有文本检查时明确未验证视觉效果。

4. 优先原生工具，再查可用插件或 MCP。需要脚本时遵循 cadt-file-layout，依赖缺失先说明限制，未经许可不安装。默认保留原件，另存结果，交付路径和验证范围。

## 可选本机检查

在技能目录用 Python 运行 `scripts/check_bounds.py`。传 PPTX 路径，使用 python-pptx 按页列出越界和尺寸未知的顶层对象 ID。旋转、组合内部、出血与文字溢出需目检。
