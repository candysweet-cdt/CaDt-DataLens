// model-list-ops.ts：独立设置窗模型列表的脱敏视图与白名单操作（纯函数，无 DOM）。
//
// 与主窗口 ai-model-settings 的列表行为对齐：账号顺序即 profiles 顺序、分组按成员聚合、
// 切换当前账号、复制账号/分组、移出/同步组成员、拖拽排序。全部只动白名单字段，
// 不读取也不回传密钥到页面。
import {aiNowId} from './shared.ts';

type AccountRuntime = {now?: () => number; id?: (prefix: string) => string};

function profilesOf(raw: any): any[] {
    return raw && Array.isArray(raw.profiles) ? raw.profiles : [];
}

function groupsOf(raw: any): any[] {
    return raw && Array.isArray(raw.profileGroups) ? raw.profileGroups : [];
}

function groupOf(raw: any, profile: any): any {
    const gid = profile && typeof profile.groupId === 'string' ? profile.groupId : '';
    if (!gid) return null;
    return groupsOf(raw).find((g: any) => g && String(g.id || '') === gid) || null;
}

function effectiveModelsOf(raw: any, profile: any): any[] {
    const group = groupOf(raw, profile);
    if (group && Array.isArray(group.models)) return group.models;
    return profile && Array.isArray(profile.models) ? profile.models : [];
}

function effectiveLastModelIdOf(raw: any, profile: any): string {
    const group = groupOf(raw, profile);
    const groupLast = group && typeof group.lastModelId === 'string' ? group.lastModelId : '';
    return groupLast || (profile && typeof profile.lastModelId === 'string' ? profile.lastModelId : '');
}

export type AIAccountListItem = {
    id: string;
    name: string;
    provider: string;
    baseURL: string;
    hasApiKey: boolean;
    note: string;
    groupId: string;
    active: boolean;
    usageEnabled: boolean;
    modelCount: number;
    activeModel: string;
    models: Array<{id: string; model: string}>;
};

export type AIAccountGroupListItem = {
    id: string;
    name: string;
    rotation: boolean;
    currentMemberId: string;
    memberIds: string[];
    modelCount: number;
};

export type AIPageModelList = {
    accounts: AIAccountListItem[];
    groups: AIAccountGroupListItem[];
    activeProfileId: string;
    activeGroupId: string;
};

/** 模型页脱敏列表视图：账号顺序即持久化 profiles 顺序；分组按成员聚合。 */
export function accountListViews(raw: any): AIPageModelList {
    const profiles = profilesOf(raw);
    const activeProfileId = String(raw && raw.activeProfileId || '');
    const activeModelId = String(raw && raw.activeModelId || '');
    const accounts: AIAccountListItem[] = [];
    for (const profile of profiles) {
        if (!profile || typeof profile !== 'object') continue;
        const id = String(profile.id || '').trim();
        if (!id) continue;
        const group = groupOf(raw, profile);
        const entries: Array<{id: string; model: string}> = [];
        for (const entry of effectiveModelsOf(raw, profile)) {
            if (!entry || typeof entry !== 'object') continue;
            const entryId = typeof entry.id === 'string' ? entry.id.trim() : '';
            const model = typeof entry.model === 'string' ? entry.model.trim() : '';
            if (!entryId && !model) continue;
            entries.push({id: entryId, model});
        }
        const active = id === activeProfileId;
        const lastId = active ? activeModelId : effectiveLastModelIdOf(raw, profile);
        const entry = entries.find(item => item.id === lastId) || entries[0];
        accounts.push({
            id,
            name: String(profile.name || '未命名账号'),
            provider: typeof profile.provider === 'string' ? profile.provider : 'openai',
            baseURL: typeof profile.baseURL === 'string' ? profile.baseURL : '',
            hasApiKey: typeof profile.apiKey === 'string' && profile.apiKey.trim() !== '',
            note: String(profile.note == null ? '' : profile.note),
            groupId: group ? String(group.id || '') : '',
            active,
            usageEnabled: !!(profile.usage && typeof profile.usage === 'object' && profile.usage.enabled === true),
            modelCount: entries.length,
            activeModel: entry ? entry.model : '',
            models: entries,
        });
    }
    const groups: AIAccountGroupListItem[] = [];
    for (const meta of groupsOf(raw)) {
        if (!meta || typeof meta !== 'object') continue;
        const id = String(meta.id || '').trim();
        if (!id) continue;
        const memberIds = profiles.filter((p: any) => p && String(p.groupId || '') === id)
            .map((p: any) => String(p.id || '')).filter(Boolean);
        const models = Array.isArray(meta.models) ? meta.models : [];
        groups.push({
            id,
            name: String(meta.name || '账号分组'),
            rotation: meta.rotation !== false,
            currentMemberId: String(meta.currentMemberId || ''),
            memberIds,
            modelCount: models.filter((entry: any) => entry && String(entry.model || '').trim()).length,
        });
    }
    return {accounts, groups, activeProfileId, activeGroupId: String(raw && raw.activeGroupId || '')};
}

