// ai-subagent-launch-policy.ts：派单的轮次预算、层级限制与满员决策。
// 仅读取标量，不接触代理表、审批、隔离或计时器。实际排队与两次能力合成仍由运行时负责。
import {aiClampInt} from '../core/ai-constants.ts';

export const AI_SUB_DEPTH_MAX = 20;
type LaunchMode = 'blocking' | 'background';

// 子代理轮次预算：一轮 = 一次模型请求（一轮里可并行多个工具调用）。默认值可在 设置 → AI 助手 → 子代理 调整，
// 单次派单用 spawn_agent 的 maxRounds 覆盖。
export const AI_SUB_ROUNDS_MIN = 3;
export const AI_SUB_ROUNDS_MAX = 200;
export const AI_SUB_ROUNDS_DEFAULT = 200;
// 无限轮次哨兵（0 = 不限）：与群聊 maxRoundsOf(0) → Infinity 同口径。**只有 spawn_agent
// 显式点名 0 才生效**——设置项仍收 3–200，避免「默认派单」变成无界任务。
export const AI_SUB_ROUNDS_UNLIMITED = 0;

// 轮次预算的统一解析：配置值缺省 → 内置默认；单次显式值缺省 → 配置值；显式 0 → 不限。
// 不能直接用 aiClampInt(explicit, min, max, fallback)：它把 null / '' 算成 0 再 clamp 到 3，
// 于是「没给」会变成「只跑 3 轮」（同 resolveWaitTimeoutSec 的坑）。0 与 null 必须分开判。
export function resolveSubAgentRounds(explicit: unknown, configured: unknown) {
    const base = (configured === null || configured === undefined || configured === '')
        ? AI_SUB_ROUNDS_DEFAULT
        : aiClampInt(configured, AI_SUB_ROUNDS_MIN, AI_SUB_ROUNDS_MAX, AI_SUB_ROUNDS_DEFAULT);
    if (explicit === null || explicit === undefined || explicit === '') return base;
    const n = Math.round(Number(explicit));
    if (!Number.isFinite(n)) return base;
    if (n === AI_SUB_ROUNDS_UNLIMITED) return AI_SUB_ROUNDS_UNLIMITED;
    return aiClampInt(n, AI_SUB_ROUNDS_MIN, AI_SUB_ROUNDS_MAX, base);
}

type LaunchRounds = {
    mode: LaunchMode;
    explicit: unknown;
    inherited: unknown;
    configured: unknown;
};

// 未指定时优先继承派出方的上限，避免中间层先用完预算。0 有含义，不能用 || 取默认值。
export function resolveSubAgentLaunchRounds({mode, explicit, inherited, configured}: LaunchRounds): number {
    const roundsInput = explicit === null || explicit === undefined || explicit === '' ? inherited : explicit;
    const maxRounds = resolveSubAgentRounds(roundsInput, configured);
    if (maxRounds === AI_SUB_ROUNDS_UNLIMITED && mode !== 'background') {
        throw new Error('maxRounds=0（不限轮次）只能用于 mode=background：阻塞派单会一直等到子代理自己结束，主回合收不回来。请改传 mode="background"');
    }
    return maxRounds;
}

// 全局上限与父快照中较严的那个生效。层号含主代理（第 1 层），内部 depth 从 0 开始。
export function resolveSubAgentLaunchDepth(parentDepth: number, globalMaxDepth: number, parentCapsMaxDepth: number): number {
    const depth = parentDepth + 1;
    const maxDepth = globalMaxDepth && parentCapsMaxDepth
        ? Math.min(globalMaxDepth, parentCapsMaxDepth)
        : (globalMaxDepth || parentCapsMaxDepth);
    if (maxDepth && depth + 1 > maxDepth) {
        throw new Error('子代理层级已达上限（最多 ' + maxDepth + ' 层，含主代理）');
    }
    return depth;
}

// 只有主代理的阻塞派单可以排队。嵌套等待会与祖先互相占位；后台派单必须及时回执。
export function subAgentCapacityAction(mode: LaunchMode, depth: number, active: number, limit: number): 'start' | 'wait' {
    if (!(active >= limit)) return 'start';
    if (depth > 1) throw new Error('子代理并发已达上限 ' + limit + '（含各层级运行中的），无法继续派出');
    if (mode === 'background') {
        throw new Error('子代理并发已达上限 ' + limit + '，暂时无法派出后台子代理（可等现有子代理完成后再派，或改用阻塞模式排队）');
    }
    return 'wait';
}
