// ai-patch-exec.ts：`propose_patch` 的执行体（预检 → 保存 .patch → 审批 → 应用 → 熔断记账）。
//
// 2026-12-03 从 ai-panel.js 的 `case 'propose_patch'` 整体迁出（157 行）。
//
// **留在宿主、不许跟着搬的两件事**：
//   ① `executeToolInner` 的插桩顺序（计划模式闸 → mcp__/plugin__ 旁路 → deny-only 兜底 →
//      查表 → 外部配置预载 → switch）——搬走会让权限判定的先后失效；
//   ② 审批卡本身的登记与渲染（`approval/` 的 requestPatchApproval / renderPatchApprovalBody）。
// 本模块只负责「一个补丁请求从参数到结果文本」的全流程，审批卡通过 deps 调用。
//
// 三条既有契约（改动按「行为变化」评审）：
//   · **计划模式 / dry_run 零副作用**：只走 PatchPreviewText（内存计划 + 预检），不生成 .patch、
//     不写 .cadt/patches、不弹审批卡——批准计划后才真正出补丁；
//   · **根按会话取**（会话根优先于窗口根）：预检 / 保存 / 应用同根，换标签后不会落到别的仓库；
//   · **熔断**：同一补丁（内容哈希）连续失败 3 次停手，确定性失败（PATCH_PARSE 等 retryable=no）
//     不计入计数——否则模型会照着「可重试」白试一轮。
// 熔断表随本模块自持（原宿主 `patchAttempts` Map），面板因此少一个跨域状态。
import {aiTextOf, aiScopeOf, AI_PATCH_LIMIT, AI_PATCH_MAX_ATTEMPTS} from '../core/ai-constants.ts';
import {patchErrorText, patchHashOf} from '../panel/pure-misc.ts';
import {patchErrorParts} from '../security/ai-patch-error.ts';
import {patchAllowApply, lastUserTextOf} from '../security/ai-patch-policy.ts';
import {normalizeWorktreeState} from './ai-worktree.ts';

type SessionLike = any;
type ToolMessageLike = any;
type PatchPreviewLike = {
    files?: Array<{status?: string; relPath?: string; reason?: string}>;
    added?: number;
    removed?: number;
    reused?: boolean;
    patchId?: string;
    patchPath?: string;
};

/** 补丁只用到后端的三条方法；缺哪条就按「当前版本不支持」返回可读错误。 */
export type AIPatchExecBackend = {
    PatchPreviewText?: (patchText: string, root: string) => Promise<PatchPreviewLike>;
    PatchSave?: (root: string, summary: string, patchText: string) => Promise<PatchPreviewLike>;
    PatchApply?: (planId: string, selected: string[], base: null, mode: string) => Promise<any>;
};

export type AIPatchExecDeps = {
    backend: AIPatchExecBackend;
    /** 会话根（会话根优先于窗口根；空串 = 没有工作区）。 */
    scopeRootOf: (session: SessionLike) => string;
    /** 弹补丁审批卡；返回 {approved, cancelled}。 */
    requestApproval: (
        session: SessionLike,
        toolMessage: ToolMessageLike,
        preview: PatchPreviewLike,
        allowApply: boolean,
    ) => Promise<{approved: boolean; cancelled?: boolean}>;
    /** 工具是否已被用户停止（审批 await 期间可能刚停）。 */
    toolHalted: (toolMessage: ToolMessageLike) => boolean;
    /** 重绘工具卡（应用前把状态改成 running）。 */
    refreshToolWrap: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    /** 记一条变更记录（面板的「变更」面板与持久化）。 */
    recordChange: (session: SessionLike, info: Record<string, any>) => void;
    /** 通知编辑器 / 预览「这个文件变了」。 */
    notifyFileChanged: (absPath: string) => void;
    joinPath: (...args: string[]) => string;
};

export type AIPatchExec = {
    execute: (input: any, ctx: any) => Promise<string>;
};

