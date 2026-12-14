// Both entry points (session and agent) use this provider adapter. Session
// identity, not availability of Git after restart, drives subsequent actions.
import type {Backend} from '../../types/backend.d.ts';
import type {SnapshotPreview} from '../../types/wire/isolation.d.ts';
import {evaluatePermissionRules, writeRuleSubject} from '../security/ai-permissions.ts';
type AgentBackend = Pick<Backend, 'GitWorktreeAdd'|'IsolationCreate'|'IsolationMode'>;
export type Mode = 'snapshot'|'git';
export type Creation = {provider?: Mode; name: string; path: string; branch: string; baseSha: string;
    baseRef?: string; excluded?: number; copied?: number; carried?: number; includeCopied?: number};

export function isSnapshot(wt: {name?: string; provider?: unknown; baseRef?: string} | undefined | null) {
    return !!wt && (wt.provider === 'snapshot' || !!wt.baseRef || /^snap-[a-f0-9]{32}$/.test(wt.name || ''));
}

// Old hosts only expose the Git methods. Do not catch RPC failures and
// silently switch a snapshot to another storage or write to the main root.
export async function isolationMode(backend: AgentBackend, root: string, preferred?: string): Promise<Mode> {
    if (preferred === 'snapshot') return 'snapshot';
    if (typeof backend.IsolationMode !== 'function') return 'git';
    const mode = await backend.IsolationMode(root);
    if (mode !== 'snapshot' && mode !== 'git') throw new Error('隔离方式不可用，未创建任务');
    return mode;
}

export async function createIsolation(backend: AgentBackend, root: string, label: string, owner: string,
    carry: boolean, mode?: Mode): Promise<Creation> {
    const resolved = mode || await isolationMode(backend, root);
    if (resolved === 'git') return await backend.GitWorktreeAdd(root, label, owner, carry) as Creation;
    const v = await backend.IsolationCreate(root, owner);
    if (v.provider !== 'snapshot' || !v.name || v.name !== v.baseRef || !v.path) {
        throw new Error('隔离副本未完成登记，任务未启动');
    }
    return {...v, branch: '', baseSha: ''};
}

// Called by spawn before granting the worker its writable roots. Failure
// bubbles to dispatch; the parent workspace is never a replacement draft.
export async function createAgentIsolation(backend: AgentBackend,
    parent: {workspace?: string; scope?: string; worktree?: {name?: string; provider?: unknown} | null},
    fallbackRoot: () => string, name: string, owner: string, forceSnapshot: boolean) {
    if (parent.scope === 'read') throw new Error('只读访问档不能创建子代理隔离区');
    const root = parent.workspace || fallbackRoot();
    if (!root) throw new Error('当前没有工作区范围：请先打开文件夹');
    const force = isSnapshot(parent.worktree) || forceSnapshot;
    const v = await createIsolation(backend, root, name, owner, false, force ? 'snapshot' : undefined);
    return {...snapshotMeta(v), name: v.name, branch: v.branch, path: v.path, baseSha: v.baseSha, createdAt: Date.now()};
}

export function snapshotMeta(w: {name?: string; provider?: unknown; baseRef?: string}) {
    return isSnapshot(w) ? {provider: 'snapshot' as const, baseRef: w.baseRef || w.name || ''} : {};
}

export function snapshotBlock(name: string) {
    const rel = '.cadt/worktree/' + name + '/';
    return [
        '<worktree>',
        '本会话使用目录快照，无需 Git。可写副本为 ' + rel + '（相对主目录）。',
        '不得直接修改主目录或其他副本；所有文件工具使用上面的完整相对前缀，不依赖命令 cwd。',
        '副本只含创建时纳入的普通文件，不共享依赖目录。不要创建链接、初始化仓库或提交。',
        '完成后调用 worktree_manage(action=export)，由用户审阅后回灌；冲突不改主目录，在副本处理后再导出。',
        '</worktree>',
    ].join('\n');
}

export type EditorSafety = {
    snapshotRules?: (session: any) => Promise<Parameters<typeof evaluatePermissionRules>[0]>;
    snapshotDirty?: (path: string) => boolean;
    joinPath: (root: string, rel: string) => string;
};

// Supplemental UI protection. Never turn blocked/conflict rows into approved
// rows. Go separately reads the actual project's deny policy and checks paths.
export async function protectPreview(p: SnapshotPreview, deps: EditorSafety, session: unknown, root: string, id: string) {
    const rules = await deps.snapshotRules?.(session);
    const dirty = deps.snapshotDirty;
    if (!rules?.write || !rules?.delete || !dirty) throw new Error('无法确认项目规则或编辑器状态');
    const files = p.files.map(f => {
        if (f.status !== 'ok') return f;
        const subject = writeRuleSubject(f.relPath);
        let reason = '';
        if (evaluatePermissionRules(rules, 'write', subject).decision === 'deny' ||
            (f.kind === 'delete' && evaluatePermissionRules(rules, 'delete', subject).decision === 'deny')) {
            reason = '项目权限禁止回灌此路径';
        } else {
            try {
                if (dirty(deps.joinPath(root, f.relPath)) !== false ||
                    dirty(deps.joinPath(root, '.cadt/worktree/' + id + '/' + f.relPath)) !== false) {
                    reason = '文件有未保存的编辑或状态未知，请先保存';
                }
            } catch { reason = '无法确认编辑器状态'; }
        }
        return reason ? {...f, status:'blocked', reason, added:0, removed:0, detail:''} : f;
    });
    const ready = files.filter(f => f.status === 'ok');
    return {...p, files, added:ready.reduce((sum,f) => sum + f.added, 0), removed:ready.reduce((sum,f) => sum + f.removed, 0)};
}

export function snapshotStatus(p: SnapshotPreview) {
    const groups = [
        ['可回灌', p.files.filter(f => f.status === 'ok')],
        ['待处理', p.files.filter(f => f.status === 'conflict' || f.status === 'blocked')],
        ['已包含', p.files.filter(f => f.status === 'skipped')],
    ] as const;
    return groups.map(([title,files]) => title + ' ' + files.length +
        (files.length ? '：' + files.slice(0,20).map(f => f.relPath + (f.reason ? '（' + f.reason + '）' : '')).join('、')
            + (files.length > 20 ? '…' : '') : '')).join('\n');
}

export function snapshotSummary(v: Creation) {
    return '已创建目录快照 .cadt/worktree/' + v.name + '/，复制 ' + v.copied + ' 个普通文件，排除 '
        + v.excluded + ' 个内部、敏感或依赖项。副本与主目录不共享可写内容。';
}

