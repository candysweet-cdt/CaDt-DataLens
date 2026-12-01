// ai-tool-registry.js：工具执行注册表（tool-action-registry P1）——
// 「新增工具不再往 executeToolInner 的 switch 热区加 case」的机制件。
// 聚合各域 bundle（{工具名: handler}），跨 bundle 重复键 throw（双注册会让
// switch 优先级掩盖注册表条目，机械不变量必须 throw）。

// handler 的 ctx 由各自注册表的调用方决定，注册表本身只做「名字 → handler」聚合、从不自己调用它。
// 因此这里不能写死 unknown：unknown 等于要求每个 handler 接受任意 ctx，凡是在签名里写明自己
// 需要的 ctx 形状（如 app_control bundle 的 actx）就都不兼容了。用 any 表达「本层不约束 ctx」。
type ToolHandler = (input: Record<string, unknown>, ctx: any) => unknown | Promise<unknown>;

/**
 * 多标签 → 单委托的 bundle 构造器：switch 尾部薄分发模式的收编形态。
 * labels
 * run
 */
export function forwardEntries(labels: string[], run: (name: string, input: Record<string, unknown>, ctx: any) => unknown | Promise<unknown>): Record<string, ToolHandler> {
    
    const entries: Record<string, ToolHandler> = {};
    for (const label of labels) {
        entries[label] = (input, ctx) => run(label, input, ctx);
    }
    return entries;
}

/**
 * bundles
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
