# ai/compose/ —— 组合工厂（ai-panel.js 拆分第二阶段）

## 这个目录解决什么问题

`ai-panel.js` 在 2026-12-03 改造前是 **13,611 行**（更早的起点 14,799）。按「搬函数到兄弟模块」
的老路线拆了 13 批、净减 1,188 行后撞上一堵墙：

| 组成（B0 起点快照） | 行数 | 占比 |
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

| 文件 | 域 | 承载 | 行数 |
|---|---|---|---:|
| `host-ports.ts` | — | 跨域共享的公共端口类型（纯类型） | 38 |
| `agent-factory.ts` | agent | subagents、agentView、headHud、notices、monitor、teamView | 272 |
| `session-create-factory.ts` | session | 新建会话六个入口（常规 / 临时 / 沙盒 / 指定工作区 / 分组内 / ⌄ 选择器） | 356 |
| `session-actions-factory.ts` | session | 导出 / 诊断 / 自省 / 环境自检 / 只读查询 / 会话命令 / 编排会话 | 383 |
| `panel-factory.ts` | panel | chrome / chip / popover 绑定、消息区绑定、面板右键、拖拽手柄 | 485 |
| `settings-factory.ts` | settings | settingsDialog、manageDialogs、schedule、timer、modelPicker | 537 |
| `tools-functions-factory.ts` | tools | **函数体**：读授权链、MCP 配置动作、桌面闸 | 638 |
| `session-factory.ts` | session | sessionList、rail、navigation、rewind、drafts、history | 687 |
| `tools-factory.ts` | tools | **装配**：toolRegistry bundles、各 bundle 接线、Git UI | 875 |
| `chat-factory.ts` | chat | composer、takeover、transcript*、messageActions、inlineEdit、askCards | 898 |
| `turn-factory.ts` | turn | turnStart、roundRunner、toolRound、compactFlow、流式事件 | 925 |

合计 **6,094 行**。三个文件的拆分意图值得记住：`session-*` 与 `tools-*` 各拆两个文件，
**不是按域切而是按「装配 vs 实现」切**——接线与实现在同一文件里会让两边都读不清楚，
而且每加一批就撞 1,500 行硬上限。

## 三条不可动摇的约束

1. **宿主状态留在主文件。** 63 个 `let/const`（9 个状态簇）继续由 `ai-panel.js` 持有，
   工厂经端口的 getter/setter 读写。模块内自持副本 = 两份真相，`state-ownership` 守卫的
   语义基础就没了。**唯一例外是 B18**：整张表交出去（表本身就是所有权），见下节。
2. **工厂之间禁止互相 import。** `compose/*.ts` 之间零 import；跨域能力由主文件经 `cross`
   传入。守卫：`frontend/test/core/compose-boundary.test.mjs`。
3. **插桩顺序留主文件。** `handleEvent` 的前置认领链（param-adjust 状态栏 → autoClassifier →
   autoTitle → compactRun → subCompacts → subAgents → 找 stream）与 `executeToolInner` 的五段
   （计划模式闸 → mcp/plugin 旁路 → deny-only 兜底 → 查表 → 预载 → switch）一字不动，
   只换 case 体的实现位置。

## 守卫（每批必跑）

| 守卫 | 它防什么 |
|---|---|
| `test/core/ai-panel-deps-contract.test.mjs` | 工厂调用点的键与 `XxxDeps` / `XxxPorts` 契约对不上（**已扩到扫 `compose/*.ts`**，否则搬进工厂的调用点会整片逃过对账） |
| `test/core/compose-boundary.test.mjs` | 工厂互相 import、域模块反向 import compose、工厂文件里自持可变状态 |
| `test/core/deps-shape.test.mjs` | 某个工厂的 deps 键数 / 渲染回调 / 兄弟域对象超基线（棘轮同时认 `Deps` 与 `Ports`） |
| `test/core/state-ownership.test.mjs` | 状态簇被搬走或出现第二份 |
| `test/core/ai-panel-file-size-guard.test.mjs` | `ai-panel.js` 行数只减不增 |

改任何 `document` / `window` / `localStorage` / `document.createElement` 为注入时，同批扩对应护栏的
正则（见 `.cadt/memory/guard-text-scan-vs-di.md`：注入化会让按字面量扫描的护栏静默失效，本轮踩了两次）。

## 进度

### B0 基线快照（2026-12-03，改造起点）

| 指标 | 值 |
|---|---:|
| `ai-panel.js` 行数 | **13,611** |
| 具名函数 | 409 个 / 7,525 行 |
| 工厂调用点 | 81 个 / 1,873 行装配 / 718 键 |
| 顶层状态声明 | 542 个（9 个状态簇） |
| 契约工厂受检调用点 | 72 |
| `test:ai` 用例数 | 3,126 |

### 现状（2026-12-03 第 3 波收口 + B18/B19）

