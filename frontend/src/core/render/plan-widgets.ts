// plan-widgets.ts：计划文档（虚拟只读标签）预览是否开启可视化围栏升级的判定（纯函数）。
//
// 只有 env.aiWidgets 为真时 markdown.ts 才把 svg / html / echarts / mermaid 等围栏升级成
// 卡片占位（core/render/markdown.ts 的 renderMarkdownCodeBlock）。AI 面板自己注入该开关；
// 计划文档走编辑器 Markdown 预览（editor/menus/editor-export-menus.ts），默认不传——
// 这里单独回答「这份文档要不要开」：只认虚拟计划标签（viewKind === 'plan' 且不是磁盘文件），
// 普通 .md、批准后落盘的计划文件一律保持现状；来源会话禁用配图或总开关关闭时也不开。

export type PlanWidgetEnv = {aiWidgets: boolean};

/**
 * 计划文档预览的围栏 env：返回 `{aiWidgets: true}` 表示开；`null` 表示按普通文档渲染。
 * @param doc 文档对象（doc.viewKind / doc.path / doc.planVisualOff 由打开路径写入）
 * @param settings 应用设置（读 aiInlineWidgets 总开关）
 */
export function planWidgetEnvOf(doc: any, settings: any): PlanWidgetEnv | null {
    if (!doc || doc.viewKind !== 'plan') return null;
    // 落盘的计划文件是真文件标签（path 非空）：不在范围内
    if (doc.path) return null;
    // 来源会话「配图禁用」档：不生成可视化占位（与 AI 回答同口径）
    if (doc.planVisualOff === true) return null;
    if (settings && settings.aiInlineWidgets === false) return null;
    return {aiWidgets: true};
}
