---
name: reverse-engineer-anything
description: 已发布软件的二进制、软件包及运行行为分析与版本对比。普通源码架构分析使用 repo-explorer。
metadata:
  version: "62"
  cadt-category: "工程"
  cadt-summary: "已发布二进制、软件包与版本行为分析"
---

# REA

Use REA when a claim depends on a shipped binary or package, decompilation,
requested runtime evidence, or comparison with
behavior not established by available source. For ordinary analysis of a
complete source repository, use normal repository tools and do not run REA
readiness or provider commands.


## 执行与核验

1. 普通源码项目结构与调用链使用 repo-explorer。下方资料按需读取，所有相对资源路径以技能根目录为准。

2. 确定适用后，先用 read_file 读取 references/workflow.md 的连接与目标选择部分，再按目标读取其中对应章节，保留全部原有约束。
