// state/workspace-service.ts：窗口绑定工作区的所有者。
//
// 语义（改之前务必先读）：
// - folder 是**窗口绑定**的工作区根，不是「当前在哪个目录」。后者是 currentRoot()，
//   会话换手时由视图跟随切换，两者不可混用。
// - **多工作区窗口下 folder 必须恒为空**：它是 activeSessionByWorkspace 的 key、
//   会话快照槽与 scopeRootOf 兜底的判据；写进脏值会连环出错，表现为徽标与文件树
//   显示两个不同仓库。窗口形态切换时有一段自愈逻辑专门清它。
// - 约束判定（isMultiWorkspace）留在调用点，不进本类——否则本类要反向依赖组合根。
//
// 为什么单独成服务：原先它是 main.js 顶层的裸 let，49 处引用分散在窗口注册、
// 会话快照、Maven 图标、便签作用域等模块，没有唯一所有者，也无法独立测试。
export class WorkspaceService {
    /** 窗口绑定的工作区根目录；多工作区窗口下恒为空。 */
    folder: string | null = null;

    /** 文件树实例（组合根经 bindExplorer 注入；未初始化时为 null）。 */
    explorer: any = null;
    /** 相对路径计算（组合根注入；缺省时调用方自行兜底）。 */
    relativePathFrom: (path: string, root: string) => string = () => '';

    /**
     * 绑定文件树实例——本服务对该字段的**唯一写入入口**。
     * 重复调用是替换（工作区切换会重建文件树），不是错误：消费方每次读取都要拿最新实例。
     * 组合根里仍留一个局部变量 `explorer` 承接 53 处高频引用，但它是缓存，不是第二真源。
     */
    bindExplorer(explorer: any): void {
        if (!explorer) throw new Error('WorkspaceService.bindExplorer 需要文件树实例');
        this.explorer = explorer;
    }

    /** 是否已绑定工作区。 */
    get bound(): boolean {
        return !!this.folder;
    }
}
