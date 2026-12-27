// 宿主表只登记支线。不缓存主会话或消息节点，切换时每次查询都读取当前可见性。
type ChatHost = {body: HTMLElement | null; root?: HTMLElement; isPanel?: boolean; refresh?: () => void};

export type AIMessageHostsDeps = {
    visible: () => boolean;
    current: () => {id: string} | null;
    panel: {root:HTMLElement;messages:()=>HTMLElement|null};
    watch?: (id:string,enabled:boolean)=>Promise<unknown>;
};

function sideObservation(watch:AIMessageHostsDeps['watch'],active:(id:string)=>boolean) {
    // 登记、退出、同 ID 重挂顺序执行。首次写盘前目录可能不存在，下次刷新重试。
    const registered = new Set<string>();
    const tails = new Map<string, Promise<void>>();
    function schedule(id:string, enable:boolean) {
        if (!id.startsWith('side-v1-') || !watch) return;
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
    const sideChatHosts = new Map<string, Set<ChatHost>>(); // sessionId -> Set<host>
    const {schedule,needsWatch} = sideObservation(deps.watch,id=>sideChatHosts.has(id));
    function registerSideChatHost(sessionId: string, host: ChatHost) {
        if (disposed || !sessionId || !host || !host.body) return;
        let set = sideChatHosts.get(sessionId);
        if (!set) {
            set = new Set();
            sideChatHosts.set(sessionId, set);
        }
        const first = set.size === 0;
        set.add(host);
        if (first || needsWatch(sessionId)) schedule(sessionId,true);
    }
    function unregisterSideChatHost(sessionId: string, host: ChatHost) {
        const set = sessionId ? sideChatHosts.get(sessionId) : null;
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
        const set = sessionId ? sideChatHosts.get(sessionId) : null;
        if (set) for (const host of set) if (host.body?.isConnected !== false) list.push(host);
        return list;
    }
    // 增量更新（工具卡挂载 / 原位刷新）的落点：面板正在看就落面板，否则落第一个支线标签页
    function hostContainer(sessionId: string) {
        const hosts = sideChatHostsOf(sessionId);
        return hosts.length ? hosts[0].body : null;
    }
    // 支线标签页宿主的贴底跟随：距底 80px 内算「在看尾部」，增量内容落进来就跟到底；
    // 上翻阅读时保持原位（与宿主全量渲染的 nearBottom 判定同口径）
    function stickHostScroll(host: HTMLElement) {
        const gap = host.scrollHeight - host.scrollTop - host.clientHeight;
        if (gap <= 80) host.scrollTop = host.scrollHeight;
    }
    function hasHost(sessionId: string) {
        return sideChatHostsOf(sessionId).length > 0;
    }
    // 会话数据在宿主外被改动（清空 / 回退确认 / 压缩收尾）时通知各支线标签页重绘
    function notifySideChatHosts(sessionId: string) {
        const set = sessionId ? sideChatHosts.get(sessionId) : null;
        if (!set) return;
        for (const host of set) {
            try {
                if (typeof host.refresh === 'function') host.refresh();
            } catch {
                // 该宿主可能已卸载，仍须刷新后续支线。
                continue;
            }
        }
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
        registerSideChatHost, unregisterSideChatHost, sideChatHostsOf, hostContainer,
        stickHostScroll, hasHost, notifySideChatHosts, forEachId, dispose,
    };
}
