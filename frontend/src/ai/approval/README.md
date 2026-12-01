# ai/approval — 审批域

审批的**决策**部分。纯函数、零 DOM、零宿主依赖，可独立测试。

## 为什么有这个包

原来这些规则写在 `ai-panel.js` 的 `decideApproval` 里——那个函数 190 行，
同时负责**决策、执行、文案、审计**四件事，依赖 15 个闭包符号：

```
decideApproval
├── 决策：该落什么授权  ← 本包（planRemember）
├── 执行：写规则 / 落盘  ← 留在宿主（applyRememberActions）
├── 文案：卡片状态与提示  ← 后续批次
└── 审计：kind / subject 推导 ← 后续批次
```

后果是：**这些规则没法单独测**。「危险命令不落长期授权」「删除不提供记住」
「动作审批的记住只在本会话有效」——每条背后都有事故或审查结论，
却只能靠「在有 137 个可变状态的闭包里跑一遍」来验证。

## 边界（由 `test/ai/approval/boundaries.test.mjs` 强制）

| 约束 | 理由 |
|---|---|
| `contract.ts` 只有类型与常量，零值导入 | 契约一依赖实现，就不再是契约 |
| 不得 import `ai-panel` / 调用宿主闭包符号 | 切出来的包不许爬回宿主 |
| 不得出现 `document` / `window` / `localStorage` / `navigator` | 纯逻辑应能跑在 worker 与 node 里 |
| 外部只能 `import '.../approval'` 或 `'.../approval/index.ts'` | 内部文件不是公开面 |

另外两条实现纪律（由同一测试守住）：
- 策略层不得原地修改输入；
- `contract.ts` 不出现 `function` / `class`。

## 依赖方向

```
contract.ts   ← 零依赖
    ↑
remember-plan.ts  ← 只依赖 L0 纯函数（ai-command-rules / ai-permissions）
    ↑
index.ts      ← 唯一出口
    ↑
ai-panel.js   ← 宿主：实现执行端（applyRememberActions）
```

宿主提供 `ApprovalHost`（见 `contract.ts`），审批域不认识宿主的其它任何东西。
这与 codex / deepseek-harness / opencode / ZCode 四家的共同做法一致：
**模块声明自己要什么，宿主去实现**。

## 当前接入范围（重要）

**只有命令类审批（`kind === 'command'`）走本包**，其余（read / action / delete / write）
仍留在 `decideApproval` 里。原因是一次只接一块、每块单独验证——
第一次尝试把整条 remember 链（88 行）全部替换掉时，触发了
`test/core/import-symbol-guard.test.mjs` 的**误报**：那条守卫用
`/import\b[^;]*?from\s*''/` 剥 import 语句，`[^;]` 不含换行，删掉较多代码后
它会跨行吞并后续代码，导致某个 `const` 声明不再被识别，从而报「裸用未导入符号」。

这是守卫自身的脆弱点（与本包无关），单独修它属于另一件事。所以本包先接管
command 分支——**审批里最复杂、也最需要测试的那部分**（危险命令豁免、
family/exact 互斥、项目级独立判断）。其余分支按同样方式分批接入。

## 已知限制

- **文案与审计仍在宿主**。`decideApproval` 里还有两个大嵌套三元（卡片状态文案、
  审计 kind/subject 推导），计划按同样方式切出（`outcome-text` / `audit-subject`）。
- **`worktree` / `orchestration` 落进写路径分支**是既有行为，本包原样保留
  （它们的卡不提供 remember 按钮时 `remember` 为空，因此不命中任何分支）。
  这是刻意不「顺手修」的——行为漂移比难看的分支更危险。
- **`planRemember` 返回动作描述而非执行**。宿主拿 `actions` 自己去写规则，
  因此同一份策略既能在单测里断言，也能在真实宿主里跑。

## 验证方式

```bash
node --test test/ai/approval/remember-plan.test.mjs   # 26 条策略测试
node --test test/ai/approval/boundaries.test.mjs      # 4 条边界断言
```

策略测试做过变异验证：把「危险命令不落授权」改掉、把 `family/exact` 的
`else-if` 改成两个 `if`、允许删除记住、允许动作审批写全局——四处削弱全部被抓到。
