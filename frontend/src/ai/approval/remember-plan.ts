// remember-plan.ts：审批「记住」策略——纯函数，输入审批状态，输出该落哪些授权。
//
// 从 ai-panel.js 的 decideApproval（192 行）里分离出来的**决策部分**。原来那 192 行里
// 混着四件事：决策、执行（写规则 / 落盘）、文案、审计。这里只做第一件。
//
// 为什么值得单独成包（而不是留在大文件里）：
//   · 这些规则是安全策略——「危险命令只执行一次、不落长期放行」「删除不提供记住」
//     「动作审批的记住只在本会话有效」，每一条背后都是真实事故或审查结论。
//     它们应该能被独立测试，而不是靠「在有 137 个状态的闭包里跑一遍」来验证。
//   · 纯函数意味着可以穷举：6 种 kind × 4 种 remember × 3 种危险态。
//
// 纪律：本文件只 import 纯函数模块（L0），不碰宿主、不碰 DOM、不写任何存储。

import {commandFamilySignature} from '../security/ai-command-rules.ts';
import {writeRuleSubject} from '../security/ai-permissions.ts';
import type {ApprovalKind, ApprovalRemember, RememberAction, RememberPlan} from './contract.ts';

/** planRemember 的输入：调用方把审批对象摊平成这些字段。 */
export interface RememberInput {
    kind: ApprovalKind;
    approved: boolean;
    /** 用户点的是哪个「记住」按钮；对象形态只出现在命令类复选卡。 */
    remember: ApprovalRemember | {family?: boolean; exact?: boolean; projectFamily?: boolean} | null;
    /** 危险命令只执行一次：不落任何长期放行规则，项目规则也压不过它。 */
    singleUse: boolean;
    dangerous: boolean;
    command: string;
    cwd: string;
    path: string;
    relPath: string;
    rootDir: string;
    actionName: string;
    scriptHash: string;
    rememberPayload: string;
    /** 删除卡：是否彻底删除（不进回收站）。 */
    permanent: boolean;
    /** 删除卡上用户勾选的「彻底删除」（extra.permanent）。 */
    extraPermanent: boolean;
    /** 有没有会话可挂（会话级授权必须挂在某个会话上）。 */
    hasSession: boolean;
}

function baseInput(input: Partial<RememberInput>): RememberInput {
    return {
        kind: 'write',
        approved: false,
        remember: '',
        singleUse: false,
        dangerous: false,
        command: '',
        cwd: '',
        path: '',
        relPath: '',
        rootDir: '',
        actionName: '',
        scriptHash: '',
        rememberPayload: '',
        permanent: false,
        extraPermanent: false,
        hasSession: false,
        ...input,
    };
}

/** project 规则的命令主题：family 签名 + ': *'（无空格），与 addProjectRule 既有口径一致。 */
function projectCommandSubject(signature: string): string {
    return signature + ':*';
}

/**
 * 计算「这次批准该记住什么」。
 *
 * 返回值是**描述**，不是执行结果：宿主拿到 actions 后自己写规则 / 落盘 / 提示。
 * 这样同一条策略既能在单测里断言，也能在真实宿主里跑。
 */
export function planRemember(raw: Partial<RememberInput>): RememberPlan {
    const input = baseInput(raw);
    const actions: RememberAction[] = [];
    let remember: ApprovalRemember | 'family' = input.remember as ApprovalRemember;
    let permanent = input.permanent || input.extraPermanent;

    // 命令类：remember 一律先清空，再由下面的分支决定回填什么。
    // 这一条很关键——命令卡的「记住」是复选对象，不能把对象直接写进落盘字段。
    if (input.kind === 'command') {
        remember = '';
        const wants = input.remember && typeof input.remember === 'object'
            ? input.remember
            : null;
        // 危险命令（singleUse）不落任何长期规则：这条压过用户勾选的项目级记住。
        const canPersist = input.approved && !input.singleUse && !input.dangerous;
        if (canPersist && wants) {
            const family = commandFamilySignature(input.command);
            if (family && wants.family) {
                actions.push({
                    scope: 'session', target: 'command', mode: 'family',
                    signature: family.signature, cwd: input.cwd,
                });
                remember = 'family';
            } else if (wants.exact) {
                actions.push({
                    scope: 'session', target: 'command', mode: 'exact',
                    command: input.command, cwd: input.cwd,
                });
                remember = 'session';
            }
            // 项目级记住是独立判断（不在 else 链里）：用户可能同时勾「本会话」与「本项目」。
            if (family && wants.projectFamily && input.hasSession) {
                actions.push({
                    scope: 'project', target: 'command',
                    signature: projectCommandSubject(family.signature),
                });
            }
        } else if (canPersist && input.remember === 'session') {
            actions.push({
                scope: 'session', target: 'command', mode: 'exact',
                command: input.command, cwd: input.cwd,
            });
            remember = 'session';
        }
        return {actions, remember, permanent};
    }

    if (input.kind === 'read') {
        // 读授权的「记住」是目录粒度（rootDir），进已批准读根，不是写路径。
        if (input.approved && input.rootDir) {
            if (input.remember === 'session' && input.hasSession) {
                actions.push({scope: 'session', target: 'readRoot', rootDir: input.rootDir});
            } else if (input.remember === 'always') {
                actions.push({scope: 'config', target: 'readRoot', rootDir: input.rootDir});
            } else if (input.remember === 'project') {
                actions.push({
                    scope: 'project', target: 'readRoot',
                    rootDir: writeRuleSubject(input.rootDir) + '/**',
                });
            }
        }
        return {actions, remember, permanent};
    }

    if (input.kind === 'action') {
        // 动作审批默认一次性授权；两类「记住」例外，都**仅本会话有效**，不落全局 / 项目。
        if (input.approved && input.remember === 'session' && input.hasSession) {
            if (input.scriptHash) {
                actions.push({scope: 'session', target: 'browserScript', scriptHash: input.scriptHash});
                remember = 'session';
            } else if (input.actionName === 'compact_session') {
                actions.push({scope: 'session', target: 'compactAlways'});
                remember = 'session';
            } else if (input.actionName === 'browser_act' && input.rememberPayload) {
                actions.push({scope: 'session', target: 'browserOrigin', origin: input.rememberPayload});
                remember = 'session';
            }
        }
        return {actions, remember, permanent};
    }

    if (input.kind === 'delete') {
        // 删除不提供「记住」：授权写 ≠ 授权删，风险合成之外的删除每次必问。
        remember = '';
        permanent = input.permanent || input.extraPermanent;
        return {actions, remember, permanent};
    }

    // 写文件路径（含 worktree / orchestration 落到这里——既有行为原样保留：
    // 它们的卡不提供 remember 按钮时 remember 为 ''，因此不命中任何分支、无动作）。
    if (input.approved && input.remember === 'always') {
        actions.push({scope: 'config', target: 'writePath', path: input.path});
    } else if (input.approved && input.remember === 'session' && input.hasSession) {
        actions.push({scope: 'session', target: 'writePath', path: input.path});
    } else if (input.approved && input.remember === 'project' && input.relPath) {
        actions.push({scope: 'project', target: 'writePath', relPath: input.relPath});
    }
    return {actions, remember, permanent};
}
