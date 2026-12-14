// 当前窗口的选择与订阅生命周期。导航仍独占补水、工作区对齐、草稿交接及历史恢复；
// 本模块只提交已核验的选择，不增加配置写盘、草稿存储或历史落盘入口。
import {aiTextOf} from '../core/ai-constants.ts';
import {activeSessionIdFor, rememberActiveSession} from './ai-session-scope.ts';
import {nextSwitchSeq, isSwitchCurrent} from './ai-session-inflight.ts';
import {createAISessionWatch, type AISessionWatchDeps} from './ai-session-reload.ts';

export type AISessionSelectionDeps = {
    config: () => object;
    key: () => string;
    loaded: () => boolean;
    suggestion: () => {invalidate: (reason: string) => void; sync: () => void} | null;
    refreshSide: (id: string) => void;
    recordAdoption: (id: string, from: string) => void;
    watch: AISessionWatchDeps;
};

export function createAISessionSelection(deps: AISessionSelectionDeps) {
    const sessionSwitchListeners = new Set<(id: string) => void>();
    const sessionWatch = createAISessionWatch(deps.watch);
    let lastActiveId = '';
    let pendingSwitchId = '';
    let disposed = false;

    // 本窗口的当前会话 id：按**窗口绑定**工作区各记一条（config.activeSessionByWorkspace），单值 activeSessionId
    // 只在启动恢复窗口兜底。不要直接动 config.activeSessionId——多窗口会互相把对方的视图切走。key 只认绑定工作区；
    // 运行期无条目时粘滞 lastActiveId、不回退全局值（全局是别的窗口最后写入的指向）。两条都是跳会话的根因。
    function activeSessionId() {
        const ownKey = deps.key();
        const keyed = activeSessionIdFor(deps.config(), ownKey, {noGlobalFallback: true});
        if (keyed) {
            lastActiveId = keyed;
            return keyed;
        }
        if (!deps.loaded()) {
            // 启动恢复窗口：老配置只有全局值，按既有恢复语义回退，并把它当作粘滞初值。
            const fallback = activeSessionIdFor(deps.config(), ownKey);
            lastActiveId = fallback;
            return fallback;
        }
        return lastActiveId;
    }

    function setActiveSessionId(id: string, origin?: string) {
        if (disposed) return;
        const prev = activeSessionId();
        rememberActiveSession(deps.config(), deps.key(), id);
        lastActiveId = aiTextOf(id);
        // 选择变化的**唯一发布点**：A→B 时支线标签页与多工作区视图各收到一次。导航收尾的二次广播已删除。
        if (id !== prev) {
            // 会话改指（列表点击 / 新建 / 桥接 / 工作区对齐 / 删除兜底）都经这里：
            // 预测预览与在途请求必须立即失效，不能把 A 会话的建议贴到 B 的输入框。
            deps.suggestion()?.invalidate('switch-session');
            notifySessionSwitchListeners(id);
            // 这些来源有自己的专项记录（op switch / create / branch）；其余**静默改指**路径（工作区对齐 / 重读兜底 / 空会话去重 / 删除兜底 / 模式恢复）此前不进操作记录，
            // 「视图被偷走」类故障无法归因，在这里补上。
            const hasOwnLog = origin === 'switch-session' || origin === 'new-session' || origin === 'fork';
            if (!hasOwnLog) {
                deps.recordAdoption(id, prev || '');
            }
        } else if (id) {
            // 同 id 重开不发布选择变化；视图仍可能需要重算，走已有显式刷新动作（不是订阅通知）
            deps.refreshSide(id);
        }
        // 切回某个会话：这条会话若已有建议就显示出来（记录常驻，显示只看当前会话 / 输入区）。
        deps.suggestion()?.sync();
    }

    // 支线标签页的会话切换通知（在位/失联重算）。所有改指入口都经 setActiveSessionId，
    // 这里统一分发，别在别处再手写一份。
    function notifySessionSwitchListeners(id: string) {
        for (const cb of sessionSwitchListeners) {
            try { cb(id); } catch { /* 单个宿主异常不影响选择或其他订阅 */ }
        }
    }

    // 每次发起都结束旧的等待标记，包括目标无需补水或已经不存在时。
    function invalidatePendingSwitch() {
        pendingSwitchId = '';
        return disposed ? -1 : nextSwitchSeq();
    }

    function commitSessionSelection(id: string, origin?: string, keepIntent?: boolean) {
        if (!keepIntent) invalidatePendingSwitch();
        setActiveSessionId(id, origin);
    }

    function subscribe(cb: (id: string) => void) {
        if (disposed || typeof cb !== 'function') return () => {};
        sessionSwitchListeners.add(cb);
        return () => sessionSwitchListeners.delete(cb);
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        pendingSwitchId = '';
        sessionSwitchListeners.clear();
        sessionWatch.dispose();
    }

    return {
        activeSessionId, setActiveSessionId, invalidatePendingSwitch, commitSessionSelection,
        seq: {next: invalidatePendingSwitch, isCurrent: (seq: number) => !disposed && isSwitchCurrent(seq),
            disposed: () => disposed},
        switchId: {get: () => pendingSwitchId, set: (id: string) => { if (!disposed) pendingSwitchId = id; }},
        syncSessionWatch: sessionWatch.sync, subscribe, dispose,
    };
}
