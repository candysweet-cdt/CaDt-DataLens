// editor/structure-tree-actions.ts：结构树复制/导出与文件剪贴板动作（main.js 拆分 MB11 另一半）。
// copyText 是通用复制落点（被十余处调用），随本模块搬入，main.js 保留解构别名。
type AnyFn = (...args: any[]) => any;
type StructureTreeDeps = {
    backend: any;
    flash: AnyFn;
    structureTreeText: AnyFn;
    copyTextToClipboard: AnyFn;
    baseNameOf: AnyFn;
    get file(): any;
};

export function createStructureTreeActions(deps: StructureTreeDeps) {
    async function copyText(text: string, label: string) {
        if (!text) return false;
        // 先试 Go 绑定（WebView2 失焦时 Web API 会被拒），失败再退 Web API——见 core/clipboard.ts
        const ok = await deps.copyTextToClipboard(text, {goCopy: (value: string) => deps.backend.CopyText(value)});
        if (ok) {
            deps.flash('已复制' + label);
            return true;
        }
        deps.flash('复制失败', true);
        return false;
    }

    async function copyStructureTree(format: string) {
        const text = deps.structureTreeText(format);
        if (!text) {
            deps.flash('当前文件没有可复制的结构', true);
            return;
        }
        await copyText(text, '结构');
    }

    async function exportStructureTree(format: string) {
        if (!deps.backend.ExportStructureText) {
            deps.flash('当前版本不支持导出结构', true);
            return;
        }
        const text = deps.structureTreeText(format);
        if (!text) {
            deps.flash('当前文件没有可导出的结构', true);
            return;
        }
        try {
            const ext = format === 'mermaid' ? '.mmd' : '.txt';
            const f = deps.file;
            const defaultName = (f && f.name ? f.name : '结构') + '-结构' + ext;
            const path = await deps.backend.ExportStructureText(defaultName, text);
            if (!path) {
                deps.flash('已取消导出');
                return;
            }
            deps.flash('已导出结构：' + (deps.baseNameOf(path) || path));
        } catch (e) {
            deps.flash('导出结构失败：' + e, true);
        }
    }

    async function showInFolder() {
        const f = deps.file;
        if (!f || !f.path) return;
        try {
            await deps.backend.ShowInFolder(f.path);
        } catch (e) {
            deps.flash('打开文件位置失败：' + e, true);
        }
    }

    async function copyStructuredDir(dir: string) {
        if (!deps.backend.StructureDir) {
            deps.flash('当前版本不支持结构化目录', true);
            return;
        }
        deps.flash('正在生成结构化目录…');
        try {
            const text = await deps.backend.StructureDir(dir);
            await copyText(text, '结构化目录');
        } catch (e) {
            deps.flash('复制结构化目录失败：' + e, true);
        }
    }

    async function exportStructuredDir(dir: string) {
        if (!deps.backend.ExportStructureDir) {
            deps.flash('当前版本不支持导出结构化目录', true);
            return;
        }
        try {
            const path = await deps.backend.ExportStructureDir(dir);
            if (!path) {
                deps.flash('已取消导出');
                return;
            }
            deps.flash('已导出结构化目录：' + (deps.baseNameOf(path) || path));
        } catch (e) {
            deps.flash('导出结构化目录失败：' + e, true);
        }
    }

    return {copyText, copyStructureTree, exportStructureTree, showInFolder, copyStructuredDir, exportStructuredDir};
}