| 指标 | 起点 | 现在 | 变化 |
|---|---:|---:|---:|
| `ai-panel.js` 行数 | 13,611 | **10,406** | −3,205（−23.5%）|
| 具名函数 | 409 个 / 7,525 行 | 336 个 / 4,986 行 | −2,539 行 |
| 工厂调用点装配 | 81 个 / 1,873 行 | 83 个 / 1,897 行 | 持平（端口显式化的必然）|
| 宿主状态声明 | 542（9 簇） | **63**（9 簇） | −479 |
| import | 223 行 | 237 行 / 142 段 | B19 删掉 279 个未使用符号后回升到实际需要 |
| 契约工厂受检调用点 | 72 | **96**（12 文件）| +24（每个新工厂都进了对账）|
| `test:ai` 用例数 | 3,126 | **3,219** | +93 |
| 组合工厂文件 | 3 | 11 | 合计 6,094 行 |

### 每批实测净减率（这张表是路线是否继续的依据）

| 波次 | 内容 | 批次 | 合计净减 | 平均/批 |
|---|---|---|---:|---:|
| 第 1 波 B3–B7 | 搬整域**装配** | 5 | −701 | **140** |
| 第 2 波 B8–B12 | 插桩薄化 + **函数体** | 5 | −829 | **166** |
| 第 3 波 B13–B17 | **长尾小函数** | 5 | −1,497 | **299** |
| B18 | 状态簇外置（2 张表） | 1 | −2 | 0（收益是所有权，不是行数）|
| B19 | 未使用 import | 1 | −146 | 146 |

**规律**：净减率随「搬的东西离宿主状态有多远」递增。
- 搬**装配**的上限 = deps 行数 − 端口定义行数，是**零和**（B1 −25、B2 −5 是极端例子：那些模块
  的 deps 本来就短，改写成 `ports.x` 行数不变，而端口定义吃掉全部节省）。
- 搬**函数体**整段走，只留回调端口 → 每批 166。
- 搬**长尾小函数**最赚：同域函数之间互调**不占端口键**，端口成本≈0 → 每批 299。

### 到 8,000 还差多少（按实测推算，不是愿景）

现状 10,406，距 8,000 还有 **2,406 行**。可动的池子（2026-12-03 实测）：

| 池子 | 量 | 说明 |
|---|---:|---|
| 函数体 | 4,986 行 / 336 个 | **没有 ≥100 行的了**（最长 `runInitAgentsMd` 97）。60–99 行 8 个 / 601 行；30–59 行 49 个 / 1,996 行；<30 行 279 个 / 2,389 行 |
| 装配端口 | 1,897 行 / 83 个 | 已显式化，除非把宿主状态也搬走，否则压不动 |
| 其余 | 3,280 行 | 注释（大量「为什么」）、空行、嵌套体、模块级语句——注释是资产，不该删 |

按 299/批 → 约 8 批；但**第 3 波搬的是成组的小函数，剩下的是散落且彼此不关联的**，
端口成本会上升，实际净减率更可能落在 **150–200/批 → 12–16 批**。

**没有捷径**：剩余行数的主体是「函数体 + 注释」，任何一批都必须真搬代码。
若某批净减 < 100，说明这批的端口成本超过了节省，应停批复盘而不是调整基线。

### 停下来的条件

- 到达 ≤8,000 即收口；
- 或连续两批净减 < 100 时停下来评估是否已到结构边界；
- **绝不为达标下调守卫**：`PANEL_BASELINE_LINES` 只减不增，`deps-shape` 只收不放，
  `ai-panel-deps-contract` 的下限只升不降。

## B18 的例外：什么情况下可以搬宿主状态

默认禁令（约束 1）有一个例外：**当「表本身就是所有权」时，把表整张交出去**。

B18 交出了 `pendingAsks` / `pendingEnvCreations`，理由是：
- 它们与早已交出的 `pendingApprovals` 形态完全一致（`session` / `toolMessage` / `resolve` 三件套
  + 一条待结算 Promise），却留在宿主里 → 「一张交了、两张没交」的半截状态；
- 宿主同时持三种 pending 容器，登记 / 取消 / 全清 / 「哪些会话在等」四处各写一遍。

**B21 之后的前缀修订（2026-12-04）**：`pendingAsks` 已经不在 `ai/` 里了——提问比「一张表」
多出计时器、暂停剩余、超时决策与草稿，按 arch-policy 的判据它属于**状态簇**，整体进了
`state/ai-user-questions-service.ts`。组合工厂现在拿到的是 `pending.hasAsk(sessionId)`，
一个只答有无的窄端口；把表交出去、再让消费者只问存在性，才是这条例外的完整形态。

判据（两条同时满足才可搬）：
1. **表与它的读写动作是同一件事**（谁写谁清都在一个文件里才有意义）；
2. **搬走后不留第二份引用**（宿主改为只经方法读写，不保留 Map 变量）。

不满足的例子：`streams`（70 处引用、随流式状态机整体评估）、`config`（跨域共享、读路径与
启动编排交织）——这两个都是「有人要读但没人能独占写」，搬走就是两份真相。
