// ai-session-activation.ts：窗口与会话双向对齐、常规新建与空会话复用。
// 不缓存活动会话、草稿或视图根。显式切换交给导航，其他改选仍走唯一选择提交口。
import type {AIFlash} from '../core/ai-contract-types.ts';
import {decideSessionForWorkspace, isNoWorkspaceSession, workspaceKey} from './ai-session-scope.ts';
import type {createAISessionSelection} from './ai-session-selection.ts';
import type {createAIComposerDrafts} from './ai-composer-drafts.ts';

type Session = {
    id: string; title?: string; messages?: unknown[]; updatedAt?: number; workspace?: string;
    archivedAt?: number; _stub?: boolean; sideOf?: string;
};

export type AISessionActivationDeps = {
    sessions: {
        pending: () => boolean;
        current: () => Session | null;
        visible: () => Session[];
        busy: (id: string) => boolean;
        isVirgin: (session: Session) => boolean;
        discardVirgin: (session: Session | null) => void;
    };
    creation: {
        makeSessionWithRoot: () => Session;
        add: (session: Session) => void;
        repin: (session: Session) => void;
    };
    workspace: {
        multi: () => boolean;
        windowPath: () => string;
        pathOf: (session: Session) => string;
        viewRoot: () => string;
        open: ((path: string, id: string) => Promise<unknown> | unknown) | null;
        name: (path: string) => string;
        errorText: (reason: unknown) => string;
    };
    selection: Pick<ReturnType<typeof createAISessionSelection>,
        'setActiveSessionId' | 'commitSessionSelection' | 'invalidatePendingSwitch'>;
    drafts: Pick<ReturnType<typeof createAIComposerDrafts>, 'save' | 'load'>;
    effects: {
        saveConfig: () => void;
        persist: () => void;
        logCreation: (session: Session) => void;
        switchTo: (id: string, origin: string) => void;
        clearEdit: () => void;
    };
    view: {
        showSession: () => void;
        typing: () => boolean;
        focus: () => void;
        flash: AIFlash;
        renderList: () => void;
        reveal: (session: Session) => void;
        sync: () => void;
    };
};

export function createAISessionActivation(deps: AISessionActivationDeps) {
    const {sessions, creation, workspace, selection, drafts, effects, view} = deps;
    const keyOf = (session: Session) => workspaceKey(workspace.pathOf(session));

    // 窗口 → 会话。多工作区下单个打开文件的父目录不是绑定根，不能拿它来收养当前会话。
    function adoptWorkspaceSession() {
        if (sessions.pending() || workspace.multi()) return false;
        const path = workspace.windowPath();
        const ownKey = workspaceKey(path);
        if (!ownKey) return false;
        const current = sessions.current();
        if (!current || isNoWorkspaceSession(current)) return false;
        const decision = decideSessionForWorkspace(current, ownKey, sessions.visible(), keyOf, {busy: sessions.busy(current.id)});
        if (decision.action === 'bind') {
            current.workspace = path;
            selection.setActiveSessionId(current.id);
            effects.saveConfig();
            return false;
        }
        if (decision.action !== 'switch' && decision.action !== 'create') return false;
        const next = decision.session || creation.makeSessionWithRoot();
        if (!decision.session) creation.add(next);
        selection.commitSessionSelection(next.id);
        effects.saveConfig();
        return true;
    }

    // 会话 → 窗口。跨窗口软切换只通知导航短路，不能把本窗口也切过去。
    async function syncWorkspaceToSession(session: Session) {
        if (!session || isNoWorkspaceSession(session) || workspace.multi()) return '';
        const target = workspace.pathOf(session);
        const current = workspace.windowPath();
        if (!target) {
            if (!current) return '';
            session.workspace = current;
            return 'assigned';
        }
        if (current && workspaceKey(current) === workspaceKey(target)) return '';
        if (!workspace.open) return '';
        try {
            const result = await workspace.open(target, session.id);
            if (result === false) return '';
            if (result === 'reused') {
                view.flash('已在另一个窗口打开该会话');
                return 'window';
            }
            if (result === 'window') {
                view.flash('已在新窗口打开工作区：' + (workspace.name(target) || target) + '（会话将在该窗口继续）');
                return 'window';
            }
            view.flash('已切换到工作区：' + (workspace.name(target) || target));
            return 'switched';
        } catch (error) {
            view.flash('切换工作区失败：' + workspace.errorText(error), true);
            return '';
        }
    }

    function newSession() {
        view.showSession();
        const current = sessions.current();
        const root = workspace.viewRoot();
        const rootKey = workspaceKey(root);
        // 占位会话还没读到正文，不能因 messages 为空就复用。沙盒不属于常规会话。
        if (current && !current._stub && !current.archivedAt && !isNoWorkspaceSession(current) &&
            !current.sideOf && !(current.messages || []).length) {
            const target = workspace.pathOf(current);
            if (!target || !root || workspaceKey(target) === rootKey) {
                // 复用也代表一次新的选择意图。B 还在补水时重用 A，不能稍后又被切回 B。
                selection.invalidatePendingSwitch();
                if (!target && root) {
                    current.workspace = root;
                    effects.persist();
                    view.renderList();
                }
                if (!view.typing() && sessions.isVirgin(current)) drafts.load(current.id, current);
                effects.clearEdit();
                view.flash('当前会话为空，已复用');
                view.focus();
                return;
            }
        }
        // 主窗与浮窗可能各建了占位。仅复用最近的同根/未绑根空会话，支线有独立的宿主。
        const spare = sessions.visible()
            .filter(item => item !== current && !item.sideOf && sessions.isVirgin(item))
            .filter(item => !isNoWorkspaceSession(item))
            .filter(item => {
                const key = keyOf(item);
                return !key || !rootKey || key === rootKey;
            })
            .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];
        if (spare) {
            if (current) drafts.save(current.id);
            if (!workspace.pathOf(spare) && root) {
                spare.workspace = root;
                effects.persist();
            }
            creation.repin(spare);
            effects.clearEdit();
            effects.switchTo(spare.id, 'new-session');
            view.flash('已复用空会话');
            view.focus();
            return;
        }
        // 先保存，再将空会话草稿暂存到工作区槽；提交前登记，确保订阅者看得到目标。
        if (current) drafts.save(current.id);
        sessions.discardVirgin(current);
        const session = creation.makeSessionWithRoot();
        effects.clearEdit();
        creation.add(session);
        selection.commitSessionSelection(session.id, 'new-session');
        effects.saveConfig();
        drafts.load(session.id, session);
        effects.persist();
        effects.logCreation(session);
        view.reveal(session);
        view.sync();
        view.focus();
    }

    return {newSession, adoptWorkspaceSession, syncWorkspaceToSession};
}
