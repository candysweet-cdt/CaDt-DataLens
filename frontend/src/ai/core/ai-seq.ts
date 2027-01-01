// ai-seq.ts：本面板全部「单调序号 / 世代令牌」的唯一持有者。S0-3 自 ai-panel.js 闭包迁出。
//
// 这些计数器原来各自散在 ai-panel 闭包里，每个只有一处用法，职责只有两个：
//   ① 给同一前缀下的请求 / 元素发一个不重复的 id；
//   ② 记「最新一代」以便异步回来后判定结果是否已被更新的请求取代。
// 它们没有业务含义，也不该由一万八千行的编排闭包保管。搬到这里后「谁在发号」
// 是一个能单测的模块，而不是闭包深处一个没人敢碰的 let。
//
// **字符串形态是对外契约**：id 会写进消息、日志与 Go 侧的取消注册表
// （AIStop 按 `<sessionId>#` 前缀匹配取消），所以每个函数产出的形态与搬迁前逐字一致。
// 改之前先看 test/ai/core/ai-seq.test.ts 与 test/ai/ai-auto-title.test.ts。

let titleJobSeq = 0;
let compactSeq = 0;
let classifierSeq = 0;
let shellRunSeq = 0;
let noteSeq = 0;
const ctxPopGenerations = new WeakMap<object,number>();

/**
 * 自动标题请求 id。前缀 `ai-title-` **不带会话 id**——AIStop(sessionId) 按
 * `<sessionId>#` 前缀匹配取消，带上就会被标题流一起杀掉（T1 护栏）。
 */
export function nextTitleJobId(): string {
    return 'ai-title-' + (++titleJobSeq);
}

/** 压缩流 id：会话 id + `#compact-` + 时间戳 + 序号（时间戳让日志里能分辨同一秒的多次压缩）。 */
export function nextCompactId(session: any): string {
    return session.id + '#compact-' + Date.now() + '-' + (++compactSeq);
}

/** 命令分类器流 id。 */
export function nextClassifierId(sessionId: any): string {
    return (sessionId || 'session') + '#classifier-' + (++classifierSeq);
}

/** run_command 的 runId 兜底序号（toolCallId 缺失时才消耗）。 */
export function nextShellRunSeq(): number {
    return ++shellRunSeq;
}

/** 面板内提示条（`dataset.aiNote`）的序号。 */
export function nextNoteSeq(): number {
    return ++noteSeq;
}

/** ctx 弹层的一次渲染世代：异步回来后用它判断结果是否已过期。 */
export function nextCtxPopGeneration(pop:object): number {
    const next = (ctxPopGenerations.get(pop) || 0) + 1;
    ctxPopGenerations.set(pop,next);
    return next;
}

/** 该世代是否仍是最新（异步回调里用）。 */
export function isCurrentCtxPopGeneration(pop:object,generation: number): boolean {
    return generation === ctxPopGenerations.get(pop);
}
