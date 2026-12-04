// editor/tools/doc-create.ts：新建未命名文档（2026-12 从 main.ts 下沉）。
//
// 未命名文档 = 路径为空的 doc 加 untitled / dirty 标记：没有落盘路径，关窗 / 保存时按「未保存」
// 处理。标题按序号区分——第一个不带序号，之后「名字 2」「名字 3」…；序号随本工厂走，
// 宿主不再持有一份 let。

/** 未命名文档的显示名：首个不带序号，之后「主干 序号.扩展名」（没有扩展名就只加序号）。 */
export function untitledDocName(baseName: string, seq: number): string {
    const dot = baseName.lastIndexOf('.');
    const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
    const ext = dot > 0 ? baseName.slice(dot) : '';
    return seq === 1 ? stem + ext : stem + ' ' + seq + ext;
}

type DocCreateDeps = {
    /** 文档列表（state/doc-service.ts 的 DocService.docs，活引用：新文档推进当前列表）。 */
    docs: () => any[];
    /** 编辑器域的文档工厂（editor-groups 的 createDoc）。 */
    createDoc: (spec: any) => any;
    /** 操作留痕（tab.open）。 */
    activityLog: {log: (...args: any[]) => void};
    /** 切到新文档（editor-groups 的 activateDoc）。 */
    activateDoc: (doc: any) => void;
};

export function createDocCreate(deps: DocCreateDeps): {
    /** 用给定的文件名与初始内容新建并切到未命名文档。 */
    newDocumentWith: (baseName: string, content?: string | null) => void;
    /** 默认新建一个空的 JSON 文档。 */
    newDocument: () => void;
} {
    let untitledSeq = 0;

    function newDocumentWith(baseName: string, content?: string | null): void {
        untitledSeq += 1;
        const name = untitledDocName(baseName, untitledSeq);
        const text = content != null ? content : '';
        const doc = deps.createDoc({
            path: null,
            name,
            content: text,
            size: new TextEncoder().encode(text).length,
            eol: 'lf',
            hasBom: false,
            large: false,
            enc: 'utf-8',
        });
        doc.untitled = true;
        doc.dirty = true;
        deps.docs().push(doc);
        deps.activityLog.log('tab.open', name, {format: (doc.format && doc.format.id) || ''});
        deps.activateDoc(doc);
    }

    function newDocument(): void {
        newDocumentWith('未命名.json', '{}');
    }

    return {newDocumentWith, newDocument};
}
