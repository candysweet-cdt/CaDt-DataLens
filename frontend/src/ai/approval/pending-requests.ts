// pending-requests.ts：「等用户输入」的两张表（提问 / 环境变量填写）。
//
// 与 approval/pending-registry.ts 的**审批**表同族但语义不同：审批是「裁定 allow / deny」，
// 这两张是「用户填内容」（回答提问、填变量值）。形态却完全一致——都是
// session / toolMessage / resolve 三件套 + 一条待结算的 Promise，登记后都要刷接管区与列表。
//
// 为什么收在这里（2026-12-03，state-ownership B18）：
// 审批表早已交进 pending-registry（arch-policy 第 ㉒ 条），这两张却还留在宿主闭包里，
// 形成「一张交了、两张没交」的半截状态——宿主同时持三种 pending 容器，取消 / 全清 / 收集
// 在会话里各写一遍。交出所有权后，**这三处语义各自只有一个实现**：
//   · 登记（register*）与取回（take*）成对，谁写谁清都在本文件；
//   · 取消循环只需要 `entries()` + `take()`，宿主不再直接 delete；
//   · 「哪些会话在等用户」这条判断（LRU 淘汰要保护它们）由 `forEachSessionOf` 一次给出，
//     不必再在宿主编排里各遍历一遍。
//
// 三条与审批表一致的约定：
//   ① **先登记、再刷接管区**：接管区的查找逻辑依赖表里已有条目（调用点的顺序由宿主保证，
//      本模块不替它重排）；
//   ② 表归本模块所有，宿主只经方法读写——不要在宿主再存一份引用（那就是两份真相）；
//   ③ `take*` 是「取回并移除」，语义与审批表的 decide / cancel 一致：结算即出表。
//
// 不做的事：不替宿主结算 Promise、不写 toolMessage 的 status / content、不碰 ask 计时器。
// 那些是**结算策略**（谁被取消、文案是什么、计时器怎么停），与「表归谁」是两件事；
// 混进来会让本模块也要 20 个 deps，反而更难看清。

/** 两条表里条目的公共形状（各自的额外字段由调用方自己带）。 */
export type PendingRequestEntry = {
    /** 提问表用：登记时生成的键（取消循环里回传给 removeAskDraft）。 */
    key?: string;
    session: any;
    toolMessage: any;
    resolve: (value: any) => void;
    [extra: string]: any;
};

export type AIPendingRequests = {
    // ---- 提问 ----
    registerAsk: (key: string, entry: PendingRequestEntry) => void;
    /** 取回并移除（结算前调用一次）。 */
    takeAsk: (key: string) => PendingRequestEntry | undefined;
    hasAsk: (key: string) => boolean;
    askEntries: () => IterableIterator<[string, PendingRequestEntry]>;
    askValues: () => IterableIterator<PendingRequestEntry>;
    askSize: () => number;
    /** 全清（`cancelPendingAsks` 末行那步；循环里已逐个 take 过，这里是幂等保险）。 */
    clearAsks: () => void;
    /** 只读视图：交给 chat-factory 端口（它只读 `.values()` 判会话是否在等）。 */
    askTable: () => Map<string, PendingRequestEntry>;

    // ---- 环境变量填写 ----
    registerEnvCreation: (key: string, entry: PendingRequestEntry) => void;
    takeEnvCreation: (key: string) => PendingRequestEntry | undefined;
    envCreationEntries: () => IterableIterator<[string, PendingRequestEntry]>;
    envCreationValues: () => IterableIterator<PendingRequestEntry>;
    envCreationSize: () => number;
    clearEnvCreations: () => void;
    envCreationTable: () => Map<string, PendingRequestEntry>;

    /**
     * 把两张表里所有待处理会话的 id 交给 `add`。
     *
     * 宿主的 LRU 淘汰要保护这些会话（审批卡 / 提问卡引用着会话里的工具消息，
     * 正文被抽空会白屏）。原实现是两段手写 for 循环，收进来后加第三张表也不会漏。
     */
    forEachSessionOf: (add: (sessionId: string) => void) => void;
};

export function createAIPendingRequests(): AIPendingRequests {
    const asks = new Map<string, PendingRequestEntry>();
    const envCreations = new Map<string, PendingRequestEntry>();

    return {
        registerAsk: (key, entry) => { asks.set(key, entry); },
        takeAsk: (key) => {
            const entry = asks.get(key);
            if (entry) asks.delete(key);
            return entry;
        },
        hasAsk: (key) => asks.has(key),
        askEntries: () => asks.entries(),
        askValues: () => asks.values(),
        askSize: () => asks.size,
        clearAsks: () => { asks.clear(); },
        askTable: () => asks,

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
            for (const entry of asks.values()) add(entry && entry.session && entry.session.id);
            for (const entry of envCreations.values()) add(entry && entry.session && entry.session.id);
        },
    };
}
