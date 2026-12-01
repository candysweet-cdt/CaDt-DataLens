// index.ts：审批域的唯一对外出口（publicEntrypoints）。
//
// 与 ZCode 的 `module.ts` 同构：模块声明自己只通过这几个符号对外，
// 内部文件（contract / remember-plan）不直接被人 import。
// 由 boundaries.test.mjs 强制——`approval/` 之外只许 import 本文件。

export type {
    ApprovalKind,
    ApprovalState,
    ApprovalRemember,
    ApprovalRisk,
    RememberAction,
    RememberPlan,
    ApprovalHost,
    ApprovalDeps,
} from './contract.ts';

export {planRemember} from './remember-plan.ts';
export type {RememberInput} from './remember-plan.ts';
