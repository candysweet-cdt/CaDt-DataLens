import type {createAIMessageQueue} from '../chat/ai-message-queue.ts';
import type {RoundQueuePort} from './ai-round-runner.ts';

type MessageQueue = Pick<ReturnType<typeof createAIMessageQueue>,
    'hasSteer' | 'drainSteer' | 'restoreItems' | 'fallbackSteerToQueue' | 'hasInterject' | 'itemsForSession' |
    'clearInterject' | 'flushMessageQueue' | 'renderMessageQueue' | 'isQueuePaused' | 'pauseQueue'>;

// 输入栈晚于回合引擎创建。仅在实际调用时解析队列，不让组装阶段触碰 TDZ，
// 也不让执行器取得清空/编辑其他会话消息的入口。
export function createRoundQueue(get: () => MessageQueue, currentItems: RoundQueuePort['currentItems'],
    flushNotices: RoundQueuePort['flushNotices']): RoundQueuePort {
    return {
        hasSteer: id => get().hasSteer(id),
        drainSteer: id => get().drainSteer(id),
        restoreItems: (items, kind) => get().restoreItems(items, kind),
        fallbackSteerToQueue: id => get().fallbackSteerToQueue(id),
        hasInterject: id => get().hasInterject(id),
        itemsForSession: id => get().itemsForSession(id),
        clearInterject: id => get().clearInterject(id),
        currentItems,
        flush: id => get().flushMessageQueue(id),
        flushNotices,
        render: () => get().renderMessageQueue(),
        isPaused: id => get().isQueuePaused(id),
        pause: id => get().pauseQueue(id),
    };
}
