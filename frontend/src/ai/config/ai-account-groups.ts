// ai-account-groups.ts：账号分组的纯函数与轮换运行时。
// 方案：docs/unfinished-plans/ai-api-key-rotation.md（§3.1 存储形态 / §3.2 sticky 切换）。
//
// 形态：成员是 profiles[] 里的完整元素 + groupId 字段；组元数据在 config.profileGroups
// （[{id, name}]，归一化见 ai-config-normalize.ts）。本模块只做三件事：
//   1. 纯函数：组成员表、会话跟随判定（session.accountGroupId 指向的组必须存在且有成员）；
//   2. 轮换运行时：进程内 sticky 游标 + 失效标记（不落盘，重启从第一个可用成员重来）；
//   3. 切换判定：401/403 立即失效换人；429 连续 ≥ RATE_LIMIT_STRIKES 次才换（Go 侧
//      已对单次 429 做退避重试，冒泡到前端的 429 意味着退避也救不回来）。
//
// 注意：ai/group/ 是「群聊」域，账号分组刻意放 config 域，两不相关。
import type {AIAppConfig, AIAppProfile, AIAppModelEntry, AIProfileGroup} from '../core/ai-contract-types.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {accountModelsOf, modelEntryOf, resolveModelId} from '../core/ai-config-model.ts';

// 组成员表：profiles[] 里 groupId 命中的完整元素，保持 profiles 顺序（= 创建顺序）。
type RotationMember = Pick<AIAppProfile, 'id' | 'groupId' | 'catalogPlatform'> & {name?: string};
type AccountDirectory<T extends RotationMember = AIAppProfile> = {profiles?: T[]; profileGroups?: AIProfileGroup[]};
type SelectionConfig = AccountDirectory & Pick<AIAppConfig, 'activeProfileId' | 'activeGroupId' | 'activeModelId'>;
export function accountGroupMembers<T extends RotationMember>(config: AccountDirectory<T> | null | undefined, groupId: string): T[] {
    const gid = aiTextOf(groupId);
    if (!gid || !config || !Array.isArray(config.profiles)) return [];
    return config.profiles.filter((profile) => profile && aiTextOf(profile.groupId) === gid);
}

// 组元数据（profileGroups 注册表里的一条），不存在返回 null。
export function accountGroupById(config: AccountDirectory<RotationMember> | null | undefined, groupId: string): AIProfileGroup | null {
    const gid = aiTextOf(groupId);
    if (!gid || !config || !Array.isArray(config.profileGroups)) return null;
    return config.profileGroups.find((group) => group && aiTextOf(group.id) === gid) || null;
}

// 会话是否「跟随组轮换」：accountGroupId 指向现存且有成员的组才有效。
// 返回归一后的组 id（'' = 不跟随）。历史会话的悬空 id（组被解散后残留）按不跟随处理，
// 解散动作本身会清成员 groupId 与会话标记，这里是读侧兜底。
export function sessionFollowingGroupId(session: {accountGroupId?: string} | null | undefined, config: AccountDirectory | null | undefined): string {
    const gid = aiTextOf(session && session.accountGroupId);
    if (!gid) return '';
    return accountGroupMembers(config, gid).length ? gid : '';
}

// 组是否自动轮换（缺省 true；rotation === false = 纯分类组，成员由用户手动选，不随 401/429 切换）。
export function accountGroupRotates(config: AccountDirectory, groupId: string): boolean {
    const meta = accountGroupById(config, groupId);
    return !meta || meta.rotation !== false;
}

// ===== 组内当前选中（内部态，与「外部选中哪个组」解耦） =====
// 存储形态：profileGroups[].currentMemberId（随 config 落盘）。外部只选「组」，
// 组内用哪个成员由这里决定——改这里的当前成员不会改变窗口默认选中的组，反过来
// 外部切组也不改写别的组的当前成员。失效成员（已移出组 / 被删）按第一个成员兜底。
export function groupCurrentMemberId(config: AccountDirectory<RotationMember>, groupId: string): string {
    const members = accountGroupMembers(config, groupId);
    if (!members.length) return '';
    const meta = accountGroupById(config, groupId);
    const wanted = aiTextOf(meta && meta.currentMemberId);
    return members.some((member) => aiTextOf(member.id) === wanted) ? wanted : aiTextOf(members[0].id);
}

// 组内当前成员（profile 对象）；空组返回 null。
export function groupCurrentMember(config: AccountDirectory, groupId: string): AIAppProfile | null {
    const id = groupCurrentMemberId(config, groupId);
    if (!id) return null;
    return accountGroupMembers(config, groupId).find((member) => aiTextOf(member.id) === id) || null;
}

// 写组内当前成员（只写内存，落盘由调用方 saveConfig）；成员不在组内返回 false。
export function setGroupCurrentMemberId(config: AccountDirectory<RotationMember>, groupId: string, memberId: string): boolean {
    const meta = accountGroupById(config, groupId);
    const id = aiTextOf(memberId);
    if (!meta || !id) return false;
    if (!accountGroupMembers(config, groupId).some((member) => aiTextOf(member.id) === id)) return false;
    meta.currentMemberId = id;
    return true;
}