/**
 * 补丁应用结果文本（AI 面向）。`okTotal` = 预检可应用的文件总数：部分应用（partial /
 * 用户取消勾选冲突文件）时，未勾选的文件不在 PatchApply 结果里，但必须写进 unselected=，
 * 否则 AI 会以为那些文件也改过了（2026-11-18 真机事故）。
 */
export function patchResultText(res: any, extras?: {okTotal?: number | null; inWorktree?: boolean}): string {
    const statusFiles = (res && res.files) || [];
    const lines = ['【patch:result】mode=' + ((res && res.mode) || 'atomic') + ' applied=' + ((res && res.applied) || 0)
        + ' skipped=' + ((res && res.skipped) || 0) + ' added=' + ((res && res.added) || 0)
        + ' removed=' + ((res && res.removed) || 0)];
    for (const f of statusFiles) {
        const label = ({applied: '已应用', skipped: '已跳过', failed: '失败', notapplied: '未执行'} as Record<string, string>)[f.status] || f.status;
        lines.push(label + '：' + f.relPath + (f.reason ? '（' + f.reason + '）' : ''));
    }
    if (extras && extras.okTotal != null) {
        const handled = statusFiles.filter((f: any) => f.status === 'applied' || f.status === 'skipped'
            || f.status === 'failed' || f.status === 'notapplied').length;
        const unselected = Math.max(0, extras.okTotal - handled);
        if (unselected > 0) {
            lines[0] += ' unselected=' + unselected;
            lines.push('未勾选：' + unselected + ' 个文件不在本次应用中（预检冲突或用户取消勾选），文件保持原样'
                + (extras.inWorktree ? '、仍留在隔离区' : '') + '。');
        }
    }
    if (res && res.message) lines.push(res.message);
    return lines.join('\n');
}

