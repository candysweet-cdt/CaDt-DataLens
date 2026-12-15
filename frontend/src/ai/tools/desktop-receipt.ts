// desktop-receipt.ts：读 Go 桌面执行器的统一执行回执（tools/desktop-probe/engine/receipt.go），
// 回答「这次调用算不算失败、属于哪一类、动作发出去了没有」。
//
// 前端据此统一失败表达：执行器报错时带上类别的 tool:error 前缀（ai-tool-failure-guard），熔断、
// 重复检测与放弃指引才看得见——此前 isError 在附图链路里被丢弃，「没找到目标」会被当成成功清零。
//
// 两种回执形态：
//   · 文本行：结果最后一行 [state=<状态> code=<类别> sent=<是否发出>]（Act / Batch 以外的工具）；
//   · 逐步 JSON：Act / Batch 的结果是步骤数组，从各步的 state 与最后一步的 error 里读。
// 状态：accepted / verified 是成功；not_sent 没有发出动作；result_unknown 已发出但结果不明；
// partial 批次执行了一部分；blocked 被保护机制拦下。

export type DesktopOutcome = {state: string; code: string; sent: boolean};

const RECEIPT_LINE = /^\[state=([a-z_]+) code=([a-z_]+) sent=(true|false)\]$/;
const SETTLED = new Set(['accepted', 'verified']);

/** 结果末尾的回执行。只认最后一行；认不出（用户自备的桌面服务、文本被截断）返回 null。 */
export function parseDesktopReceipt(text: unknown): DesktopOutcome | null {
    const lines = String(text == null ? '' : text).trimEnd().split('\n');
    const match = RECEIPT_LINE.exec(lines[lines.length - 1].trim());
    return match ? {state: match[1], code: match[2], sent: match[3] === 'true'} : null;
}

/** Act / Batch 失败结果的结局：有任何一步结果不明就是结果不明；前面有步骤已执行就是部分完成。 */
export function desktopBatchOutcome(text: unknown): DesktopOutcome | null {
    let steps: unknown;
    try {
        const parsed = JSON.parse(String(text == null ? '' : text).split('\n', 1)[0]);
        steps = Array.isArray(parsed) ? parsed : (parsed as {steps?: unknown} | null)?.steps;
    } catch {
        return null; // 普通参数错误只有文本，不是逐步回执。
    }
    if (!Array.isArray(steps) || !steps.length) return null;
    const code = (step: unknown) => String((step as {error?: unknown} | null)?.error || '');
    let executed = false;
    for (const step of steps) {
        const state = String((step as {state?: unknown} | null)?.state || '');
        if (state === 'unconfirmed' || state === 'sent_unverified') return {state: 'result_unknown', code: 'result_unknown', sent: true};
        if (state === 'accepted' || state === 'verified') executed = true;
    }
    const last = code(steps[steps.length - 1]) || 'precondition_failed';
    return executed
        ? {state: 'partial', code: last, sent: true}
        : {state: 'not_sent', code: last, sent: false};
}

/** 这次调用的结局：成功，或认不出回执且没有报错时为 null。 */
export function desktopOutcomeOf(tool: unknown, detail: {text?: unknown; isError?: boolean} | null | undefined): DesktopOutcome | null {
    const failed = !!(detail && detail.isError);
    if (tool === 'Act' || tool === 'Batch') {
        if (!failed) return null;
        // 没跑起来的纯文本错误带文本行回执；逐步 JSON 从步骤里读；两者都不是（比如被截断）时按结果不明处理。
        const receipt = parseDesktopReceipt(detail && detail.text);
        if (receipt) return SETTLED.has(receipt.state) ? null : receipt;
        return desktopBatchOutcome(detail && detail.text) || {state: 'result_unknown', code: 'unknown', sent: true};
    }
    const receipt = parseDesktopReceipt(detail && detail.text);
    if (receipt) return SETTLED.has(receipt.state) ? null : receipt;
    return failed ? {state: 'not_sent', code: 'unknown', sent: false} : null;
}

/** 改了再试是否安全：没发出去的可以；已发出结果不明的只能只读核实；被保护机制拦下的要等或换做法。 */
export function desktopRetryable(outcome: DesktopOutcome): boolean {
    return outcome.state === 'not_sent' && !['input_changed','stopped','app_blocked'].includes(outcome.code);
}
