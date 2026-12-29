// Markdown 即时编辑右键菜单：剪贴板 / 常用格式 / 段落 / 插入四组（交接文档 §3）。
// 复用共享 ctxMenu.open 与弹层栈；动作与快捷键共用同一套命令（markdown-live-commands）。
// 打开菜单时先经 view.focusAt 激活命中块 / 单元格并保存源码范围；菜单抢走焦点后
// DOM 选区不可靠，动作执行统一使用保存的范围，并限制在同一文档实例上。

interface MarkdownLiveMenuDeps {
    getCtxMenu: () => any;
    backend: any;
    copyText: (text: string, label: string) => Promise<boolean> | boolean;
    flash: (msg: string, isErr?: boolean) => void;
}

export function createMarkdownLiveMenu(deps: MarkdownLiveMenuDeps) {

function open(doc: any, x: number, y: number) {
    const view = doc && doc.markdownLive;
    const ctxMenu = deps.getCtxMenu();
    if (!view || !ctxMenu) return;
    // 打开前激活命中块并保存源码范围：无选区时以点击处为插入点
    const table = view.tableMenuAt?.(x, y);
    const span = view.focusAt(x, y);
    const readonly = !!doc.editor?.aceEditor?.getReadOnly?.();
    const hasSel = !!span && span.start < span.end;
    // 打开菜单时保存源码范围与其内容指纹：菜单存续期间源码若被并发改动
    // （其他会话 / Ace 侧变更），动作直接放弃，不作用于错误范围（审查 🟡5）
    const spanText = view.readSpan(span);
    const cmd = (command: string, args?: any) => () => {
        if (view.readSpan(span) !== spanText) return;
        view.runCommand(command, args, span);
    };
    const heading = (level: number) => ({label: level ? level + ' 级标题' : '普通段落', shortcut: 'Ctrl+' + level, action: cmd('heading', {level})});
    // 高频格式走紧凑按钮行（交接文档 §3：动作全部可用后给高频项加紧凑按钮行）
    const quickRow: any[] = [{
        row: [
            {label: '加粗', shortcut: 'Ctrl+B', action: cmd('bold')},
            {label: '斜体', shortcut: 'Ctrl+I', action: cmd('italic')},
            {label: '行内代码', shortcut: 'Ctrl+Shift+`', action: cmd('inline-code')},
            {label: '链接', shortcut: 'Ctrl+K', action: cmd('link')},
            {label: '引用', shortcut: 'Ctrl+Shift+Q', action: cmd('blockquote')},
        ].map((btn) => readonly ? {...btn, disabled: true} : btn),
    }];
    const items: any[] = [
        ...quickRow,
        {sep: true},
        ...(table ? [{label: '表格', icon: 'view-table', submenu: table}, {sep: true}] : []),
        {label: '剪切', shortcut: 'Ctrl+X', icon: 'cut', disabled: !hasSel || readonly, action: () => cut(view, span)},
        {label: '复制', shortcut: 'Ctrl+C', icon: 'copy', disabled: !hasSel, action: () => copy(view, span)},
        {label: '粘贴', shortcut: 'Ctrl+V', icon: 'paste', disabled: readonly, action: () => paste(view, span)},
        {label: '删除选区', icon: 'eraser', disabled: !hasSel || readonly, action: cmd('insert', '')},
        {sep: true},
        {
            label: '常用格式',
            icon: 'memo',
            submenu: [
                {label: '加粗', shortcut: 'Ctrl+B', action: cmd('bold')},
                {label: '斜体', shortcut: 'Ctrl+I', action: cmd('italic')},
                {label: '下划线', shortcut: 'Ctrl+U', action: cmd('underline')},
                {label: '删除线', shortcut: 'Alt+Shift+5', action: cmd('strike')},
                {label: '行内代码', shortcut: 'Ctrl+Shift+`', action: cmd('inline-code')},
                {label: '链接…', action: cmd('link')},
                {sep: true},
                {label: '引用', shortcut: 'Ctrl+Shift+Q', action: cmd('blockquote')},
                // Typora / 交接文档口径：[ = 有序，] = 无序
                {label: '有序列表', shortcut: 'Ctrl+Shift+[', action: cmd('ordered-list')},
                {label: '无序列表', shortcut: 'Ctrl+Shift+]', action: cmd('bullet-list')},
                {sep: true},
                {label: '清除格式', shortcut: 'Ctrl+\\', action: cmd('clear-format')},
                {label: '减少缩进', action: cmd('outdent')},
                {label: '增加缩进', action: cmd('indent')},
            ],
        },
        {
            label: '段落',
            icon: 'memo',
            submenu: [0, 1, 2, 3, 4, 5, 6].map(heading),
        },
        {
            label: '插入',
            icon: 'plus',
            submenu: [
                {label: '图像…', icon: 'image', action: cmd('image')},
                {label: '链接…', shortcut: 'Ctrl+K', action: cmd('link')},
                {label: '链接引用…', action: cmd('link-ref')},
                {label: '水平分割线', action: cmd('horizontal-rule')},
                {sep: true},
                {label: '表格', shortcut: 'Ctrl+T', action: cmd('table')},
                {label: '代码块', icon: 'code', shortcut: 'Ctrl+Shift+K', action: cmd('code-block')},
                {label: '公式块', shortcut: 'Ctrl+Shift+M', action: cmd('math-block')},
                {sep: true},
                {label: '上方段落', action: cmd('paragraph-above')},
                {label: '下方段落', action: cmd('paragraph-below')},
            ],
        },
    ];
    ctxMenu.open(items, x, y);
}

async function copy(view: any, span: any) {
    const text = view.readSpan(span);
    if (text) await deps.copyText(text, '所选内容');
}

async function cut(view: any, span: any) {
    const text = view.readSpan(span);
    if (!text) return;
    if (!(await deps.copyText(text, '所选内容'))) return;
    view.runCommand('insert', '', span);
}

async function paste(view: any, span: any) {
    if (!deps.backend || typeof deps.backend.GetClipboardText !== 'function') return;
    let text = '';
    try {
        text = await deps.backend.GetClipboardText();
    } catch (e) {
        deps.flash('读取剪贴板失败：' + e, true);
        return;
    }
    if (text) view.runCommand('insert', text, span);
}

    return {open};
}
