---
name: cadt-gen-models
description: 帮用户配置生图/视频生成条目（generate_image / generate_video 的服务商配置）：检查预设、工具来源与能力绑定，密钥由用户在设置里填写
metadata:
  cadt-category: "配置"
  cadt-summary: "仅配置或排查图片与视频生成服务，直接生图无需加载"
  cadt-tools: "app_control"
---

# 图片与视频生成服务

1. 先加载 app-operations，用 query_app_action 核对动作，再通过 app_control 的 get_external_tools 查看预设、来源、桥和能力绑定。要生成图片时用 image-creation。仅排查时保持只读。
2. 核对用户指定的服务商、模型、区域、文生图或编辑、同步或异步返回。优先选实际列出的预设。用 add_external_preset 只绑定用户需要的槽，省略 apiKey，由用户在外部工具页填写。不要在对话、日志或命令行传密钥。
3. 自定义 HTTP 服务先核对官方文档和当前桥的 schema。明确目标地址、外发字段、认证方式、响应中的产物路径、异步状态与失败终态。仅在具备完整配置且已获授权时用 set_bridge_config。没有可靠的 schema 或现有配置时不要猜字段或覆盖整个桥。
4. 修改来源顺序时先记录原列表，使用 set_capability_backends 保留其他后端。说明绑定对各权限档的影响，自动切换可能重复计费，未经要求不要开启。遵守每一步审批结果。
5. 复读 get_external_tools 核对来源、绑定顺序和状态，区分保存、认证、生成成功。经用户同意再用最小样本测试 generate_image 或 generate_video，异步用 check_gen 查询原任务。失败先查地址、权限、模型名和返回结构，不自动重发。
