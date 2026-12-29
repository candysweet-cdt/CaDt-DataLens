/* 停靠调试台隐藏期间保留缓冲，重新显示后应继续滚动淘汰。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDebugConsole} from '../../src/terminal/debugconsole.ts';

test('hidden console catches up, truncates and rolls over at 600 rows', async () => {
    const g = globalThis as any;
    let resize: any;
    const rows: any[] = [];
    const body = {
        addEventListener() {},
        get childElementCount() {return rows.length;},
        get firstElementChild() {return rows[0];},
        removeChild() {rows.shift();},
        appendChild(f: any) {rows.push(...f.childNodes);},
    };
    function element() {
        return {
            childNodes: [] as any[], classList: {toggle() {}},
            append(...children: any[]) {this.childNodes.push(...children);},
            appendChild(child: any) {this.childNodes.push(child);},
            querySelector: () => body, querySelectorAll: () => [], addEventListener() {},
        };
    }
    const old = [g.document, g.window, g.ResizeObserver];
    g.document = {createElement: element, createDocumentFragment: element};
    g.window = {addEventListener() {}};
    g.ResizeObserver = class {
        constructor(cb: any) {resize = cb;}
        observe() {}
        disconnect() {}
    };
    const tick = () => new Promise(resolve => setTimeout(resolve, 35));
    const msg = (i: number) => rows[i].childNodes[2].textContent;
    try {
        const dc = createDebugConsole({mount: element()});
        for (let i = 0; i < 620; i++) dc.push('info', [String(i)]);
        await tick();
        assert.equal(rows.length, 0);
        resize([{contentRect: {width: 600, height: 300}}]);
        await tick();
        assert.equal(rows.length, 600);
        assert.equal(msg(0), '20');
        dc.push('warn', ['x'.repeat(5000)]);
        await tick();
        assert.equal(msg(0), '21');
        assert.equal(msg(599), 'x'.repeat(4000) + '…');
        dc.dispose();
    } finally {
        [g.document, g.window, g.ResizeObserver] = old;
    }
});
