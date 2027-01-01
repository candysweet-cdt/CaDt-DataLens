import type {AIAppConfig, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AISettingsModelEntry, AISettingsProfile} from './ai-settings-shapes.ts';
// ai-model-actions.ts：模型 chip 渲染、账号 / 模型切换、推理档与本次会话上下文上限（B29）。
//
// 两块都从 ai-panel.js 迁出：
//   · createAIModelSwitchNotes —— 「对话内切换模型」的留痕：切换只在下一条消息发出时生效，
//     分隔记录也在那一刻落进对话（不进模型上下文，重放后仍在）。pending 表归这里，
//     宿主只调 record / flush / discard，不再自己 delete。
//   · createAIModelActions —— 四个选择动作 + chip 渲染。写口刻意收成两个：
//     setWindowModel（窗口默认，新会话继承）与 rememberModel（账号记住的条目）；
//     整份 config 只经 getter 读，不进门——否则模型模块能改到密钥与代理配置。
//
// 选择器（列表 / 搜索 / 档位条）仍在 settings/ai-model-picker.ts，这里只做动作与写入。

import {
    modelSessionWindow, formatTokenAmount, modelEntryOf, normalizeCtxLimit, reasoningLevelInfo,
} from '../core/ai-config-model.ts';
import type {CatalogLookup} from '../core/ai-config-model.ts';
import {scopedReasoning} from '../core/ai-session-reasoning.ts';
import {appendModelSwitchNote, pinSessionModel} from '../panel/pure-misc.ts';
import {resolveSessionModelRef} from '../session/ai-session-model-ref.ts';
import {effectiveLastModelIdOf, effectiveModelsOf} from '../config/ai-account-groups.ts';
import {iconSvg} from '../../core/icons.ts';


const CHEVRON_SVG = iconSvg('chevron-down');

/** 档位标签（数据层单一来源：档位表 / 中文标签 / 徽标 tone）。 */
function effortLabel(profile: AISettingsProfile | null, entry: AISettingsModelEntry | null | undefined, catalogHit?: CatalogLookup): string {
    if (!profile) return '';
    return reasoningLevelInfo(profile, entry, catalogHit).label;
}

/** 留痕里显示的模型名：条目名优先，其次账号名。 */
function switchLabel(profile: AISettingsProfile | null, entry: AISettingsModelEntry | null | undefined): string {
    return (entry && entry.model) || (profile && profile.name) || '';
}

type ModelSwitchNote = {from: string; to: string; account: string; effort: string; effortOnly?: boolean};

export type AIModelSwitchNotesDeps = {
    /** 当前会话（无会话时 null；归档 / 读取失败 / 还没消息的会话不记留痕）。 */
    current: () => (SessionLike & {_loadError?: string}) | null;
    /** 把分隔记录写进对话（在本次用户消息之前）：note 形状由本模块自己产出。 */
    appendNote: (session: SessionLike, note: ModelSwitchNote) => void;
    /**
     * 模型配置表命中：决定留痕里的档位标签。模型 ID 后带账号与条目上下文
     * （v2 开启时按账号协议 + catalogPlatform 解析；旧宿主实现可只读第一个参数）。
     */
    catalogMatch: (modelId: string, profile?: AISettingsProfile | null, entry?: AISettingsModelEntry | null) => CatalogLookup;
};

