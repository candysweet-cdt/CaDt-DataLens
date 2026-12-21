// 只读辅助窗口的宿主接线。可写便签入口直接复用设置域的同名宿主套件并注入
// 自己的 DEV mock 加载器；本壳保留原有导出供只读入口继续使用。
import {startWindowHost} from '../../settings/runtime/window-kit.ts';

export function startReadOnlyWindow(onRuntime: Parameters<typeof startWindowHost>[0]) {
    return startWindowHost(onRuntime, true, () => import('../../dev/mock-backend.ts'));
}
