// host-ports.ts：组合工厂接收的**宿主能力端口**（纯类型，零运行时代码）。
//
// 组合工厂改造（2026-12）的背景见 ./README.md。这里只定义**跨域共享的公共端口**；
// 每个域专属的键在各自工厂文件里声明（`type ChatPorts = AIHostUiPort & AIHostStatePort & {…}`），
// 避免这个文件长成第二个巨型文件。
//
// 三条约定（与 AGENTS.md「分层与注入范式」「depes 面判据」一致）：
//   ① 端口只放**能力**，不放数据快照：宿主状态（542 行 `let/const`、9 个状态簇）留在
//      `ai-panel.js`，工厂经 getter/setter 读写，绝不在模块内自持副本。
//   ② 端口形状是强类型 TS：键名抄错、类型错都在 `npm run typecheck` 报红。这是组合工厂
//      相对「主文件里写 deps 字面量」的核心收益——后者是 JS，抄错只在运行时变 undefined。
//   ③ 工厂之间禁止互相 import：需要别的域的能力时，由主文件把那个域返回的能力经
//      `cross`（第二实参）传进来。依赖图始终是星形。

/** 面板 UI 刷新：切换会话 / 重画消息 / 刷新列表 / 提示用户。 */
export type AIHostUiPort = {
    renderSessionList: () => void;
    renderMessages: (force?: boolean) => void;
    syncActiveSessionUI: () => void;
    flash: (text: string, error?: boolean) => void;
};

/** 会话状态读写：活动的「当前会话」与按 id 的查询（只读；写入仍由宿主负责）。 */
export type AIHostStatePort = {
    currentSession: () => any;
    sessionById: (id: string) => any;
    sessionList: () => any[];
};

/** 持久化出口：会话落盘与配置落盘（工厂只调用，不关心存储模式）。 */
export type AIHostPersistPort = {
    persistSessions: () => void;
    saveConfig: () => void;
};

/** 后端绑定集合（Wails 方法面）。宽口是刻意的：后端方法随 Go 侧演进，逐方法拆类型
 *  维护成本高于收益；真正需要窄口的模块（如 command-run-gate 的 backend）在自己文件里收窄。 */
export type AIHostBackendPort = any;
