// ai-compact-retry.ts：强制压缩前与完成后共用同一轮身份判断，不让异步租约等待重定向重试。
import {lastUserIndex} from './ai-session-store.ts';

export type RetryAnchor = {mid: string; turnStartedAt: number; role: string; content: string};

export function compactRetryAnchor(session: {messages?: unknown[]}): RetryAnchor | null {
    const index = lastUserIndex(session);
    const user = session.messages?.[index] as Record<string, unknown> | undefined;
    if (!user) return null;
    return {
        mid: String(user._mid || ''),
        turnStartedAt: Number(user.turnStartedAt) || 0,
        role: String(user.role || ''),
        content: String(user.content || ''),
    };
}

export function isSameCompactTurn(session: {messages?: unknown[]}, anchor: RetryAnchor) {
    const current = compactRetryAnchor(session);
    if (!current || !anchor) return false;
    if (anchor.mid && current.mid !== anchor.mid) return false;
    // 老会话可能没有 _mid；同一个 id 下改写过的内容也不属于原请求。
    return current.role === anchor.role && current.turnStartedAt === anchor.turnStartedAt && current.content === anchor.content;
}
