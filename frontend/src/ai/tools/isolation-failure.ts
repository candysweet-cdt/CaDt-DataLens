// isolation-failure.ts：快照启动错误的跨版本解析与恢复建议。
// 识别固定错误码，不把文件名、任务正文或未知异常当作控制指令。
const snapshotCodes = new Set([
    'SNAPSHOT_FILE_TOO_LARGE', 'SNAPSHOT_LINK', 'SNAPSHOT_SPECIAL_FILE', 'SNAPSHOT_ENTRY_LIMIT',
    'SNAPSHOT_READ_DENIED', 'SNAPSHOT_UNSAFE_ENTRY', 'SNAPSHOT_CASE_CONFLICT', 'SNAPSHOT_TOTAL_LIMIT',
    'SNAPSHOT_CHANGED', 'SNAPSHOT_REJECTED',
]);

export function snapshotFailureCode(value: unknown): string {
    const text = String((value as Error)?.message || value || '').slice(0, 320).replace(/^工具执行失败[:：]\s*/, '');
    const code = /^(?:创建子代理隔离 worktree 失败：)?(?:未启动隔离任务：)?\[(SNAPSHOT_[A-Z_]+)\]/.exec(text)?.[1]
        || /^【tool:error】code=(SNAPSHOT_[A-Z_]+)\b/.exec(text)?.[1];
    if (code && snapshotCodes.has(code)) return code;
    // 旧宿主没有稳定码，保留原来的确定性拒绝范围。
    return /^(?:创建子代理隔离 worktree 失败：)?未启动隔离任务：(不支持硬链接|不支持的文件名|非普通文件|大小写路径别名冲突|快照范围包含|快照超过|超过 30000 个目录项)/.test(text)
        ? 'SNAPSHOT_REJECTED' : '';
}

export function snapshotRecovery(value: unknown, spawn: boolean): string {
    const code = snapshotFailureCode(value);
    if (!code) return '';
    const changed = code === 'SNAPSHOT_CHANGED';
    const fields = spawn ? 'isolation,provider' : 'provider';
    const hint = changed ? '待源文件稳定后再尝试。'
        : '不要原样重试。更改名称、任务或轮数无效。必须隔离时保留隔离要求，可从强制快照改为 provider=auto；仍不可用则报告阻塞。'
            + (spawn ? '仅当允许普通派单时可用 isolation=none、provider=auto，或直接处理。' : '');
    return '【tool:error】code=' + code + ' retryable=' + (changed ? 'yes' : 'no')
        + ' stage=snapshot_preflight fields=' + fields + '\n'
        + (spawn ? '子代理未启动，无需调用 agent_stop。' : '隔离区未创建。') + hint + '\n' + String(value);
}
