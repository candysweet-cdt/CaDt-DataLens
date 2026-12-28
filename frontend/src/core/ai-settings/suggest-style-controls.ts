// suggest-style-controls.ts：预测下一句「表达习惯学习 / 自适应预测频率」的开关与表达习惯弹窗按钮的共享挂载。
// 与 helper-model-controls 同款：主设置窗与独立设置窗共用，全部经 core/ui/public.ts 工厂创建
// （index.html 只放宿主槽位，UI 原生控件门禁不新增静态 input/button）。
// 幂等：宿主窗内 ai-panel（bootSettings）与独立设置宿主都可能触发装配，按 id 复用已挂载节点。

import {createButton, createSwitch} from '../ui/public.ts';

const SWITCH_LABELS: ReadonlyArray<readonly [string, string]> = [
    ['ai-opt-suggest-behavior', '用户行为学习'],
    ['ai-opt-suggest-behavior-use', '预测时参考行为偏好'],
    ['ai-opt-suggest-style', '表达习惯学习'],
    ['ai-opt-suggest-adaptive', '自适应预测频率'],
];

// 按钮只靠可见文案做可访问名称（与静态页原本的「查看习惯 / 清除习惯」一致，不额外写 aria-label 覆盖）。
const BUTTON_LABELS: ReadonlyArray<readonly [string, string]> = [
    ['ai-opt-view-style', '查看习惯'],
    ['ai-opt-clear-behavior', '清除行为统计'],
    ['ai-opt-clear-style', '清除习惯'],
];

export function ensureSuggestStyleControls(): void {
    // 幂等按 id 判已装配（不是按 host 子节点）：宿主槽位换位置 / 重排也不会重复创建，
    // 已挂上的节点与它身上绑定的监听器保持原样。开关的 aria-label 必需——label 内没有文字。
    for (const [id, label] of SWITCH_LABELS) {
        if (document.getElementById(id)) continue;
        const host = document.getElementById(id + '-host');
        if (!host) continue;
        host.replaceChildren(createSwitch({id, attrs: {'aria-label': label}}).element);
    }
    for (const [id, label] of BUTTON_LABELS) {
        if (document.getElementById(id)) continue;
        const host = document.getElementById(id + '-host');
        if (!host) continue;
        const btn = createButton({label});
        btn.id = id;
        host.replaceChildren(btn);
    }
}
