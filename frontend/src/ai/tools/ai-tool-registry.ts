// @ts-check
// ai-tool-registry.js：工具执行注册表（tool-action-registry P1）——
// 「新增工具不再往 executeToolInner 的 switch 热区加 case」的机制件。
// 聚合各域 bundle（{工具名: handler}），跨 bundle 重复键 throw（双注册会让
// switch 优先级掩盖注册表条目，机械不变量必须 throw）。

type ToolHandler = (input: Record<string, unknown>, ctx: unknown) => unknown | Promise<unknown>;

/**
 * 多标签 → 单委托的 bundle 构造器：switch 尾部薄分发模式的收编形态。
 * @param {string[]} labels
 * @param {(name: string, input: Record<string, unknown>, ctx: unknown) => unknown | Promise<unknown>} run
 * @returns {Record<string, ToolHandler>}
 */
export function forwardEntries(labels: string[], run: (name: string, input: Record<string, unknown>, ctx: unknown) => unknown | Promise<unknown>): Record<string, ToolHandler> {
    
    const entries: Record<string, ToolHandler> = {};
    for (const label of labels) {
        entries[label] = (input, ctx) => run(label, input, ctx);
    }
    return entries;
}

/**
 * @param {Array<Record<string, ToolHandler>>} bundles
 * @returns {{get: (name: string) => ToolHandler | undefined, has: (name: string) => boolean}}
 */
export function createAIToolRegistry(bundles: Array<Record<string, ToolHandler>>): { get: (name: string) => ToolHandler | undefined; has: (name: string) => boolean; } {
    
    const map: Map<string, ToolHandler> = new Map();
    for (const bundle of bundles) {
        for (const [name, handler] of Object.entries(bundle)) {
            if (map.has(name)) throw new Error('工具重复注册：' + name);
            map.set(name, handler);
        }
    }
    return {
        get: (name) => map.get(name),
        has: (name) => map.has(name),
    };
}
