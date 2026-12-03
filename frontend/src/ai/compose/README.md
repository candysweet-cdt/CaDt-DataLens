# ai/compose/ —— 组合工厂（ai-panel.js 拆分第二阶段）

## 这个目录解决什么问题

`ai-panel.js` 在 2026-12-03 是 13,611 行。按「搬函数到兄弟模块」的老路线拆了 13 批、净减 1,188 行，
但每条路线都撞上同一堵墙：

| 组成 | 行数 | 占比 |
|---|---:|---:|
| 具名函数体（409 个） | 7,525 | 55% |
| **工厂 deps 装配字面量（81 个调用点 / 718 键）** | **1,873** | **14%** |
| 顶层状态声明（542 个） | 542 | 4% |
| import | 223 | 2% |
| 其余（空行 / 注释 / 嵌套体） | ≈4,230 | 31% |

**即使把 409 个函数体全部搬走，文件也到不了 6,000 行**——固定成本（装配 1,873 + 状态 542 +
import 223 + 转发壳）本身就在那里。而每搬一个函数，主文件还要为它写一段 deps 字面量
（平均 8.9 键/调用点），所以「搬得越多、赚得越少」：202 行的块净减 88%，69 行的块只剩 36%，
30 行以下基本是亏的。

组合工厂改变的是这一点：**把一族模块的装配搬进工厂文件内部**，工厂内部用闭包直接互调，
不再需要逐键声明 deps。腾出来的空间用来容纳域内函数体与长尾小函数——在工厂里搬一个 20 行的
函数成本≈0，而不是现在的 8 个键。

## 形态

```ts
export function createChatDomain(
  ports: ChatPorts,          // 本域需要的宿主能力（窄、强类型、逐键可校验）
  cross: CrossDomainCaps,    // 其他域工厂返回的能力（主文件传入；禁止工厂互相 import）
): ChatDomain { /* 装配本域全部子模块，返回能力集合 */ }
```

| 文件 | 域 | 承载 |
|---|---|---|
| `host-ports.ts` | — | 跨域共享的公共端口类型（纯类型） |
| `panel-factory.ts` | panel | chrome / chip / popover 绑定、domRefs、pure-* |
| `chat-factory.ts` | chat | composer、takeover、transcript*、messageQueue、messageActions、inlineEdit、askCards、patchCard |
| `session-factory.ts` | session | sessionList、rail、navigation、rewind、diagnostics、insights、send、drafts |
| `settings-factory.ts` | settings | settingsDialog、manageDialogs、schedule、timer、modelPicker、modelSettings |
| `agent-factory.ts` | agent | subagents、agentView、headHud、notices、monitor、teamView |
| `tools-factory.ts` | tools | toolCards、worktree、toolRegistry bundles、mcp、browser、externalTools、git |
| `turn-factory.ts` | turn | turnStart、roundRunner、toolRound、compactFlow |

## 三条不可动摇的约束

1. **宿主状态留在主文件。** 542 行 `let/const`、9 个状态簇继续由 `ai-panel.js` 持有，
   工厂经端口的 getter/setter 读写。模块内自持副本 = 两份真相，`state-ownership` 守卫的
   语义基础就没了。
2. **工厂之间禁止互相 import。** `compose/*.ts` 之间零 import；跨域能力由主文件经 `cross`
   传入。守卫：`frontend/test/core/compose-boundary.test.mjs`。
3. **插桩顺序留主文件。** `handleEvent` 的前置认领链（param-adjust 状态栏 → autoClassifier →
   autoTitle → compactRun → subCompacts → subAgents → 找 stream）与 `executeToolInner` 的五段
   （计划模式闸 → mcp/plugin 旁路 → deny-only 兜底 → 查表 → 预载 → switch）一字不动，
   只换 case 体的实现位置。

## 守卫（每批必跑）

| 守卫 | 它防什么 |
|---|---|
| `test/core/ai-panel-deps-contract.test.mjs` | 工厂调用点的键与 `XxxDeps` 契约对不上（**已扩到扫 `compose/*.ts`**，否则搬进工厂的调用点会整片逃过对账） |
| `test/core/compose-boundary.test.mjs` | 工厂互相 import、域模块反向 import compose、工厂文件里自持可变状态 |
| `test/core/deps-shape.test.mjs` | 某个工厂的 deps 键数 / 渲染回调 / 兄弟域对象超基线 |
| `test/core/state-ownership.test.mjs` | 状态簇被搬走或出现第二份 |
| `test/core/ai-panel-file-size-guard.test.mjs` | `ai-panel.js` 行数只减不增 |

改任何 `document` / `window` / `localStorage` / `document.createElement` 为注入时，同批扩对应护栏的
正则（见 `.cadt/memory/guard-text-scan-vs-di.md`：注入化会让按字面量扫描的护栏静默失效，本轮已踩两次）。

## 进度

批次划分与验收口径见 `docs/unfinished-plans/ai-panel-5000.md`。

### B0 基线快照（2026-12-03，改造起点）

| 指标 | 值 |
|---|---:|
| `ai-panel.js` 行数 | **13,611** |
| 具名函数 | 409 个 / 7,525 行 |
| 工厂调用点 | 81 个 / 1,873 行装配 / 718 键 |
| 顶层状态声明 | 542 个（9 个状态簇） |
| 契约工厂受检调用点 | 72 |
| `test:ai` 用例数 | 3,126 |

每批结束后更新这张表，并记「本批净减 / 新增端口键数」的比值——这个比值连续两批低于 2 时停下来评估。

**B0 完成内容**（不改任何行为）：① `ai-panel-deps-contract` 的调用点扫描扩到 `compose/*.ts`（新增工厂文件无需改测试，按目录扫）；② 新增 `compose-boundary.test.mjs` 四条边界守卫（工厂间零 import / 域模块不许反向 import / 工厂不自持可变状态 / 必须导出 `createXxxDomain`），并用临时探针逐个验证过**确实会红**（不是空转守卫）；③ 建 `host-ports.ts`（公共端口类型）与本文档。

