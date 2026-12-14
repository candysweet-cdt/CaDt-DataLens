// ai-plan-mode-guard.ts：计划模式的工具黑白名单（S0-6 自 ai-panel.js 迁出）。
//
// 计划模式纵深防御：工具没下发只是第一层——同一轮里模型仍持有整轮开始时的 tools 列表，
// 「先 plan_mode(true) 再写」或幻觉调用都会走到 executeTool。工作区写 / 命令执行 / 有副作用的
// 界面或浏览器动作在这里直接拒绝（propose_patch 例外：计划模式已自动降级为 dry_run 预检；
// memory_* / preference_* 等会话态工具不受限）。
//
// 为什么单独成模块：这份名单是「计划模式能做什么」的**唯一定义**。原来它躺在 ai-panel 顶层，
// 前缀规则（mcp__ / plugin__）却写在 1,300 行的 executeToolInner 里——两半策略隔了 100 行，
// 改一半很容易忘了另一半。现在整条判定只有 isPlanModeDeniedTool 一个入口。

const PLAN_MODE_DENIED_TOOLS = new Set([
    'write_file', 'edit_file', 'delete_path', 'run_command', 'background_command',
    'generate_image', 'generate_video', 'worktree_manage', 'terminal',
    'browser_click', 'browser_type', 'browser_press_key', 'browser_evaluate',
    // 悬停 / 下拉选择 / 视口调整都是有副作用的页面动作（悬停可能触发菜单与网络请求，
    // 选择会改表单值，resize 改变页面布局）：计划模式「零副作用」契约同样拦。
    'browser_hover', 'browser_select', 'browser_resize', 'browser_batch',
    // 任务清单属于执行阶段：计划未批准就建 todo 会让模型误以为已进入执行（实测
    // submit_plan 成功后紧接着建了 8 项任务，还宣称「用户已批准计划」）。
    'todo_write',
    // 快捷便签的写动作是 app_control 的 per-action 拦截（见 executeTool 的 app_control 分支）：
    // 工具本身只有一个 app_control，没法整只进这份清单。
    // 认知索引维护是 .cadt/ 写效应：计划模式「零副作用」契约同样拦（§5.2，评审修正）。
    'cognition_edit',
]);

/**
 * 该工具在计划模式下是否一律拒绝。
 *
 * 三条来源：点名清单、MCP 转发（mcp__）与插件（plugin__）——后两类是外部副作用，
 * 无法静态判定安全，一律拒绝。前缀规则必须和清单一起改，所以收在同一个函数里。
 */
export function isPlanModeDeniedTool(name: unknown): boolean {
    const tool = String(name == null ? '' : name);
    return PLAN_MODE_DENIED_TOOLS.has(tool) || tool.startsWith('mcp__') || tool.startsWith('plugin__');
}
