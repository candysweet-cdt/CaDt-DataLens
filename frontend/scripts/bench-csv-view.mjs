// 在仓库根运行 node frontend/scripts/bench-csv-view.mjs（Node 22.18+）。
// 5 万行合成表，真实解析、排序与视口绑定，DOM 桩不含布局、绘制和文件 I/O。
// 固定打乱顺序；相同输入在修改前后的 digest 应相同。耗时受机器负载影响，不作 CI 门槛。
import {createHash} from 'node:crypto';
import {createEditorCsvView} from '../src/editor/views/editor-csv-view.ts';
import {formats} from '../src/core/formats.ts';

const el = () => ({
    firstChild: {style: {}}, classList: {add() {}, contains() { return false; }},
    style: {}, dataset: {}, getBoundingClientRect: () => ({height: 24}),
    append() {}, appendChild() {}, insertBefore() {}, addEventListener(name, fn) { this[name] = fn; },
});
globalThis.document = {createElement: el, createDocumentFragment: el};

const n = 50000;
for (const kind of ['date', 'num', 'filter']) {
    const raw = 'date,num,label\n' + Array.from({length: n}, (_, i) => {
        const j = i * 19073 % n;
        return new Date(Date.UTC(1990, 0, j + 1)).toISOString().slice(0, 10) + ',' + j + ',' + (i % 2 ? 'Beta' : 'Alpha');
    }).join('\n');
    const doc = {
        tableEl: {}, name: 'test.csv', tableScroll: {scrollTop: 0, scrollLeft: 0, appendChild() {}},
        tableMeta: {}, format: formats.csv, large: false, editor: {getText: () => raw}, mode: 'table',
    };
    const {renderCsvTableView, ensureCsvView} = createEditorCsvView({
        file: doc, settings: {}, CSV_ROW_NUM_WIDTH: 40, CSV_COL_MIN_WIDTH: 32,
    });
    const view = ensureCsvView(doc);
    renderCsvTableView(doc);
    view.sortCol = kind === 'date' ? 0 : 1;
    view.sortDir = kind === 'filter' ? 0 : 1;
    view.filter = kind === 'filter' ? 'BETA' : '';
    const parse = Date.parse;
    let parses = 0;
    try {
        Date.parse = str => { parses++; return parse(str); };
        renderCsvTableView(doc, {resetScroll: true});
    } finally {
        Date.parse = parse;
    }
    const times = [];
    for (let j = 0; j < 7; j++) {
        const start = performance.now();
        renderCsvTableView(doc, {resetScroll: true});
        times.push(Math.round(10 * (performance.now() - start)) / 10);
    }
    const digest = createHash('sha256').update(JSON.stringify(doc.csvViewIndices)).digest('hex').slice(0, 15);
    console.error(JSON.stringify({kind, n, parses, digest, times, medianMs: [...times].sort((a, b) => a - b)[3]}));
}
