// ai-build-metrics.ts：最近一次 buildApiMessages 的产出指标与应急瘦身留痕。S0-5 迁出自 ai-panel 闭包。
//
// 三块指标都由 ai-context-estimate 在组装过程中通过 setter 写回，读者散布在统计浮层
// （savedTokens）与发送点（shrinkPressure / shrinkRatio / 留痕冷却）：
//   · savedTokens：本次瘦身省下多少 token（分类记账，浮层展示）；
//   · shrinkPressure：本次是否触发过应急收缩（≥窗口 90% 的放宽修剪）；
//   · shrinkRatio：触发时的估算占用百分比（注记文案用）。
//
// 「留痕冷却」原来是一个 WeakMap（会话 → 上次落留痕的时间），它和上面三个指标是同一件事的
// 两个面：都描述「这一次组装发生了什么」。放一起后，发送点只需要问一句
// shouldMarkShrinkNote，不必自己保管时间戳。
//
// 单例假设：一个 JS 上下文只有一个面板（main.ts 只 createAIPanel 一次）。
// 若同上下文出现第二个面板，这里要改成工厂按实例持有。

import {shouldInsertShrinkNote} from './ai-context-slim.ts';

let savedTokens: any = null;
let shrinkPressure = false;
let shrinkRatio = 0;
/** 会话 → 上次落留痕的时间（WeakMap 随会话回收；震荡去重用 shouldInsertShrinkNote）。 */
const slimShrinkNoteAt = new WeakMap<object, number>();

export function setBuildSavedTokens(value: any): void {
    savedTokens = value;
}
export function lastBuildSavedTokens(): any {
    return savedTokens;
}

export function setBuildShrinkPressure(value: boolean): void {
    shrinkPressure = value;
}
export function lastBuildShrinkPressure(): boolean {
    return shrinkPressure;
}

export function setBuildShrinkRatio(value: number): void {
    shrinkRatio = value;
}
export function lastBuildShrinkRatio(): number {
    return shrinkRatio;
}

/**
 * 该会话此刻要不要落「应急瘦身已介入」的留痕。
 * 返回 true 时已把时间推进到 now（调用方直接落消息）；false 表示冷却内。
 * 冷却口径复用 ai-context-slim 的 shouldInsertShrinkNote，模块只管记住上次时间。
 * 注意：`本次是否真的触发过收缩`（shrinkPressure）与 `会话是否可写` 仍由调用方先判——
 * 那是发送点的业务条件，不是这块状态该管的。
 */
export function shouldMarkShrinkNote(session: object, now: number, cooldownMs: number): boolean {
    if (!shouldInsertShrinkNote(slimShrinkNoteAt.get(session) || 0, now, cooldownMs)) return false;
    slimShrinkNoteAt.set(session, now);
    return true;
}
