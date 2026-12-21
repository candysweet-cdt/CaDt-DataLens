// Both entry points (session and agent) use this provider adapter. Session
// identity, not availability of Git after restart, drives subsequent actions.
import type {Backend} from '../../types/backend.d.ts';
import type {SnapshotPreview} from '../../types/wire/isolation.d.ts';
import {evaluatePermissionRules, writeRuleSubject} from '../security/ai-permissions.ts';
import {
    expectedIsolationPaths,
    isolationLocationOk,
    isolationWritePrefix,
    normalizeIsolationPath,
    resolveIsolationLayout,
} from './ai-worktree-paths.ts';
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

// 位置校验（fail-closed）：隔离区必须落在**本工作区的隔离区位置**——外置模式 = 数据根的
// worktree/，项目模式 = 主根的 .cadt/worktree/。落在别处（尤其主根内）说明宿主与前端对
// 存放位置的判断不一致：宁可报错，也不能让改动落在主根或无人认领的目录。
// 主会话与子代理共用这一个口子（createIsolation 是隔离区创建的唯一入口）。
async function assertIsolationLocation(backend: AgentBackend, root: string, created: {name?: string; path?: string} | null | undefined) {
    const fail = (message: string) => {
        throw Object.assign(new Error(message), {code: 'WORKTREE_LOCATION'});
    };
    // 旧宿主不返回隔离区路径（也没有外部存储能力，无从校验）：放行，保持旧行为。
    if (!created || !created.path) return;
    if (!created.name) fail('隔离区未完成登记，任务未启动');
    let layout: any = null;
    try {
        layout = await resolveIsolationLayout(backend, root, {forWrite: true});
    } catch (e) {
        fail('无法确认工作区数据目录：' + String(((e as Error)?.message) || e));
    }
    if (!layout || !layout.ok) fail('无法确认工作区数据目录，隔离区未启动');
    if (!isolationLocationOk(layout, root, created.name, created.path, {strict: true})) {
        const expected = expectedIsolationPaths(layout, root, created.name, {strict: true})[0] || '(未知)';
        fail('隔离区位置异常（期望 ' + expected + '，实际 ' + normalizeIsolationPath(created.path)
            + '）：隔离区不在工作区的隔离区目录下，已中止');
    }
}

export async function createIsolation(backend: AgentBackend, root: string, label: string, owner: string,
    carry: boolean, mode?: Mode): Promise<Creation> {
    const resolved = mode || await isolationMode(backend, root);
    if (resolved === 'git') {
        const created = await backend.GitWorktreeAdd(root, label, owner, carry) as Creation;
        await assertIsolationLocation(backend, root, created);
        return created;
    }
    const v = await backend.IsolationCreate(root, owner);
    if (v.provider !== 'snapshot' || !v.name || v.name !== v.baseRef || !v.path) {
        throw new Error('隔离副本未完成登记，任务未启动');
    }
    await assertIsolationLocation(backend, root, v);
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

// 目录快照的可写副本前缀：副本在主根内 → 相对路径（.cadt/worktree/<id>/）；
// 工作区数据外置时副本在数据根下、不在主根内 → 绝对路径（相对写法会落到主根，等于没隔离）。
export function snapshotBlock(wt: {name?: string; path?: string} | string | null | undefined, root?: any) {
    const name = typeof wt === 'string' ? wt : (wt && wt.name ? wt.name : '');
    if (!name) return '';
    const registered = (wt && typeof wt !== 'string') ? (wt.path || '') : '';
    const prefix = isolationWritePrefix({root, name, path: registered});
    const abs = /^[A-Za-z]:[\\/]/.test(prefix) || prefix.startsWith('/');
    return [
        '<worktree>',
        '本会话使用目录快照，无需 Git。可写副本为 ' + prefix + '/' + (abs ? '（绝对路径，不在主根内）' : '（相对主目录）') + '。',
        '不得直接修改主目录或其他副本；所有文件工具使用上面的完整前缀，不依赖命令 cwd。',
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
// copyDir = 副本目录的**绝对路径**（外置模式下在数据根下，不在主根内——按主根拼会指错地方）。
export async function protectPreview(p: SnapshotPreview, deps: EditorSafety, session: unknown, root: string, copyDir: string) {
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
                    dirty(deps.joinPath(copyDir, f.relPath)) !== false) {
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

export function snapshotSummary(v: Creation, root?: any) {
    const prefix = isolationWritePrefix({root, name: v.name, path: v.path});
    return '已创建目录快照 ' + prefix + '/，复制 ' + v.copied + ' 个普通文件，排除 '
        + v.excluded + ' 个内部、敏感或依赖项。副本与主目录不共享可写内容。';
}

