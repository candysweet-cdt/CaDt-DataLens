// 只覆盖 DB 面板加载前需要的 DOM / select 接口；不安装 tooltip，不模拟悬停。
import type {TestContext} from 'node:test';

class PaneNode extends EventTarget {
    children: PaneNode[] = [];
    attrs = new Map<string, string>();
    className = '';
    dataset: Record<string, string> = {};
    style = {setProperty() {}};
    classList = {add() {}, remove() {}, toggle() {}};
    hidden = false;
    type = '';
    innerHTML = '';
    get options() { return this.children; }
    append(...nodes: PaneNode[]) { this.children.push(...nodes); }
    appendChild(node: PaneNode) { this.append(node); return node; }
    setAttribute(key: string, value: string) { this.attrs.set(key, value); }
    getAttribute(key: string) { return this.attrs.get(key) ?? null; }
    click() { this.dispatchEvent(new Event('click')); }
}
export function mountDbPaneDom(t: TestContext) {
    const stub = {
        document: {createElement: () => new PaneNode()},
        HTMLSelectElement: PaneNode,
        MutationObserver: class { observe() {} },
    };
    for (const [key, value] of Object.entries(stub)) {
        const before = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, {value, configurable: true});
        t.after(() => {
            if (before) Object.defineProperty(globalThis, key, before);
            else Reflect.deleteProperty(globalThis, key);
        });
    }
}

export function byClass(parent: Element, cls: string): HTMLElement {
    const child = Array.from(parent.children).find(el => el.className.split(/\s+/).includes(cls));
    if (!child) throw new Error('未挂载 .' + cls);
    return child as HTMLElement;
}
