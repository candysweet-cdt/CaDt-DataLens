// ai-archive-notice.ts：归档溢出的用户提示。S0-4 自 ai-panel.js 闭包整体迁出。
//
// 语义：会话 archived 超过 AI_ARCHIVE_LIMIT 时会丢弃最旧的归档——这是**不可逆**的，
// 必须醒目提示。提示本身做 30 秒节流，避免一次批量归档刷出一串同样的警告。
//
// 为什么能整函数搬（2026-12 实测）：函数只有 4 个外部依赖（flash / notifyFailure /
// 两个常量），且宿主只有一个调用点（pushArchivedMessages）。节流时间戳随函数走，
// 宿主不再需要为「上次提示过没有」保管一个 let。
//
// 状态边界（arch-policy R7）：模块只持有自己的节流时间戳，不碰会话、不碰 DOM；
// 提示动作由宿主以回调注入。

export type ArchiveNoticeDeps = {
    /** 宿主界面出口。 */
    ui: {
        /** 面板内联提示（dock 底部那行字）。 */
        flash: (text: string, isError?: boolean) => void;
        /** 消息中心 / 失败通知（A 级：历史被丢弃是不可逆的）。 */
        notifyFailure: (title: string, detail: string, meta: {key: string; kind?: string}) => void;
    };
    /** 宿主给的限额常量。 */
    limits: {
        /** 同一提示的最小间隔。 */
        cooldownMs: number;
        /** 归档条数上限。 */
        archiveLimit: number;
    };
};

export function createArchiveNotice(deps: ArchiveNoticeDeps) {
    const flash = deps.ui.flash;
    const notifyFailure = deps.ui.notifyFailure;
    const AI_FAILURE_NOTICE_COOLDOWN_MS = deps.limits.cooldownMs;
    const AI_ARCHIVE_LIMIT = deps.limits.archiveLimit;
    // 上次提示的时刻（0 = 从未提示）。节流是模块私事，宿主不读也不写。
    let archiveOverflowAt = 0;

    function notifyArchiveOverflow(dropped: number) {
        const now = Date.now();
        if (now - archiveOverflowAt < AI_FAILURE_NOTICE_COOLDOWN_MS) return; // 30 秒内不重复打扰
        archiveOverflowAt = now;
        try {
            const detail = '最旧的 ' + dropped + ' 条已被丢弃；建议先「导出 Markdown」留存历史';
            if (typeof flash === 'function') flash('已归档消息超过 ' + AI_ARCHIVE_LIMIT + ' 条上限，' + detail, true);
            // A 级：历史消息被丢弃是不可逆的，必须醒目提示（已有 30s 局部节流）。
            notifyFailure('已归档消息超过上限被丢弃', detail, {key: 'archive-overflow', kind: 'error'});
        } catch (e) {}
    }

    return {notifyArchiveOverflow};
}
