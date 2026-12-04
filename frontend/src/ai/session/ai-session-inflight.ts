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
// 口径：容器（Set/Map）由本模块创建；标量一律经发号 / 比对函数，不导出 let。
// 例外是 `sessionReloading`（B27）：它不再外泄可写 Set，只发**租约**——进入拿一个释放函数，
// 消费者读 `isSessionReloading` / `forEachSessionReloading`。理由是重读的四个入口都能
// `add`/`delete` 时，「谁还能进来」与「谁该负责释放」没人说得清（旧实现里瘦身归档更是
// 无条件 add，会把别人持有的登记直接覆盖掉）。

const sessionReloading = new Map<string, {token: object}>();
const startingTurns = new Set<string>();
const startingTurnTokens = new Map<string, number>();
const compactPreparationAbort = new Map<string, () => void>();

let startingTurnSeq = 0;
let compactPreparationSeq = 0;
let switchSeq = 0;

/**
 * 进入一次会话正文重读。返回的释放函数**只撤自己这次**（幂等）：
 * 迟到释放不会删掉后来者刚拿到的租约——这是 Set 版做不到的区分。
 * 该会话已在重读时返回 null（调用方按「已有人在读，本次跳过」处理）。
 */
export function beginSessionReload(sessionId: any): (() => void) | null {
    const key = String(sessionId || '').trim();
    if (!key || sessionReloading.has(key)) return null;
    const ticket = {token: {}};
    sessionReloading.set(key, ticket);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        if (sessionReloading.get(key) === ticket) sessionReloading.delete(key);
    };
}

/** 该会话是否正在重读正文（判忙 / 淘汰保护的唯一读口）。 */
export function isSessionReloading(sessionId: any): boolean {
    return sessionReloading.has(String(sessionId || '').trim());
}

/** 遍历正在重读的会话 id（淘汰保护用；不交容器本身）。 */
export function forEachSessionReloading(cb: (sessionId: string) => void): void {
    for (const id of sessionReloading.keys()) cb(id);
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
