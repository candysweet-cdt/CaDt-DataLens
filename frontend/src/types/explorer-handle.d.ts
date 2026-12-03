// types/explorer-handle.d.ts：文件树能力面的跨域契约（唯一真源）。
//
// 为什么在 types/：文件树实例的**所有者**是 state/workspace-service.ts（tier 1），
// 消费者是 settings / explorer / shell（tier 2–3）。分层规则（arch-policy R1）禁止 state
// 反向 import 业务域类型，所以「容器持有、消费者读取」的能力面放在 tier 0 的 types/，
// 两边都只依赖类型，不产生运行时边。
//
// 只放**窄能力**，按消费者实际用到的动作切分；不复制 explorer.ts 的完整 API——
// 需要完整能力的入口（组合根 / app_control / editor-groups）由组合根给出具体实例类型。

/** 只改刷新间隔的消费者（设置 → 文件树）。单位与 settings.treeRefreshInterval 一致（秒）。 */
export interface ExplorerRefreshTarget {
    setAutoRefresh(seconds: number): void;
}

/** 只改过滤词的消费者（侧栏文件树过滤框）。 */
export interface ExplorerFilterTarget {
    setFilter(text: string): void;
}

/** 需要「当前树根」的消费者（设置页统计默认根、标题栏面包屑兜底）。 */
export interface ExplorerRootSource {
    getRoot(): string;
}

/**
 * WorkspaceService 持有的最小实例面：容器只转交这几项能力，完整能力仍由拿到实例的入口自取。
 * 实现方是 explorer/explorer.ts 的 createExplorer；测试替身只实现用到的部分即可。
 */
export interface WorkspaceExplorer extends ExplorerRefreshTarget, ExplorerFilterTarget, ExplorerRootSource {
    /** 是否在树里显示 .cadt 目录（设置项）。旧实例可能没有，故按可选处理。 */
    setShowCadDir?(show: boolean): void;
}
