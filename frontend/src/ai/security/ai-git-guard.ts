// ai-git-guard.ts：AI 起进程前的 Git 守卫闸（run_command / background_command 共用）。
//
// 规则真源不在这里——是随版本内嵌的 `tools/hooks/git-guard.mjs`（与 WorkBuddy / Claude Code /
// Cursor / ZCode 四个 harness 挂的同一份脚本）。本模块只负责：把「命令 + 工作目录 + 会话根」
// 交给 Go 侧的 gitguard 引擎、把结论翻译成工具返回值、以及**在没有结论时拒绝执行**。
//
// 三条口径（改动按行为变化评审）：
//   ① **启用即硬闸**：Go 侧报「守卫不可用」（缺 Node / 脚本坏 / 超时 / 异常退出）时命令不许起进程。
//      把「判不出」当「放行」，等于给绕过留了个默认开关。
//   ② 审批通过 ≠ 放行：这道闸在审批**之后**、起进程之前，用户点了同意也照样拦——
//      AGENTS.md 把整文件回退列为硬规则，不是「需要人判断」的事。
//   ③ 守卫没告诉我们的事不编造：返回文本只转述 verdict 里的固定类别与清理过的诊断，
//      不回显命令原文，也不拼 stderr 全文（原文里可能含令牌与整段内联脚本）。
import type {Backend} from '../../types/backend.ts';

/** 守卫结论（internal/gitguard 的 Verdict；绑定面类型是 unknown，这里按实际消费字段收窄）。 */
export type GitGuardVerdict = {
    allowed?: boolean;
    action?: string;
    category?: string;
    message?: string;
    root?: string;
    node?: string;
    elapsedMs?: number;
};

export type GitGuardOutcome = {
    /** true = 可以继续起进程；false = 命令未执行，text 是给模型与用户看的说明。 */
    proceed: boolean;
    text?: string;
    /** 留痕状态覆盖（ai-tool-round 用它写操作记录）。 */
    status?: string;
};

export type GitGuardRequest = {
    cwd: string;
    sessionRoot: string;
    toolName: string;
    command: string;
};

// 宿主未提供绑定 / 返回空值时的口径：本构建没有守卫能力（浏览器 mock、旧后端），
// 不阻断命令。真正「配置了守卫但跑不起来」由 Go 侧返回 unavailable，走拒绝分支。

/**
 * 起进程前问一次守卫。
 *
 * `backend.GitGuardCheck` 缺失或返回空值 → 放行（该宿主没有这道闸）；
 * 调用抛错 / 返回 allowed=false → 拒绝，并给出可直接转述的说明。
 */
export async function checkGitGuard(
    backend: Pick<Backend, 'GitGuardCheck'> | Record<string, unknown>,
    req: GitGuardRequest,
): Promise<GitGuardOutcome> {
    const call = (backend as {GitGuardCheck?: (a: string, b: string, c: string, d: string) => Promise<unknown>}).GitGuardCheck;
    if (typeof call !== 'function') return {proceed: true};
    let verdict: GitGuardVerdict | null | undefined;
    try {
        verdict = (await call.call(backend, req.cwd, req.sessionRoot, req.toolName, req.command)) as GitGuardVerdict | null;
    } catch (e) {
        return {proceed: false, status: 'guard-unavailable', text: denyText('Git 守卫无法判定（' + reasonOf(e) + '）：命令未执行。')};
    }
    if (verdict == null) return {proceed: true};
    if (verdict.allowed === true) return {proceed: true};
    const blocked = verdict.action === 'blocked';
    const body = String(verdict.message || '').trim()
        || denyText('Git 守卫拒绝了这条命令（' + (verdict.category || 'unknown') + '）：命令未执行。');
    return {
        proceed: false,
        status: blocked ? 'guard-blocked' : 'guard-unavailable',
        text: body + (blocked ? notForSale(verdict.root) : ''),
    };
}

// 拦截文案补一句「这不是可以商量的事」：模型拿到纯拒绝时的常见下一步是换个写法再试
// （`git checkout` 不行就 `git restore`、再不行就 `bash -c` 包一层），把边界写清楚才会停下来。
function notForSale(root?: string): string {
    const where = root ? '（已启用的仓库根：' + root + '）' : '';
    return '\n这条边界来自用户本机配置' + where + '，模型无法关闭也无需重试别的写法；'
        + '确需回退，请让用户本人在终端执行，或由用户在 config.json 的 gitGuard.roots 里移除该根。';
}

function denyText(text: string): string {
    return text + '\n本次没有拉起进程，命令的任何副作用都没有发生。';
}

function reasonOf(e: unknown): string {
    const raw = String((e as {message?: string})?.message || e || '未知错误');
    return raw.replace(/\s+/g, ' ').trim().slice(0, 160);
}
