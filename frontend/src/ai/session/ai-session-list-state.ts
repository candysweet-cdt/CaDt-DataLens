// ai-session-list-state.ts：会话列表与它的一组加载态（S2 自 ai-panel.js 闭包迁出）。
//
// 为什么先有 registry 又要有这个：`createSessionRegistry` 刻意**不持有**数组（P1–P3 只收
// 写入口，deps 收 get/set）。状态因此仍留在闭包里，「谁拥有会话列表」这个问题没答案。
// 本模块就是那个答案：数组、加载完成标记、bootstrap promise 全在这里，registry 改成
// 从这里取 get/set——注册表继续管「怎么改」，这里管「东西在哪」。
//
// 三条约定：
//   ① `sessionList()` 返回**活引用**（19 处调用点把整个数组传出去，返回副本会改身份语义）。
//      调用方不得修改返回值；写一律 replaceSessionList。
//   ② 宿主不拍快照：`const list = sessionList()` 之后若发生 replace，list 就过期了。
//      所以宿主一律调用 sessionList()，不要存局部变量。
//   ③ 副作用不进本模块：不碰 activeSessionId、不触发渲染。
//
// 单例假设：一个 JS 上下文只有一个面板（main.ts 只 createAIPanel 一次）。

let sessions: any[] = [];
let loaded = false;
let ready: Promise<any> | null = null;

// 草稿：会话级与工作区级各一份。容器由本模块创建、宿主持活引用读写（不整体替换），
// 与 registry 的「读返回活引用」同一套口径。
const drafts = new Map<string, any>(); // sessionId -> {text, attachments}
const workspaceDrafts = new Map<string, any>(); // wsKey -> {text, attachments}

/** 初始化（启动时由宿主用 loadAISessions() 灌入）。 */
export function initSessionList(list: any): void {
    sessions = Array.isArray(list) ? list : [];
}

/** 当前列表的活引用（调用方不得修改）。 */
export function sessionList(): any[] {
    return sessions;
}

/** 整体替换列表（唯一写口，registry 的 deps.set 指向它）。 */
export function replaceSessionList(next: any): void {
    sessions = Array.isArray(next) ? next : [];
}

/** 磁盘/legacy 加载是否已完成。 */
export function isSessionListLoaded(): boolean {
    return loaded;
}

export function markSessionListLoaded(): void {
    loaded = true;
}

/** 首次加载的 promise（只应被 arm 一次；null 表示还没启动）。 */
export function sessionListReady(): Promise<any> | null {
    return ready;
}

export function armSessionListReady(promise: Promise<any>): Promise<any> {
    ready = promise;
    return ready;
}

/** 会话级草稿表（活引用）。 */
export function sessionDrafts(): Map<string, any> {
    return drafts;
}

/** 工作区级草稿表（活引用）。 */
export function workspaceDraftMap(): Map<string, any> {
    return workspaceDrafts;
}
