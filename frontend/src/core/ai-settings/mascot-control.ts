// mascot-control.ts：共用陪伴程度控件，两种设置宿主采用同一组选项。
// 按宿主实际挂载的容器创建，重复打开设置复用已有选择器。
import {createSelect} from '../ui/public.ts';

export function ensureMascotControl() {
    const host = document.getElementById('ai-mascot-control');
    if (!host || document.getElementById('ai-persona-mascot')) return;
    const field = createSelect({
        id: 'ai-persona-mascot', title: '陪伴程度', className: 'opt-select', value: 'natural',
        options: [
            {value: 'quiet', label: '安静'}, {value: 'natural', label: '自然'}, {value: 'lively', label: '活泼'},
        ],
    });
    host.append(field.element);
}