// ===== 分组模型清单（模型归分组，与子账号解耦） =====
// 存储形态：profileGroups[].models[]（条目形状与 normalizeModelEntry 一致）+
// profileGroups[].lastModelId（组记住的条目）。组内成员的 models[] 不再存清单
// （归一化时清空），子账号只剩连接与凭证；散账号（无组）模型仍挂自己身上。
export function groupModels(config: AccountDirectory, groupId: string): AIAppModelEntry[] {
    const meta = accountGroupById(config, groupId);
    return meta && Array.isArray(meta.models) ? meta.models : [];
}

// 账号生效的模型清单：组内成员 → 分组清单；散账号 → 自己的 models[]。
// 真实现是 core/ai-config-model 的 accountModelsOf（叶子层，本模块只是从 config 取分组表）。
export function effectiveModelsOf(config: AccountDirectory | null | undefined, profile: AIAppProfile | null | undefined): AIAppModelEntry[] {
    return accountModelsOf(profile, config && config.profileGroups);
}

// 账号记住的条目 id（组内看分组的 lastModelId，散账号看自己的）。
export function effectiveLastModelIdOf(config: AccountDirectory | null | undefined, profile: AIAppProfile | null | undefined): string {
    const gid = aiTextOf(profile && profile.groupId);
    const meta = gid ? accountGroupById(config, gid) : null;
    return meta ? aiTextOf(meta.lastModelId) : aiTextOf(profile && profile.lastModelId);
}

// 记住某账号的条目选择：组内写分组清单的 lastModelId，散账号写自己的 lastModelId。
export function rememberEffectiveModelId(config: AccountDirectory, profile: AIAppProfile, entryId: string): void {
    const gid = aiTextOf(profile && profile.groupId);
    const meta = gid ? accountGroupById(config, gid) : null;
    const id = aiTextOf(entryId);
    if (meta) meta.lastModelId = id;
    else if (profile) profile.lastModelId = id;
}

// 账号的回落条目（没显式传条目时用）：激活账号看窗口当前条目，其余看生效清单记住的条目。
// configForProfile 的兜底走这里，面板只留一行调用（行数纪律）。
export function fallbackEntryOf(config: SelectionConfig, profile: AIAppProfile | null | undefined, isActive: boolean): AIAppModelEntry | null {
    const holder = {models: effectiveModelsOf(config, profile)};
    const wanted = isActive ? aiTextOf(config && config.activeModelId) : effectiveLastModelIdOf(config, profile);
    return modelEntryOf(holder, wanted);
}

// 外部选中（activeGroupId）与实际生效账号对齐：组不存在 / 空组 → 清外部选中；否则
// activeProfileId + activeModelId 落到组内当前成员。归一化、导入、删改组成员后共用。
export function alignActiveGroupSelection(config: SelectionConfig): void {
    const gid = aiTextOf(config && config.activeGroupId);
    if (!gid) return;
    const member = groupCurrentMember(config, gid);
    if (!member) {
        config.activeGroupId = '';
        return;
    }
    config.activeProfileId = aiTextOf(member.id);
    // 模型条目归分组：activeModelId 必须落在分组清单里（组清单空时回落组 lastModelId / 首条目）
    const meta = accountGroupById(config, gid);
    config.activeModelId = resolveModelId({models: (meta && meta.models) || []},
        config.activeModelId, meta && meta.lastModelId);
}

// 连续 429 次数达到该值才切换成员（§3.2：长冻结才切，单次 429 交给 Go 的退避重试）。
export const RATE_LIMIT_STRIKES = 2;

// ===== 轮换运行时（进程内状态，永不落盘） =====
export type AccountRotation = {
    /** sticky 选成员：游标仍可用就粘住；游标失效/未设则按顺序找下一个可用者。全失效返回 null。 */
    selectMember: <T extends RotationMember>(config: AccountDirectory<T>, groupId: string) => T | null;
    /** 标记成员本次运行中失效（401/403 或达到 429 阈值），返回是否标记成功（重复标记幂等）。 */
    markInvalid: (groupId: string, profileId: string, reason: string) => boolean;
    /** 记一次 429：返回 true 表示连续次数达到 RATE_LIMIT_STRIKES、应当切换。 */
    noteRateLimited: (groupId: string, profileId: string) => boolean;
    /** 请求成功：清该成员的 429 连击（「连续」以成功为界）。 */
    noteSuccess: (groupId: string, profileId: string) => void;
    /** 把游标从 failedId 挪到下一个可用成员（按组内顺序环绕）；全失效返回 null。 */
    switchFrom: <T extends RotationMember>(config: AccountDirectory<T>, groupId: string, failedId: string) => T | null;
    /** 把进程内游标指向某成员（会话自己 pin 了成员时用）：只动游标，不改分组默认成员。 */
    noteSticky: (groupId: string, profileId: string) => void;
    /** 读口（UI 红点 / 选择器展示）：当前游标与失效名单。 */
    snapshot: (groupId: string) => {currentId: string; invalid: {id: string; reason: string}[]};
};

