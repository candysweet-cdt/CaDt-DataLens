// 宿主表登记主会话和侧聊的标签页。面板随当前会话动态加入，避免切换时串页。
import {settleConversationScroll} from '../../core/conversation/conversation-scroll.ts';
type ChatHost = {body: HTMLElement | null; root?: HTMLElement; isPanel?: boolean; refresh?: () => void; refreshTakeover?: () => void};

export type AIMessageHostsDeps = {
    visible: () => boolean;
    current: () => {id: string} | null;
    panel: {root:HTMLElement;messages:()=>HTMLElement|null;rendered?:()=>string};
    watch?: (id:string,enabled:boolean)=>Promise<unknown>;
};

function sideObservation(watch:AIMessageHostsDeps['watch'],active:(id:string)=>boolean) {
    // 登记、退出、同 ID 重挂顺序执行。首次写盘前目录可能不存在，下次刷新重试。
    const registered = new Set<string>();
    const tails = new Map<string, Promise<void>>();
    function schedule(id:string, enable:boolean) {
        if (!id || !watch) return;
        const pending = (tails.get(id) || Promise.resolve()).then(async () => {
            if (enable) {
                if (!active(id) || registered.has(id)) return;
                try {
                    await watch(id,true);
                    registered.add(id);
                } catch { /* 目录未建或已移除，后续刷新重试 */ }
            } else if (registered.delete(id)) {
                try { await watch(id,false); } catch { /* 关窗同时由后端按窗口清理 */ }
            }
        });
        tails.set(id,pending);
        void pending.then(()=>{if (tails.get(id)===pending) tails.delete(id);});
    }
    return {schedule,needsWatch:(id:string)=>!registered.has(id) && !tails.has(id)};
}

export function createAIMessageHosts(deps: AIMessageHostsDeps) {
    let disposed = false;
    // ---------- 会话视图宿主 ----------
    // 会话内容视图可以同时被多个宿主渲染（面板 / 支线标签页）：渲染是否落到 DOM 的判定收敛到 hasHost()，
    // 不要假设「面板当前查看的会话是唯一渲染目标」（旧守卫会让面板显示母会话时吞掉支线的流式块）。
    // 面板当前会话永远是第一宿主、查询时现算不进表；支线标签页挂载时登记、卸载时注销（bridge/bridge-sidechat-view.js）。
    // 合帧标记跟随本次订阅，最后一个标签退出时随登记项一起失效。
    const sideChatHosts = new Map<string, {hosts: Set<ChatHost>; pending: boolean}>();
    const {schedule,needsWatch} = sideObservation(deps.watch,id=>sideChatHosts.has(id));
    function registerSideChatHost(sessionId: string, host: ChatHost) {
        if (disposed || !sessionId || !host || !host.body) return;
        let entry = sideChatHosts.get(sessionId);
        if (!entry) {
            entry = {hosts: new Set(), pending: false};
            sideChatHosts.set(sessionId, entry);
        }
        const first = entry.hosts.size === 0;
        entry.hosts.add(host);
        if (first || needsWatch(sessionId)) schedule(sessionId,true);
    }
    function unregisterSideChatHost(sessionId: string, host: ChatHost) {
        const set = sideChatHosts.get(sessionId)?.hosts;
        if (!set) return;
        set.delete(host);
        if (!set.size) {
            sideChatHosts.delete(sessionId);
            schedule(sessionId,false);
        }
    }
    // 该会话的宿主对象列表（面板在前）：倒计时这类「整个宿主范围找节点」的更新逐宿主落。
    // 面板伪宿主带 isPanel 标记（root=panel 整域查，body=消息区）；标签页宿主带 refresh 回调。
    function sideChatHostsOf(sessionId: string) {
        const list: ChatHost[] = [];
        if (disposed) return list;
        if (deps.visible()) {
            const viewed = deps.current();
            if (viewed && viewed.id === sessionId) list.push({isPanel: true, root: deps.panel.root, body: deps.panel.messages()});
        }
        const set = sideChatHosts.get(sessionId)?.hosts;
        if (set) for (const host of set) if (host.body?.isConnected !== false) list.push(host);
        return list;
    }
    // 隐藏的标签仍接收更新，但不应吞掉未读状态。
    function reading(id:string) {
        return sideChatHostsOf(id).some(h=>h.isPanel || (h.body && h.body.checkVisibility?.()!==false));
    }
    function rendered(id:string) {
        return sideChatHostsOf(id).some(h=>!!h.body && (!h.isPanel || !deps.panel.rendered || deps.panel.rendered()===id));
    }
    function eachBody(id:string,visit:(body:HTMLElement)=>void) {
        for(const host of sideChatHostsOf(id)){
            if(!host.body || (host.isPanel && deps.panel.rendered && deps.panel.rendered()!==id)) continue;
            try { visit(host.body); } catch(error){console.warn('会话视图增量更新失败',error);}
        }
    }
    // 只有需要唯一焦点的导航与设置操作选择一个宿主。
    function hostContainer(sessionId: string) {
        const hosts = sideChatHostsOf(sessionId);
        return hosts.length ? hosts[0].body : null;
    }
    // 增量更新沿用所在消息区的跟随意图。
    function stickHostScroll(host: HTMLElement) {
        settleConversationScroll(host);
    }
    function hasHost(sessionId: string) {
        return sideChatHostsOf(sessionId).length > 0;
    }
    // 只在事件抵达时匹配主面板。切页后不得使用发起异步操作时的选中状态。
    function refreshSession(id:string, panel:()=>void) {
        if(disposed || !id) return;
        invalidate(id);
        if(deps.visible() && deps.current()?.id===id) panel();
    }
    // 会话数据在宿主外被改动（清空 / 回退确认 / 压缩收尾）时通知各支线标签页重绘
    function notifySideChatHosts(sessionId: string) {
        const entry = sideChatHosts.get(sessionId);
        if (!entry) return;
        entry.pending = false;
        const set = entry.hosts;
        for (const host of [...set]) {
            if(!set.has(host) || host.body?.isConnected===false) continue;
            try {
                if (typeof host.refresh === 'function') host.refresh();
            } catch (error) {
                console.warn('会话视图刷新失败',error);
            }
        }
    }

    // 接管可能在流式工具调用中途发生。只同步已挂载的表单，不重绘消息或重置滚动位置。
    function refreshTakeovers() {
        for (const {hosts} of sideChatHosts.values()) for (const host of hosts) {
            try {
                host.refreshTakeover?.();
            } catch (error) {
                console.warn('标签页输入接管刷新失败', error);
            }
        }
    }

    // 同一轮的多个状态写入合成一次刷新，执行时重新查询仍订阅此会话的视图。
    function invalidate(id: string) {
        const entry = sideChatHosts.get(id);
        if (!entry || entry.pending) return;
        entry.pending = true;
        queueMicrotask(() => {
            if (entry.pending && sideChatHosts.get(id) === entry) notifySideChatHosts(id);
        });
    }
    function forEachId(visit: (id: string) => void) {
        for (const id of sideChatHosts.keys()) visit(id);
    }

    function dispose() {
        disposed = true;
        for (const id of sideChatHosts.keys()) schedule(id,false);
        sideChatHosts.clear();
    }

    return {
        registerSideChatHost, unregisterSideChatHost, sideChatHostsOf, eachBody, rendered, reading, hostContainer,
        stickHostScroll, refreshSession, invalidate, hasHost, notifySideChatHosts, refreshTakeovers, forEachId, dispose,
    };
}
