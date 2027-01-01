// ai-session-app-actions.js：app_control 的 AI 会话管理动作 bundle（tool-action-registry P3 批2）。
//
// 四个动作（ai_new_session / ai_set_session_group / ai_switch_session / ai_rename_session）的
// 执行体从 main.js 的 switch 迁入本域模块（会话桥的语义归 ai/session 域），查表直达、case 热区
// 停止生长。deps.aiPanel 是 getter 活引用（组合根的 aiPanel 是 let）；签名 (p, actx) 与
// runAppAction 的 bundle 契约一致（actx 含 scope / callerSessionId / requestActionApproval，
// 本组动作只用 callerSessionId——透传调用者会话 id，后台会话不会误改前台）。
// 守卫文案与原 case 逐字一致。

// 面板桥的最小接口（守卫判定 + 调用点覆盖到的四个方法；属性可选与运行时守卫同语义）。
type SessionAppActionsPanel = {
    bridgeNewSession?: (opts: Record<string, unknown>) => Promise<{
        scope?: string; model?: {label?: string}; group?: unknown;
        reasoning?: string; contextWindow?: number; sent?: boolean | null;
    } | null>;
    bridgeSetSessionGroup?: (id: unknown, group: unknown, callerSessionId?: string) => Promise<unknown>;
    bridgeSwitchSession?: (id: unknown) => Promise<Record<string, unknown> | null>;
    bridgeRenameSession?: (id: unknown, title: unknown, callerSessionId?: string) => Promise<unknown>;
};

/**
 * deps
 */
export function createSessionAppActions(deps: { aiPanel: () => SessionAppActionsPanel | null; }): Record<string, (p: Record<string, unknown>, actx: { callerSessionId?: string; }) => unknown> {
    return {
        ai_new_session: async (p, actx) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeNewSession) throw new Error('AI 面板未初始化');
            const focus = p.focus === true;
            const session = await aiPanel.bridgeNewSession({
                title: p.title, message: p.message, focus,
                scope: p.scope, model: p.model, group: p.group,
                reasoning: p.reasoning, contextWindow: p.contextWindow,
                callerSessionId: actx.callerSessionId,
            });
            const where = focus ? '并已切到该会话' : '（后台运行，面板当前会话未变）';
            let sendPart;
            if (!p.message) sendPart = '已创建空会话';
            else if (session && session.sent === false) sendPart = '会话已建但消息发送失败（见面板错误提示）';
            else sendPart = '已在新会话发送消息（真实触发一次模型调用）';
            const opts = [];
            if (session && session.scope) opts.push('权限：' + session.scope);
            if (session && session.model && session.model.label) opts.push('模型：' + session.model.label);
            if (session?.reasoning) opts.push('思考：' + session.reasoning);
            if (session?.contextWindow) opts.push('上下文窗口：' + session.contextWindow + ' tokens');
            if (session && session.group) opts.push('分组：' + session.group);
            return {created: session, note: sendPart + where + (opts.length ? '（' + opts.join('，') + '）' : '')};
        },
        ai_set_session_group: async (p, actx) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeSetSessionGroup) throw new Error('AI 面板未初始化');
            return {updated: await aiPanel.bridgeSetSessionGroup(p.id, p.group, actx.callerSessionId)};
        },
        ai_switch_session: async (p) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeSwitchSession) throw new Error('AI 面板未初始化');
            const session = await aiPanel.bridgeSwitchSession(p.id);
            if (!session) throw new Error('找不到会话：' + p.id);
            return {switched: session};
        },
        ai_rename_session: async (p, actx) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeRenameSession) throw new Error('AI 面板未初始化');
            // 透传调用者会话 id：不传 id 时默认改「调用者自己」的会话，后台会话不会误改前台。
            return {renamed: await aiPanel.bridgeRenameSession(p.id, p.title, actx.callerSessionId)};
        },
    };
}
