// chat-visual-mode.ts：聊天会话「配图倾向」四档的取值、标签与归一化（纯数据）。
//
// 放在 core/ai-settings 而不是 ai/session：设置域（settings-normalize、聊天显示设置页）与 AI 域
// （会话字段、提示词、权限菜单）都要用这四个值，而 settings 不能反向依赖 ai。这里不 import 任何业务域。
//
//   rich   较多 —— 拿不准倾向画，判定清单不是门槛（默认）
//   normal 适中 —— 只在图明显比文字更清楚时画，通常一张
//   sparse 较少 —— 用户开口要求、或不画就讲不清时才画，至多一张
//   off    禁用 —— 不画：提示词明说不画，渲染层也不把可视化围栏挂成卡片（生图 / 生视频不受影响）
export const CHAT_VISUAL_MODES = ['rich', 'normal', 'sparse', 'off'] as const;
export type ChatVisualMode = typeof CHAT_VISUAL_MODES[number];

export const CHAT_VISUAL_MODE_LABELS: Record<ChatVisualMode, string> = {
    rich: '较多',
    normal: '适中',
    sparse: '较少',
    off: '禁用',
};

/** 非法 / 缺失一律落到「较多」：宁可多画，也不让一个脏值把配图静默关掉。 */
export function normalizeChatVisualMode(value: unknown): ChatVisualMode {
    return (CHAT_VISUAL_MODES as readonly unknown[]).includes(value) ? (value as ChatVisualMode) : 'rich';
}
