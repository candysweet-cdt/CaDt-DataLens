// ai-model-options.ts：模型下拉的选项填充（跟随项 + 按账号分组）。
//
// 起因：模型列表在三个地方各自手写了一遍「遍历 profiles → 逐条 append option」，
// 标签是 modelRefLabel 的「模型 · 账号」——弹层里既长又重复，长名直接被省略号截断。
// 统一成「组头 = 账号名，组内只显示模型名」：归属由组头表达，选项文本回到模型本身。
//
// 调用方仍自己管重建时机（签名比对 / 重渲），这里只负责把 DOM 结构摆对。

import {accountModelsOf, modelRefLabel} from './ai-config-model.ts';

/**
 * 填充模型下拉：首项是跟随项（value=''），其后按账号分 `<optgroup>`，
 * 组内 option 的文本优先用 `entry.model`，缺失时回退到 modelRefLabel / 复合键。
 *
 * `groups` 可选：传了 config.profileGroups 时按「账号的实际模型清单」取——组内成员的
 * 模型归分组（成员侧 models[] 为空），不传就会漏掉整组（accountModelsOf 的单一实现）。
 */
export function fillModelSelect(select: HTMLSelectElement, followLabel: string, profiles: any[], groups?: any): void {
    select.innerHTML = '';
    const follow = document.createElement('option');
    follow.value = '';
    follow.textContent = followLabel;
    select.append(follow);
    for (const account of Array.isArray(profiles) ? profiles : []) {
        const models = accountModelsOf(account, groups);
        if (!models.length) continue;
        const group = document.createElement('optgroup');
        group.label = String(account.name || account.id);
        for (const entry of models) {
            const option = document.createElement('option');
            option.value = account.id + '|' + entry.id;
            const model = entry && entry.model ? String(entry.model).trim() : '';
            option.textContent = model || modelRefLabel(account, entry) || (account.id + '|' + entry.id);
            group.append(option);
        }
        select.append(group);
    }
}
