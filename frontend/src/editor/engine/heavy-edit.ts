// heavy-edit.ts：大文档只要能证明光标行与保存基线不同，就延后拼接全文。
// 行相同不能证明整篇相同，仍交给原有全文比较，保证撤销、重做的脏状态。
const positions = new WeakMap<object, {base: string; row: number; start: number}>();

function baselineLine(doc: object, base: string, row: number) {
    const prev = positions.get(doc);
    const resume = prev && prev.base === base && prev.row <= row;
    let start = resume ? prev.start : 0;
    for (let i = resume ? prev.row : 0; i < row; i++) {
        const end = base.indexOf('\n', start);
        if (end < 0) return null;
        start = end + 1;
    }
    positions.set(doc, {base, row, start});
    const end = base.indexOf('\n', start);
    return base.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
}

export function deferHeavyDocText(doc: any): boolean {
    if (!doc.heavy || doc.mode !== 'code' || doc.pluginViewNotify || doc.virtualDocOnChange) return false;
    const ace = doc.editor?.aceEditor;
    const base = doc.bases?.code;
    const row = ace?.getCursorPosition?.()?.row;
    if (typeof base !== 'string' || !Number.isInteger(row) || row < 0 || !ace.session?.getLine) return false;
    // Ace change 回调可能先于 selection 更新，撤销多行时旧光标会暂时越界。
    if (row >= ace.session.getLength?.()) return false;
    const original = baselineLine(doc, base, row);
    if (original === null || original.includes('\r') || original === ace.session.getLine(row)) return false;

    // 第一次读即兑现；另存、重载等直接覆盖 text 的路径无需读取旧内容。
    const editor = doc.editor;
    const store = (value: string | null) => {
        Object.defineProperty(doc, 'text', {value, writable: true, configurable: true, enumerable: true});
    };
    Object.defineProperty(doc, 'text', {
        enumerable: true, configurable: true, set: store,
        get() {
            const text = editor.getText();
            store(text);
            return text;
        },
    });
    return true;
}
