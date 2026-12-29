// ai-compact-run.ts：当前这次「一次性任务」（上下文压缩，代码里叫 oneShot）的独占槽。
// S4b 自 ai-panel.js 闭包迁出。
//
// 语义：**全局单例**——同一时刻只允许一个压缩任务（不管是自动触发、用户点按还是 AI 登记）。
// 与会话维度的 streams 相反：流可以每会话一条，压缩只能一条。
//
// 为什么值得单独成模块：这个「全局单例」是与 streams 的关键区别，散在闭包里时只能靠注释
// 说明；搬到模块后，单例这件事写在类型上（一个槽），谁想按会话复制就绕不过去。
//
// 状态边界（arch-policy R7）：只持有槽位，不碰 DOM、不碰会话数组。

export type CompactRun = {
    /** 本次压缩的流 id（与后端事件对齐）。 */
    id: string;
    sessionId: string;
    kind?: string;
    buffer?: string;
    [key: string]: any;
};

/** 正文状态行只展示当前会话的压缩进度。 */
export function compactProgressText(job: CompactRun): string {
    if (job.committing || job.saving) return '正在保存压缩结果';
    return job.buffer ? '正在压缩上下文 · 已生成 ' + job.buffer.length + ' 字符' : '正在压缩上下文';
}

let current: CompactRun | null = null;

/** 当前压缩任务（null = 没有在跑）。 */
export function compactRun(): CompactRun | null {
    return current;
}

/** 挂上/清掉当前压缩任务。 */
export function setCompactRun(next: CompactRun | null): void {
    current = next;
}

/**
 * 该会话是否正被压缩。
 * 注意判定的是「当前这一次」的归属——不是「这个会话忙不忙」（那是 isSessionBusy 的事）。
 */
export function compactRunOf(sessionId: unknown): CompactRun | null {
    return current && sessionId && current.sessionId === sessionId ? current : null;
}

/** 本次压缩是否就是该 id（后端事件分发用）。 */
export function isCurrentCompactRun(id: unknown): boolean {
    return !!(current && current.id === id);
}