export function createAIModelSwitchNotes(deps: AIModelSwitchNotesDeps) {
    /** sessionId -> {from, to, account, effort}：连续切换合并成「起点 → 最终选择」。 */
    const pendingModelSwitches = new Map<string, ModelSwitchNote>();
    /** 唤醒对账已经补过的「会话 + 起点 → 终点」：同一次换模型不重复写（起轮失败重试也不写两遍）。 */
    const reconciledWakes = new Set<string>();
    const pendingEfforts = new Map<string, {profileId: string; modelId: string; model: string; from: string; to: string}>();

    function recordEffort(session: SessionLike & {_loadError?: string}, profile: AISettingsProfile, entry: AISettingsModelEntry, before: string, to: string) {
        const key = String(session.id);
        if (!session.messages.length || session.archivedAt || session._loadError || pendingModelSwitches.has(key)) return;
        const from = pendingEfforts.get(key)?.from ?? before;
        if (from === to) pendingEfforts.delete(key);
        else pendingEfforts.set(key, {profileId: profile.id, modelId: entry.id, model: entry.model || '', from, to});
    }

    function record(fromProfile: AISettingsProfile | null, fromEntry: AISettingsModelEntry | null, toProfile: AISettingsProfile | null, toEntry: AISettingsModelEntry | null, session = deps.current()): void {
        // 归档 / 读取失败 / 还没消息的会话不记：那里没有「对话中途换模型」这回事。
        // _loadError 是宿主读盘失败时的临时标记，normalizeSession 不产出它（故按可选读）
        const loadError = session?._loadError;
        if (!session || session.archivedAt || loadError || !session.messages.length) return;
        if (fromProfile?.id !== toProfile?.id || fromEntry?.id !== toEntry?.id) pendingEfforts.delete(String(session.id));
        const from = switchLabel(fromProfile, fromEntry);
        const to = switchLabel(toProfile, toEntry);
        if (!from || !to || from === to) return;
        const pending = pendingModelSwitches.get(String(session.id));
        const note = {
            from: pending ? pending.from : from,
            to,
            account: (toProfile && toProfile.name) || '',
            effort: toProfile ? effortLabel(toProfile, toEntry, deps.catalogMatch(toEntry?.model ?? '', toProfile, toEntry)) : '',
        };
        // 切回起点则不留记录（起点 → 起点没有信息量）。
        if (note.from === note.to) pendingModelSwitches.delete(String(session.id));
        else pendingModelSwitches.set(String(session.id), note);
        // 新一轮显式切换：清掉旧的对账记忆，同模型名再次切换仍能留痕。
        for (const key of Array.from(reconciledWakes)) {
            if (key.startsWith(String(session.id) + '|')) reconciledWakes.delete(key);
        }
    }

    /** 上一轮实际用的模型（assistant 的 model 字段，与 switchLabel 同一口径）。 */
    function lastAssistantModel(session: SessionLike): string {
        const messages = (session && session.messages) || [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const message = messages[i];
            if (!message || message.role !== 'assistant') continue;
            const label = message.model || message.modelAccount || '';
            if (label) return String(label);
        }
        return '';
    }

    /**
     * 起轮时落留痕。常规路径落 pending；自主唤醒（计时器 / 后台终端 / 信箱投递）没有
     * 用户按发送，pending 若因任何原因没挂上（改的是窗口默认、会话当时未载入、配置在
     * 别处被改掉），就按上一轮实际模型与本轮解析到的模型对一次账，把缺的记录补上。
     * 返回是否真的写了一条，落败方不会重复写。
     */
    function flush(session: SessionLike | null | undefined, wake?: {profile: AISettingsProfile | null; entry?: AISettingsModelEntry | null; autonomous?: boolean}): boolean {
        if (!session) return false;
        const key = String(session.id);
        const note = pendingModelSwitches.get(key);
        const effort = pendingEfforts.get(key);
        pendingEfforts.delete(key);
        if (note) {
            pendingModelSwitches.delete(key);
            deps.appendNote(session, note);
            return true;
        }
        if (effort && wake?.profile && wake.entry && wake.profile.id === effort.profileId
            && wake.entry.id === effort.modelId && wake.entry.model === effort.model) {
            deps.appendNote(session, {from: effort.from, to: effort.to, account: wake.profile.name || '', effort: effort.to, effortOnly: true});
            return true;
        }
        if (wake && wake.autonomous) {
            const from = lastAssistantModel(session);
            const to = switchLabel(wake.profile, wake.entry);
            if (from && to && from !== to) {
                const wakeKey = key + '|' + from + '→' + to;
                if (reconciledWakes.has(wakeKey)) return false;
                reconciledWakes.add(wakeKey);
                deps.appendNote(session, {
                    from,
                    to,
                    account: (wake.profile && wake.profile.name) || '',
                    effort: wake.profile ? effortLabel(wake.profile, wake.entry, deps.catalogMatch(wake.entry?.model ?? '', wake.profile, wake.entry)) : '',
                });
                return true;
            }
        }
        return false;
    }

    /** 丢空会话 / 删除 / 清空：挂起的留痕随会话一起丢，避免同 id 复用时弹旧记录。 */
    function discard(sessionId: string): void {
        const key = String(sessionId || '');
        pendingEfforts.delete(key);
        if (key) pendingModelSwitches.delete(key);
        for (const item of Array.from(reconciledWakes)) {
            if (item.startsWith(key + '|')) reconciledWakes.delete(item);
        }
    }

    return {record, recordEffort, flush, discard, label: switchLabel, pendingOf: (sessionId: string) => pendingModelSwitches.get(String(sessionId || '')) || null};
}

