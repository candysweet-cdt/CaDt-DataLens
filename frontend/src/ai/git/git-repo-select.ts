// ai/git/git-repo-select.ts：快捷 Git 的仓库选择弹窗与推送目标点选（专用控件，不改通用 ask_user 协议）。
//
// 为什么不用通用问卷：通用问卷每题只保留 8 个选项，仓库超过 8 个会被截断。
// 这里用 createCheckbox / createModal / createButton 组合出专用界面，候选数量不受问卷限制。
// 取消 / 空选 / 关闭 / 超时都只返回 null——调用方据此不执行任何仓库操作、不发模型消息。
//
// 推送目标也走同一套壳：**从远端列表点选远端、从分支列表点选目标分支**
// （createSelect + createInput 组合，不用原生 prompt / confirm / alert）。
// 远端只有名字没有地址，因此界面与回执里都不会出现凭据。

import {el} from '../../core/dom.ts';
import {createButton, createCheckbox, createInput, createModal, createSelect} from '../../core/ui/public.ts';
import type {GitRepoCandidate, GitShortcutAction} from './git-repo-candidates.ts';

export type GitRepoSelection = {candidateIds: string[]};

export type GitRepoSelectorOptions = {
    action: GitShortcutAction;
    candidates: GitRepoCandidate[];
    preselected: string[];
    /** 等待超时（毫秒）；超时等价于取消。 */
    timeoutMs?: number;
};

const TITLE_BY_ACTION: Record<GitShortcutAction, string> = {
    'commit': '本次要提交哪些仓库？',
    'push': '本次要推送哪些仓库？',
    'commit-push': '本次要提交并推送哪些仓库？',
    'pull': '本次要拉取哪些仓库？',
};

const CONFIRM_BY_ACTION: Record<GitShortcutAction, string> = {
    'commit': '提交所选仓库',
    'push': '推送所选仓库',
    'commit-push': '提交并推送所选仓库',
    'pull': '拉取所选仓库',
};

const DEFAULT_TIMEOUT_MS = 120000;

/** 目标说明：分支 → 远端 / 目标分支（只有远端名，没有地址，也就没有凭据）。 */
export function gitRepoTargetText(candidate: GitRepoCandidate): string {
    const target = candidate.target;
    if (!candidate.available) return target.reason || '不可选';
    if (!target.branch) return '尚无分支';
    if (target.state === 'needs-target') return target.branch + ' → ' + (target.reason || '需选择推送目标');
    if (!target.remote) return target.branch + ' → （无上游）';
    return target.branch + ' → ' + target.remote + '/' + (target.remoteBranch || target.branch);
}

/** 待推状态：不可核实时显示「未知」，不当作 0。 */
export function gitRepoPendingText(candidate: GitRepoCandidate, action: GitShortcutAction): string {
    if (!candidate.available) return '不可选';
    if (action === 'commit') return '';
    const pending = candidate.target.pending;
    if (pending === null) return '待推数量未知';
    if (pending === 0) return '无需推送';
    return '待推 ' + pending + ' 个提交';
}

function rowLayout(node: HTMLElement, flex?: string) {
    node.style.display = flex || 'flex';
    node.style.alignItems = 'center';
    node.style.gap = '8px';
    node.style.padding = '8px';
    node.style.borderRadius = '8px';
}

