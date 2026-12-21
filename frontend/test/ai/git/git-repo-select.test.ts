// git-repo-select.test.ts —— 仓库选择弹窗（真实 DOM：Chrome/Edge 无头）。
// 覆盖：9 个以上仓库全部可见可选（通用问卷只留 8 个，这里不能截断）、
// 默认只勾主仓库、取消最后一个勾选时主按钮禁用、取消不产生任何选择结果。

import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';

test('仓库选择弹窗：12 个仓库全部可见可选，默认只勾主仓库，取消不执行', (t) => {
    inBrowser(t, ['./src/ai/git/git-repo-select.ts', './src/ai/git/git-repo-candidates.ts', './src/core/ui/public.ts'],
        async (api: any, check: (truthy: unknown, label: string) => void) => {
            api.installModalStack(window);
            const {openGitRepoSelector, buildGitRepoCandidates, defaultGitRepoSelection} = api;
            const roots = [];
            for (let i = 0; i < 12; i++) {
                roots.push({id: 'r' + i, alias: 'repo-' + i, path: 'D:/ws/repo-' + i, major: i === 0});
            }
            const candidates = buildGitRepoCandidates(roots,
                (ref: any) => ({available: true, root: 'D:/ws/' + ref.alias, branch: 'main', upstream: 'origin/main', ahead: 1}),
                'push');
            const promise = openGitRepoSelector({
                action: 'push',
                candidates,
                preselected: defaultGitRepoSelection(candidates),
                timeoutMs: 8000,
            });
            const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
            await tick();

            const rows = document.querySelectorAll('.ai-git-repo-select-row');
            check(rows.length === 12, '12 个仓库必须全部出现在列表里（不能按 8 个截断）');
            const boxes = [...document.querySelectorAll<HTMLInputElement>('.ai-git-repo-select-row input[type=checkbox]')];
            check(boxes.length === 12, '每行一个复选框');
            check(boxes.every((box, i) => (box.getAttribute('aria-label') || '').includes('repo-' + i)), '每个复选框带含仓库名的可访问名称');
            check(boxes.filter((box) => box.checked).length === 1, '默认只勾一个仓库');
            check(boxes[0].checked, '默认勾的是主仓库');

            const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
            const confirm = buttons.find((button) => (button.textContent || '').includes('推送所选仓库'));
            check(!!confirm && !confirm.disabled, '有勾选时主按钮可用');
            const cancel = buttons.find((button) => (button.textContent || '') === '取消');
            check(!!cancel, '底栏要有取消按钮');

            // 取消最后一个勾选 → 主按钮禁用。
            boxes[0].click();
            await tick();
            check(boxes.filter((box) => box.checked).length === 0, '取消勾选后没有仓库被选中');
            check(confirm?.disabled === true, '空选时主按钮禁用');

            // 取消 → 不产生任何选择（调用方据此不执行）。
            cancel?.click();
            const selection = await promise;
            check(selection === null, '取消必须返回 null');
        });
});
