// ai-session-permission.ts：会话级权限档 / 计划模式的**唯一写入口**与变更通知（B37）。
//
// 为什么需要：`session.scope` 在 5 个地方被写（面板权限菜单、定时任务、后台新建会话、
// 起轮归一化、读盘归一化），而「改完要刷新权限胶囊」散成 15 个 updateScopeUI 调用点，
// 二者靠调用方记忆对齐。桌面控制早有跨窗频道（desktop-grant-changed），scope / planMode
// 却没有——定时任务把当前会话从 read 抬到 full 时，没有任何东西通知面板。
//
// 本模块只做三件事：
//   ① 校验后写（非法档位拒绝，不静默放宽）；
//   ② 值真变了才落盘（避免「设成同值」也触发一次写队列）；
//   ③ 通知订阅者（带 origin：写方自己刷 UI 的走 'panel'，跨模块走 'external'）。
//
// 不在这里做 UI：权限胶囊怎么画、要不要弹二次确认，仍归面板。这样本模块能在 node 里
// 直接跑（无 DOM），跨模块写口也能共用同一条不变量。
import {AI_SCOPES} from '../core/ai-constants.ts';
import {CHAT_VISUAL_MODES, normalizeChatVisualMode} from './ai-session-visual-mode.ts';

export type AISessionPermissionChange = {
    sessionId: string;
    kind: 'scope' | 'plan' | 'visual';
    /** 'panel' = 面板自己的写入（它已同步刷新）；'external' = 定时任务 / 后台新建等。 */
    origin: string;
};

export type AISessionPermissionDeps = {
    /** 写完落盘（与消息共用同一条会话写队列）。 */
    persist: () => void;
};

export function createAISessionPermission(deps: AISessionPermissionDeps) {
    const listeners = new Set<(change: AISessionPermissionChange) => void>();

    function emit(change: AISessionPermissionChange): void {
        for (const callback of listeners) {
            // 订阅者是 UI 收敛，异常不能影响写本身（与 sessionSwitchListeners 同口径）
            try { callback(change); } catch (e) {}
        }
    }

    /**
     * 写权限档。非法档位直接拒绝：这里宁可保持原值，也不把会话静默降/升到别的档。
     * 返回是否真的改了（调用方据此决定要不要提示）。
     */
    function setScope(session: any, scope: string, origin = 'external'): boolean {
        if (!session || !session.id) return false;
        if (!AI_SCOPES.includes(scope)) return false;
        if (session.scope === scope) return false;
        session.scope = scope;
        deps.persist();
        emit({sessionId: String(session.id), kind: 'scope', origin});
        return true;
    }

    /** 写计划模式。布尔归一化，同值不写。 */
    function setPlanMode(session: any, on: any, origin = 'external'): boolean {
        if (!session || !session.id) return false;
        const next = !!on;
        if (!!session.planMode === next) return false;
        session.planMode = next;
        deps.persist();
        emit({sessionId: String(session.id), kind: 'plan', origin});
        return true;
    }

    /**
     * 写聊天会话的配图档位。非法档位拒绝（不静默回落），同值不写；非聊天会话拒绝。
     * 返回是否真的改了。
     */
    function setVisualMode(session: any, mode: any, origin = 'external'): boolean {
        if (!session || !session.id || session.mode !== 'chat') return false;
        if (!(CHAT_VISUAL_MODES as readonly unknown[]).includes(mode)) return false;
        const next = normalizeChatVisualMode(mode);
        if (session.visualMode === next) return false;
        session.visualMode = next;
        deps.persist();
        emit({sessionId: String(session.id), kind: 'visual', origin});
        return true;
    }

    /** 订阅变更（返回取消订阅）。 */
    function onChange(callback: (change: AISessionPermissionChange) => void): () => boolean {
        if (typeof callback !== 'function') return () => false;
        listeners.add(callback);
        return () => listeners.delete(callback);
    }

    return {
        setScope,
        setPlanMode,
        setVisualMode,
        onChange,
        /** 诊断/测试用：当前订阅者数量（不交表本身）。 */
        listenerCount: () => listeners.size,
    };
}
