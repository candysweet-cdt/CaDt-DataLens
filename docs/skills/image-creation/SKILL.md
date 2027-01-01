---
name: image-creation
description: 生成、编辑图片与参考图验收。用户要实际图片时使用，配置服务用 cadt-gen-models，精确统计图用 inline-visual。
metadata:
  cadt-category: "设计"
  cadt-summary: "用已配置的模型直接生成、编辑图片与验收参考图"
  cadt-tools: "generate_image"
---

# 生成、编辑图片与参考图验收

1. 用户要实际图片时使用，配置服务用 cadt-gen-models，精确统计图用 inline-visual。明确用途、比例、主体、空间关系、光线、风格、需逐字呈现的文字和禁改区域。编辑时用 read_image 查看原图，列出保留项。

2. 核实后端支持所需尺寸及参考图。generate_image 会把提示和参考内容发送到配置服务，确认敏感素材外发范围与付费数量。调用时只传工具支持的字段，编辑使用 reference，避免覆盖原图。异步返回任务 ID 时用 check_gen 跟踪，不要重复发起计费任务。

3. 用 read_image 核对成品构图、数量、文字、边缘和保留项。重试前说明偏差并只改对应条件，遵守原数量预算。报告实际文件路径、尺寸和未解决问题，不把提示词当作已生成图片。
