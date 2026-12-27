// ai-session-visual-mode.ts：聊天会话「配图倾向」档位的会话侧读取与判定（纯函数，不碰 DOM / 宿主状态）。
//
// 四档的取值表与标签在 core/ai-settings/chat-visual-mode.ts（设置域与 AI 域共用）；这里只回答
// 「这条会话现在是哪一档 / 是否禁用」。只对聊天会话（mode=chat）有意义，记在会话的 visualMode 上、
// 随会话持久化；判定「是不是聊天」一律走 isChatSession。
//
// 消费方：系统提示词（visualResidentBlock / chatModeBlock 按档位换判定文案）、主回答渲染（禁用时围栏不出卡片）、
// 权限菜单的「聊天配图」子菜单、输入区的「配图已禁用」提示。

import {CHAT_VISUAL_MODES, CHAT_VISUAL_MODE_LABELS, normalizeChatVisualMode, type ChatVisualMode} from '../../core/ai-settings/chat-visual-mode.ts';
import {isChatSession} from './ai-session-scope.ts';

export {CHAT_VISUAL_MODES, CHAT_VISUAL_MODE_LABELS, normalizeChatVisualMode};
export type {ChatVisualMode};

/** 会话当前的配图档位。非聊天会话不适用，恒为「较多」（提示词与渲染层都不会对它用这个值）。 */
export function chatVisualModeOf(session: any): ChatVisualMode {
    if (!isChatSession(session)) return 'rich';
    return normalizeChatVisualMode(session.visualMode);
}

/** 本会话是否禁用配图：只有聊天会话的 off 档算。 */
export function visualDisabled(session: any): boolean {
    return isChatSession(session) && session.visualMode === 'off';
}
