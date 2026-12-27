// 待压缩意图唯一写入口。迟到的旧作业只能消费自己收到的版本。
// 重启读到的元数据只用于展示，已在日志提交的版本不会重新出现。
export function setCompactIntent(session: any, next: any, expected = session.pendingCompact) {
    if (session.pendingCompact !== expected) return false;
    session.pendingCompact = next;
    return true;
}

export function takeCompactIntent(session: any, pending: any) {
    if (!pending?.intentId) return pending;
    const trigger = session.summary?.trigger;
    return trigger?.intentId === pending.intentId && trigger.version >= pending.version ? null : pending;
}
