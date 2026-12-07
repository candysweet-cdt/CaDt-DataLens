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
import {aiTextOf} from '../core/ai-constants.ts';

// 组成员表：profiles[] 里 groupId 命中的完整元素，保持 profiles 顺序（= 创建顺序）。
export function accountGroupMembers(config: any, groupId: string): any[] {
    const gid = aiTextOf(groupId);
    if (!gid || !config || !Array.isArray(config.profiles)) return [];
    return config.profiles.filter((profile: any) => profile && aiTextOf(profile.groupId) === gid);
}

// 组元数据（profileGroups 注册表里的一条），不存在返回 null。
export function accountGroupById(config: any, groupId: string): any {
    const gid = aiTextOf(groupId);
    if (!gid || !config || !Array.isArray(config.profileGroups)) return null;
    return config.profileGroups.find((group: any) => group && aiTextOf(group.id) === gid) || null;
}

// 会话是否「跟随组轮换」：accountGroupId 指向现存且有成员的组才有效。
// 返回归一后的组 id（'' = 不跟随）。历史会话的悬空 id（组被解散后残留）按不跟随处理，
// 解散动作本身会清成员 groupId 与会话标记，这里是读侧兜底。
export function sessionFollowingGroupId(session: any, config: any): string {
    const gid = aiTextOf(session && session.accountGroupId);
    if (!gid) return '';
    return accountGroupMembers(config, gid).length ? gid : '';
}

// 组是否自动轮换（缺省 true；rotation === false = 纯分类组，成员由用户手动选，不随 401/429 切换）。
export function accountGroupRotates(config: any, groupId: string): boolean {
    const meta = accountGroupById(config, groupId);
    return !meta || meta.rotation !== false;
}

// 连续 429 次数达到该值才切换成员（§3.2：长冻结才切，单次 429 交给 Go 的退避重试）。
export const RATE_LIMIT_STRIKES = 2;

// ===== 轮换运行时（进程内状态，永不落盘） =====
export type AccountRotation = {
    /** sticky 选成员：游标仍可用就粘住；游标失效/未设则按顺序找下一个可用者。全失效返回 null。 */
    selectMember: (config: any, groupId: string) => any;
    /** 标记成员本次运行中失效（401/403 或达到 429 阈值），返回是否标记成功（重复标记幂等）。 */
    markInvalid: (groupId: string, profileId: string, reason: string) => boolean;
    /** 记一次 429：返回 true 表示连续次数达到 RATE_LIMIT_STRIKES、应当切换。 */
    noteRateLimited: (groupId: string, profileId: string) => boolean;
    /** 请求成功：清该成员的 429 连击（「连续」以成功为界）。 */
    noteSuccess: (groupId: string, profileId: string) => void;
    /** 把游标从 failedId 挪到下一个可用成员（按组内顺序环绕）；全失效返回 null。 */
    switchFrom: (config: any, groupId: string, failedId: string) => any;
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

    function availableMembers(config: any, groupId: string) {
        const dead = invalidSet(groupId);
        return accountGroupMembers(config, groupId).filter((member: any) => !dead.has(aiTextOf(member.id)));
    }

    return {
        selectMember(config: any, groupId: string) {
            const gid = aiTextOf(groupId);
            const available = availableMembers(config, gid);
            if (!available.length) return null;
            // 非自动轮换组（纯分类组）：固定用第一个可用成员，不由本模块切换
            if (!accountGroupRotates(config, gid)) {
                cursor.set(gid, aiTextOf(available[0].id));
                return available[0];
            }
            const cursorId = aiTextOf(cursor.get(gid));
            const stuck = cursorId && available.find((member: any) => aiTextOf(member.id) === cursorId);
            // 粘住：游标成员仍可用就不动（prompt cache 按 key 隔离，无谓切换即丢缓存）
            const pick = stuck || available[0];
            if (pick) cursor.set(gid, aiTextOf(pick.id));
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
        switchFrom(config: any, groupId: string, failedId: string) {
            const gid = aiTextOf(groupId);
            // failedId 已在失效名单时 switchFrom 不重复标（幂等）；带 id 进来则先标。
            if (aiTextOf(failedId)) invalidSet(gid).add(aiTextOf(failedId));
            const available = availableMembers(config, gid);
            if (!available.length) return null;
            // 按组内顺序从失效成员「下一个」开始环绕找（创建顺序语义，§3.2）
            const members = accountGroupMembers(config, gid);
            const failedIndex = members.findIndex((member: any) => aiTextOf(member.id) === aiTextOf(failedId));
            for (let step = 1; step <= members.length; step++) {
                const candidate = members[(failedIndex + step) % members.length];
                if (candidate && !invalid.get(gid)!.has(aiTextOf(candidate.id))) {
                    cursor.set(gid, aiTextOf(candidate.id));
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
