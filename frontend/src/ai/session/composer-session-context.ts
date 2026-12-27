// composer-session-context.ts：输入区的工作区差异提示（会话绑定目录与浏览目录不一致 / 会话沙盒）。
import {isNoWorkspaceSession, workspaceKey} from './ai-session-scope.ts';

type Session = {id: string; title?: string; archivedAt?: number; noWorkspace?: boolean};
type Context = {
    el: {scopeNotice?: HTMLElement};
    sessions: {current: () => Session | null};
    workspace: {viewRoot: () => string; pathOf: (session: Session) => string};
};

export function sessionScopeMismatch(view: string, own: string, sandbox: boolean) {
    if (!workspaceKey(view)) return null;
    if (!sandbox && (!own || workspaceKey(view) === workspaceKey(own))) return null;
    const name = sandbox ? '会话沙盒' : own.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    return {label: sandbox ? '会话沙盒' : '会话 · ' + name,
        tip: '会话工作区：' + (sandbox ? '会话沙盒' : own) + '\n浏览目录：' + view};
}

export function createComposerSessionContext(ctx: Context) {
    const notice = ctx.el.scopeNotice;
    return () => {
        const session = ctx.sessions.current();
        if (!notice) return;
        const info = session && sessionScopeMismatch(ctx.workspace.viewRoot(), ctx.workspace.pathOf(session),
            isNoWorkspaceSession(session));
        notice.hidden = !info;
        notice.textContent = info?.label || '';
        notice.dataset.tip = info?.tip || '';
    };
}