/** 设为当前账号：散账号清外部组选中；组内成员同步组内当前成员。 */
export function switchAccountInConfig(raw: Record<string, unknown>, id: string): boolean {
    const profile = profilesOf(raw).find((p: any) => p && String(p.id || '') === String(id || ''));
    if (!profile) return false;
    const models = effectiveModelsOf(raw, profile);
    const lastId = effectiveLastModelIdOf(raw, profile);
    const active = models.find((entry: any) => entry && String(entry.id || '') === lastId)
        || models.find((entry: any) => entry && String(entry.model || '').trim())
        || models[0];
    raw.activeProfileId = String(profile.id);
    raw.activeModelId = active ? String(active.id || '') : '';
    const group = groupOf(raw, profile);
    raw.activeGroupId = group ? String(group.id || '') : '';
    if (group) group.currentMemberId = String(profile.id);
    return true;
}

/** 组内当前成员（圆环 / 折叠摘要）。 */
export function setGroupMemberInConfig(raw: Record<string, unknown>, groupId: string, memberId: string): boolean {
    const meta = groupsOf(raw).find((g: any) => g && String(g.id || '') === String(groupId || ''));
    if (!meta) return false;
    const profile = profilesOf(raw).find((p: any) => p && String(p.id || '') === String(memberId || ''));
    if (!profile || String(profile.groupId || '') !== String(meta.id || '')) return false;
    meta.currentMemberId = String(profile.id);
    return true;
}

/** 复制账号（含密钥与生效模型清单）；返回新 id，失败返回 ''。 */
export function duplicateAccountInConfig(raw: Record<string, unknown>, id: string, runtime: AccountRuntime = {}): string {
    const profiles = profilesOf(raw);
    const profile = profiles.find((p: any) => p && String(p.id || '') === String(id || ''));
    if (!profile) return '';
    const makeId = runtime.id || aiNowId;
    let newId = makeId('profile-');
    while (profiles.some((p: any) => p && p.id === newId)) newId = makeId('profile-');
    const copy = JSON.parse(JSON.stringify(profile));
    copy.id = newId;
    copy.preferWebSocket = false;
    copy.name = (profile.name || '账号') + ' 副本';
    copy.models = JSON.parse(JSON.stringify(effectiveModelsOf(raw, profile)));
    copy.lastModelId = effectiveLastModelIdOf(raw, profile);
    copy.groupId = '';
    profiles.push(copy);
    raw.activeProfileId = newId;
    raw.activeGroupId = '';
    raw.activeModelId = String((copy.models || []).find((entry: any) => entry && String(entry.model || '').trim())?.id || '');
    return newId;
}

/** 移出分组：成员变回散账号，继承分组模型清单。 */
export function removeAccountFromGroupInConfig(raw: Record<string, unknown>, id: string): boolean {
    const profile = profilesOf(raw).find((p: any) => p && String(p.id || '') === String(id || ''));
    if (!profile || !profile.groupId) return false;
    const meta = groupOf(raw, profile);
    if (!meta) return false;
    profile.groupId = '';
    profile.models = JSON.parse(JSON.stringify(Array.isArray(meta.models) ? meta.models : []));
    profile.lastModelId = String(meta.lastModelId || '');
    if (meta.currentMemberId === String(profile.id)) meta.currentMemberId = '';
    if (String(raw.activeProfileId || '') === String(profile.id)) {
        raw.activeGroupId = '';
        raw.activeModelId = String(profile.lastModelId || profile.models[0]?.id || '');
    }
    return true;
}

const GROUP_SYNC_FIELDS = ['provider', 'baseURL', 'temperature',
    'model', 'maxTokens', 'thinking', 'thinkingBudget', 'reasoningEffort', 'contextWindow'];

/** 以此账号为源同步连接域字段给同组其他成员（密钥/名称/用量/代理/请求头不变）；返回同步数。 */
export function syncGroupFromAccountInConfig(raw: Record<string, unknown>, id: string): number {
    const source = profilesOf(raw).find((p: any) => p && String(p.id || '') === String(id || ''));
    if (!source || !source.groupId) return 0;
    const meta = groupOf(raw, source);
    if (!meta) return 0;
    const targets = profilesOf(raw).filter((p: any) => p && p.groupId === meta.id && p.id !== source.id);
    for (const target of targets) syncAccountConnectionFields(source, target);
    return targets.length;
}

/** 两窗统一的组内同步白名单。目标改变时撤销旧端点的 WebSocket 偏好，不从源账号继承。 */
export function syncAccountConnectionFields(source: Record<string, unknown>, target: Record<string, unknown>) {
    if (target.provider !== source.provider || target.baseURL !== source.baseURL) target.preferWebSocket = false;
    for (const key of GROUP_SYNC_FIELDS) {
        target[key] = typeof source[key] === 'object' && source[key] !== null
            ? JSON.parse(JSON.stringify(source[key])) : source[key];
    }
}