export type AIModelActionsDeps = {
    /** 面板 DOM 引用表（本模块只用 el.modelChip）。 */
    el: AIDomRefs;
    /** 全量 AI 配置（读 profiles / activeProfileId / activeModelId）。 */
    config: () => AIAppConfig;
    /** 会话口径：当前会话 / 落盘 / 面板是否打开。 */
    session: {current: () => SessionLike | null; persist: () => void; isOpen: () => boolean};
    /** 窗口默认（新会话继承）与当前会话一起写。 */
    applyWindowModel: (profileId: string, modelId: string) => void;
    /** 窗口默认「外部选中」的组（'' = 散账号 / 未选组）。与 applyWindowModel 解耦。 */
    applyWindowGroup: (groupId: string) => void;
    /** 写组内当前成员（组内部选中态；成员不在组内时调用方自行忽略）。 */
    setGroupMember: (groupId: string, memberId: string) => void;
    /** 账号记住的条目（下次切回该账号时恢复）。 */
    rememberModel: (accountId: string, entryId: string) => void;
    saveConfig: () => void;
    /** 切换留痕（模型 / 账号切换时记「起点 → 最终选择」）。 */
    notes: Pick<ReturnType<typeof createAIModelSwitchNotes>, 'record' | 'recordEffort'>;
    /** 换模型后按阈值决定是否自动压缩上下文。 */
    maybeAutoCompact: (session: SessionLike) => void;
    /** 模型配置表命中：决定 chip 上的档位标签（模型 ID 后带账号与条目上下文，同菜单/留痕）。 */
    catalogMatch: (modelId: string, profile?: AISettingsProfile | null, entry?: AISettingsModelEntry | null) => CatalogLookup;
    ui: {
        profileSelect: () => void;
        settingsPane: () => void;
        composer: () => void;
        modelList: () => void;
        messages: (keepScroll: boolean) => void;
        stats: () => void;
        ctxBanner: () => void;
        closePicker: () => void;
        flash: (message: string, isError?: boolean) => void;
        /** 主模型 chip 重绘后的伴随刷新（会话顾问入口跟随模型 / 会话变化）。 */
        afterRender?: () => void;
    };
};

