// ai-group-host.ts：账号分组轮换的宿主装配（sticky 运行时 + 会话解析 + 发送失败切换）。
// 方案：docs/unfinished-plans/ai-api-key-rotation.md（§3.2 sticky 切换 / §3.5 两级语义）。
//
// 从 ai-panel.ts 拆出（ai-panel 行数只减不增）：解析与切换的全部逻辑是本模块
// 闭包状态，面板只留一行工厂调用与端口薄转发。运行时状态（游标 / 失效标记）不落盘，
// 重启从第一个可用成员重新开始——「本次运行中失效」文案即由此而来。
import type {AIAppProfile, AIAppConfig, AIAppModelEntry, AIFlash} from '../core/ai-contract-types.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {resolveSessionModelRef, type SessionModelRef, type SessionModelRefConfig} from '../session/ai-session-model-ref.ts';
import {
    accountGroupById,
    accountGroupMembers,
    accountGroupRotates,
    sessionFollowingGroupId,
    createAccountRotation,
} from './ai-account-groups.ts';

type GroupSession = {id?: string; profileId?: string; modelId?: string; accountGroupId?: string; reasoningOverride?: {profileId: string; modelId: string; level: string}};
type RotationRequest = ReturnType<typeof import('../core/ai-config-model.ts').configForModel>;
type RotationStream = {sessionId?: string; accountGroupId?: string; profileCfg?: Partial<RotationRequest> | null};

export type AIAccountGroupHostDeps = {
    /** AI 配置活引用（reload 会整体替换，必须经 getter 取）。 */
    config: () => Pick<AIAppConfig, 'profiles' | 'profileGroups'>;
    /** 当前显示的会话（跟随态判定 / 选组动作的目标）。 */
    currentSession: () => GroupSession | null | undefined;
    /** 会话查表（发送失败现场按 stream.sessionId 取会话）。 */
    sessionById: (id: string) => GroupSession | null | undefined;
    /** 会话模型解析的纯函数回落（组不参与时原样走它）。 */
    resolveRef: typeof resolveSessionModelRef;
    /** 按账号+条目组装请求配置（含 OpenCode 会话头与插件补丁）。 */
    configForProfile: (profile: AIAppProfile, entry: AIAppModelEntry | null, session?: GroupSession | null) => RotationRequest;
    /** 对话区留痕（与手动切模型同一套 model-switch 注记）。 */
    appendSwitchNote: (session: GroupSession, note: {from: string; to: string; account: string}) => void;
    /** 状态条提示（成员切换不打断式告知）。 */
    flash: AIFlash;
    /** 会话落盘（轮换切成员后由上层按需调用）。 */
    persistSessions: () => void;
    /** 组内当前成员变化后落盘 AI 配置（可选；缺省只改内存）。 */
    saveConfig?: () => void;
};

