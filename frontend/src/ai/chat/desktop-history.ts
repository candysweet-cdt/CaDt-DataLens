// 只影响发往模型的请求，原始记录、真实用户附件、操作回执和正文证据保留。
// 同一轮中保留最近两次同类观察，历史引用不能用于新的动作。
export function desktopHistoryPlan(messages: any[], limit: number) {
    const images = new Set<number>();
    const summaries = new Map<number,string>();
    const counts = new Map<string,number>();
    let newest: string | undefined;
    for (let i = limit - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m) continue;
        if (m.role === 'user' && m.app?.kind === 'read-image' && /^\[桌面截图画面（mcp__windows__\w+ 自动附加）\]$/.test(m.content)
            && m.images?.length === 1 && m.images[0]?.data && !m.videos?.length) {
            if (newest) images.add(i);
            else newest = m.images[0].data;
        }
        if (m.role !== 'tool' || m.status !== 'done' || m.persistBudgeted || typeof m.content !== 'string'
            || !/^mcp__windows__(Observe|Snapshot|ListWindows)$/.test(m.name)) continue;
        const count = counts.get(m.name) || 0;
        counts.set(m.name, count + 1);
        if (count < 2 || m.content.length < 1600) continue;
        const head = m.content.split('\n', 1)[0].slice(0, 180);
        summaries.set(i, head + '\n[旧桌面观察已压缩，完整记录保留在会话中。请使用最新观察的引用。]');
    }
    return {images, summaries};
}
