// ai-ui-port.ts：AI 模块共享的「重绘宿主界面」端口（依赖倒置 D 类）。
//
// ## 为什么是一个共享接口，而不是每个模块各造一套事件
// 实测 20 个模块共 54 个渲染回调，但**去重后只有 20 个不同的动作**：
//     renderMessages        6 个模块
//     renderSessionList     6 个模块
//     renderMarkdown        4 个模块
//     renderProfileSelect   4 个模块
//     …
// 也就是说它们不是「各模块自己的通知」，而是**同一批宿主重绘函数被反复注入**。
// 每个模块各定义一套事件类型会得到 20 份几乎相同的定义，且新增一个重绘点要改 20 处。
//
// 所以这里定一个共享端口：各模块 Deps 只需 `ui: AIUiPort`（1 个键），
// 宿主构造**一个**对象实例复用给所有模块。新增重绘点只改这一处。
//
// ## 与 ai-round-runner 的 `ui.notify(event)` 的分工
// round-runner 用的是**事件式**（`{type: 'messages-dirty'}`），因为它的通知点里
// 混着大量「只有它自己会发」的一次性语义（loop-guard-prompt-cancel 之类）。
// 而这边这批是**共享的固定动作**，事件式反而要为每个动作定义一个 type 再在宿主
// switch 回来，中间多一层没有收益。两种模式按「是否共享」区分，不强制统一。
//
// ## 签名为什么全是 any
// 这些函数的真实签名分散在 ai-panel 各处（参数个数 0–3 不等，且历史上改过多次）。
// 本轮目标是**收拢注入面**，不是改变行为——签名保底 any，等这批稳定后再逐个收紧。
// 收紧时只需改本文件，各模块不用动。

/**
 * AI 模块可用的宿主界面重绘出口。
 *
 * 模块只能通过它请求重绘，**不直接碰 DOM**（这也是原方案的边界要求：
 * 「模块内不许 querySelector / 改元素」——需要刷 UI 时发请求，宿主决定怎么刷）。
 */
export interface AIUiPort {
    /** 界面状态探针（可选）：是否有其他已打开弹层占用方向键（注入方排除 bar 查找条）；composer 历史召回据此让路。 */
    hasBlockingOverlay?: () => boolean;
    // ---- 消息区 ----
    /** 重绘消息列表：renderMessages(keepScroll?, forceFull?)；forceFull=true 时跳过轮次增量、整面重建。 */
    renderMessages: (...args: any[]) => void;
    /** 渲染一段 markdown 并**返回 HTML 串**（调用方直接赋给 innerHTML）。 */
    renderMarkdown: (...args: any[]) => string;
    /** 重绘消息区里的 mermaid / 图表块（**返回 Promise**，调用方会 .catch）。 */
    renderMermaidBlocks: (...args: any[]) => Promise<any>;
    /** 把旧 / 新文本渲染成差异视图。 */
    renderDiffInto: (...args: any[]) => void;
    /** 重绘单条消息（局部更新）。 */
    renderMessage: (...args: any[]) => void;

    // ---- 会话与侧栏 ----
    /** 重绘会话列表（侧栏 / 会话管理）。 */
    renderSessionList: (...args: any[]) => void;
    /** 重绘窗口列表（多窗口会话归属）。 */
    renderWindows: (...args: any[]) => void;
    /** 重绘头顶 HUD（子代理运行态）。 */
    updateHeadHud: (...args: any[]) => void;
    /** 重绘 HUD 的胶囊溢出弹层。 */
    renderChipsPopExtra: (...args: any[]) => void;
    /** 摘要面板分区状态失效通知（kind 为分区名或 'hud' / 'changes' / 'timers-meta'）；摘要未打开时为空操作。 */
    onSummaryInvalidate?: (kind: string) => void;
    /** 摘要打开期间拦截胶囊浮层请求：返回 true 表示已转为展开并定位摘要对应分区。 */
    openSummarySection?: (kind: string) => boolean;

    // ---- 输入区 ----
    /** 重绘排队消息条。 */
    renderMessageQueue: (...args: any[]) => void;
    /** 更新发送按钮可用态。 */
    updateSendState: (...args: any[]) => void;
    /** 更新输入区整体状态（尺寸 / 禁用 / 提示）。 */
    updateComposerState: (...args: any[]) => void;
    /** 更新「接管」提示条。 */
    updateComposerTakeover: (...args: any[]) => void;
    /** 重绘斜杠命令补全。 */
    updateSlash: (...args: any[]) => void;
    /** 更新上下文用量计数。 */
    updateContextCount: (...args: any[]) => void;

    // ---- 模型与配置 ----
    /** 重绘模型胶囊。 */
    renderModelChip: (...args: any[]) => void;
    /** 重绘账号 / 配置档下拉。 */
    renderProfileSelect: (...args: any[]) => void;
    /** 重绘上下文用量浮层。 */
    renderCtxPopover: (...args: any[]) => void;

    // ---- 工具与插件 ----
    /** 刷新工具卡外壳（审批态 / 状态色）。 */
    refreshToolWrap: (...args: any[]) => void;
    /** 插件列表变更后刷新（设置页 / 权限页共用）。 */
    refreshPlugins: (...args: any[]) => void;

    // ---- 工具卡内部渲染（从 ai-tool-cards 的 deps 收来的）----
    /** 审批卡占位（等待审批时的骨架）。 */
    renderPendingApprovalPlaceholder: (...args: any[]) => void;
    /** 补丁审批正文。 */
    renderPatchApprovalBody: (...args: any[]) => void;
    /** 思考块正文。 */
    renderThinkBody: (...args: any[]) => void;

    // ---- 上下文栏 ----
    /** 更新输入区上方的上下文提示条。 */
    updateCtxBanner: (...args: any[]) => void;
}
