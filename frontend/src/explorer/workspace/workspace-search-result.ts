// Human-facing multi-root search transport. Keep native paths, model tools
// and the older arbitrary-path search RPC out of the structured member lane.
import {resolveWorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';
import type {WorkspaceProfile, WorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';

export const WORKSPACE_LITERAL_LIMIT = 400;
export type WorkspaceLiteralKind = 'name' | 'text';
export type WorkspaceLiteralScope = {scope: 'all'} | {scope: 'member'; rootId: string};
export type WorkspaceLiteralRequest = WorkspaceLiteralScope & {
    workspaceId: string;
    revision: number;
    kind: WorkspaceLiteralKind;
    query: string;
    caseSensitive: boolean;
    limit: number;
};
export type WorkspaceLiteralHit = {
    ref: WorkspaceReference;
    revision: number;
    qualifiedPath: string;
    line: number;
};
export type WorkspaceLiteralNotice = {rootId: string; alias: string; message: string};
export type WorkspaceLiteralReply = {hits: WorkspaceLiteralHit[]; notices: WorkspaceLiteralNotice[]; capped: boolean};

const plain = (v: unknown): Record<string, unknown> | null =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const countOf = (input: unknown, max: number) => typeof input === 'number' &&
    Number.isSafeInteger(input) && input >= 0 && input <= max ? input : null;

const reasons = new Map<string,string>([
    ['result-limit','已满 400 条'],
    ['scan-limit','达到单文件或扫描上限'],
    ['offline','离线或不可访问'],
    ['protected','来源不支持安全搜索'],
    ['changed','来源已变化'],
    ['unreadable','有部分内容未能读取'],
]);

function expectedSources(profile: WorkspaceProfile, request: WorkspaceLiteralRequest) {
    const major = profile.roots.find(root => root.id === profile.major);
    if (!major || profile.id !== request.workspaceId || profile.revision !== request.revision) return [];
    return request.scope === 'all'
        ? [major, ...profile.roots.filter(root => root.id !== major.id)]
        : profile.roots.filter(root => root.id === request.rootId && root.id !== major.id);
}

export function projectWorkspaceLiteralReply(raw: unknown, profile: WorkspaceProfile, request: WorkspaceLiteralRequest): WorkspaceLiteralReply | null {
    const response = plain(raw);
    if (!response || response.workspaceId !== request.workspaceId || response.revision !== request.revision ||
        response.limit !== WORKSPACE_LITERAL_LIMIT || !Array.isArray(response.results) ||
        response.results.length > WORKSPACE_LITERAL_LIMIT ||
        response.reachedLimit !== (response.results.length === WORKSPACE_LITERAL_LIMIT) ||
        !Array.isArray(response.sources)) return null;
    const sources = expectedSources(profile, request);
    if (!sources.length || sources.length !== response.sources.length) return null;
    const notices: WorkspaceLiteralNotice[] = [];
    const eligible = new Map<string, number>();
    for (const [index, source] of sources.entries()) {
        const row = plain(response.sources[index]);
        if (!row || row.rootId !== source.id || row.alias !== source.alias) return null;
        const qualifier = typeof row.reason === 'string' ? reasons.get(row.reason) : undefined;
        if (row.state === 'skipped' || row.state === 'partial') {
            if (!qualifier) return null;
            const prefix = row.state === 'skipped' ? '未搜索：' : '结果可能不全：';
            notices.push({rootId: source.id, alias: source.alias, message: prefix + qualifier});
        } else if (row.state !== 'searched' || row.reason) {
            return null;
        }
        const nonText = countOf(row.skippedNonText, 8192);
        if (nonText === null) return null;
        if (nonText) notices.push({rootId: source.id, alias: source.alias, message: `已跳过 ${nonText} 个非普通 UTF-8 文本文件`});
        if (row.state !== 'skipped') eligible.set(source.id, index);
    }
    const hits: WorkspaceLiteralHit[] = [];
    const seen = new Set<string>();
    let lastIndex = -1;
    for (const rawHit of response.results) {
        const hit = plain(rawHit);
        if (!hit || hit.workspaceId !== profile.id || typeof hit.rootId !== 'string' ||
            typeof hit.relativePath !== 'string' || hit.relativePath.length > 2048) return null;
        const sourceIndex = eligible.get(hit.rootId);
        if (sourceIndex == null || sourceIndex < lastIndex) return null;
        lastIndex = sourceIndex;
        const line = countOf(hit.line ?? 0, 96 << 10);
        if (line === null || (request.kind === 'text') !== (line > 0)) return null;
        const ref = {workspaceId: profile.id, rootId: hit.rootId, relativePath: hit.relativePath};
        const resolved = resolveWorkspaceReference(profile, ref, 'file');
        if (resolved.code !== 'OK' || resolved.target.relativePath !== ref.relativePath ||
            resolved.target.displayPath !== hit.displayPath) return null;
        const identity = JSON.stringify([ref.rootId, ref.relativePath, line]);
        if (seen.has(identity)) return null;
        seen.add(identity);
        hits.push({ref,revision:profile.revision,qualifiedPath:resolved.target.displayPath,line});
    }
    return {hits, notices, capped:response.reachedLimit};
}
