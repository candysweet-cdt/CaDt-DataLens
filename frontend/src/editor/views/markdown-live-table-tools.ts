// 即时编辑表格的工具栏、右键菜单与快捷键共用一组操作。
// 浮层挂在滚动容器外，避免进入可编辑 DOM 或改变表格布局。
import {createButton, createIconButton, createInput, createMarkerButton} from '../../core/ui/public.ts';

type Size = {rows: number; columns: number};
type Target = Size & {
    row: number; column: number; readonly: boolean;
    run: (command: string, size?: Size) => void;
};

const commands = [
    ['above', '上方插入行'], ['below', '下方插入行', 'Ctrl+Enter'],
    ['before', '左侧插入列'], ['after', '右侧插入列'], [],
    ['up', '上移该行', 'Alt+↑'], ['down', '下移该行', 'Alt+↓'],
    ['left', '左移该列', 'Alt+←'], ['right', '右移该列', 'Alt+→'], [],
    ['align-left', '左对齐'], ['align-center', '居中对齐'], ['align-right', '右对齐'], [],
    ['delete-row', '删除行', 'Ctrl+Shift+Backspace'], ['delete-column', '删除列'], [],
    ['copy', '复制表格'], ['format', '格式化表格源码'], ['delete-table', '删除表格'],
];

export function liveTableActions(target: Target) {
    const {row, column, rows, columns} = target;
    const blocked: Record<string, boolean> = {
        up: !row, down: row === rows - 1, left: !column, right: column === columns - 1,
        'delete-row': rows === 1, 'delete-column': columns === 1,
    };
    return commands.map(([id, label, shortcut]) => id ? {
        label, shortcut, disabled: !!blocked[id] || (target.readonly && id !== 'copy'),
        danger: id === 'delete-table', action: () => target.run(id),
    } : {sep: true});
}

export function liveTableShortcut(e: KeyboardEvent) {
    if (e.metaKey || e.isComposing) return;
    const arrow = ({ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→'} as Record<string, string>)[e.key];
    const key = (e.ctrlKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + (arrow || e.key);
    return commands.find(entry => entry[2] === key)?.[0];
}

function sizePicker(target: Target) {
    const panel = document.createElement('div');
    panel.className = 'md-table-picker';
    const grid = document.createElement('div');
    grid.className = 'md-table-grid';
    const field = (label: string, value: number) => {
        const {control: input} = createInput({type: 'number', min: 1});
        input.valueAsNumber = value;
        input.setAttribute('aria-label', label);
        return input;
    };
    const x = field('列数', target.columns);
    const y = field('行数（含表头）', target.rows);
    const preview = (columns: number, rows: number) => {
        Array.from(grid.children).forEach((cell, i) => cell.classList.toggle('chosen', i % 6 < columns && i < rows * 6));
    };
    let saved = [x.value, y.value];
    grid.onmouseenter = () => { saved = [x.value, y.value]; };
    grid.onmouseleave = () => {
        [x.value, y.value] = saved;
        preview(x.valueAsNumber, y.valueAsNumber);
    };
    for (let i = 0; i < 60; i++) {
        const columns = i % 6 + 1;
        const rows = Math.floor(i / 6) + 1;
        const cell = createMarkerButton({className: 'md-table-size', accessibleName: columns + ' 列 ' + rows + ' 行',
            onClick: () => target.run('resize', {columns, rows})});
        cell.onmouseenter = () => {
            x.valueAsNumber = columns;
            y.valueAsNumber = rows;
            preview(columns, rows);
        };
        grid.append(cell);
    }
    preview(target.columns, target.rows);
    const apply = () => target.run('resize', {columns: x.valueAsNumber, rows: y.valueAsNumber});
    panel.oninput = () => preview(x.valueAsNumber, y.valueAsNumber);
    panel.onkeydown = e => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); apply(); }
    };
    panel.append(grid, x, ' 列 × ', y, ' 行 ', createButton({label: '确定', size: 'sm', onClick: apply}));
    return panel;
}

export function mountLiveTableToolbar(body: HTMLElement, signal: AbortSignal, menu: any, current: () => Target | undefined) {
    const scroll = body.parentElement!;
    const host = scroll.parentElement!;
    const bar = document.createElement('div');
    bar.className = 'md-table-tools';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '表格操作');
    let table: HTMLTableElement | null = null;
    const closePicker = () => bar.querySelector('.md-table-picker')?.remove();
    const hide = () => {
        observer.disconnect();
        table = null;
        bar.remove();
        closePicker();
    };
    function position() {
        if (!table) return;
        const box = table.getBoundingClientRect();
        const frame = host.getBoundingClientRect();
        bar.hidden = box.bottom <= frame.top || box.top >= frame.bottom;
        bar.style.left = Math.max(0, Math.min(box.left - frame.left, host.clientWidth - bar.offsetWidth)) + 'px';
        bar.style.top = Math.max(0, box.top - frame.top - bar.offsetHeight) + 'px';
        const picker = bar.querySelector<HTMLElement>('.md-table-picker');
        if (picker) {
            picker.style.maxHeight = host.clientHeight + 'px';
            picker.style.left = Math.min(0, host.clientWidth - bar.offsetLeft - picker.offsetWidth) + 'px';
            picker.style.top = Math.min(bar.offsetHeight, host.clientHeight - bar.offsetTop - picker.offsetHeight) + 'px';
        }
    }
    const observer = new ResizeObserver(position);
    scroll.addEventListener('scroll', position, {signal});
    signal.addEventListener('abort', hide, {once: true});
    bar.onmousedown = e => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); };
    bar.onkeydown = e => {
        if (e.key === 'Escape') {
            closePicker();
            table?.querySelector<HTMLElement>('.md-live-cell-active')?.focus();
        }
    };
    const icon = (name: string, label: string, onClick: (e: MouseEvent) => void) =>
        createIconButton({icon: name, accessibleName: label, appearance: 'plain', tip: label, onClick});
    bar.append(icon('view-table', '调整表格大小', () => {
        if (bar.querySelector('.md-table-picker')) return closePicker();
        const target = current();
        if (target) bar.append(sizePicker(target));
        position();
    }));
    for (const [id, label] of commands.filter(([key]) => key?.startsWith('align-'))) {
        const button = createMarkerButton({className: id, accessibleName: label, tip: label,
            onClick: () => current()?.run(id)});
        bar.append(button);
    }
    bar.append(icon('more-vertical', '更多表格操作', e => {
        const target = current();
        if (target) menu?.open(liveTableActions(target), e.clientX, e.clientY);
    }), icon('trash', '删除表格', () => current()?.run('delete-table')));
    return {bar, hide, show(cell: HTMLElement) {
        hide();
        table = cell.closest('table');
        if (!table) return;
        host.append(bar);
        observer.observe(host);
        observer.observe(table);
        position();
    }};
}
