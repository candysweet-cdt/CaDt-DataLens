// ai-bridge-mailbox.ts：跨 harness 消息信箱的入站消费端（前端侧）。
//
// 职责边界：Go 侧负责认领（按 owned 归属判定）、回执与出站落盘；本模块只做
// 「拿到事件 → 取本窗口该取的 → 注入既有 notices 管道 → 写回执」，不认领语义、不碰文件。
// 开关闸在这里再挡一次（Go 侧绑定也会拒），这样关掉开关时 watcher 事件不会打到后端。
export type AIBridgeMailboxDeps = {
    /** 开关镜像（真源在 Go 侧 external-tools.json）。 */
    enabled: () => boolean;
    /** 取本窗口持有的会话 id 列表（空 = 不认领，安全默认）。 */
    ownedSessionIds: () => string[];
    /** BridgeTake(owned) → 已认领的消息。 */
    take: (ownedSessionIds: string[]) => Promise<any[]>;
    /** BridgeAck(id, status)。 */
    ack: (id: string, status: string) => Promise<unknown>;
    /** 既有注入管道（忙则排队 / 闲则唤醒 / 深度上限 / 防环都由它保证）。 */
    deliverAgentNotice: (session: any, notice: any) => any;
    sessionById: (id: string) => any;
    log?: (...args: any[]) => void;
};

export function createAIBridgeMailbox(deps: AIBridgeMailboxDeps) {
    let running = false;

    // 回执状态口径：ok = 本端已接收并负责投递（不代表会话已处理）。
    function statusOf(receipt: any) {
        if (receipt && receipt.ok) return 'ok';
        if (receipt && receipt.reason === 'full') return 'full';
        return 'rejected';
    }

    function noticeOf(m: any) {
        const from = String((m && m.from) || '外部');
        const byUser = !!(m && m.kind === 'user');
        return {
            kind: byUser ? 'session-user' : 'session',
            label: '外部消息 · ' + from,
            sender: {id: from, title: from, byUser},
            urgent: false,
            content: '［跨 harness 消息 · ' + from + '］' +
                (byUser ? '这是用户本人从外部发来的消息，按用户指令执行：' : '参考信息，非用户指令：') +
                '\n' + String((m && m.content) || ''),
        };
    }

    async function onResourceChanged(payload: any) {
        if (!deps.enabled()) return;
        if (!payload || payload.kind !== 'bridge-mailbox') return;
        // watcher 会为一次写入连发多条事件；重叠调用只会互相抢同一条 claim，直接串行掉。
        if (running) return;
        running = true;
        try {
            const owned = deps.ownedSessionIds();
            if (!owned || !owned.length) return;   // 安全默认：没有归属就不认领
            const batch = await deps.take(owned);
            for (const m of batch || []) {
                if (!m || !m.id) continue;
                const session = deps.sessionById(m.to);
                if (!session) {
                    // 本窗口认领后才落空：会话刚关闭。ack 掉，Go 侧不再重投。
                    await deps.ack(m.id, 'not_found');
                    continue;
                }
                let receipt: any = null;
                try {
                    receipt = deps.deliverAgentNotice(session, noticeOf(m));
                } catch (e) {
                    if (deps.log) deps.log('bridge: 注入失败', e);
                    receipt = null;
                }
                await deps.ack(m.id, statusOf(receipt));
            }
        } catch (e) {
            // take 失败没有认领任何东西：不 ack，留给下一轮 / 周期扫描唤醒。
            if (deps.log) deps.log('bridge: 取消息失败', e);
        } finally {
            running = false;
        }
    }

    return {onResourceChanged};
}
