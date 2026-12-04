// pending-requests.ts：环境变量填写的待办表（原「提问 / 环境变量」两张表，B21 后只剩这一张）。
//
// 与 approval/pending-registry.ts 的**审批**表同族但语义不同：审批是「裁定 allow / deny」，
// 这张是「用户填内容」（填变量值）。形态却完全一致——都是 session / toolMessage / resolve
// 三件套 + 一条待结算的 Promise，登记后都要刷接管区与列表。
//
// 为什么收在这里（2026-12-03，state-ownership B18）：
// 审批表早已交进 pending-registry（arch-policy 第 ㉒ 条），这些却还留在宿主闭包里，
// 形成「一张交了、几张没交」的半截状态——宿主同时持多种 pending 容器，取消 / 全清 / 收集
// 在会话里各写一遍。交出所有权后，**每处语义各自只有一个实现**：
//   · 登记（register*）与取回（take*）成对，谁写谁清都在本文件；
//   · 取消循环只需要 `entries()` + `take()`，宿主不再直接 delete；
//   · 「哪些会话在等用户」这条判断（LRU 淘汰要保护它们）由 `forEachSessionOf` 给出。
//
// 2026-12-04（B21）：**提问表已搬进 state/ai-user-questions-service.ts**。提问不只是「一张表」，
// 它还有计时器、暂停剩余、超时决策与草稿，继续留在这里会让本模块涨到要 20 个 deps；按
// docs/unfinished-plans/ai-panel-after-b20.md 的归属表，它是窗口服务而不是登记面。
// 本文件从此只剩环境变量填写（明文值只经 resolver 交给执行器，从不落盘、不进消息）。
//
// 三条与审批表一致的约定：
//   ① **先登记、再刷接管区**：接管区的查找逻辑依赖表里已有条目（调用点的顺序由宿主保证，
//      本模块不替它重排）；
//   ② 表归本模块所有，宿主只经方法读写——不要在宿主再存一份引用（那就是两份真相）；
//   ③ `take*` 是「取回并移除」，语义与审批表的 decide / cancel 一致：结算即出表。
//
// 不做的事：不替宿主结算 Promise、不写 toolMessage 的 status / content。
// 那些是**结算策略**（谁被取消、文案是什么），与「表归谁」是两件事。

/** 条目的公共形状（各自的额外字段由调用方自己带）。 */
export type PendingRequestEntry = {
    /** 登记时生成的键（取消循环里回传给 take）。 */
    key?: string;
    session: any;
    toolMessage: any;
    resolve: (value: any) => void;
    [extra: string]: any;
};

export type AIPendingRequests = {
    // ---- 环境变量填写 ----
    registerEnvCreation: (key: string, entry: PendingRequestEntry) => void;
    takeEnvCreation: (key: string) => PendingRequestEntry | undefined;
    envCreationEntries: () => IterableIterator<[string, PendingRequestEntry]>;
    envCreationValues: () => IterableIterator<PendingRequestEntry>;
    envCreationSize: () => number;
    clearEnvCreations: () => void;
    envCreationTable: () => Map<string, PendingRequestEntry>;

    /**
     * 把待处理会话的 id 交给 `add`。
     *
     * 宿主的 LRU 淘汰要保护这些会话（填写卡引用着会话里的工具消息，正文被抽空会白屏）。
     * 提问的在途会话由提问服务自己的 `forEachPendingSession` 提供，取消循环里两处都调。
     */
    forEachSessionOf: (add: (sessionId: string) => void) => void;
};

export function createAIPendingRequests(): AIPendingRequests {
    const envCreations = new Map<string, PendingRequestEntry>();

    return {
        registerEnvCreation: (key, entry) => { envCreations.set(key, entry); },
        takeEnvCreation: (key) => {
            const entry = envCreations.get(key);
            if (entry) envCreations.delete(key);
            return entry;
        },
        envCreationEntries: () => envCreations.entries(),
        envCreationValues: () => envCreations.values(),
        envCreationSize: () => envCreations.size,
        clearEnvCreations: () => { envCreations.clear(); },
        envCreationTable: () => envCreations,

        forEachSessionOf: (add) => {
            for (const entry of envCreations.values()) add(entry && entry.session && entry.session.id);
        },
    };
}