export function createAIPatchExec(deps: AIPatchExecDeps): AIPatchExec {
    // 熔断表：patchHash -> {count, lastCode}。随模块自持，别把 Map 交回宿主。
    const attempts = new Map<string, {count: number; lastCode: string}>();

    async function execute(input: any, ctx: any): Promise<string> {
        if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('补丁工具缺少会话上下文');
        const patchText = aiTextOf(input.patch);
        const summary = aiTextOf(input.summary).trim() || '补丁';
        if (!patchText.trim()) {
            return patchErrorText('PATCH_EMPTY', '补丁内容为空：至少要有一个 @@ hunk', '', false);
        }
        if (patchText.length > AI_PATCH_LIMIT) {
            return patchErrorText('PATCH_LIMIT', '补丁超过 256 KB：请拆成 2–3 个补丁分批提交',
                '当前 ' + Math.round(patchText.length / 1024) + ' KB', false);
        }
        // 根按会话取（会话根优先于窗口根）：补丁落在会话所属仓库的 .cadt/patches，
        // 预检 / 应用也在同一根上做——否则换标签后补丁会落到别的仓库。
        const root = deps.scopeRootOf(ctx.session);
        if (!root) {
            return patchErrorText('PATCH_PATH_DENIED', '当前没有工作区范围：请先打开文件夹再生成补丁', '', false);
        }
        // 计划模式（或显式 dry_run）：只预检不落地——不生成 .patch、不写索引、不弹审批卡。
        // 计划模式的契约是「零副作用」，而 PatchSave 会写 .cadt/patches；这里改走
        // PatchPreviewText（仅内存计划 + 预检结果），批准计划后再真正出补丁。
        const dryRun = input.dry_run === true || !!(ctx.session && ctx.session.planMode === true);
        if (dryRun) {
            if (!deps.backend.PatchPreviewText) {
                return patchErrorText('PATCH_BACKEND', '当前版本不支持补丁预检，请重启应用', '', false);
            }
            let preview: PatchPreviewLike;
            try {
                preview = await deps.backend.PatchPreviewText(patchText, root);
            } catch (e) {
                const info = patchErrorParts(String((e && (e as Error).message) || e));
                return patchErrorText(info.code,
                    info.code === 'PATCH_PARSE' ? '补丁无法解析或路径不合法' : info.text,
                    info.code === 'PATCH_PARSE' ? String((e && (e as Error).message) || e) : '',
                    info.retryable);
            }
            const files = preview.files || [];
            const okFiles = files.filter((f) => f.status === 'ok');
            const dryLines = ['【patch:preview】dry_run=yes files=' + files.length + ' applicable=' + okFiles.length
                + ' added=' + (preview.added || 0) + ' removed=' + (preview.removed || 0)];
            for (const f of files) {
                dryLines.push((f.status === 'ok' ? '可应用' : '不可应用') + '：' + (f.relPath || '(路径未知)')
                    + (f.reason ? '（' + f.reason + '）' : ''));
            }
            dryLines.push('计划模式下只做预检：没有生成 .patch、没有写 .cadt/patches、没有改动任何文件；批准计划后再出补丁。');
            return dryLines.join('\n');
        }
        // 完全权限档不再拦补丁：补丁是可分享/可转交的交付物，与「直接改」并不冲突。
        // 默认仍优先 edit_file / write_file，但需要留一份可审阅、可分享的 patch 时随时可以出。
        // 熔断：同一补丁连续失败 3 次就停手
        const hash = patchHashOf(patchText);
        const attempt = attempts.get(hash) || {count: 0, lastCode: ''};
        if (attempt.count >= AI_PATCH_MAX_ATTEMPTS) {
            return patchErrorText('PATCH_GIVEUP', '同一补丁已连续失败 ' + attempt.count + ' 次（最近：'
                + (attempt.lastCode || '未知') + '），已停止自动重试',
                '请向用户说明失败原因，并改用 write_file / edit_file 逐文件修改，不要重复提交同一补丁。', false);
        }
        if (!deps.backend.PatchSave) {
            return patchErrorText('PATCH_BACKEND', '当前版本不支持补丁能力，请重启应用', '', false);
        }
        let preview: PatchPreviewLike;
        try {
            preview = await deps.backend.PatchSave(root, summary, patchText);
        } catch (e) {
            const msg = String((e && (e as Error).message) || e);
            // 还原后端错误码：确定性失败（空补丁/越界/超限）标 retryable=no，
            // 也不计入「同一补丁连续失败」的熔断计数——否则模型会照着"可重试"白试一轮
            const info = patchErrorParts(msg);
            attempt.lastCode = info.code;
            if (info.retryable) attempt.count += 1;
            attempts.set(hash, attempt);
            return patchErrorText(
                info.code,
                info.code === 'PATCH_PARSE' ? '补丁无法解析或路径不合法' : info.text,
                info.code === 'PATCH_PARSE' ? msg : '',
                info.retryable,
            );
        }
        const okFiles = (preview.files || []).filter((f) => f.status === 'ok');
        // 内容与库里已有补丁完全一致时后端直接复用（不新建文件）；告诉模型，
        // 免得它以为每次重试都产出了新补丁
        const reusedNote = preview.reused
            ? '（内容与已有补丁 ' + (preview.patchId || '') + ' 完全相同，已复用该补丁，未新建文件）'
            : '';
        if (!okFiles.length) {
            const first = (preview.files || []).find((f) => f.reason) || {};
            attempt.count += 1;
            attempt.lastCode = 'PATCH_HUNK_CONFLICT';
            attempts.set(hash, attempt);
            return patchErrorText('PATCH_HUNK_CONFLICT',
                '补丁已保存但没有任何文件可直接应用：' + (first.relPath || '') + (first.reason ? '（' + first.reason + '）' : ''),
                '建议重新 read_file 目标文件后重写对应 hunk；' + (preview.patchPath ? '补丁文件：' + preview.patchPath : ''),
                true);
        }
        // 隔离工作区开启时全档必弹：主根只读闸下 propose_patch 是唯一能写主根的通道，
        // 与 worktree_manage(export) 的回灌卡同一条红线
        const allowApply = patchAllowApply(
            input,
            aiScopeOf(ctx.session),
            lastUserTextOf(ctx.session && ctx.session.messages),
            !!(ctx.session && !ctx.session.parentSessionId && normalizeWorktreeState(ctx.session.worktree)),
        );
        if (!allowApply) {
            // 完全权限档默认走到这里：只产出可分享的 .patch，不弹审批卡打断流程
            const fullNote = input.apply === false
                ? ''
                : '（完全权限档：只产出文件、未弹审批卡；用户同意当场应用就再调一次本工具并带 apply:true 直接弹审批卡，或打开补丁视图点应用）';
            return '已生成补丁 ' + (preview.patchPath || '') + '（' + (preview.files || []).length + ' 文件 +'
                + preview.added + ' −' + preview.removed + '）' + reusedNote + fullNote + '\n'
                + '预检：' + okFiles.length + ' 个文件可应用。用户可打开该文件在补丁视图中应用。';
        }
        const decision = await deps.requestApproval(ctx.session, ctx.toolMessage, preview, allowApply);
        if (!decision.approved) {
            return decision.cancelled
                ? patchErrorText('PATCH_USER_DENIED', '用户停止了生成，补丁未应用', '补丁文件已保留：' + (preview.patchPath || ''), false)
                : patchErrorText('PATCH_USER_DENIED', '用户放弃了本次补丁，文件未修改', '补丁文件已保留：' + (preview.patchPath || ''), false);
        }
        // 停止之后不再落盘（同 run_command 的停止闸门）：审批 await 期间用户可能已按停止
        if (deps.toolHalted(ctx.toolMessage)) {
            return patchErrorText('PATCH_USER_DENIED', '用户停止了生成，补丁未应用', '补丁文件已保留：' + (preview.patchPath || ''), false);
        }
        // 应用能力单独校验：老版本可能只有 PatchSave 没有 PatchApply（此时已落盘的 .patch 仍可用）
        const applyFn = deps.backend.PatchApply;
        if (!applyFn) {
            return patchErrorText('PATCH_BACKEND', '当前版本不支持应用补丁，请重启应用', '', false);
        }
        const approvalRef = ctx.toolMessage.approval || {};
        const mode = approvalRef.mode === 'atomic' ? 'atomic' : 'partial';
        const selected = Array.isArray(approvalRef.selected) && approvalRef.selected.length
            ? approvalRef.selected
            : okFiles.map((f) => f.relPath);
        ctx.toolMessage.status = 'running';
        ctx.toolMessage.content = '正在应用补丁…';
        deps.refreshToolWrap(ctx.session, ctx.toolMessage);
        let result: any;
        try {
            result = await applyFn(approvalRef.planId, selected, null, mode);
        } catch (e) {
            const msg = String((e && (e as Error).message) || e);
            attempt.count += 1;
            attempt.lastCode = 'PATCH_APPLY_IO';
            attempts.set(hash, attempt);
            return patchErrorText('PATCH_APPLY_IO', '写入失败', msg, false);
        }
        if (ctx.toolMessage.approval) {
            ctx.toolMessage.approval.result = result;
            ctx.toolMessage.approval.state = 'approved';
        }
        for (const f of result.files || []) {
            if (f.status === 'applied') {
                deps.recordChange(ctx.session, {
                    path: deps.joinPath(root, f.relPath),
                    relPath: f.relPath,
                    tool: 'propose_patch',
                    added: f.added || 0,
                    removed: f.removed || 0,
                });
                deps.notifyFileChanged(deps.joinPath(root, f.relPath));
            }
        }
        if (result.code === 'PATCH_ROLLBACK_FAILED') {
            attempt.count += 1;
            attempt.lastCode = result.code;
            attempts.set(hash, attempt);
        } else if (result.applied > 0) {
            attempts.delete(hash);
        } else {
            attempt.count += 1;
            attempt.lastCode = result.code || 'PATCH_HUNK_CONFLICT';
            attempts.set(hash, attempt);
        }
        return (reusedNote ? reusedNote + '\n' : '') + patchResultText(result, {okTotal: okFiles.length});
    }

    return {execute};
}
