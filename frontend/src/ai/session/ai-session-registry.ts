// ai-session-registry.ts：会话列表（sessions 数组）的唯一写入口。
//
// 背景：`let sessions = loadAISessions()` 曾被 ai-panel.js 直接持有，21 个写点散在八个
// 行号区间，且两种风格混用——`push` 原地改、删除却 `sessions = filter(...)` 重建。
// 后果是「删除会话」有三套写法、`push` 有 11 处各自实现：改一条规则得同时改十几个地方。
//
// 本模块只做一件事：把数组的增删改收成方法，让「怎么改」只有一份实现。
//
// 三条设计约定（方案见 docs/unfinished-plans/ai-panel-session-registry.md）：
//   ① **读返回活引用**。19 处调用点把整个数组传出去（renderSessionList(sessions)），
//      返回副本会改变它们的身份比较语义，且每次渲染都产生新数组。约定调用方不得修改
//      返回值——由守卫 `session-registry-guard.test.mjs` 扫使用点兜底。
//   ② **写一律经 deps.set 整体替换**，不原地改。`push` 也走 `[...current, x]`：
//      两种写风格混用正是当初散乱的根源。会话量级是个位到几十，复制成本可忽略。
//   ③ **副作用不进本模块**。它只管数组，不碰 activeSessionId、不触发渲染；
//      需要的话宿主经 onChanged 自己挂。
//
// 与 ai-session-lease 的分工：租约管「这条会话此刻能不能被别人写」（多实例互斥），
// 本模块管「列表里有哪些会话」。两者都作用于会话，但管的是不同的东西。

/** 返回列表的当前引用（活引用，调用方不得修改）。 */
function currentList(deps: any): any[] {
    const list = typeof deps?.get === 'function' ? deps.get() : null;
    return Array.isArray(list) ? list : [];
}

/**
 * @param deps.get  读当前数组的活引用（不是快照）
 * @param deps.set  回写整个数组（宿主里唯一的写口）
 * @param deps.onChanged 可选：写成功后通知，宿主据此重选 active / 重渲染
 */
/**
 * createSessionRegistry 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type SessionRegistryDeps = {
    get: any;
    /**
     * 写成功后通知（可选）：模块里是 `typeof deps.onChanged === 'function'` 才调，
     * 原来标成必填与实现不符——调用点（ai-panel.js:1009）本来就不传，契约守卫因此误报。
     */
    onChanged?: (...args: any[]) => any;
    set: any;
};

export function createSessionRegistry(deps: SessionRegistryDeps) {
    if (typeof deps?.get !== 'function' || typeof deps?.set !== 'function') {
        // fail-fast：漏传时静默退化会让所有增删变成空操作，比直接报错难查得多
        throw new TypeError('createSessionRegistry 需要 deps.get 与 deps.set 两个函数');
    }

    function commit(next: any[], reason: string): any[] {
        deps.set(next);
        if (typeof deps.onChanged === 'function') {
            try {
                deps.onChanged({reason, count: next.length});
            } catch (e) {
                // 通知是尽力而为：宿主的重渲染出错不该让「会话已经写进去了」这一事实回滚
            }
        }
        return next;
    }

    return {
        list() {
            return currentList(deps);
        },

        count() {
            return currentList(deps).length;
        },

        /** 按 id 查会话；空 id / 找不到都返回 null（不用 undefined，调用方都在判真）。 */
        byId(id: string) {
            if (!id) return null;
            return currentList(deps).find((s: any) => s && s.id === id) || null;
        },

        /** 按对象身份判断在不在列表里。 */
        has(session: any) {
            return currentList(deps).includes(session);
        },

        /**
         * 追加（或按 options.at 插入）。
         * **刻意不做自动去重**：现有 11 处 push 都没去重，语义是「调用方决定加不加」。
         * 擅自加去重会把「同一对象出现两次」这种（罕见的）既有行为改掉。
         */
        add(session: any, options?: any) {
            if (!session) return currentList(deps);
            const list = currentList(deps);
            const at = options && Number.isInteger(options.at) ? options.at : -1;
            if (at < 0 || at >= list.length) {
                return commit([...list, session], 'add');
            }
            const next = list.slice();
            next.splice(at, 0, session);
            return commit(next, 'add');
        },

        removeById(id: string) {
            if (!id) return currentList(deps);
            const list = currentList(deps);
            const next = list.filter((s: any) => !s || s.id !== id);
            if (next.length === list.length) return list;   // 没命中就不写，避免无谓的 onChanged
            return commit(next, 'remove');
        },

        removeWhere(predicate: (session: any) => boolean) {
            if (typeof predicate !== 'function') return currentList(deps);
            const list = currentList(deps);
            const next = list.filter((s: any) => !predicate(s));
            if (next.length === list.length) return list;
            return commit(next, 'remove');
        },

        remove(session: any) {
            const list = currentList(deps);
            if (!list.includes(session)) return list;
            return commit(list.filter((s: any) => s !== session), 'remove');
        },

        /** 整体替换：冷启动加载、磁盘热重读合并、外部注入 setSessions 都走这里。 */
        replaceAll(next: any[]) {
            return commit(Array.isArray(next) ? next : [], 'replace');
        },
    };
}
