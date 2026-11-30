// @ts-check
// ai-session-groups.js：会话自定义分组的簿记（phase5 C3 自 ai-panel.js 拆出）——
// 设置单会话分组 / 按组筛会话 / 重命名分组 / 解散分组。分组只写会话 meta（group 字段，
// 随 meta 持久化，与 pinned 同策略），不碰会话正文；创建/切换会话这类状态机流程留在宿主。
// deps：sessions（活引用 getter）/ currentSession / sessionWorkspacePath / logActivity /
// persistSessions / renderSessionList / flash / showNameDialog（可空，回落 window.prompt）/
// askConfirm。
import {normalizeSessionGroup, resolveSessionGroupName} from './ai-session-store.ts';
import {workspaceKey as aiWorkspaceKey} from './ai-session-scope.ts';

type AISessionGroupSession = {
    id: string;
    title?: string;
    group?: string;
    archivedAt?: number | null;
};
type AISessionGroupsDeps = {
    sessions: () => AISessionGroupSession[];
    currentSession: () => AISessionGroupSession | null;
    sessionWorkspacePath: (session: AISessionGroupSession) => string;
    logActivity: (channel: string, id: string, event: Record<string, unknown>, meta: Record<string, unknown>) => void;
    persistSessions: () => void;
    renderSessionList: () => void;
    flash: (message: string) => void;
    showNameDialog: ((opts: { title: string; label: string; value: string; okLabel: string; onSubmit: (value: string) => void; }) => void) | null;
    askConfirm: (message: string, onOk: () => void, okLabel?: string, opts?: unknown, tone?: string) => void;
};
/**
 * @param {AISessionGroupsDeps} deps
 */
export function createAISessionGroups(deps: AISessionGroupsDeps) {
    // 会话自定义分组（工作区内归类）：随会话 meta 持久化，与 pinned 同策略（不进 JSONL meta 事件）。
    // 空值 = 移出分组（归「未分组」）；占位会话也能直接改——group 只写 meta.json，不需要正文。
    /**
     * @param {AISessionGroupSession | null} target 显式会话（缺省 = 当前会话）
     * @param {string | null} [presetValue] 直接落值（不走对话框）；null = 移出分组
     * @param {string} [actor] 'ai' 不闪 user 提示、留痕记 ai；缺省按 user
     * @returns {void}
     */
    function setSessionGroup(target: AISessionGroupSession | null, presetValue?: string | null, actor?: string): void {
        const session = target && target.id ? target : deps.currentSession();
        if (!session) return;
        const who = actor === 'ai' ? 'ai' : 'user';
        /** @param {string | null | undefined} value */
        const apply = (value: string | null | undefined) => {
            const next = normalizeSessionGroup(value);
            if (next === normalizeSessionGroup(session.group)) return;
            session.group = next;
            deps.logActivity('ai.session', session.id, {op: 'set-group', group: next, title: session.title || ''}, {actor: who, source: who});
            deps.persistSessions();
            deps.renderSessionList();
            if (who === 'user') deps.flash(next ? '已把会话移入分组：' + next : '已把会话移出分组');
        };
        const current = normalizeSessionGroup(session.group);
        if (presetValue != null) {
            apply(presetValue);
            return;
        }
        if (!deps.showNameDialog) {
            const next = window.prompt('设置会话分组（留空 = 未分组）', current);
            if (next != null) apply(next);
            return;
        }
        deps.showNameDialog({
            title: '设置会话分组',
            label: '分组名称（留空 = 未分组）',
            value: current,
            okLabel: '保存',
            onSubmit: (value) => apply(value),
        });
    }

    // 自定义分组是「工作区内归类」：同名分组可存在于不同工作区、也可同时存在于归档区与
    // 进行中区，所以重命名 / 解散必须用 group.key + archived 双重限定，否则会误伤别处的同名分组。
    /**
     * @param {string} name
     * @param {{key: string} | null} group 工作区分组标识（key = 工作区键）
     * @param {boolean | undefined} [archived] true 只看归档区
     * @returns {AISessionGroupSession[]}
     */
    function sessionsOfGroup(name: string, group: { key: string; } | null, archived?: boolean | undefined): AISessionGroupSession[] {
        const key = group ? group.key : '';
        return deps.sessions().filter((session) => !!session.group && session.group === name &&
            !!session.archivedAt === !!archived &&
            aiWorkspaceKey(deps.sessionWorkspacePath(session)) === key);
    }

    // 分组头「⋯」→ 重命名分组：批量改该工作区内同组会话的 group 名。
    // 空名拒绝；与同工作区其他分组近似重名（去空白 + 小写）时拒绝，避免列表被近义组切碎。
    /**
     * @param {string} name
     * @param {{key: string} | null} group
     * @param {boolean | undefined} [archived]
     * @returns {void}
     */
    function renameSessionGroup(name: string, group: { key: string; } | null, archived?: boolean | undefined): void {
        if (!deps.showNameDialog) {
            const next = window.prompt('重命名分组（原名称：' + name + '）', name);
            if (next != null) applyRename(next);
            return;
        }
        deps.showNameDialog({
            title: '重命名分组',
            label: '分组名称',
            value: name,
            okLabel: '重命名',
            onSubmit: (value) => applyRename(value),
        });
        /**
         * @param {string} value
         * @returns {void}
         */
        function applyRename(value: string): void {
            const wanted = normalizeSessionGroup(value);
            if (!wanted) throw new Error('分组名称不能为空');
            const targets = sessionsOfGroup(name, group, archived);
            if (!targets.length) return;
            const key = group ? group.key : '';
            
            const others: string[] = [];
            for (const session of deps.sessions()) {
                if (!session.group || session.group === name) continue;
                if (!!session.archivedAt !== !!archived) continue;
                if (aiWorkspaceKey(deps.sessionWorkspacePath(session)) !== key) continue;
                if (!others.includes(session.group)) others.push(session.group);
            }
            if (resolveSessionGroupName(wanted, others) !== wanted) {
                throw new Error('该工作区已有相近的分组，请换一个名字');
            }
            if (wanted === name) return;
            for (const session of targets) session.group = wanted;
            deps.logActivity('ai.session', targets[0].id, {op: 'rename-group', from: name, to: wanted, count: targets.length}, {actor: 'user', source: 'user'});
            deps.persistSessions();
            deps.renderSessionList();
            deps.flash('已将分组「' + name + '」重命名为「' + wanted + '」（' + targets.length + ' 条）');
        }
    }

    // 分组头「⋯」→ 解散分组：组内会话的 group 清空（移入「未分组」），会话本身不删。
    /**
     * @param {string} name
     * @param {{key: string} | null} group
     * @param {boolean | undefined} [archived]
     * @returns {void}
     */
    function dissolveSessionGroup(name: string, group: { key: string; } | null, archived?: boolean | undefined): void {
        const targets = sessionsOfGroup(name, group, archived);
        if (!targets.length) return;
        deps.askConfirm('解散分组「' + name + '」？组内 ' + targets.length + ' 条会话将移入「未分组」，会话本身不会被删除。', () => {
            for (const session of targets) session.group = '';
            deps.logActivity('ai.session', targets[0].id, {op: 'dissolve-group', group: name, count: targets.length}, {actor: 'user', source: 'user'});
            deps.persistSessions();
            deps.renderSessionList();
            deps.flash('已解散分组「' + name + '」，' + targets.length + ' 条会话移入未分组');
        }, '解散分组', undefined, 'danger');
    }

    return {setSessionGroup, sessionsOfGroup, renameSessionGroup, dissolveSessionGroup};
}
