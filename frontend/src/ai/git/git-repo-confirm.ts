// ai/git/git-repo-confirm.ts：执行前的逐仓确认表（仓库 / 分支 / 推送目标 / 提交信息）。
//
// 这是宿主受控执行的**最后一道用户确认**：界面上写清楚「哪个仓库、哪个分支、
// 推到哪个远端的哪个分支、要写什么提交信息」，用户可以逐仓改写提交信息。
// 确认之后宿主才按冻结计划调后端绑定执行；模型不参与这一步。

import {el} from '../../core/dom.ts';
import {createButton, createInput, createModal} from '../../core/ui/public.ts';
import type {GitRepoCommitMessages} from './git-repo-msg.ts';
import type {GitRepoPlan} from './git-repo-plan.ts';

export type GitRepoConfirmOptions = {
    plan: GitRepoPlan;
    messages: GitRepoCommitMessages;
};

export type GitRepoConfirmAnswer = {messages: GitRepoCommitMessages} | null;

/** 一行的展示数据（纯函数，便于测试断言）。 */
export type GitRepoConfirmRow = {
    name: string;
    branch: string;
    target: string;
    message: string;
    fileCount: number;
    files: string[];
};

export function gitRepoConfirmRows(plan: GitRepoPlan, messages: GitRepoCommitMessages): GitRepoConfirmRow[] {
    return plan.entries.map((entry) => ({
        name: entry.name,
        branch: entry.branch || '（未知）',
        target: entry.remote ? entry.remote + '/' + (entry.remoteBranch || entry.branch) : '（不推送）',
        message: String(messages[entry.candidateId] || ''),
        fileCount: (entry.commitPaths || []).length,
        files: [...(entry.commitPaths || [])],
    }));
}

function cell(text: string, width?: string): HTMLElement {
    const node = el('div', 'ai-git-repo-cell', text);
    node.style.flex = '1';
    node.style.minWidth = '0';
    node.style.wordBreak = 'break-all';
    if (width) node.style.width = width;
    return node;
}

/** 打开执行前确认表；返回逐仓提交信息（可改写），取消返回 null。 */
export function openGitRepoConfirmDialog(options: GitRepoConfirmOptions): Promise<GitRepoConfirmAnswer> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: GitRepoConfirmAnswer) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const rows = gitRepoConfirmRows(options.plan, options.messages);
        const inputs = new Map<string, HTMLInputElement>();
        const body = el('div', 'ai-git-repo-confirm');
        body.style.width = '560px';
        body.style.padding = '12px';
        body.style.display = 'flex';
        body.style.flexDirection = 'column';
        body.style.gap = '8px';
        body.append(el('p', '', '确认后由应用按下面这张表逐仓执行；未列出的仓库不会被提交或推送。'));
        for (const row of rows) {
            const line = el('div', 'ai-git-repo-confirm-row');
            line.style.display = 'flex';
            line.style.flexDirection = 'column';
            line.style.gap = '4px';
            line.style.padding = '8px';
            line.style.border = '1px solid var(--cadt-border, rgba(127,127,127,0.25))';
            line.style.borderRadius = '8px';
            const head = el('div', 'ai-git-repo-confirm-head');
            head.style.display = 'flex';
            head.style.gap = '8px';
            head.append(cell(row.name, '96px'), cell(row.branch, '120px'), cell(row.target, '160px'));
            const input = createInput({value: row.message, placeholder: '提交信息'});
            input.element.style.flex = '1';
            inputs.set(row.name, input.control);
            head.append(input.element);
            line.append(head);
            const files = el('div', 'ai-git-repo-confirm-files');
            files.style.opacity = '0.8';
            files.style.fontSize = '12px';
            files.textContent = row.fileCount
                ? '本次提交 ' + row.fileCount + ' 个文件：' + row.files.slice(0, 8).join('、') + (row.files.length > 8 ? ' 等' : '')
                : '本次不提交文件（只推送已有提交）';
            line.append(files);
            body.append(line);
        }
        let closeModal: (() => void) | null = null;
        const cancelButton = createButton({label: '取消', onClick: () => {
            finish(null);
            closeModal?.();
        }});
        const confirmButton = createButton({label: '开始执行', variant: 'primary', onClick: () => {
            const messages: GitRepoCommitMessages = {};
            for (const entry of options.plan.entries) {
                const input = inputs.get(entry.name);
                messages[entry.candidateId] = String(input ? input.value : '').trim() || rowMessage(entry.name, rows);
            }
            finish({messages});
            closeModal?.();
        }});
        const modal = createModal({
            id: 'ai-git-repo-confirm',
            mask: 'auto',
            ariaLabel: '确认本次 Git 执行',
            restoreFocus: true,
            onClose: () => finish(null),
        });
        closeModal = () => modal.close();
        modal.open({title: '确认本次 Git 执行', body: [body], footer: [cancelButton, confirmButton]});
    });
}

function rowMessage(name: string, rows: GitRepoConfirmRow[]): string {
    const row = rows.find((item) => item.name === name);
    return row ? row.message : '';
}
