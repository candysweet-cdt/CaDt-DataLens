// CSV/TSV 入口回归：真实格式解析、点击表头、筛选、编辑与虚拟行导航。
// 只挂载内存文档，无 Wails、磁盘文件读写或真实用户数据。
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const modules = ['./src/editor/views/editor-csv-view.ts', './src/core/formats.ts'];
const css = readFileSync(new URL('../../src/styles/app.css', import.meta.url), 'utf8') +
    '\n.jsoneditor-pane { position: relative; width: 640px; height: 300px; }';

test('表格排序仅解析命中行一次；空值始终在末尾，不改写源文件', t => {
    inBrowser(t, modules, async ({createEditorCsvView, formats}, check) => {
        const pane = document.body.appendChild(document.createElement('div'));
        pane.className = 'jsoneditor-pane active';
        let text = '日期,数量,名\n2027/1/1,"1,000",item10\n2026-12-14,3,item2\n,2,other\n' +
            '2025-12-31,1,item20\n2025-12-31,1,item3\n2024-03-05,,other';
        const doc: any = {pane, mode: 'table', format: formats.csv, editor: {getText: () => text}};
        const svc = createEditorCsvView({file: doc, settings: {}, CSV_ROW_NUM_WIDTH: 44, CSV_COL_MIN_WIDTH: 60});
        svc.showCsvTableView(doc);
        const sort = (index: number) => pane.querySelectorAll<HTMLElement>('th.csv-col-head')[index].click();
        const order = () => doc.csvViewIndices?.join(',');
        const saved = Date.parse;
        let calls = 0;
        try {
            Date.parse = s => { calls++; return saved(s); };
            sort(0);
            check(order() === '5,3,4,1,0,2', '升序：时间、同值、空值');
            check(calls <= 5, '每个非空日期只解析一次，实际 ' + calls);
            sort(0);
            check(order() === '0,1,4,3,5,2', '降序保留原有同值次序规则；空值仍在末尾');
            sort(0);
            check(doc.csvViewIndices === null, '第三次点击恢复原序');
            sort(1);
            check(order() === '3,4,2,1,0,5', '千分位数字按数值排序');
            sort(2);
            check(order() === '1,4,0,3,2,5', '文本按自然顺序排序');
            doc.tableFilterInput.value = ' ItEM ';
            doc.tableFilterInput.dispatchEvent(new Event('input'));
            await new Promise(resolve => setTimeout(resolve, 160));
            calls = 0;
            sort(0);
            check(order() === '3,4,1,0' && calls <= 4, '只为匹配行创建排序键');
            check(doc.tableRows[0][1] === '1,000' && doc.tableRows.length === 6, '原始行未调整');
            text = '日期\t名称\n2029-01-02\titem2\n2029-01-01\titem1';
            svc.renderCsvTableView(doc);
            check(order() === '1,0' && doc.tableRows[0][1] === 'item2', '重载 TSV 后重算排序键');
        } finally {
            Date.parse = saved;
        }
    }, css);
});

test('虚拟表中 Tab 按单元格移动，Enter 同列换行，排序后仍编辑正确的源行', t => {
    inBrowser(t, modules, async ({createEditorCsvView, formats}, check) => {
        const pane = document.body.appendChild(document.createElement('div'));
        pane.className = 'jsoneditor-pane active';
        let text = '序号,标记,内容\n' + Array.from({length: 640}, (_, i) =>
            [640 - i, i % 2 ? '保留' : '隐藏', '第' + i + '条'].join(',')).join('\n');
        const doc: any = {pane, mode: 'table', format: formats.csv,
            editor: {getText: () => text, setText: s => { text = s; }}};
        const svc = createEditorCsvView({file: doc, currentMode: 'table', settings: {},
            CSV_ROW_NUM_WIDTH: 44, CSV_COL_MIN_WIDTH: 60, markDocDirty: () => {}, setDirty: () => {}});
        svc.ensureCsvView(doc).filter = '保留';
        svc.showCsvTableView(doc);
        pane.querySelector<HTMLElement>('th.csv-col-head').click();
        check(doc.csvVirtual && doc.csvViewTotal === 320, '已在排序、筛选后的虚拟表');
        const cell = (row: number, col: number) =>
            pane.querySelector<HTMLElement>('tr:not([hidden]) td[data-vpos="' + row + '"][data-col="' + col + '"]');
        const press = (key: string, shiftKey = false) => document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', {key, shiftKey, bubbles: true, cancelable: true}));
        const at = (row: number, col: number, label: string) => {
            const target = cell(row, col);
            check(target && document.activeElement === target && Number(target.dataset.row) === 639 - row * 2, label);
        };
        cell(0, 0).focus();
        at(0, 0, '首格已聚焦');
        press('Tab');
        at(0, 1, 'Tab 向右一格');
        press('Enter');
        at(1, 1, 'Enter 同列向下一行');
        press('Tab', true);
        at(1, 0, '反向 Tab 向左一格');
        press('Tab', true);
        at(0, 2, '反向 Tab 回上一行末列');
        cell(0, 2).textContent = '已修改';
        cell(0, 2).dispatchEvent(new Event('input'));
        press('Tab');
        at(1, 0, '末列 Tab 换行');
        check(formats.csv.parseTable(text).rows[639][2] === '已修改' && doc.tableUndo.length === 1, '原序定位且只提交一次');
        const edge = doc.csvVisibleEnd - 1;
        cell(edge, 1).focus({preventScroll: true});
        press('Enter');
        at(edge + 1, 1, '跨越虚拟行池后保留列');
        (document.activeElement as HTMLElement).blur();
        svc.renderCsvTableView(doc, {resetScroll: true});
        cell(0, 0).focus();
        press('Tab', true);
        check(!pane.contains(document.activeElement), '首格反向 Tab 退出编辑');
        svc.tableHistory('undo');
        check(doc.tableRows[639][2] === '第639条', '撤销回到源行');
        svc.tableHistory('redo');
        check(doc.tableRows[639][2] === '已修改', '重做回到源行');
    }, css);
});
