// ai/git/git-repo-result.ts：执行后的结构化逐仓结果表（仓库 / 本地提交 / 推送结果 / 可用操作）。
//
// 结果全部来自宿主调后端绑定拿到的**真实 Git 回执**，不是模型自述。
// 失败仓库可以单独重试：**只重试推送**，不重复提交、不回滚已成功的仓库。
// 远端结果待核实的行会明确标出来——此时不能盲目重推。

import {el} from '../../core/dom.ts';
import {createButton, createModal} from '../../core/ui/public.ts';
import type {GitRepoOutcome} from './git-repo-exec.ts';
import type {GitRepoPlan} from './git-repo-plan.ts';

export type GitRepoResultRow = {
    name: string;
    commitText: string;
    pushText: string;
    actionText: string;
    outcome?: GitRepoOutcome;
    /** 能否重试推送（推送失败或远端待核实，且本次确实提交过）。 */
    retryable: boolean;
};

export type GitRepoResultOptions = {
    plan: GitRepoPlan;
    outcomes: GitRepoOutcome[];
    /** 候选全集（含未选中的仓库）；缺省只列已执行的仓库。 */
    candidates?: {id: string; name: string}[];
    /** 重试推送：返回新的 outcome（null = 不重试）。 */
    onRetry?: (outcome: GitRepoOutcome) => Promise<GitRepoOutcome | null>;
};

function shortSha(sha: string | undefined): string {
    const text = String(sha || '').trim();
    if (!text) return '';
    return text.slice(0, 8);
};

function commitTextOf(outcome: GitRepoOutcome): string {
    const commit = outcome.commit;
    if (commit.status === 'done') {
        const sha = shortSha(commit.sha || commit.head);
        const extra = commit.uncommitted && commit.uncommitted.length
            ? '（另有 ' + commit.uncommitted.length + ' 个改动未提交）'
            : '';
        return (sha ? '已创建提交 ' + sha : '已创建提交') + extra;
    }
    if (commit.status === 'failed') return '提交失败：' + (commit.output || '');
    if (commit.status === 'needs-confirmation') return '提交前需要确认：' + (commit.output || '');
    if (commit.status === 'skipped') return '未提交';
    return '未知';
};

function pushTextOf(outcome: GitRepoOutcome): string {
    const push = outcome.push;
    const target = push.remote ? push.remote + '/' + (push.branch || '') : '';
    if (push.status === 'done') {
        const head = push.remoteHeadKnown && push.remoteHead ? '（远端 ' + shortSha(push.remoteHead) + '）' : '';
        return (target ? '已推送到 ' + target : '已推送') + head;
    }
    if (push.status === 'failed') {
        const pending = outcome.pendingVerification ? '，远端结果待核实' : '';
        return '推送失败：' + (push.output || '') + pending;
    }
    if (push.status === 'needs-confirmation') return '推送前需要确认：' + (push.output || '');
    if (push.status === 'skipped') return push.output || '未推送';
    return '未知';
};

/** 结果行（纯函数，便于测试断言）。 */
export function gitRepoResultRows(options: GitRepoResultOptions): GitRepoResultRow[] {
    const rows: GitRepoResultRow[] = [];
    const executed = new Set(options.outcomes.map((item) => item.candidateId));
    for (const outcome of options.outcomes) {
        const retryable = outcome.commit.status === 'done'
            && (outcome.push.status === 'failed' || outcome.pendingVerification === true);
        const actionText = outcome.state === 'done'
            ? '已完成，不再自动重跑'
            : retryable
                ? '可只重试推送（不重复提交）'
                : '需人工处理';
        rows.push({
            name: outcome.name,
            commitText: commitTextOf(outcome),
            pushText: pushTextOf(outcome),
            actionText,
            outcome,
            retryable,
        });
    }
    for (const candidate of options.candidates || []) {
        if (executed.has(candidate.id)) continue;
        rows.push({
            name: candidate.name,
            commitText: '未选中',
            pushText: '未执行',
            actionText: '无',
            retryable: false,
        });
    }
    return rows;
};

function cell(text: string, width?: string): HTMLElement {
    const node = el('div', 'ai-git-repo-cell', text);
    node.style.flex = '1';
    node.style.minWidth = '0';
    node.style.wordBreak = 'break-all';
    if (width) node.style.width = width;
    return node;
};

/** 打开逐仓结果表；关闭即结束（重试在表内逐仓进行）。 */
export function openGitRepoResultDialog(options: GitRepoResultOptions): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
        };
        const body = el('div', 'ai-git-repo-result');
        body.style.width = '620px';
        body.style.padding = '12px';
        body.style.display = 'flex';
        body.style.flexDirection = 'column';
        body.style.gap = '8px';
        const header = el('div', 'ai-git-repo-result-row ai-git-repo-result-header');
        header.style.display = 'flex';
        header.style.gap = '8px';
        header.append(cell('仓库', '96px'), cell('本地提交', '180px'), cell('推送结果', '200px'), cell('可用操作', '120px'));

        const renderRows = () => {
            for (const line of Array.from(body.querySelectorAll('.ai-git-repo-result-row'))) {
                if (line !== header) line.remove();
            }
            for (const row of gitRepoResultRows(options)) {
                const line = el('div', 'ai-git-repo-result-row');
                line.style.display = 'flex';
                line.style.gap = '8px';
                line.style.alignItems = 'center';
                line.append(cell(row.name, '96px'), cell(row.commitText, '180px'), cell(row.pushText, '200px'));
                const action = el('div', 'ai-git-repo-result-action');
                action.style.flex = '1';
                action.style.minWidth = '0';
                action.textContent = row.actionText;
                const outcome = row.outcome;
                if (row.retryable && options.onRetry && outcome) {
                    const retryButton = createButton({label: '只重试推送', onClick: async () => {
                        retryButton.disabled = true;
                        action.textContent = '重试中…';
                        try {
                            const next = await options.onRetry!(outcome);
                            if (next) {
                                const index = options.outcomes.findIndex((item) => item.candidateId === next.candidateId);
                                if (index >= 0) options.outcomes[index] = next;
                            }
                        } finally {
                            retryButton.disabled = false;
                        }
                        renderRows();
                    }});
                    action.replaceChildren(retryButton);
                }
                line.append(action);
                body.append(line);
            }
        };

        body.append(header);
        renderRows();
        let closeModal: (() => void) | null = null;
        const closeButton = createButton({label: '关闭', variant: 'primary', onClick: () => {
            finish();
            closeModal?.();
        }});
        const modal = createModal({
            id: 'ai-git-repo-result',
            mask: 'auto',
            ariaLabel: '本次 Git 执行结果',
            restoreFocus: true,
            onClose: () => finish(),
        });
        closeModal = () => modal.close();
        modal.open({title: '本次 Git 执行结果', body: [body], footer: [closeButton]});
    });
}