export function createAIAccountGroupHost(deps: AIAccountGroupHostDeps) {
    const rotation = createAccountRotation();

    // 会话跟随的组 id（'' = 不跟随）：悬空 id（组已解散的残留）按不跟随处理
    function followingGroup(session?: GroupSession | null) {
        const target = session === undefined ? deps.currentSession() : session;
        return sessionFollowingGroupId(target, deps.config());
    }

    // 指定成员的等价模型条目：模型归分组后条目直接来自分组清单——用会话 modelId
    // 在分组清单里对齐（找不到退回分组记住的条目 / 首条目），成员只提供连接。
    function memberEntryRef(session: GroupSession | null | undefined, member: AIAppProfile) {
        const ref = resolveSessionModelRef({profileId: member.id, modelId: aiTextOf(session && session.modelId)}, deps.config());
        return ref.entry;
    }

    // 跟随组的会话解析用哪个成员（面板所有读口一致看到同一个成员）。不跟随 / 全成员失效返回 null。
    //
    // 成员选择是**会话级**的：会话自己 pin 的 profileId 如果仍是该组成员、且本次运行未失效，
    // 就用它——不同会话可以各自用同组的不同子账号，切换只写本会话（session.profileId）。
    // 只有会话没 pin / pin 的成员已失效 / 已不在组内，才回落到组级默认（currentMemberId → 游标 → 首个可用）。
    function sessionMemberRef(session: GroupSession | null | undefined) {
        const gid = followingGroup(session);
        if (!gid) return null;
        const config = deps.config();
        const pinnedId = aiTextOf(session && session.profileId);
        if (pinnedId) {
            const members = accountGroupMembers(config, gid);
            const pinned = members.find((member) => aiTextOf(member.id) === pinnedId);
            const invalidIds = new Set(rotation.snapshot(gid).invalid.map((item) => item.id));
            if (pinned && !invalidIds.has(pinnedId)) {
                rotation.noteSticky(gid, pinnedId);
                return {groupId: gid, profile: pinned, entry: memberEntryRef(session, pinned)};
            }
        }
        const member = rotation.selectMember(config, gid);
        if (!member) return null;
        return {groupId: gid, profile: member, entry: memberEntryRef(session, member)};
    }

    // 组感知的会话模型解析（起轮器用）：跟随组 → 当前成员；不跟随 → 原纯函数口径
    function resolveModelRef(session: GroupSession | null | undefined, config: SessionModelRefConfig): SessionModelRef {
        const memberRef = sessionMemberRef(session);
        if (memberRef) {
            // 会员选择落到另一个成员（pin 的成员失效 / 不在组内）时，旧覆盖的 profileId/modelId
            // 对不上解析结果：留着会让请求侧 strict 校验抛「模型已变更」，这里丢掉覆盖回模型默认档。
            if (session && session.reasoningOverride
                && (session.reasoningOverride.profileId !== aiTextOf(memberRef.profile.id)
                    || session.reasoningOverride.modelId !== aiTextOf(memberRef.entry && memberRef.entry.id))) {
                delete session.reasoningOverride;
            }
            return {profile: memberRef.profile, entry: memberRef.entry, pinned: true, fallback: false};
        }
        return resolveSessionModelRef(session, config);
    }

    // 401/403 冒泡 = 该成员本次运行中失效（Go 不重试鉴权错误）；连续 429 达阈值 = 长冻结。
    // 命中时标记失效 → 换下一成员 → 返回新 profileCfg 供回合执行器原样重发（apiMessages 不变）；
    // 返回 null = 无成员可切 / 未达阈值 / 与分组无关的错误，照旧走错误收尾。
    function rotationFallbackCfg(stream: RotationStream & {sessionId: string}, errorText: string): RotationRequest | null {
        const gid = aiTextOf(stream && stream.accountGroupId);
        if (!gid) return null;
        const text = String(errorText || '');
        const authError = /HTTP 40[13]\b/.test(text);
        const rateError = /HTTP 429\b/.test(text);
        if (!authError && !rateError) return null;
        // 纯分类组（rotation=false）不自动切换：失败就照常报错，由用户自己换成员
        if (!accountGroupRotates(deps.config(), gid)) return null;
        const failedId = aiTextOf(stream.profileCfg && stream.profileCfg.accountId);
        if (!failedId) return null;
        if (authError) {
            rotation.markInvalid(gid, failedId, 'auth');
        } else if (rotation.noteRateLimited(gid, failedId)) {
            rotation.markInvalid(gid, failedId, 'rate');
        } else {
            return null;
        }
        const next = rotation.switchFrom(deps.config(), gid, failedId);
        if (!next) {
            // 全部成员本次运行中失效：明确报错提示检查组内账号（§3.2 不静默回落、不无限排队），
            // 原始 401/429 文案仍进错误卡
            const groupMeta = accountGroupById(deps.config(), gid);
            deps.flash('账号分组「' + ((groupMeta && groupMeta.name) || gid) + '」的全部成员本次运行中已失效，请检查组内各账号的密钥或稍后重试', true);
            return null;
        }
        const session = deps.sessionById(stream.sessionId);
        const failedProfile = (deps.config().profiles || []).find((p) => p.id === failedId);
        const failedLabel = (failedProfile && failedProfile.name) || '上一账号';
        const nextLabel = next.name || '未命名账号';
        // 对话区留痕 + 状态条提示，不弹窗打断
        if (session) deps.appendSwitchNote(session, {from: failedLabel, to: nextLabel, account: nextLabel});
        deps.flash('账号「' + failedLabel + '」本次运行中失效，已切换到「' + nextLabel + '」');
        // 会话级 pin 跟着切到新成员：本次运行内该会话就粘在这个成员上，
        // 不受其他会话 / 分组默认成员影响（项目符号：成员选择是会话级的）。
        const nextEntry = memberEntryRef(session, next);
        if (session) {
            session.profileId = aiTextOf(next.id);
            // 思考覆盖键含 profileId+modelId：换成员时模型一致才改挂 profileId，条目对不上就丢掉，
            // 否则随后的 strict 校验会把这一轮重试打成「模型已变更」。
            if (session.reasoningOverride) {
                if (nextEntry && session.reasoningOverride.modelId === nextEntry.id) {
                    session.reasoningOverride = {...session.reasoningOverride, profileId: session.profileId};
                } else {
                    delete session.reasoningOverride;
                }
            }
            session.accountGroupId = gid;
            deps.persistSessions();
        }
        // 组内当前成员（currentMemberId）已由 switchFrom 改写：落盘让下次启动保留
        if (typeof deps.saveConfig === 'function') deps.saveConfig();
        return deps.configForProfile(next, nextEntry, session);
    }

    // 一轮自然完成：清当前成员的 429 连击（「连续」以成功为界，§3.2）
    function onRoundSuccess(stream: RotationStream) {
        const gid = aiTextOf(stream && stream.accountGroupId);
        const memberId = aiTextOf(stream && stream.profileCfg && stream.profileCfg.accountId);
        if (gid && memberId) rotation.noteSuccess(gid, memberId);
    }

    // 切会话后把「实际在用的」模型写回窗口默认：回落值（ref.fallback）与插件虚拟账号不写回
    // ——前者不是这个会话的选择，后者只活在内存里（落盘就是悬空 id，下次启动被归一化掉）。
    // 外部选中的组跟着会话走；组内当前成员由轮换 selectMember 维护，这里不碰。
    function syncActiveFromSession(config: Pick<AIAppConfig, 'activeProfileId' | 'activeModelId' | 'activeGroupId'>, session: GroupSession | null | undefined, ref: SessionModelRef | null) {
        if (!ref || !ref.profile || !ref.entry || ref.fallback || ref.profile.pluginAI) return;
        config.activeProfileId = ref.profile.id;
        config.activeModelId = ref.entry.id;
        config.activeGroupId = followingGroup(session);
    }

    return {
        rotation,
        followingGroup,
        sessionMemberRef,
        resolveModelRef,
        rotationFallbackCfg,
        onRoundSuccess,
        syncActiveFromSession,
    };
}