export function createAIModelActions(deps: AIModelActionsDeps) {
    /** 单行模型 chip：图标 + 模型名 + 推理等级 + 展开箭头（不显示文字标签）。 */
    function renderModelChip(): void {
        deps.ui.afterRender?.();
        const chip = deps.el && deps.el.modelChip;
        if (!chip) return;
        // chip 是「这个会话」的模型，不是窗口默认。
        const session = deps.session.current();
        const ref = resolveSessionModelRef(session, deps.config());
        const profile = ref.profile;
        if (!profile) {
            chip.textContent = '选择模型';
            return;
        }
        const entry = ref.entry;
        const model = (entry && entry.model) || profile.name || '未命名模型';
        const hit = deps.catalogMatch(entry?.model ?? '', profile, entry);
        const effort = effortLabel(profile, scopedReasoning(session, profile, entry, hit), hit);
        // 本次会话上下文上限生效中（低于模型窗口）时在等级旁挂一枚档位徽标。
        const baseWindow = (entry && entry.contextWindow) || 128000;
        const limit = modelSessionWindow(entry, session?.ctxLimit);
        const capActive = limit < baseWindow ? limit : 0;
        chip.innerHTML = '';
        const icon = document.createElement('span');
        icon.className = 'ai-model-ico';
        icon.innerHTML = iconSvg('sparkles', 12);
        const name = document.createElement('b');
        name.className = 'ai-model-name';
        name.textContent = model;
        const level = document.createElement('span');
        level.className = 'ai-model-effort';
        level.textContent = effort;
        const chev = document.createElement('span');
        chev.className = 'ai-chip-chev';
        chev.innerHTML = CHEVRON_SVG;
        chip.append(icon, name, level);
        if (capActive) {
            const cap = document.createElement('span');
            cap.className = 'ai-model-cap';
            cap.textContent = formatTokenAmount(capActive);
            chip.append(cap);
        }
        chip.append(chev);
        // 窄档只显示单图标（容器查询隐藏 name/effort/cap）——模型名放进 tooltip / aria-label，
        // 否则图标形态下当前模型不可发现。
        const tipText = '模型：' + model + (effort ? ' · ' + effort : '');
        chip.dataset.tip = tipText;
        chip.setAttribute('aria-label', tipText);
    }

    /**
     * 选中某账号后会话该跟随哪个分组：组内成员 → 组 id（外部选中 = 组，组内当前成员由
     * profileGroups[].currentMemberId 决定）；散账号 / 组已不存在 → ''（固定在该账号）。
     * 「跟随此组」按钮已删除——选组内任何模型本来就等于用这个组，这一处是唯一判定点。
     * 纯分类组（rotation=false）同样跟随组：只是不自动轮换，组内当前成员由用户手动选。
     */
    function followableGroupIdOf(config: AIAppConfig, profile: AISettingsProfile): string {
        const gid = String((profile && profile.groupId) || '');
        if (!gid) return '';
        const meta = (config.profileGroups || []).find((g) => g && g.id === gid);
        return meta ? gid : '';
    }

    /** 外部选中：组内成员 → 选中该组 + 同步组内当前成员；散账号 → 清外部组。 */
    function applySelection(config: AIAppConfig, profile: AISettingsProfile, entry: AISettingsModelEntry | null | undefined): string {
        const gid = followableGroupIdOf(config, profile);
        deps.applyWindowGroup(gid);
        if (gid) deps.setGroupMember(gid, String(profile.id));
        deps.applyWindowModel(String(profile.id), entry ? String(entry.id) : '');
        return gid;
    }

    /**
     * 切到组内某成员（模型选择器里点子账户行）：把**当前会话** pin 到该成员并同步组默认成员。
     *
     * 为什么必须 pin 会话：成员选择是会话级的，sessionMemberRef 优先用 session.profileId，
     * 只改组默认成员（currentMemberId）对已 pin 的会话完全无效——点了会「看起来没切」。
     * 模型归分组：条目按会话当前 modelId 在分组清单里对齐（找不到退分组首条目）。
     * 不关选择器（圆环由 picker 原地重画），不动其他会话。
     */
    function switchGroupMember(groupId: string, memberId: string): void {
        if (!groupId || !memberId) return;
        const config = deps.config();
        const profile = (config.profiles || []).find((item) => item.id === memberId);
        if (!profile) return;
        // 组默认成员同步（组内未 pin 的会话回落用）
        deps.setGroupMember(groupId, memberId);
        const session = deps.session.current();
        if (session) {
            const entry = modelEntryOf({models: effectiveModelsOf(config, profile)}, session.modelId);
            pinSessionModel(session, profile, entry);
            session.accountGroupId = groupId;
            deps.session.persist();
        }
        deps.saveConfig();
        renderModelChip();
    }

    /** 切换账号：恢复生效清单记住的模型条目（组内看分组 lastModelId，散账号看自己的）。 */
    function switchProfile(id: string): void {
        const config = deps.config();
        const profile = (config.profiles || []).find((item) => item.id === id);
        if (!profile) return;
        const session = deps.session.current();
        const prev = resolveSessionModelRef(session, config);
        const entry = modelEntryOf({models: effectiveModelsOf(config, profile)}, effectiveLastModelIdOf(config, profile));
        // 外部选中：组内成员 → 选组（组内当前成员同步成该成员）；散账号 → 清外部组。
        const gid = applySelection(config, profile, entry);
        pinSessionModel(session, profile, entry);
        if (session) session.accountGroupId = gid;
        deps.saveConfig();
        if (session) deps.session.persist();
        deps.ui.settingsPane();
        deps.ui.composer();
        deps.ui.closePicker();
        deps.notes.record(prev.profile, prev.entry, profile, entry);
        if (session && entry && modelSessionWindow(entry, session.ctxLimit) < modelSessionWindow(prev.entry, session.ctxLimit)) deps.maybeAutoCompact(session);
    }

    /** 切换当前生效清单下的具体模型条目（模型菜单 / 设置页）。 */
    function switchModel(accountId: string, entryId: string): void {
        const config = deps.config();
        const profile = (config.profiles || []).find((item) => item.id === accountId);
        if (!profile) return;
        const entry = effectiveModelsOf(config, profile).find((item) => item.id === entryId);
        if (!entry) return;
        const session = deps.session.current();
        const prev = resolveSessionModelRef(session, config);
        // 记成窗口默认 + 账号记住的条目（其他会话各自保留自己的模型）。
        deps.rememberModel(accountId, entry.id);
        // 外部选中：组内成员 → 选组（组内当前成员同步成该成员）；散账号 → 清外部组。
        const gid = applySelection(config, profile, entry);
        pinSessionModel(session, profile, entry);
        if (session) session.accountGroupId = gid;
        deps.saveConfig();
        if (session) deps.session.persist();
        deps.ui.settingsPane();
        deps.ui.composer();
        deps.ui.modelList();
        deps.ui.closePicker();
        deps.notes.record(prev.profile, prev.entry, profile, entry);
        if (session && modelSessionWindow(entry, session.ctxLimit) < modelSessionWindow(prev.entry, session.ctxLimit)) deps.maybeAutoCompact(session);
        deps.ui.flash('已切换模型：' + (entry.model || profile.name || '未命名'));
    }

    /**
     * 写入当前会话的思考等级（模型选择器底部档位条）：只写会话级覆盖 session.reasoningOverride，
     * 不动共享模型条目（其他会话 / 新会话不受影响）。弹层内改档不关闭选择器，提示由调用方带模型名给出。
     * 档位按该模型当前可用菜单校验，'off' 规整成 'none'（与 makeReasoningOverride 同一份存储口径，
     * 请求侧 scopedReasoning 会按菜单键再换回）；空串或不在菜单里的值都按「跟随模型设置」清掉覆盖。
     */
    function setReasoningLevelFor(profile: AISettingsProfile, entry: AISettingsModelEntry, level: string): void {
        if (!profile || !entry) return;
        const session = deps.session.current();
        if (!session) return;
        // 会话绑定的账号/条目已失效时，选择器展示的是回落值（resolveSessionModelRef 的 fallback）：
        // 回落值按约定不得写回会话，覆盖也不能键在它上面——否则窗口默认或组内成员一换，
        // 请求侧 strict 校验就会报「模型已变更」。旧会话只有账号没有条目（modelId 空）时不是
        // 回落：先把它 pin 到这次选择，覆盖才不会在首次发送时被 pinSessionModel 当成换模型清掉。
        if (String(session.profileId || '') !== profile.id || String(session.modelId || '') !== entry.id) {
            const ref = resolveSessionModelRef(session, deps.config());
            if (ref.fallback || ref.profile?.id !== profile.id || ref.entry?.id !== entry.id) {
                deps.ui.flash('当前会话绑定的模型已失效，请先重新选择模型', true);
                return;
            }
            pinSessionModel(session, profile, entry);
        }
        const hit = deps.catalogMatch(entry.model || '', profile, entry);
        const menuKeys = reasoningLevelInfo(profile, entry, hit).options
            .map(([key]) => (String(key) === 'off' ? 'none' : String(key)));
        const currentLabel = () => effortLabel(profile, scopedReasoning(session, profile, entry, hit), hit);
        const before = currentLabel();
        const raw = String(level == null ? '' : level);
        const canonical = raw === 'off' ? 'none' : raw;
        if (!canonical) {
            // 空串 = 「跟随模型设置」：清掉本会话覆盖（本来就没有覆盖时不写盘）。
            if (session.reasoningOverride) {
                delete session.reasoningOverride;
                deps.session.persist();
                renderModelChip();
                deps.notes.recordEffort(session, profile, entry, before, currentLabel());
            }
            return;
        }
        if (!menuKeys.includes(canonical)) {
            // 非法档位保留原覆盖并明确报错，而不是把用户已选的档位悄悄清成全默认。
            deps.ui.flash('模型 ' + (entry.model || '未命名模型') + ' 不支持该思考强度，可选：'
                + (menuKeys.join(' / ') || '无'), true);
            return;
        }
        const previous = session.reasoningOverride;
        if (previous?.profileId === profile.id && previous.modelId === entry.id && previous.level === canonical) return;
        session.reasoningOverride = {profileId: profile.id, modelId: entry.id, level: canonical};
        deps.session.persist();
        renderModelChip();
        deps.notes.recordEffort(session, profile, entry, before, currentLabel());
    }

    /**
     * 本次会话上下文上限（模型选择器档位）：只写当前会话并随会话持久化，不动模型条目配置；
     * 生效值 = min(上限, 模型窗口)（contextWindowOf 单点消费）。value = 0 恢复默认。
     */
    function applyCtxLimit(value: number): void {
        const session = deps.session.current();
        if (!session) return;
        const ref = resolveSessionModelRef(session, deps.config());
        const base = (ref.entry && ref.entry.contextWindow) || 128000;
        session.ctxLimit = normalizeCtxLimit(value);
        deps.session.persist();
        renderModelChip();
        deps.ui.stats();
        deps.ui.ctxBanner();
        const applied = modelSessionWindow(ref.entry, session.ctxLimit);
        if (applied < base) {
            deps.ui.flash('本次会话上下文上限：' + formatTokenAmount(applied));
            // 调低上限当场生效：占用已过阈值就不用等下一轮，直接尝试压缩（内部有流式 / 连压守卫）。
            deps.maybeAutoCompact(session);
        } else {
            deps.ui.flash('本次会话上下文上限：默认（' + formatTokenAmount(base) + '）');
        }
    }

    const actions = {renderModelChip, switchProfile, switchModel, switchGroupMember, setReasoningLevelFor, applyCtxLimit};
    function forSession(chip:HTMLButtonElement, session:AIModelActionsDeps['session'], refresh:()=>void):typeof actions {
        // 虚拟页只写自己的模型选择，不修改新会话默认值。
        const unchanged = () => {};
        return createAIModelActions({...deps, session, el:{...deps.el,modelChip:chip},
            applyWindowGroup:unchanged, applyWindowModel:unchanged, setGroupMember:unchanged,
            rememberModel:unchanged,saveConfig:unchanged,
            notes:{...deps.notes, record:(a,b,c,d)=>deps.notes.record(a,b,c,d,session.current())},
            ui:{...deps.ui,composer:refresh,stats:refresh,ctxBanner:refresh,messages:refresh,profileSelect:refresh,afterRender:unchanged,
                settingsPane:unchanged,modelList:unchanged,closePicker:unchanged},
        });
    }
    return {...actions,forSession};
}
