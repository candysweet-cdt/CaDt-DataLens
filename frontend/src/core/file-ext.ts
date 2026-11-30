// core/file-ext.ts：文件名的扩展名 / 主名提取（纯字符串，与路径格式无关）。
//
// 从 terminal/run.ts 下沉（2026-12 架构收编）：它们本就是纯函数，
// 被插件导入器、运行配置、设置页复用；留在 terminal 会让这些模块反向依赖功能域。

/** 取小写扩展名（不含点）；无扩展名返回空串。兼容 Windows 反斜杠。 */
export function extOf(name: any): string {
    const base = String(name || '').replace(/\\/g, '/').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/** 取不含扩展名的文件名；隐藏文件名（.gitignore）整体返回。 */
export function stemOf(name: any): string {
    const base = String(name || '').replace(/\\/g, '/').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot <= 0 ? base : base.slice(0, dot);
}
