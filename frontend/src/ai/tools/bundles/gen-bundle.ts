// gen-bundle.ts：生图 / 视频三工具的执行体（B9 自 ai-panel.js 的 executeToolInner switch 抽出）
// ——generate_image / generate_video / check_gen。
//
// 执行体本身在 gen/ai-gen-tool.ts（参数归一 → 审批 → 提交 / 等待 → 回传），这里只做
// 「工具名 → 动作」的映射与转发，一行语义都不改。
//
// 为什么单独成文件而不是注册表里的一段闭包：工具名到 kind 的映射要写字面量
// （'image' / 'video'），而 ai-tool-wiring 守卫对注册表构造块文本做的是「所有小写单引号
// 字面量都是工具名」的静态提取——写在构造块里会多出两个幽灵键，只能靠登记白名单绕过，
// 那是把守卫改松。落进 bundle 文件后按 BUNDLE_SOURCES 逐键对账，映射字面量也留在自己家里。

export type GenBundleDeps = {
    /** 生图 / 视频执行体（createAIGenTool 的实例：runGenerateTool / checkGen）。 */
    gen: any;
};

/**
 * deps：执行体一个键（惰性取活引用，构造晚于本工厂也可以）。
 */
export function createGenToolHandlers(deps: GenBundleDeps) {
    const {gen} = deps;

    return {
        generate_image: async (input: any, ctx: any) => {
            return await gen.runGenerateTool('image', input, ctx);
        },

        generate_video: async (input: any, ctx: any) => {
            return await gen.runGenerateTool('video', input, ctx);
        },

        // 执行体在 gen/ai-gen-tool.ts（含会话隔离判定）
        check_gen: async (input: any, ctx: any) => {
            return gen.checkGen(input, ctx);
        },
    };
}