function emptyUsageConfig(): Record<string, unknown> {
    return {
        enabled: false, template: 'official', planProvider: 'kimi', code: '', apiKey: '', baseUrl: '',
        extraFields: {}, timeoutSec: 10, autoIntervalMin: 5,
    };
}

/** 复制分组（成员副本密钥清空、用量配置重置、模型归新分组）；返回新组 id 或 null。 */
export function duplicateGroupInConfig(raw: Record<string, unknown>, groupId: string, runtime: AccountRuntime = {}): string | null {
    const groups = groupsOf(raw);
    const meta = groups.find((g: any) => g && String(g.id || '') === String(groupId || ''));
    if (!meta) return null;
    const profiles = profilesOf(raw);
    const members = profiles.filter((p: any) => p && String(p.groupId || '') === String(meta.id));
    const makeId = runtime.id || aiNowId;
    let gid = makeId('agroup-');
    while (groups.some((g: any) => g && g.id === gid)) gid = makeId('agroup-');
    const nextMeta: any = {
        id: gid,
        name: (meta.name || '账号分组') + ' 副本',
        rotation: meta.rotation !== false,
        currentMemberId: '',
        models: JSON.parse(JSON.stringify(Array.isArray(meta.models) ? meta.models : [])),
        lastModelId: String(meta.lastModelId || ''),
    };
    groups.push(nextMeta);
    const copies: any[] = [];
    for (const member of members) {
        const copy = JSON.parse(JSON.stringify(member));
        let id = makeId('profile-');
        while (profiles.some((p: any) => p && p.id === id)) id = makeId('profile-');
        copy.id = id;
        copy.preferWebSocket = false;
        copy.name = (member.name || '未命名账号') + ' 副本';
        copy.apiKey = '';
        copy.models = [];
        copy.lastModelId = '';
        copy.usage = emptyUsageConfig();
        copy.groupId = gid;
        copies.push(copy);
    }
    if (copies.length) nextMeta.currentMemberId = copies[0].id;
    const ids = new Set(members.map((m: any) => m.id));
    let lastAt = -1;
    profiles.forEach((p: any, index: number) => { if (p && ids.has(p.id)) lastAt = index; });
    profiles.splice(lastAt >= 0 ? lastAt + 1 : profiles.length, 0, ...copies);
    return gid;
}

/** 单个账号重排（拖拽）；返回是否改动。 */
export function reorderAccountInConfig(raw: Record<string, unknown>, draggedId: string, targetId: string, before: boolean): boolean {
    const profiles = profilesOf(raw);
    const from = profiles.findIndex((item: any) => item && item.id === draggedId);
    if (from < 0 || draggedId === targetId) return false;
    const [moved] = profiles.splice(from, 1);
    const to = profiles.findIndex((item: any) => item && item.id === targetId);
    if (to < 0) {
        profiles.splice(from, 0, moved);
        return false;
    }
    profiles.splice(before ? to : to + 1, 0, moved);
    return true;
}

/** 整组重排（拖拽，落点归一到组块边界）；返回是否改动。 */
export function moveGroupInConfig(raw: Record<string, unknown>, groupId: string, targetId: string, before: boolean): boolean {
    const profiles = profilesOf(raw);
    const gid = String(groupId || '');
    const groupMembersOf = (g: string) => profiles.filter((p: any) => p && String(p.groupId || '') === g);
    const members = groupMembersOf(gid);
    if (!members.length) return false;
    let anchorId = String(targetId || '');
    const targetGid = anchorId.startsWith('group:') ? anchorId.slice(6) : '';
    if (targetGid) {
        const targetMembers = groupMembersOf(targetGid);
        if (!targetMembers.length) return false;
        anchorId = before ? targetMembers[0].id : targetMembers[targetMembers.length - 1].id;
    } else {
        const targetProfile = profiles.find((p: any) => p && p.id === anchorId);
        const anchorGid = targetProfile ? String(targetProfile.groupId || '') : '';
        if (anchorGid && anchorGid !== gid) {
            const anchorMembers = groupMembersOf(anchorGid);
            if (anchorMembers.length) anchorId = before ? anchorMembers[0].id : anchorMembers[anchorMembers.length - 1].id;
        }
    }
    const memberIds = new Set(members.map((m: any) => m.id));
    if (memberIds.has(anchorId)) return false;
    const rest = profiles.filter((p: any) => p && !memberIds.has(p.id));
    const at = rest.findIndex((p: any) => p.id === anchorId);
    if (at < 0) return false;
    rest.splice(before ? at : at + 1, 0, ...members);
    profiles.splice(0, profiles.length, ...rest);
    return true;
}