/** 打开仓库选择弹窗；返回本次勾选的候选 ID，取消 / 超时 / 关闭返回 null。 */
export function openGitRepoSelector(options: GitRepoSelectorOptions): Promise<GitRepoSelection | null> {
    return new Promise((resolve) => {
        const candidates = options.candidates || [];
        const selected = new Set((options.preselected || []).filter((id) => candidates.some((item) => item.id === id)));
        let settled = false;
        let timer: number | undefined;
        const finish = (value: GitRepoSelection | null) => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) window.clearTimeout(timer);
            resolve(value);
        };

        const count = el('span', '', '已选择 ' + selected.size + ' 个仓库');
        count.style.marginRight = 'auto';
        // 关闭动作统一走 closeModal：取消 / 确认都要把弹窗收掉（onClose 里 finish 幂等）。
        let closeModal: (() => void) | null = null;
        const cancelButton = createButton({label: '取消', onClick: () => {
            finish(null);
            closeModal?.();
        }});
        const confirmButton = createButton({label: CONFIRM_BY_ACTION[options.action] || '确认', variant: 'primary'});

        const body = el('div', 'ai-git-repo-select');
        body.style.width = '504px';
        body.style.padding = '12px';
        const intro = el('p', '', '只处理本次勾选的仓库；未勾选的仓库不会被提交或推送。');
        intro.style.margin = '0 0 8px';
        const list = el('div', 'ai-git-repo-select-list');
        list.style.maxHeight = '320px';
        list.style.overflowY = 'auto';
        list.style.display = 'flex';
        list.style.flexDirection = 'column';
        list.style.gap = '8px';
        body.append(intro, list);

        const refresh = () => {
            count.textContent = '已选择 ' + selected.size + ' 个仓库';
            confirmButton.disabled = selected.size === 0;
        };

        for (const candidate of candidates) {
            const row = el('div', 'ai-git-repo-select-row');
            rowLayout(row);
            row.style.border = '1px solid transparent';
            const box = createCheckbox({checked: selected.has(candidate.id), disabled: !candidate.available, attrs: {'aria-label': '选择仓库 ' + candidate.name}});
            // 复选框的点击（含 label 转发给 input 的那次）不再冒泡到整行，避免一次点击切换两次。
            box.element.addEventListener('click', (event) => event.stopPropagation());
            box.control.addEventListener('change', () => {
                if (box.control.checked) selected.add(candidate.id);
                else selected.delete(candidate.id);
                refresh();
            });
            const middle = el('div', 'ai-git-repo-select-info');
            middle.style.flex = '1';
            middle.style.minWidth = '0';
            const nameLine = el('div', 'ai-git-repo-select-name');
            nameLine.append(el('strong', '', candidate.name));
            if (candidate.aliases.length > 1) nameLine.append(el('span', '', ' / ' + candidate.aliases.join(' / ')));
            const metaLine = el('div', 'ai-git-repo-select-meta');
            metaLine.style.opacity = '0.85';
            metaLine.textContent = gitRepoTargetText(candidate);
            middle.append(nameLine, metaLine);
            const state = el('div', 'ai-git-repo-select-state');
            state.style.whiteSpace = 'nowrap';
            state.style.opacity = '0.85';
            const pendingText = gitRepoPendingText(candidate, options.action);
            state.textContent = pendingText || (candidate.note || '');
            row.append(box.element, middle, state);
            row.addEventListener('click', () => {
                if (!candidate.available) return;
                if (selected.has(candidate.id)) selected.delete(candidate.id);
                else selected.add(candidate.id);
                box.control.checked = selected.has(candidate.id);
                row.style.borderColor = selected.has(candidate.id) ? 'currentColor' : 'transparent';
                refresh();
            });
            list.appendChild(row);
        }

        confirmButton.addEventListener('click', () => {
            if (!selected.size) return;
            finish({candidateIds: candidates.filter((item) => selected.has(item.id)).map((item) => item.id)});
            closeModal?.();
        });

        const modal = createModal({
            id: 'ai-git-repo-select',
            mask: 'auto',
            ariaLabel: TITLE_BY_ACTION[options.action] || '选择仓库',
            restoreFocus: true,
            onClose: () => {
                finish(null);
            },
        });
        closeModal = () => modal.close();
        modal.open({title: TITLE_BY_ACTION[options.action] || '选择仓库', body: [body], footer: [count, cancelButton, confirmButton]});
        refresh();
        const timeout = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
        if (timeout > 0) {
            timer = window.setTimeout(() => {
                finish(null);
                modal.close();
            }, timeout);
        }
    });
}

export type GitRepoTargetRequest = {
    name: string;
    branch: string;
    /** 已配置的远端名（只有名字，没有地址）。 */
    remotes: string[];
    /** 可选的分支列表：本地分支名 + 远端分支名（remote/branch 形态）。 */
    branches?: string[];
};
export type GitRepoTargetAnswer = {remote: string; remoteBranch: string} | null;

/**
 * 目标不明时的远端 / 分支点选：远端从列表里选，分支从列表里选（或手动输入新分支名）。
 * 取消 = 什么都不执行。
 */
export function openGitRepoTargetPicker(request: GitRepoTargetRequest): Promise<GitRepoTargetAnswer> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: GitRepoTargetAnswer) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const remotes = (request.remotes || []).map((item) => String(item || '').trim()).filter(Boolean);
        const branches = (request.branches || []).map((item) => String(item || '').trim()).filter(Boolean);
        const remoteSelect = createSelect({
            options: remotes.map((name) => ({value: name, label: name})),
            title: '远端',
            className: 'ai-git-repo-target-select',
        });
        const branchSelect = createSelect({
            options: branches.map((name) => ({value: name, label: name})),
            title: '目标分支',
            className: 'ai-git-repo-target-select',
        });
        const branchInput = createInput({value: '', placeholder: '或输入新分支名（如 feature/x）'});
        const body = el('div', 'ai-git-repo-target');
        body.style.width = '420px';
        body.style.padding = '12px';
        body.style.display = 'flex';
        body.style.flexDirection = 'column';
        body.style.gap = '8px';
        body.append(el('p', '', '「' + request.name + '」的推送目标尚不明确，请先确认远端与分支。'));
        body.append(el('label', '', '远端'), remoteSelect.element);
        body.append(el('label', '', '目标分支'), branchSelect.element, branchInput.element);
        let closeModal: (() => void) | null = null;
        const cancelButton = createButton({label: '取消', onClick: () => {
            finish(null);
            closeModal?.();
        }});
        const confirmButton = createButton({label: '确认目标', variant: 'primary', onClick: () => {
            const typed = String(branchInput.control.value || '').trim();
            const picked = String(branchSelect.control.value || '').trim();
            const remote = String(remoteSelect.control.value || '').trim();
            let remoteBranch = typed || picked;
            if (!remoteBranch) return;
            // 选了远端分支（origin/feature/x）时，隐含的远端就是它自己的前缀。
            if (!typed && remote && remoteBranch.startsWith(remote + '/')) {
                remoteBranch = remoteBranch.slice(remote.length + 1);
            }
            if (!remote || !remoteBranch) return;
            finish({remote, remoteBranch});
            closeModal?.();
        }});
        const modal = createModal({
            id: 'ai-git-repo-target',
            mask: 'auto',
            ariaLabel: '确认推送目标',
            restoreFocus: true,
            onClose: () => finish(null),
        });
        closeModal = () => modal.close();
        modal.open({title: '确认推送目标', body: [body], footer: [cancelButton, confirmButton]});
    });
}
