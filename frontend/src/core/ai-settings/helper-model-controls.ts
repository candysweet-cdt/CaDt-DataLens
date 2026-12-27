// helper-model-controls.ts：辅助任务「逐个配置」开关与各任务下拉的共享挂载。
// 与 account-editor-view 同款：主设置窗与独立设置窗共用，全部经 core/ui/public.ts 工厂创建
// （index.html 只放宿主槽位 div，UI 原生控件门禁不新增静态 input/select）。
// 幂等：宿主窗内 ai-panel（bootSettings）与独立设置宿主都可能触发装配，按 control.id 复用已挂载节点。

import {createSelect, createSwitch} from '../ui/public.ts';

export type HelperModelControls = {
    perTask: HTMLInputElement | null;
    title: HTMLSelectElement | null;
    summary: HTMLSelectElement | null;
    suggest: HTMLSelectElement | null;
};

const TASK_LABELS = {title: '生成标题', summary: '会话摘要', suggest: '输入建议'} as const;

export function ensureHelperModelControls(): HelperModelControls {
    const mountSwitch = (hostId: string, id: string, label: string) => {
        const existing = document.getElementById(id) as HTMLInputElement | null;
        if (existing) return existing;
        const host = document.getElementById(hostId);
        if (!host) return null;
        const sw = createSwitch({id, attrs: {'aria-label': label}});
        host.replaceChildren(sw.element);
        return sw.control;
    };
    const mountSelect = (kind: keyof typeof TASK_LABELS) => {
        const id = 'ai-opt-helper-model-' + kind;
        const existing = document.getElementById(id) as HTMLSelectElement | null;
        if (existing) return existing;
        const host = document.getElementById('ai-opt-helper-model-' + kind + '-host');
        if (!host) return null;
        const sel = createSelect({
            id,
            options: [{value: '', label: '跟随当前会话模型（默认）'}],
            value: '',
            popWiden: 1.5,
            attrs: {'aria-label': TASK_LABELS[kind] + '模型'},
        });
        host.replaceChildren(sel.element);
        return sel.control;
    };
    return {
        perTask: mountSwitch('ai-opt-helper-per-task-host', 'ai-opt-helper-per-task', '逐个配置辅助任务模型'),
        title: mountSelect('title'),
        summary: mountSelect('summary'),
        suggest: mountSelect('suggest'),
    };
}
