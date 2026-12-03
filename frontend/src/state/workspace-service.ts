// state/workspace-service.ts：窗口绑定工作区 + 文件树实例的唯一所有者。
//
// 语义（改之前务必先读）：
// - folder 是**窗口绑定**的工作区根，不是「当前在哪个目录」。后者是 currentRoot()，
//   会话换手时由视图跟随切换，两者不可混用。
// - **多工作区窗口下 folder 必须恒为空**：它是 activeSessionByWorkspace 的 key、
//   会话快照槽与 scopeRootOf 兜底的判据；写进脏值会连环出错，表现为徽标与文件树
//   显示两个不同仓库。窗口形态切换时有一段自愈逻辑专门清它。
// - 约束判定（isMultiWorkspace）留在调用点，不进本类——否则本类要反向依赖组合根。
//
// 文件树实例的归属（2026-12 收口）：
// - 组合根在 initExplorer 里创建实例并在**原位置**调用 bindExplorer ——它是本类
//   explorer 字段的唯一写入入口；重复调用是替换（工作区切换会重建文件树）。
// - 消费者每次经 `explorer` 读取当前实例，或经下面的窄方法转交一项能力；
//   任何地方都不得缓存实例快照，否则替换后旧入口打到旧实例（静默失效）。
// - 初始化前 `explorer` 为 null，属于合法状态（设置页在启动期就会读）。
// - 窄能力面定义在 types/explorer-handle.d.ts：本类属 tier 1，不能 import explorer 域类型。
import type {WorkspaceExplorer} from '../types/explorer-handle.d';

export class WorkspaceService {
    /** 窗口绑定的工作区根目录；多工作区窗口下恒为空。 */
    folder: string | null = null;

    /** 文件树实例（组合根经 bindExplorer 注入；未初始化时为 null）。 */
    explorer: WorkspaceExplorer | null = null;
    /** 相对路径计算（组合根注入；缺省时调用方自行兜底）。 */
    relativePathFrom: (path: string, root: string) => string = () => '';

    /**
     * 绑定文件树实例——本服务对该字段的**唯一写入入口**。
     * 重复调用是替换，不是错误：消费方每次读取都要拿最新实例。
     */
    bindExplorer(explorer: WorkspaceExplorer): void {
        if (!explorer) throw new Error('WorkspaceService.bindExplorer 需要文件树实例');
        this.explorer = explorer;
    }

    /** 设置 → 文件树刷新间隔。未绑定前静默跳过，绑定/替换后总是打到当前实例。 */
    applyTreeRefreshInterval(seconds: number): void {
        this.explorer?.setAutoRefresh(seconds);
    }

    /** 文件树过滤词。未绑定前静默跳过（启动期设置页会先读一次）。 */
    applyTreeFilter(text: string): void {
        this.explorer?.setFilter(text);
    }

    /** 是否在树里显示 .cadt 目录。实例可选支持，缺失即视为不支持。 */
    applyTreeCadDir(show: boolean): void {
        this.explorer?.setShowCadDir?.(show);
    }

    /** 当前文件树根；未绑定或实例提供不了时返回空串。 */
    treeRoot(): string {
        return this.explorer?.getRoot() || '';
    }

    /** 是否已绑定工作区。 */
    get bound(): boolean {
        return !!this.folder;
    }
}