export function createAccountRotation(): AccountRotation {
    // groupId -> Set(失效成员 id)；groupId|profileId -> 'auth' | 'rate'
    const invalid = new Map<string, Set<string>>();
    const reasons = new Map<string, string>();
    // groupId|profileId -> 连续 429 计数；groupId -> sticky 游标（当前成员 id）
    const strikes = new Map<string, number>();
    const cursor = new Map<string, string>();

    function invalidSet(groupId: string) {
        let set = invalid.get(groupId);
        if (!set) {
            set = new Set<string>();
            invalid.set(groupId, set);
        }
        return set;
    }

    function availableMembers<T extends RotationMember>(config: AccountDirectory<T>, groupId: string) {
        const dead = invalidSet(groupId);
        return accountGroupMembers(config, groupId).filter((member) => !dead.has(aiTextOf(member.id)));
    }

    return {
        selectMember<T extends RotationMember>(config: AccountDirectory<T>, groupId: string) {
            const gid = aiTextOf(groupId);
            const available = availableMembers(config, gid);
            if (!available.length) return null;
            // 组内当前选中（落盘的 currentMemberId）优先：它是「组内部选中态」，与外部
            // （窗口默认 / 会话）解耦——外层只决定用哪个组，组内用哪个成员由这里说了算。
            const storedId = groupCurrentMemberId(config, gid);
            const stored = storedId
                ? available.find((member) => aiTextOf(member.id) === storedId) : null;
            const cursorId = aiTextOf(cursor.get(gid));
            const stuck = cursorId && available.find((member) => aiTextOf(member.id) === cursorId);
            // 粘住顺序：组内当前成员 → 进程内游标 → 第一个可用（prompt cache 按 key
            // 隔离，无谓切换即丢缓存）。纯分类组同样走这条：固定用户选定的那个成员。
            const pick = stored || stuck || available[0];
            if (pick) {
                cursor.set(gid, aiTextOf(pick.id));
                // 组元数据的当前成员与实际选择保持一致（内存态，落盘由上层 saveConfig）
                setGroupCurrentMemberId(config, gid, aiTextOf(pick.id));
            }
            return pick;
        },
        markInvalid(groupId: string, profileId: string, reason: string) {
            const gid = aiTextOf(groupId);
            const id = aiTextOf(profileId);
            if (!gid || !id) return false;
            const set = invalidSet(gid);
            if (set.has(id)) return false;
            set.add(id);
            reasons.set(gid + '|' + id, reason === 'rate' ? 'rate' : 'auth');
            strikes.delete(gid + '|' + id);
            return true;
        },
        noteRateLimited(groupId: string, profileId: string) {
            const key = aiTextOf(groupId) + '|' + aiTextOf(profileId);
            const next = (strikes.get(key) || 0) + 1;
            strikes.set(key, next);
            return next >= RATE_LIMIT_STRIKES;
        },
        noteSuccess(groupId: string, profileId: string) {
            strikes.delete(aiTextOf(groupId) + '|' + aiTextOf(profileId));
        },
        noteSticky(groupId: string, profileId: string) {
            const gid = aiTextOf(groupId);
            const id = aiTextOf(profileId);
            if (gid && id) cursor.set(gid, id);
        },
        switchFrom<T extends RotationMember>(config: AccountDirectory<T>, groupId: string, failedId: string) {
            const gid = aiTextOf(groupId);
            // failedId 已在失效名单时 switchFrom 不重复标（幂等）；带 id 进来则先标。
            if (aiTextOf(failedId)) invalidSet(gid).add(aiTextOf(failedId));
            const available = availableMembers(config, gid);
            if (!available.length) return null;
            // 按组内顺序从失效成员「下一个」开始环绕找（创建顺序语义，§3.2）
            const members = accountGroupMembers(config, gid);
            const failedIndex = members.findIndex((member) => aiTextOf(member.id) === aiTextOf(failedId));
            for (let step = 1; step <= members.length; step++) {
                const candidate = members[(failedIndex + step) % members.length];
                if (candidate && !invalid.get(gid)!.has(aiTextOf(candidate.id))) {
                    cursor.set(gid, aiTextOf(candidate.id));
                    // 自动切换同样落到组内当前成员：重发用的就是它，UI 与后续轮次保持一致
                    setGroupCurrentMemberId(config, gid, aiTextOf(candidate.id));
                    return candidate;
                }
            }
            return null;
        },
        snapshot(groupId: string) {
            const gid = aiTextOf(groupId);
            const set = invalid.get(gid);
            const list: {id: string; reason: string}[] = [];
            if (set) {
                for (const id of set) list.push({id, reason: reasons.get(gid + '|' + id) || 'auth'});
            }
            return {currentId: aiTextOf(cursor.get(gid)), invalid: list};
        },
    };
}
