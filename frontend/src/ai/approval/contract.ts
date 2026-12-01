// contract.ts：审批域的契约层——纯类型与常量，**零运行时依赖**。
//
// 这一层的存在理由，取自四个开源项目的共同做法（codex / deepseek-harness / opencode / ZCode）：
// 模块先声明「我是谁、我要什么、我给什么」，实现再去依附它。ZCode 的 session-control 包
// 把 contract 单独成目录（含 CONTRACT.md 与 contract.test.ts），deepseek 则把每个能力
// （标题 / 持久化 / 投影）切成独立包，各有自己的契约。
//
// 我们原来的做法是反的：ai-panel 用 deps 对象把二十几个 getter 喂给模块，
// 模块因此永远依赖于宿主。这里的 contract 是倒过来的一头——
// **审批域自己定义它需要什么，宿主去实现 `ApprovalHost`**。
//
// 纪律（由 boundaries.test.mjs 强制）：
//   · 本文件不得 import 任何实现模块，不得出现 document / window / localStorage；
//   · 类型若要新增字段，先问它属于「契约」还是「某个实现的细节」。

/** 审批种类。与 normalizeApproval 的 kind 归一保持一致。 */
export type ApprovalKind = 'command' | 'read' | 'write' | 'delete' | 'action' | 'worktree' | 'orchestration';

/** 审批卡生命周期状态。 */
export type ApprovalState = 'pending' | 'approved' | 'denied' | 'cancelled' | 'failed';

/**
 * 「记住」粒度。这些值同时是 UI 上的按钮 key 与落盘字段，改名是破坏性变更。
 * 对象形态 {family, exact, projectFamily} 只在命令类审批的复选卡里出现。
 */
export type ApprovalRemember = '' | 'session' | 'always' | 'family' | 'pre' | 'auto' | 'project';

/** 危险度。medium 是缺省——未标注即按中等处理，宁可多问一次。 */
export type ApprovalRisk = 'low' | 'medium' | 'high';

/**
 * 一次「记住」决策要落下的动作。
 *
 * 关键约定：**这里只描述「该落什么」，不执行**。真正的写入（addCommandApprovalRule /
 * addProjectRule / saveAIConfig）由宿主完成。这样规则本身可以单测，而不必搭一整套宿主。
 */
export type RememberAction =
    /** 会话级命令授权（同一 cwd 内免再问）。 */
    | {scope: 'session'; target: 'command'; mode: 'family'; signature: string; cwd: string}
    | {scope: 'session'; target: 'command'; mode: 'exact'; command: string; cwd: string}
    /** 项目级命令授权（写进项目权限规则，跨会话生效）。 */
    | {scope: 'project'; target: 'command'; signature: string}
    /** 读根授权：会话级 / 全局 / 项目，三者互斥。 */
    | {scope: 'session'; target: 'readRoot'; rootDir: string}
    | {scope: 'config'; target: 'readRoot'; rootDir: string}
    | {scope: 'project'; target: 'readRoot'; rootDir: string}
    /** 写路径授权：全局 / 会话级 / 项目规则。 */
    | {scope: 'config'; target: 'writePath'; path: string}
    | {scope: 'session'; target: 'writePath'; path: string}
    | {scope: 'project'; target: 'writePath'; relPath: string}
    /** 动作审批的三类会话级「记住」（都不落全局 / 项目规则）。 */
    | {scope: 'session'; target: 'browserScript'; scriptHash: string}
    | {scope: 'session'; target: 'compactAlways'}
    | {scope: 'session'; target: 'browserOrigin'; origin: string};

/** planRemember 的产物：一串动作 + 回填到审批对象的字段。 */
export interface RememberPlan {
    /** 要落下的授权动作（顺序即执行顺序，宿主按序处理）。 */
    actions: RememberAction[];
    /** 回填 `approval.remember`——UI 据此显示「已记住」的粒度。 */
    remember: ApprovalRemember | 'family';
    /** 删除卡上的「彻底删除」标记。 */
    permanent: boolean;
}

/**
 * 宿主必须提供的能力（依赖倒置的宿主一侧）。
 *
 * 注意这里**没有** renderSessionList / flash 之类——那是表现层副作用，属于宿主内部，
 * 不该出现在契约里。契约只描述「审批域需要外界做什么」。
 */
export interface ApprovalHost {
    addSessionCommandRule(rule: {mode: 'family'; signature: string; cwd: string} | {mode: 'exact'; command: string; cwd: string}): void;
    addProjectRule(kind: 'command' | 'read' | 'write', behavior: 'allow', subject: string): Promise<boolean>;
    addSessionReadRoot(rootDir: string): void;
    addConfigReadRoot(rootDir: string): void;
    addConfigWritePath(path: string): void;
    addSessionWritePath(path: string): void;
    rememberBrowserScript(scriptHash: string): void;
    rememberCompactAlways(): void;
    rememberBrowserOrigin(origin: string): void;
}

/** 创建审批域时注入的宿主实现（当前只用于 remember 执行，后续批次扩展）。 */
export interface ApprovalDeps {
    host: ApprovalHost;
}
