// state/ai-prompt-cache-service.ts：每会话系统提示词缓存与 in-flight 任务的唯一所有者。
//
// 为什么服务化（2026-12，ai-panel 拆分第 0 刀）：这组状态原先散在 ai-panel.js 的闭包里
// （promptCache / promptJobs 两个 Map + 4 个访问函数），被 5 个分节读写——上下文估算、
// Composer 统计行、会话切换清理、消息重渲染、会话诊断。状态没有主人时，任何一节想清缓存
// 都得自己记住「还有哪几个 Map 要一起清」，漏一个就是 A 会话的提示词被拿去估 B 的占用。
//
// 口径（沿袭原实现，语义零改动）：
//  - 缓存与 in-flight 都**按 sessionId 分区**：A 的注入上下文（工作区 / 附件 / 记忆）
//    不能拿去估 B 的占用，B 也不能直接复用 A 的估算 Promise。
//  - 缺失时的兜底提示词由宿主注入（AI_DEFAULT_SYSTEM_PROMPT 在 ai/core/ai-constants.ts），
//    服务自己不 import 常量——它是 state/ 层的纯状态所有者，不认识 AI 文案。
//
// 与 core/ui/container.ts 的关系：本类由组合根（main.ts）装配，不进 deps 传给域模块，
// 域模块拿到的是实例本身（R6：服务只能 state/ 声明、只能组合根 new）。
import type {Service} from '../core/service.ts';

/** 当前最可信的预算提示词与来源。预估不是已发送；send-prepared 也不是供应商 receipt。 */
export type PromptCacheOrigin = 'estimate' | 'send-prepared';
export interface CachedPrompt {
    /** 提示词正文。空串按缺失处理，回落 defaultPrompt。 */
    text: string;
    /** 拼装来源（工作区 / 记忆 / 技能…），由 ai 域自己解释，本服务不读。 */
    meta: unknown;
    /** 写入时刻，用于 2 秒内的重复估算去重。 */
    at: number;
    origin: PromptCacheOrigin;
}

/** 传入 remember 的拼装结果（assembleSystemContext 的返回形状）。 */
export interface PromptBundle {
    text?: string;
    meta?: unknown;
}

export interface AIPromptCacheServiceDeps {
    /** 缓存缺失时的兜底提示词。必需——静默用空串会让占用估算严重偏小。 */
    defaultPrompt: string;
}

export class AIPromptCacheService implements Service {
    readonly id = 'ai-prompt-cache';

    private readonly cache = new Map<string, CachedPrompt>();
    private readonly jobs = new Map<string, Promise<void>>();

    constructor(private readonly deps: AIPromptCacheServiceDeps) {
        // 必需项在构造器里 fail-fast（AGENTS.md「依赖只走构造函数」）：
        // 漏注入时若静默回落，占用估算会一直按空提示词算，表现为「上下文显示远小于实际」，
        // 这种错查起来极慢——它不报错，只是数字偏小。
        if (!deps || typeof deps.defaultPrompt !== 'string' || !deps.defaultPrompt) {
            throw new Error('AIPromptCacheService 缺少 defaultPrompt（宿主兜底系统提示词）');
        }
    }

    /** 该会话的提示词正文；无缓存或正文为空时给兜底值。 */
    textOf(sessionId?: string | null): string {
        const hit = sessionId ? this.cache.get(sessionId) : undefined;
        return (hit && hit.text) || this.deps.defaultPrompt;
    }

    /** 该会话提示词的写入时刻（毫秒）；无缓存为 0。 */
    cachedAt(sessionId?: string | null): number {
        const hit = sessionId ? this.cache.get(sessionId) : undefined;
        return hit ? Number(hit.at) || 0 : 0;
    }

    /** 当前估算来源；只用于诊断，不参与预算阈值或废弃 job 的判定。 */
    originOf(sessionId: string): PromptCacheOrigin | undefined { return this.cache.get(sessionId)?.origin; }

    /** 记住一次拼装结果。sessionId / bundle 缺失时静默忽略（旧实现的早退语义）。 */
    remember(sessionId: string | null | undefined, bundle: PromptBundle | null | undefined, origin: PromptCacheOrigin = 'estimate'): void {
        if (!sessionId || !bundle) return;
        this.cache.set(sessionId, {
            text: bundle.text || this.deps.defaultPrompt,
            meta: bundle.meta || null,
            at: Date.now(),
            origin,
        });
    }

    /** 丢弃该会话的缓存（切会话 / 删会话 / 注入开关变化时调）。 */
    forget(sessionId?: string | null): void {
        if (sessionId) this.cache.delete(sessionId);
    }

    /** 该会话在飞的估算任务；没有则 undefined。 */
    jobOf(sessionId?: string | null): Promise<void> | undefined {
        return sessionId ? this.jobs.get(sessionId) : undefined;
    }

    /** 登记在飞的估算任务。 */
    setJob(sessionId: string, job: Promise<void>): void {
        this.jobs.set(sessionId, job);
    }

    /**
     * 收尾：只在登记的仍是同一个 job 时才摘除。
     * 直接 delete 会让「上一轮的迟到 job」把新一轮的登记清掉，导致并发估算重复发起。
     */
    dropJob(sessionId: string, job: Promise<void>): void {
        if (this.jobs.get(sessionId) === job) this.jobs.delete(sessionId);
    }

    dispose(): void {
        this.cache.clear();
        this.jobs.clear();
    }
}
