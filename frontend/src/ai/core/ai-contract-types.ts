// ai-contract-types.ts：AI 域 deps 契约的横切基础类型（2026-12）。
//
// ## 为什么需要这个文件
// `src/ai/**` 下 157 个 `*Deps` 接口、2203 个字段，其中 1224 个是 `any`——接口在，但类型门
// 什么也保证不了（事故记录见 docs/finished-plans/frontend-any-debt.md §2：
// `deps.getConfig is not a function`）。
//
// 要按域收敛这些 any，但 `backend` / `el` / `flash` / `getConfig` 这类字段横跨所有域：
// 每个域各写一份类型，合并时必然冲突。所以横切概念必须先有**唯一一份**定义，五个并行切片
// 统一引用这里，而不是各自手写。
//
// ## 边界
// 只放类型，不放运行时代码；源头定义分散在各自模块，这里只做统一出口。
// 本文件**不改任何 `*Deps` 字段**——替换字段是各切片自己的事。
//
// ## 为什么 `SessionLike` / `AIConfig` 是 re-export 而不是在这里定义
// 它们各自的源头已经是真源（`normalizeSession` 的返回值 / 个性化模块的私有 interface），
// 在这里重写一份就是第二份真相，会随功能演进漂移。所以这里只转发。

/** 面板角标提示：第二参为 true 表示错误态（红色）。 */
export type AIFlash = (message: string, isError?: boolean) => void;

/**
 * 给模型看的路径口径。
 *
 * 注意这是**形状接口**，不是可以 import 的模块：`aiDisplayPath` / `aiDisplayRootLabel` /
 * `aiPathKey` / `aiProjectRoot` 是 ai-panel 闭包内的函数，宿主以 deps 注入；只有
 * `aiNormalizePath`（session/ai-session-scope.ts）与 `aiRelPath`（panel/pure-imports.ts）
 * 是模块导出。所以这里描述签名，不要去 import 它们。
 *
 * 参数一律 `unknown`（调用点传进来的可能是会话对象字段、IPC 返回值、用户输入），
 * 但**返回值全部是 string**——这 6 个函数都做了空值归一，不会返回 undefined。
 */
export interface AIPathHelpers {
    /** 归一化分隔符 / 去尾斜杠，不解析 .. —— session/ai-session-scope.ts 的 normalizePath */
    aiNormalizePath: (path: unknown) => string;
    /** 工作区内给相对路径，区外只留文件名（避免泄露盘符与目录结构） */
    aiDisplayPath: (value: unknown, root: unknown) => string;
    /** 根目录的末段名，无根时为 '(no workspace open)' */
    aiDisplayRootLabel: (root: unknown) => string;
    /** 当前生效的会话根；无根 / noWorkspace / 多工作区时返回 ''（绝不回落窗口工作区） */
    aiProjectRoot: (sessionOverride?: unknown) => string;
    /** panel/pure-imports.ts 的 aiRelPath */
    aiRelPath: (root: unknown, path: unknown) => string;
    /** 路径去尾斜杠 + 转小写，用作 Map 键 */
    aiPathKey: (path: unknown) => string;
}

// 会话的最小形状：源头是 normalizeSession 的返回值（不手写，避免第二份真相）。
export type {SessionLike} from '../session/ai-session-normalize.ts';
// AI 配置的最小面：源头是个性化设置模块的私有 interface（已提升为 export）。
export type {AIConfig} from './ai-personalization-ui.ts';
