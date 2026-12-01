// ai-session-inflight.ts：会话上的「进行中」登记与世代号（S3 自 ai-panel.js 闭包迁出）。
//
// 七块状态描述同一件事：**哪些会话上正有动作在跑，以及某个异步收尾是否已经过期**。
//   · sessionReloading：正在重载正文的会话（别处来抢写、UI 判忙都看它）
//   · startingTurns / startingTurnTokens / startingTurnSeq：起轮中登记 + 令牌
//   · compactPreparationSeq / compactPreparationAbort：压缩准备态的世代与「取消时怎么收尾」
//   · switchSeq：切会话的世代（迟到的切换结果不得覆盖新的）
//
// 为什么放一起：它们全被同一类守卫读（isSessionBusy / 忙判 / 迟到丢弃），
// 拆成七个模块只会让「这个会话现在忙不忙」要问七个地方。
//
// 口径：容器（Set/Map）由本模块创建，宿主取**活引用**读写（与 session-registry 的
// list() 同一套约定：调用方不得整体替换）；标量一律经发号 / 比对函数，不导出 let。

const sessionReloading = new Set<string>();
const startingTurns = new Set<string>();
const startingTurnTokens = new Map<string, number>();
const compactPreparationAbort = new Map<string, () => void>();

let startingTurnSeq = 0;
let compactPreparationSeq = 0;
let switchSeq = 0;

/** 正在重载正文的会话（活引用）。 */
export function reloadingSessions(): Set<string> {
    return sessionReloading;
}

/** 起轮中的会话（活引用）。 */
export function startingTurnSessions(): Set<string> {
    return startingTurns;
}

/** 单次起轮的令牌（timeline：起轮结束/取消时用它判断是否还是同一次）。 */
export function nextStartingTurnSeq(): number {
    return ++startingTurnSeq;
}

/** 压缩准备态的世代：每次作废/新开都推进。 */
export function nextCompactPreparationSeq(): number {
    compactPreparationSeq += 1;
    return compactPreparationSeq;
}

export function isCompactPreparationCurrent(token: number): boolean {
    return compactPreparationSeq === token;
}

/** 压缩准备态的「取消时怎么收尾」：按会话登记，触发即消费。 */
export function compactPreparationAborts(): Map<string, () => void> {
    return compactPreparationAbort;
}

/** 切会话的世代：每次发起切换推进。 */
export function nextSwitchSeq(): number {
    return ++switchSeq;
}

/** 当前是否仍是最新一次切换（迟到结果据此丢弃）。 */
export function isSwitchCurrent(seq: number): boolean {
    return seq === switchSeq;
}
