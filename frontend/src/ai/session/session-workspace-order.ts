// session-workspace-order.ts：会话列表「工作区」分组的自定义顺序——顺序表的存取 + 按住组头拖动排序的挂载。
//
// 排序方式本身（按名称 / 按最近活动 / 自定义）与比较器在 session-list-model.ts（纯函数）。
// 这里持有「自定义顺序表」这一份状态并落盘（形态同 hidden-workspaces.ts），再把通用拖拽内核
// （core/ui/drag-reorder.ts）的配置收成一处。列表 DOM 每次结构变化都整树重建、组头节点随建随弃，
// 但内核靠事件委托 + 起拖时测量工作，所以挂在稳定的列表容器上挂一次即可，不必随重建重挂。
//
// 不 import ai-session-list.ts：它的闭包状态经 deps 读口传入。顺序表与排序方式键同口径——全局一份、
// 各窗口启动时读取，不做跨窗口实时同步。

import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {SESSION_WORKSPACE_ORDER_KEY} from '../../core/storage-keys.ts';
import {createDragReorder} from '../../core/ui/public.ts';
import {normalizeWorkspaceOrder} from './session-list-model.ts';

// 内存活引用：模块内唯一一份序列，启动时从 localStorage 读一次；写入经 saveWorkspaceOrder 落盘。
let order: readonly string[] = loadFromDisk();

function loadFromDisk(): string[] {
    return normalizeWorkspaceOrder(kvGetJson(SESSION_WORKSPACE_ORDER_KEY, []));
}

/** 当前的自定义顺序（工作区归一 key 的序列）。只读——改动走 saveWorkspaceOrder。 */
export function getWorkspaceOrder(): readonly string[] {
    return order;
}

/** 整表覆盖：归一 + 更新内存 + 落盘。 */
export function saveWorkspaceOrder(keys: readonly string[]) {
    order = normalizeWorkspaceOrder(keys);
    kvSetJson(SESSION_WORKSPACE_ORDER_KEY, [...order]);
}

export type WorkspaceGroupReorderDeps = {
    /** 列表容器（面板生命周期内不变的活元素）：拖拽事件在这里委托，测量范围也限定在它内部。 */
    listEl: HTMLElement | null;
    /** 当前是否允许起拖（过滤态 / 首次读盘未完成时为 false）。 */
    canDrag: () => boolean;
    /** 落点提交：draggedId 放到 targetId 之前 / 之后（两者都是工作区归一 key）。 */
    onDrop: (draggedId: string, targetId: string, before: boolean) => void;
    /** 拖动结束（放下或取消）且期间确有列表渲染被推迟时回调——在那里回放。 */
    onDragEnd: () => void;
};

/**
 * 工作区分组头的拖动排序（按住整头上下拖，没有手柄）。
 *
 * 返回的 deferRender 给列表渲染入口用：拖动中整树重建会销毁拖动源、这次拖动作废，所以调用方
 * 先问它一句——返回 true 表示「这次渲染已记下，调用方直接返回」，拖动结束后经 onDragEnd 回放。
 */
export function createWorkspaceGroupReorder(deps: WorkspaceGroupReorderDeps) {
    const listEl = deps.listEl;
    if (!listEl) {
        // 浮窗 / 测试夹具没有列表容器：给空壳，调用点不必判空
        return {isDragging: () => false, deferRender: () => false};
    }
    let deferred = false;
    const reorder = createDragReorder({
        container: listEl,
        // 只收带 data-drag-id 的组头。渲染层给活动区里 key 非空且可拖组数 ≥ 2 的组头写这个属性——
        // 归档区与未关联工作区不写，天然不在内；过滤态 / 读盘中仍会写，由下面的 canDrag 拦住起拖。
        itemSelector: '.ai-session-group-head[data-drag-id]',
        // 组头右侧的「新建会话 / 工作区操作」是按钮：在它们上面按下并移动不该变成拖整组。
        ignoreSelector: '.ai-session-group-actions',
        axis: 'y',
        // 插入线：分组头与其下的会话条目是平铺的兄弟节点，平移让位 / 占位框只会动组头、把条目留在原地
        mode: 'line',
        // 指针驱动：移动超过阈值才起拖，组头的单击折叠 / 双击新建不受影响；随指针显示克隆预览
        pointer: true,
        pointerPreview: true,
        canDrag: () => deps.canDrag(),
        onDrop: deps.onDrop,
        onDragEnd: () => {
            if (!deferred) return;
            deferred = false;
            deps.onDragEnd();
        },
    });
    return {
        isDragging: () => reorder.isDragging(),
        /** 拖动中调用 = 记下「有一次列表渲染被推迟」并返回 true；没在拖动返回 false。 */
        deferRender: () => {
            if (!reorder.isDragging()) return false;
            deferred = true;
            return true;
        },
    };
}
