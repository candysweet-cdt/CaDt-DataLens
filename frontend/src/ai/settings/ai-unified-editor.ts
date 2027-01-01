// ai-unified-editor.ts：模型账号编辑器「大一统」——主窗口设置页的账号 / 分组 / 模型 / 用量统一草稿式弹层。
//
// 口径（2026-12-29 作者拍板）：
//   - 新建账号：左栏为供应商模板列表（+空白账号），保存才写入配置，取消不产生空账号；
//   - 编辑账号：左栏为账号列表（含分组树），打开自动滚动定位到当前条目；
//   - 分组语义合并：组内账号 / 编辑分组时 segment 为「分组 | 账号 | 模型列表 | 用量」；
//   - 模型列表与账号列表互斥显示（模型页占满整窗，左栏 = 模型清单）；
//   - 分组模型清单直接编辑（模型挂在分组上，成员共用）；用量查询并入「用量」段；
//   - 保存后关闭弹层；取消丢弃全部草稿，不写盘。
//
// 全部控件经 core/ui/public.ts 工厂（或安全标签 div/span）装配，不手写原生输入框或按钮标签；
// 草稿直接存原始 profile / profileGroup 形状，保存时统一校验后一次性替换 config 并 saveAIConfig()。
import {el as h} from '../../core/dom.ts';
import {
    createButton, createCheckbox, createIconButton, createInput, createModal, createSegmentedControl,
    createSelect, createSwitch, createTextarea, openModal, refreshSelect, setSelectOptions,
    type ModalShell, type SegmentedControl,
} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {AI_PRESETS, aiClampInt, aiNowId, type AIPreset} from '../core/ai-constants.ts';
import {
    EDITOR_CONTEXT_MAX, EDITOR_CONTEXT_MIN, EDITOR_OUTPUT_MAX, EDITOR_OUTPUT_MIN,
    accountAvatarText, accountAvatarTone, accountWebSocketEnabled, baseUrlPlaceholder, clampEditorInt, createDefaultEditorModel,
    editorEffortOptions, editorWindowValue, exactTokenLabel, formatTokenAmount, modelMetaLine, protocolShortLabel,
} from '../../core/ai-settings/account-editor-model.ts';
import {
    createAccountWebSocketSwitch, createEffortControl, renderModelListRows,
} from '../../core/ai-settings/account-editor-view.ts';
import {normalizeAccountPrivacy, normalizePrivacyLevel} from '../../core/ai-settings/privacy-policy.ts';
import {
    normalizeReasoningEffortForMode, normalizeReasoningMode, parseReasoningCustom, REASONING_MODES,
} from '../../core/reasoning/levels.ts';
import {ctxLimitTiersFor, normalizeUsageConfig} from '../core/ai-config-model.ts';
import {canAutoFill} from '../core/model-catalog.ts';
import {
    applyCatalogFill, autoFillEntryForAccount, catalogHintFor, catalogPlatformChoices,
    planCatalogFill, thinkingControlView,
} from './ai-catalog-context.ts';
import {mountUsagePane, type OAuthDeps} from './ai-unified-usage-pane.ts';

type Tab = 'group' | 'account' | 'models' | 'usage';
type EditorMode = 'new' | 'account' | 'group';

export type UnifiedEditorDeps = {
    getConfig: () => any;
    saveAIConfig: () => void;
    flash: (message: string, isError?: boolean) => void;
    modelCatalog: any;
    configForProfile: (profile: any) => any;
    backend: {
        AITestConnection?: (cfg: any) => Promise<unknown>;
        AIListModels?: (cfg: any) => Promise<unknown>;
    };
    testUsageConfig: (profile: any, draft: any) => Promise<any>;
    peekUsage?: (id: string) => any;
    refreshUsage?: (id: string) => Promise<unknown>;
    oauth?: OAuthDeps;
    enhanceSelect?: (select: HTMLSelectElement) => void;
    openPrivacySettings?: () => void | Promise<void>;
    onApplied: () => void;
    openDir?: () => void | Promise<void>;
    copyText?: (text: string) => Promise<void> | void;
};

type AccountMeta = {headersText: string; extraBodyText: string};
type Entry = Record<string, any>;

const TAB_LABELS: Record<Tab, string> = {group: '分组', account: '账号', models: '模型列表', usage: '用量'};
const PROVIDER_OPTIONS = [
    {value: 'openai', label: 'Chat Completions（/chat/completions）'},
    {value: 'anthropic', label: 'Anthropic Messages（/v1/messages）'},
    {value: 'responses', label: 'Responses（/responses）'},
];
const PRIVACY_LEVELS = [
    {value: 'l1', label: 'L1 仅本条输入'},
    {value: 'l2', label: 'L2 全量出站'},
    {value: 'l3', label: 'L3 严格门禁'},
];
const INTERVALS = [
    {value: 0, label: '手动'}, {value: 5, label: '5 分钟'}, {value: 15, label: '15 分钟'},
    {value: 30, label: '30 分钟'}, {value: 60, label: '60 分钟'},
];

function iconNode(name: string, size = 14, cls?: string): HTMLElement {
    const span = h('span', cls);
    span.style.display = 'inline-flex';
    span.innerHTML = iconSvg(name, size);
    return span;
}
/** 隐私关闭时把等级下拉压暗（仍可预选，开启后即生效）。 */
function syncPrivacyCtlState(sw: HTMLInputElement): void {
    const ctl = sw.closest('.ue-privacy-ctl');
    if (ctl) ctl.classList.toggle('is-off', !sw.checked);
}
function deepClone<T>(value: T): T {
    try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}
function headersToText(headers: unknown): string {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return '';
    return Object.entries(headers as Record<string, unknown>).map(([k, v]) => k + '=' + String(v)).join('\n');
}
function parseHeaderLines(text: string): {ok: true; value: Record<string, string>} | {ok: false; error: string} {
    const out: Record<string, string> = {};
    const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.length > 8) return {ok: false, error: '自定义请求头最多 8 条'};
    for (const line of lines) {
        const eq = line.indexOf('=');
        const colon = line.indexOf(':');
        const idx = eq >= 0 ? eq : colon;
        if (idx <= 0) return {ok: false, error: '自定义请求头格式错误：每行一条 Name=value'};
        const name = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
            return {ok: false, error: '自定义请求头名称不合法：' + name};
        }
        out[name] = value;
    }
    return {ok: true, value: out};
}
function parseExtraBody(text: string): {ok: true; value: Record<string, unknown>} | {ok: false; error: string} {
    const raw = String(text || '').trim();
    if (!raw) return {ok: true, value: {}};
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return {ok: false, error: '请求体覆盖格式错误：需为合法 JSON 对象'}; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {ok: false, error: '请求体覆盖格式错误：需为 JSON 对象（{...}）'};
    }
    if (Object.keys(parsed).length > 32) return {ok: false, error: '请求体覆盖最多 32 个键'};
    return {ok: true, value: parsed as Record<string, unknown>};
}
function ueNormalizeModalities(raw: unknown): Record<string, boolean> {
    const out: Record<string, boolean> = {text: true, image: true, video: false, audio: false};
    if (raw && typeof raw === 'object') {
        for (const key of ['text', 'image', 'video', 'audio']) {
            const value = (raw as Record<string, unknown>)[key];
            if (value === true || value === false) out[key] = value;
        }
    }
    return out;
}
function newModelEntry(): Entry {
    const base = createDefaultEditorModel(aiNowId('model-'));
    return {...base, autoFilled: true, thinkingIntent: ''};
}
function normalizeDraftEntry(raw: any): Entry {
    const src = raw && typeof raw === 'object' ? raw : {};
    const reasoningMode = normalizeReasoningMode(src.reasoningMode);
    const reasoningCustom = typeof src.reasoningCustom === 'string' ? src.reasoningCustom : '';
    const base = createDefaultEditorModel(String(src.id || aiNowId('model-')));
    return {
        ...src,
        id: String(src.id || base.id),
        model: String(src.model || '').trim(),
        contextWindow: clampEditorInt(src.contextWindow, EDITOR_CONTEXT_MIN, EDITOR_CONTEXT_MAX, base.contextWindow),
        outputWindow: clampEditorInt(src.outputWindow != null ? src.outputWindow : src.maxTokens, EDITOR_OUTPUT_MIN, EDITOR_OUTPUT_MAX, base.outputWindow),
        rpm: clampEditorInt(src.rpm, 0, 6000, 0),
        modalities: ueNormalizeModalities(src.modalities),
        reasoningMode,
        reasoningEffort: normalizeReasoningEffortForMode(reasoningMode, src.reasoningEffort, reasoningCustom),
        reasoningCustom,
        thinkingIntent: typeof src.thinkingIntent === 'string' ? src.thinkingIntent : '',
        thinking: src.thinking === true,
        thinkingBudget: clampEditorInt(src.thinkingBudget, 1024, 393215, base.thinkingBudget),
        note: String(src.note == null ? '' : src.note).trim(),
    };
}
function normalizeDraftModels(list: unknown): Entry[] {
    if (!Array.isArray(list)) return [];
    const out: Entry[] = [];
    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = normalizeDraftEntry(raw);
        if (!entry.model && !String((raw as any).id || '').trim()) continue;
        out.push(entry);
    }
    return out;
}
function shortProvider(provider: string): string { return protocolShortLabel(provider); }
function presetHost(url: string): string {
    try { return new URL(url).host.replace(/^www\./, '') || url; } catch { return url || '—'; }
}

export function createAIUnifiedEditor(deps: UnifiedEditorDeps) {
    const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

    let shell: ModalShell | null = null;
    let opened = false;
    let sessionToken = 0;
    let modelPullId = 0;
    let modelPicker: ReturnType<typeof openModal> | null = null;
    let saving = false;

    // ---------- 会话状态（每次打开重建） ----------
    let state = {
        mode: 'account' as EditorMode,
        tab: 'account' as Tab,
        selectedAccountId: '',
        groupId: '',
        presetId: '__blank__',
        locate: false,
        collapsed: new Set<string>(),
        accountQuery: '',
        modelQuery: '',
        presetQuery: '',
        modelSel: new Map<string, string>(),
        usageFocus: null as string | null,
        statusText: '未测试',
        statusKind: '' as '' | 'ok' | 'error',
        testingUsage: false,
    };
    let accountDrafts = new Map<string, Entry>();
    let groupDrafts = new Map<string, Entry>();
    let accountMeta = new Map<string, AccountMeta>();
    let newAccountIds: string[] = [];
    let newGroupIds: string[] = [];
    let dirtyAccounts = new Set<string>();
    let dirtyGroups = new Set<string>();

    // ---------- DOM 引用 ----------
    let titleEl!: HTMLElement;
    let segHost!: HTMLElement;
    let tabsCtl: SegmentedControl | null = null;
    let bodyEl!: HTMLElement;
    let paneEl!: HTMLElement;
    let detailEl!: HTMLElement;
    let accountView!: HTMLElement;
    let groupView!: HTMLElement;
    let modelsView!: HTMLElement;
    let usageView!: HTMLElement;
    let saveBtn!: HTMLButtonElement;
    let ui: Record<string, any> = {};
    let usagePane: ReturnType<typeof mountUsagePane> | null = null;

    // ---------- 草稿辅助 ----------
    function cfg() { return deps.getConfig(); }

    function nextAccountName(): string {
        const names = new Set<string>();
        for (const p of Array.isArray(cfg().profiles) ? cfg().profiles : []) if (p && p.name) names.add(String(p.name));
        for (const id of newAccountIds) {
            const d = accountDrafts.get(id);
            if (d && d.name) names.add(String(d.name));
        }
        let n = names.size + 1;
        while (names.has('账号 ' + n)) n++;
        return '账号 ' + n;
    }

    function rawAccount(id: string): Entry | null {
        if (accountDrafts.has(id)) return accountDrafts.get(id)!;
        const profiles = Array.isArray(cfg().profiles) ? cfg().profiles : [];
        return profiles.find((p: any) => p && String(p.id) === String(id)) || null;
    }
    function rawGroup(id: string): Entry | null {
        if (groupDrafts.has(id)) return groupDrafts.get(id)!;
        const groups = Array.isArray(cfg().profileGroups) ? cfg().profileGroups : [];
        return groups.find((g: any) => g && String(g.id) === String(id)) || null;
    }
    function isNewAccount(id: string) { return newAccountIds.includes(String(id)); }
    function isNewGroup(id: string) { return newGroupIds.includes(String(id)); }

    function ensureAccountDraft(id: string): Entry | null {
        const existing = accountDrafts.get(id);
        if (existing) return existing;
        const raw = rawAccount(id);
        if (!raw) return null;
        const draft = deepClone(raw);
        draft.usage = normalizeUsageConfig(draft.usage);
        draft.models = normalizeDraftModels(draft.models);
        accountDrafts.set(id, draft);
        if (!accountMeta.has(id)) {
            accountMeta.set(id, {
                headersText: headersToText(draft.extraHeaders),
                extraBodyText: draft.extraBody && typeof draft.extraBody === 'object' && Object.keys(draft.extraBody).length
                    ? JSON.stringify(draft.extraBody, null, 2) : '',
            });
        }
        return draft;
    }
    function metaOf(id: string): AccountMeta {
        if (!accountMeta.has(id)) accountMeta.set(id, {headersText: '', extraBodyText: ''});
        return accountMeta.get(id)!;
    }
    function ensureGroupDraft(id: string): Entry | null {
        const existing = groupDrafts.get(id);
        if (existing) return existing;
        const raw = rawGroup(id);
        if (!raw) return null;
        const draft = deepClone(raw);
        draft.models = normalizeDraftModels(draft.models);
        groupDrafts.set(id, draft);
        return draft;
    }
    function effectiveGroupId(accountId: string): string {
        const draft = accountDrafts.get(accountId);
        if (draft) return String(draft.groupId || '');
        const raw = rawAccount(accountId);
        return raw ? String(raw.groupId || '') : '';
    }
    function groupModelsOf(gid: string): Entry[] {
        const g = rawGroup(gid);
        return g && Array.isArray(g.models) ? g.models : [];
    }
    function accountModelCount(accountId: string): number {
        const gid = effectiveGroupId(accountId);
        if (gid) return groupModelsOf(gid).length;
        const d = rawAccount(accountId);
        return d && Array.isArray(d.models) ? d.models.length : 0;
    }

    function currentAccountDraft(): Entry | null {
        if (!state.selectedAccountId) return null;
        return ensureAccountDraft(state.selectedAccountId);
    }
    function currentGroupDraft(): Entry | null {
        if (!state.groupId) return null;
        return ensureGroupDraft(state.groupId);
    }
    function touchAccount(id = state.selectedAccountId) {
        if (!id) return;
        dirtyAccounts.add(id);
    }
    function touchGroup(id = state.groupId) {
        if (!id) return;
        dirtyGroups.add(id);
    }

    function tabsFor(): Tab[] {
        if (state.mode === 'new') return ['account', 'models'];
        const acc = currentAccountDraft();
        const inGroup = state.mode === 'group' || !!(acc && acc.groupId);
        return inGroup ? ['group', 'account', 'models', 'usage'] : ['account', 'models', 'usage'];
    }
    function normalizeTab() {
        const tabs = tabsFor();
        if (!tabs.includes(state.tab)) {
            state.tab = state.mode === 'group' ? 'group' : 'account';
        }
    }
    function modelOwner(): {key: string; entity: Entry; kind: 'group' | 'account'; profileForLookup: Entry | null} | null {
        if (state.mode === 'new') {
            const d = currentAccountDraft();
            if (!d) return null;
            return {key: String(d.id), entity: d, kind: 'account', profileForLookup: d};
        }
        if (state.mode === 'group' && state.groupId) {
            const g = currentGroupDraft();
            if (!g) return null;
            return {key: String(g.id), entity: g, kind: 'group', profileForLookup: groupLookupProfile(String(g.id))};
        }
        const acc = currentAccountDraft();
        if (!acc) return null;
        const gid = String(acc.groupId || '');
        if (gid) {
            const g = ensureGroupDraft(gid);
            if (g) return {key: String(g.id), entity: g, kind: 'group', profileForLookup: groupLookupProfile(gid)};
        }
        return {key: String(acc.id), entity: acc, kind: 'account', profileForLookup: acc};
    }
    function groupLookupProfile(gid: string): Entry | null {
        const g = ensureGroupDraft(gid);
        if (!g) return null;
        const members = groupMemberIds(gid);
        const wanted = String(g.currentMemberId || '') || members[0] || '';
        return wanted ? ensureAccountDraft(wanted) : null;
    }
    function groupMemberIds(gid: string): string[] {
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const p of (Array.isArray(cfg().profiles) ? cfg().profiles : [])) {
            if (!p || !p.id) continue;
            const id = String(p.id);
            seen.add(id);
            if (effectiveGroupId(id) === gid) ids.push(id);
        }
        for (const id of newAccountIds) {
            if (seen.has(id)) continue;
            if (effectiveGroupId(id) === gid) ids.push(id);
        }
        return ids;
    }
    function allAccountIds(): string[] {
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const p of (Array.isArray(cfg().profiles) ? cfg().profiles : [])) {
            if (!p || !p.id) continue;
            const id = String(p.id);
            if (seen.has(id)) continue;
            seen.add(id);
            ids.push(id);
        }
        for (const id of newAccountIds) {
            if (seen.has(id)) continue;
            seen.add(id);
            ids.push(id);
        }
        return ids;
    }
    function allGroupIds(): string[] {
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const g of (Array.isArray(cfg().profileGroups) ? cfg().profileGroups : [])) {
            if (!g || !g.id) continue;
            const id = String(g.id);
            if (seen.has(id)) continue;
            seen.add(id);
            ids.push(id);
        }
        for (const id of newGroupIds) {
            if (!seen.has(id)) { seen.add(id); ids.push(id); }
        }
        return ids;
    }

    // ---------- 会话初始 / 重置 ----------
    function resetSession() {
        modelPullId++;
        closeModelPicker();
        opened = false;
        state = {
            mode: 'account', tab: 'account', selectedAccountId: '', groupId: '', presetId: '__blank__',
            locate: false, collapsed: new Set(), accountQuery: '', modelQuery: '', presetQuery: '',
            modelSel: new Map(), usageFocus: null, statusText: '未测试', statusKind: '',
            testingUsage: false,
        };
        accountDrafts = new Map();
        groupDrafts = new Map();
        accountMeta = new Map();
        newAccountIds = [];
        newGroupIds = [];
        dirtyAccounts = new Set();
        dirtyGroups = new Set();
        sessionToken++;
    }

    function createNewAccountDraft(opts?: {groupId?: string; preset?: AIPreset | null}): Entry {
        const id = aiNowId('profile-');
        const preset = opts && opts.preset ? opts.preset : null;
        const draft: Entry = {
            id,
            name: preset ? preset.name : nextAccountName(),
            provider: preset ? preset.provider : 'openai',
            baseURL: preset ? preset.baseURL : '',
            catalogPlatform: '',
            apiKey: '',
            temperature: 0.7,
            fullUrl: false,
            preferWebSocket: false,
            proxy: 'system',
            extraHeaders: {},
            extraBody: {},
            systemPromptInject: '',
            usage: normalizeUsageConfig(null),
            models: [],
            lastModelId: '',
            groupId: opts && opts.groupId ? String(opts.groupId) : '',
        };
        const gid = String(draft.groupId || '');
        if (gid) {
            const g = ensureGroupDraft(gid);
            if (g && (!Array.isArray(g.models) || !g.models.length)) {
                draft.models = [newModelEntry()];
                g.models = normalizeDraftModels(draft.models);
                g.lastModelId = g.models[0]?.id || '';
                if (!g.currentMemberId) g.currentMemberId = id;
                draft.models = [];
                dirtyGroups.add(String(gid));
            }
            if (!g) draft.groupId = '';
        } else {
            draft.models = [newModelEntry()];
            draft.lastModelId = draft.models[0].id;
        }
        accountDrafts.set(id, draft);
        accountMeta.set(id, {headersText: '', extraBodyText: ''});
        newAccountIds.push(id);
        dirtyAccounts.add(id);
        return draft;
    }

    function createNewGroupDraft(opts?: {templateAccountId?: string; name?: string}): Entry {
        const gid = aiNowId('agroup-');
        const draft: Entry = {
            id: gid,
            name: opts && opts.name ? String(opts.name) : '',
            rotation: true,
            currentMemberId: '',
            models: [],
            lastModelId: '',
        };
        groupDrafts.set(gid, draft);
        newGroupIds.push(gid);
        dirtyGroups.add(gid);
        if (opts && opts.templateAccountId) {
            const tpl = ensureAccountDraft(String(opts.templateAccountId));
            if (tpl) {
                if (!draft.name) draft.name = String(tpl.name || '账号') + ' 分组';
                addMemberToGroup(draft, tpl);
            }
        }
        return draft;
    }

    function addMemberToGroup(groupDraft: Entry, memberDraft: Entry): void {
        const gid = String(groupDraft.id);
        const mid = String(memberDraft.id);
        if (!Array.isArray(groupDraft.models)) groupDraft.models = [];
        if (!groupDraft.models.length && Array.isArray(memberDraft.models) && memberDraft.models.length) {
            groupDraft.models = deepClone(memberDraft.models).map(normalizeDraftEntry);
            groupDraft.lastModelId = String(memberDraft.lastModelId || (groupDraft.models[0] && groupDraft.models[0].id) || '');
        }
        memberDraft.groupId = gid;
        memberDraft.models = [];
        memberDraft.lastModelId = '';
        memberDraft.model = '';
        if (!groupDraft.currentMemberId) groupDraft.currentMemberId = mid;
        touchAccount(mid);
        touchGroup(gid);
    }

    function removeMemberFromGroup(groupDraft: Entry, memberDraft: Entry): void {
        const gid = String(groupDraft.id);
        const mid = String(memberDraft.id);
        memberDraft.groupId = '';
        memberDraft.models = deepClone(Array.isArray(groupDraft.models) ? groupDraft.models : []).map(normalizeDraftEntry);
        memberDraft.lastModelId = memberDraft.models[0] && memberDraft.models[0].id === String(groupDraft.lastModelId || '')
            ? String(groupDraft.lastModelId) : (memberDraft.models[0] ? String(memberDraft.models[0].id) : '');
        if (memberDraft.models[0]) {
            memberDraft.model = memberDraft.models[0].model || '';
            memberDraft.maxTokens = memberDraft.models[0].outputWindow;
            memberDraft.contextWindow = memberDraft.models[0].contextWindow;
        }
        if (String(groupDraft.currentMemberId || '') === mid) {
            const rest = groupMemberIds(gid).filter(id => id !== mid);
            groupDraft.currentMemberId = rest[0] || '';
        }
        touchAccount(mid);
        touchGroup(gid);
    }

    // ---------- 启动入口 ----------
    function openAccount(accountId: string | null, opts?: {groupId?: string; tab?: Tab; presetId?: string}) {
        if (!ensureShell()) return;
        resetSession();
        state.locate = true;
        if (accountId) {
            const raw = rawAccount(accountId);
            if (!raw) { deps.flash('账号不存在或已被删除', true); return; }
            state.mode = 'account';
            state.selectedAccountId = String(accountId);
            state.tab = opts && opts.tab ? opts.tab : 'account';
            const loaded = ensureAccountDraft(String(accountId));
            state.groupId = String((loaded && loaded.groupId) || '');
        } else {
            state.mode = 'new';
            state.tab = opts && opts.tab ? opts.tab : 'account';
            const groupId = opts && opts.groupId ? String(opts.groupId) : '';
            const preset = opts && opts.presetId ? AI_PRESETS.find(p => p.id === opts.presetId) || null : null;
            const draft = createNewAccountDraft({groupId, preset});
            state.selectedAccountId = String(draft.id);
            state.presetId = preset ? preset.id : '__blank__';
        }
        openShell();
    }

    function openGroup(groupId: string | null, opts?: {templateAccountId?: string}) {
        if (!ensureShell()) return;
        resetSession();
        state.locate = true;
        if (groupId) {
            const raw = rawGroup(String(groupId));
            if (!raw) { deps.flash('账号分组不存在或已被删除', true); return; }
            const g = ensureGroupDraft(String(groupId));
            state.mode = 'group';
            state.groupId = String(groupId);
            state.tab = 'group';
            const members = groupMemberIds(String(groupId));
            const wanted = String((g && g.currentMemberId) || '') || members[0] || '';
            state.selectedAccountId = wanted;
            if (wanted) ensureAccountDraft(wanted);
        } else {
            const g = createNewGroupDraft({templateAccountId: opts && opts.templateAccountId});
            state.mode = 'group';
            state.groupId = String(g.id);
            state.tab = 'group';
            const members = groupMemberIds(String(g.id));
            state.selectedAccountId = members[0] || '';
        }
        openShell();
    }

    function openShell() {
        opened = true;
        if (!shell) return;
        shell.open({body: []});
        renderAll(true);
    }

    function close() {
        // 程序关闭不触发外壳的 onClose。
        resetSession();
        shell?.close();
    }

    // ---------- 切换 / 选择 ----------
    function selectAccount(id: string) {
        const raw = rawAccount(id);
        if (!raw) return;
        ensureAccountDraft(id);
        if (state.mode === 'new') {
            // 从新建视角点回账号列表时不在列表里；这里只用于回到已有账号
            state.mode = 'account';
            state.locate = false;
        }
        if (state.mode === 'group') {
            const gid = String(state.groupId || '');
            if (effectiveGroupId(id) !== gid) {
                state.mode = 'account';
                state.groupId = '';
            }
        }
        state.selectedAccountId = id;
        if (state.mode === 'account') state.groupId = effectiveGroupId(id);
        state.modelSel = new Map();
        state.usageFocus = null;
        state.statusText = '未测试';
        state.statusKind = '';
        state.tab = tabsFor().includes(state.tab) ? state.tab : 'account';
        renderAll(false);
    }

    function enterGroup(gid: string) {
        const g = ensureGroupDraft(gid);
        if (!g) return;
        state.mode = 'group';
        state.groupId = gid;
        state.tab = 'group';
        const members = groupMemberIds(gid);
        const wanted = String(g.currentMemberId || '') || members[0] || '';
        state.selectedAccountId = wanted;
        if (wanted) ensureAccountDraft(wanted);
        state.usageFocus = null;
        state.modelSel = new Map();
        state.locate = false;
        renderAll(false);
    }

    function backToAccounts() {
        const ids = allAccountIds();
        if (!ids.length) { state.mode = 'new'; renderAll(false); return; }
        const target = (state.selectedAccountId && rawAccount(state.selectedAccountId) && !isNewAccount(state.selectedAccountId))
            ? state.selectedAccountId : ids[0];
        state.mode = 'account';
        state.groupId = '';
        state.selectedAccountId = target;
        state.tab = 'account';
        ensureAccountDraft(target);
        state.locate = false;
        renderAll(false);
    }

    function switchTab(tab: Tab) {
        if (!tabsFor().includes(tab)) return;
        state.tab = tab;
        renderAll(false);
    }

    function applyPresetToNewDraft(presetId: string) {
        if (state.mode !== 'new') return;
        const draft = currentAccountDraft();
        if (!draft) return;
        state.presetId = presetId;
        if (presetId === '__blank__') {
            draft.name = '';
            draft.provider = 'openai';
            draft.baseURL = '';
            draft.catalogPlatform = '';
        } else {
            const p = AI_PRESETS.find(item => item.id === presetId);
            if (!p) return;
            draft.name = p.name;
            draft.provider = p.provider;
            draft.baseURL = p.baseURL;
            draft.catalogPlatform = '';
        }
        draft.fullUrl = false;
        draft.preferWebSocket = false;
        touchAccount();
        state.statusText = '未测试';
        state.statusKind = '';
        renderAll(false);
    }

    // ---------- 弹层骨架 ----------
    function ensureShell(): boolean {
        if (shell) return true;
        const mask = h('div', 'ai-model-editor-mask hidden');
        mask.id = 'ai-unified-editor-mask';
        const card = h('div', 'dialog ue-dialog hidden');
        card.id = 'ai-unified-editor';
        card.setAttribute('aria-label', '模型账号编辑器');
        const head = h('div', 'dialog-head ue-head');
        const headLeft = h('div', 'dialog-head-main ue-head-left');
        titleEl = h('span', 'ue-title', '编辑模型账号');
        titleEl.id = 'ue-title';
        segHost = h('div', 'ue-seg-host');
        segHost.id = 'ue-seg-host';
        headLeft.append(titleEl, segHost);
        const closeBtn = createIconButton({
            icon: 'close', iconSize: 14, accessibleName: '关闭', appearance: 'plain', className: 'ue-close',
            onClick: () => close(),
        });
        closeBtn.id = 'ue-close';
        head.append(headLeft, closeBtn);
        bodyEl = h('div', 'dialog-body ue-body');
        paneEl = h('aside', 'ue-pane');
        detailEl = h('section', 'ue-detail');
        bodyEl.append(paneEl, detailEl);
        const foot = h('div', 'dialog-footer ue-foot');
        const dirBtn = createButton({
            label: '应用数据目录', icon: 'folder', iconSize: 14, appearance: 'plain', className: 'ue-dir-btn',
            onClick: () => { void deps.openDir?.(); },
        });
        dirBtn.id = 'ue-dir-open';
        const spacer = h('span', 'ue-spacer');
        const cancelBtn = createButton({label: '取消', className: 'ue-cancel', onClick: () => close()});
        cancelBtn.id = 'ue-cancel';
        saveBtn = createButton({label: '保存', variant: 'primary', onClick: () => { void save(); }});
        saveBtn.id = 'ue-save';
        foot.append(dirBtn, spacer, cancelBtn, saveBtn);
        card.append(head, bodyEl, foot);
        document.body.append(mask, card);

        buildAccountView();
        buildGroupView();
        buildModelsView();
        buildUsageView();
        detailEl.append(accountView, groupView, modelsView, usageView);

        tabsCtl = createSegmentedControl([], {
            value: 'account', semantics: 'tabs', size: 'sm', ariaLabel: '编辑范围切换',
            className: 'ue-view-seg',
            onChange: (value) => { switchTab(value as Tab); },
        });
        segHost.appendChild(tabsCtl.element);

        shell = createModal({
            id: 'ai-unified-editor-modal', mask: 'auto', keepContent: true, restoreFocus: true,
            reuseEl: {card, maskEl: mask, head, body: bodyEl, foot},
            onClose: () => { resetSession(); return true; },
        });
        return true;
    }

    // ---------- 左栏渲染 ----------
    function renderLeftPane() {
        paneEl.replaceChildren();
        if (state.mode === 'new') {
            const head = h('div', 'ue-pane-head');
            head.append(h('span', 'ue-pane-title', '供应商列表'), h('span', 'ue-count-pill', String(AI_PRESETS.length)));
            const searchSlot = h('div', 'ue-search-slot');
            const search = createInput({
                className: 'ue-search-input', placeholder: '搜索供应商 / 协议 / 域名…', spellcheck: false, autocomplete: 'off',
                value: state.presetQuery,
            });
            search.control.id = 'ue-preset-search';
            search.control.setAttribute('aria-label', '搜索供应商');
            search.control.addEventListener('input', () => { state.presetQuery = search.control.value; renderLeftList(); });
            searchSlot.appendChild(search.element);
            const list = h('div', 'ue-list');
            list.id = 'ue-list';
            const foot = h('div', 'ue-pane-foot');
            const back = createButton({
                label: '返回账号列表', icon: 'back', iconSize: 13, appearance: 'plain', className: 'ue-pbtn ue-pbtn-subtle ue-pbtn-full',
                onClick: () => backToAccounts(),
            });
            back.id = 'ue-back-accounts';
            foot.appendChild(back);
            paneEl.append(head, searchSlot, list, foot);
            renderLeftList();
            return;
        }
        const head = h('div', 'ue-pane-head');
        head.append(h('span', 'ue-pane-title', '账号列表'), h('span', 'ue-count-pill', String(allAccountIds().length)));
        const searchSlot = h('div', 'ue-search-slot');
        const search = createInput({
            className: 'ue-search-input', placeholder: '搜索账号 / 分组…', spellcheck: false, autocomplete: 'off',
            value: state.accountQuery,
        });
        search.control.id = 'ue-account-search';
        search.control.setAttribute('aria-label', '搜索账号');
        search.control.addEventListener('input', () => { state.accountQuery = search.control.value; renderLeftList(); });
        searchSlot.appendChild(search.element);
        const list = h('div', 'ue-list');
        list.id = 'ue-list';
        const foot = h('div', 'ue-pane-foot');
        const newAccount = createButton({
            label: '新建账号', icon: 'plus', iconSize: 13, appearance: 'plain', className: 'ue-pbtn',
            onClick: () => {
                const gid = state.mode === 'group' ? state.groupId : '';
                const draft = createNewAccountDraft({groupId: gid});
                state.mode = 'new';
                state.selectedAccountId = String(draft.id);
                state.presetId = '__blank__';
                state.tab = 'account';
                state.locate = false;
                renderAll(false);
                window.setTimeout(() => { const input = ui.name as HTMLInputElement | undefined; if (input) { input.focus(); input.select(); } }, 30);
            },
        });
        newAccount.id = 'ue-new-account';
        const newGroup = createButton({
            label: '新建分组', icon: 'layers', iconSize: 13, appearance: 'plain', className: 'ue-pbtn ue-pbtn-subtle',
            onClick: () => {
                const g = createNewGroupDraft();
                state.mode = 'group';
                state.groupId = String(g.id);
                state.selectedAccountId = '';
                state.tab = 'group';
                state.locate = false;
                renderAll(false);
            },
        });
        newGroup.id = 'ue-new-group';
        foot.append(newAccount, newGroup);
        paneEl.append(head, searchSlot, list, foot);
        renderLeftList();
    }

    function renderLeftList() {
        const list = byId('ue-list');
        if (!list) return;
        list.replaceChildren();
        if (state.mode === 'new') buildPresetRows(list);
        else buildAccountRows(list);
        locateActive();
    }

    function buildPresetRows(list: HTMLElement) {
        const q = state.presetQuery.trim().toLowerCase();
        if (!q || '空白账号 自定义 blank'.includes(q)) {
            const row = createButton({
                label: '空白账号', appearance: 'plain', className: 'ue-row' + (state.presetId === '__blank__' ? ' active' : ''),
                onClick: () => applyPresetToNewDraft('__blank__'),
            });
            row.classList.add('ue-row');
            const av = h('span', 'ue-avatar ue-avatar-blank');
            av.appendChild(iconNode('plus', 13));
            const info = h('span', 'ue-row-info');
            info.append(h('span', 'ue-row-name', '空白账号'), h('span', 'ue-row-sub', '自定义协议与请求地址，不从模板预填'));
            row.setAttribute('aria-label', '空白账号');
            row.replaceChildren(av, info, h('span', 'ue-row-tag', '自定义'));
            if (state.presetId === '__blank__') row.dataset.active = '1';
            row.dataset.presetId = '__blank__';
            list.appendChild(row);
        }
        for (const p of AI_PRESETS) {
            if (q) {
                const hay = (p.name + ' ' + shortProvider(p.provider) + ' ' + p.baseURL + ' ' + (p.keywords || []).join(' ')).toLowerCase();
                if (!hay.includes(q)) continue;
            }
            const active = state.presetId === p.id;
            const row = createButton({
                label: p.name, appearance: 'plain', className: 'ue-row' + (active ? ' active' : ''),
                onClick: () => applyPresetToNewDraft(p.id),
            });
            const av = h('span', 'ue-avatar ' + accountAvatarTone(p.id), accountAvatarText(p.name));
            const info = h('span', 'ue-row-info');
            info.append(h('span', 'ue-row-name', p.name), h('span', 'ue-row-sub', shortProvider(p.provider) + ' · ' + presetHost(p.baseURL)));
            row.setAttribute('aria-label', p.name);
            row.replaceChildren(av, info);
            if (active) row.dataset.active = '1';
            row.dataset.presetId = p.id;
            list.appendChild(row);
        }
        if (!list.childNodes.length) list.appendChild(h('div', 'ue-empty', '没有匹配的供应商，试试搜索厂商名、协议或域名'));
    }

    function buildAccountRows(list: HTMLElement) {
        const q = state.accountQuery.trim().toLowerCase();
        let rendered = 0;
        for (const gid of allGroupIds()) {
            const g = ensureGroupDraft(gid);
            if (!g) continue;
            const members = groupMemberIds(gid);
            const gname = String(g.name || '账号分组');
            const groupHit = !q || gname.toLowerCase().includes(q) || '分组'.includes(q);
            const matchedMembers = members.filter(id => {
                const a = rawAccount(id);
                return !q || (a && String(a.name || '').toLowerCase().includes(q));
            });
            if (q && !groupHit && !matchedMembers.length) continue;
            const collapsed = state.collapsed.has(gid);
            const current = state.mode === 'group' && state.groupId === gid;
            const headWrap = h('div', 'ue-grp-head' + (current ? ' current' : ''));
            const mainBtn = createButton({
                label: gname, appearance: 'plain', className: 'ue-grp-main',
                onClick: () => {
                    if (state.collapsed.has(gid)) state.collapsed.delete(gid);
                    else state.collapsed.add(gid);
                    renderLeftList();
                },
            });
            const chev = iconNode('chevron-down', 12, 'ue-grp-chev');
            chev.style.transform = collapsed ? 'rotate(-90deg)' : '';
            const cnt = h('span', 'ue-grp-count', String(members.length));
            const rot = g.rotation !== false ? h('span', 'ue-grp-rot', '轮换') : null;
            mainBtn.replaceChildren(chev, iconNode('layers', 13, 'ue-grp-ico'), h('span', 'ue-grp-name', gname), cnt);
            if (rot) mainBtn.appendChild(rot);
            mainBtn.setAttribute('aria-label', gname);
            mainBtn.title = gname;
            const editBtn = createIconButton({
                icon: 'rename', iconSize: 12, accessibleName: '编辑分组', appearance: 'plain', className: 'ue-grp-edit',
                onClick: (event: MouseEvent) => { event.stopPropagation(); enterGroup(gid); },
            });
            editBtn.dataset.groupId = gid;
            headWrap.append(mainBtn, editBtn);
            if (current) headWrap.dataset.active = '1';
            headWrap.dataset.groupId = gid;
            list.appendChild(headWrap);
            rendered++;
            if (collapsed) continue;
            const showMembers = q && !groupHit ? matchedMembers : members;
            if (!showMembers.length) continue;
            const wrap = h('div', 'ue-members');
            for (const id of showMembers) {
                const row = buildAccountRowEl(id);
                wrap.appendChild(row);
            }
            list.appendChild(wrap);
        }
        for (const id of allAccountIds()) {
            if (effectiveGroupId(id)) continue;
            const a = rawAccount(id);
            if (!a) continue;
            if (q && !String(a.name || '').toLowerCase().includes(q)) continue;
            list.appendChild(buildAccountRowEl(id));
            rendered++;
        }
        if (!rendered) list.appendChild(h('div', 'ue-empty', q ? '没有匹配的账号或分组' : '暂无账号，点击下方「新建账号」'));
    }

    function buildAccountRowEl(id: string): HTMLElement {
        const a = rawAccount(id);
        const name = a ? String(a.name || '未命名账号') : '未命名账号';
        const active = state.selectedAccountId === id && state.mode !== 'new';
        const row = createButton({
            label: name, appearance: 'plain', className: 'ue-row' + (active ? ' active' : ''),
            onClick: () => selectAccount(id),
        });
        const av = h('span', 'ue-avatar ' + accountAvatarTone(id), accountAvatarText(name));
        const info = h('span', 'ue-row-info');
        info.append(h('span', 'ue-row-name', name), h('span', 'ue-row-sub', shortProvider(a && a.provider) + ' · ' + accountModelCount(id) + ' 个模型'));
        const hasKey = !!(a && String(a.apiKey || '').trim());
        const dot = h('span', 'ue-dot' + (hasKey ? ' on' : ''));
        dot.dataset.tip = hasKey ? '已配置 API Key' : '未配置 API Key';
        dot.title = dot.dataset.tip;
        row.setAttribute('aria-label', name);
        row.replaceChildren(av, info, dot);
        if (active) row.dataset.active = '1';
        row.dataset.accountId = id;
        return row;
    }

    function locateActive() {
        if (!state.locate) return;
        const list = byId('ue-list');
        if (!list) return;
        const row = list.querySelector<HTMLElement>('[data-active="1"]');
        if (!row) { state.locate = false; return; }
        state.locate = false;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!list.isConnected || !row.isConnected) return;
            const lr = list.getBoundingClientRect();
            const rr = row.getBoundingClientRect();
            if (!rr.height) return;
            const smooth = !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
            const target = list.scrollTop + (rr.top - lr.top) - (list.clientHeight - rr.height) / 2;
            list.scrollTo({top: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto'});
            row.classList.remove('located');
            void row.offsetWidth;
            row.classList.add('located');
            window.setTimeout(() => row.classList.remove('located'), 1600);
        }));
    }

    // ---------- 视图：账号页 ----------
    function buildAccountView() {
        accountView = h('div', 'ue-tab-view');
        accountView.dataset.view = 'account';
        const head = h('div', 'ue-sec-head');
        const title = h('span', 'ue-sec-title', '账号与连接');
        const desc = h('span', 'ue-sec-desc');
        const spacer = h('span', 'ue-spacer');
        const linkGroup = createButton({
            label: '分组设置', appearance: 'plain', className: 'ue-link-btn',
            onClick: () => switchTab('group'),
        });
        linkGroup.id = 'ue-goto-group';
        const linkModels = createButton({
            label: '模型列表', appearance: 'plain', className: 'ue-link-btn',
            onClick: () => switchTab('models'),
        });
        linkModels.id = 'ue-goto-models';
        head.append(title, desc, spacer, linkGroup, linkModels);
        const scroll = h('div', 'ue-scroll');

        // 分组归属条
        const assoc = h('div', 'ue-assoc-bar');
        assoc.appendChild(iconNode('layers', 14, 'ue-assoc-ic'));
        const assocText = h('span');
        const assocLink = createButton({
            label: '分组设置', appearance: 'plain', className: 'ue-link-btn',
            onClick: () => switchTab('group'),
        });
        assoc.append(assocText, h('span', 'ue-spacer'), assocLink);

        const nameField = h('div', 'ue-field');
        const nameLabelRow = h('div', 'ue-label-row');
        const nameLabel = h('label', 'ue-label', '账号名称');
        const presetTag = h('span', 'ue-tag', '来自供应商模板');
        const nameHint = h('span', 'ue-hint');
        nameLabelRow.append(nameLabel, presetTag, nameHint);
        const nameInput = createInput({className: 'ue-input', placeholder: '例如 DeepSeek 官方', spellcheck: false, autocomplete: 'off'});
        nameInput.control.id = 'ue-name';
        nameField.append(nameLabelRow, nameInput.element);

        const providerField = h('div', 'ue-field');
        const providerLabelRow = h('div', 'ue-label-row');
        providerLabelRow.append(h('label', 'ue-label', '接口协议'), h('span', 'ue-hint', '决定请求路径与鉴权头的写法'));
        const providerSelect = createSelect({options: PROVIDER_OPTIONS, className: 'ue-input'});
        providerSelect.control.id = 'ue-provider';
        const providerWrap = h('div', 'ue-select-wrap');
        providerWrap.appendChild(providerSelect.element);
        providerField.append(providerLabelRow, providerWrap);

        const platformField = h('div', 'ue-field');
        const platformLabelRow = h('div', 'ue-label-row');
        const platformLabel = h('label', 'ue-label', '模型平台');
        const platformHint = h('span', 'ue-hint');
        platformLabelRow.append(platformLabel, platformHint);
        const platformSelect = createSelect({options: [{value: '', label: '通用（按模型 ID 匹配）'}], className: 'ue-input'});
        platformSelect.control.id = 'ue-catalog-platform';
        const platformWrap = h('div', 'ue-select-wrap');
        platformWrap.style.maxWidth = '240px';
        platformWrap.appendChild(platformSelect.element);
        platformField.append(platformLabelRow, platformWrap);

        const baseField = h('div', 'ue-field');
        const baseLabelRow = h('div', 'ue-label-row');
        baseLabelRow.append(h('label', 'ue-label', '请求地址'), h('span', 'ue-hint', '兼容 OpenAI / Anthropic 协议的服务端点'));
        baseLabelRow.append(h('span', 'ue-spacer'), h('span', 'ue-hint', '完整 URL'));
        const fullUrlSwitch = createSwitch({checked: false, title: '端点路径不标准的网关才需要：打开后地址填完整请求地址，原样使用'});
        baseLabelRow.appendChild(fullUrlSwitch.element);
        const baseInput = createInput({className: 'ue-input', placeholder: 'https://api.example.com/v1', spellcheck: false, autocomplete: 'off'});
        baseInput.control.id = 'ue-baseurl';
        const webSocket = createAccountWebSocketSwitch('unified', enabled => {
            const d = currentAccountDraft(); if (!d) return;
            d.preferWebSocket = enabled;
            touchAccount();
        });
        baseField.append(baseLabelRow, baseInput.element, webSocket.row);

        const keyField = h('div', 'ue-field');
        const keyLabelRow = h('div', 'ue-label-row');
        keyLabelRow.append(h('label', 'ue-label', 'API Key'), h('span', 'ue-spacer'), h('span', 'ue-hint', '清空输入框并保存即为删除密钥'));
        const keyBox = h('div', 'ue-key-box');
        const keyInput = createInput({type: 'password', className: 'ue-input ue-mono', placeholder: '请输入 API Key', spellcheck: false, autocomplete: 'off'});
        keyInput.control.id = 'ue-apikey';
        const keyTools = h('span', 'ue-key-tools');
        const copyBtn = createIconButton({
            icon: 'copy', iconSize: 14, accessibleName: '复制密钥', appearance: 'plain',
            onClick: () => {
                void (async () => {
                    const val = keyInput.control.value || '';
                    if (!val) { deps.flash('密钥框为空，没有可复制的密钥', true); return; }
                    try {
                        if (deps.copyText) await deps.copyText(val);
                        else if (navigator.clipboard) await navigator.clipboard.writeText(val);
                        deps.flash('密钥已复制到剪贴板');
                    } catch { deps.flash('复制失败，请手动选中复制', true); }
                })();
            },
        });
        const eyeBtn = createIconButton({
            icon: 'eye', iconSize: 14, accessibleName: '显示密钥', appearance: 'plain',
            onClick: () => {
                const show = keyInput.control.type === 'password';
                keyInput.control.type = show ? 'text' : 'password';
                eyeBtn.setAttribute('aria-label', show ? '隐藏密钥' : '显示密钥');
                eyeBtn.dataset.tip = show ? '隐藏密钥' : '显示密钥';
            },
        });
        keyTools.append(copyBtn, eyeBtn);
        keyBox.append(keyInput.element, keyTools);
        keyField.append(keyLabelRow, keyBox);

        const testRow = h('div', 'ue-test-row');
        const testBtn = createButton({label: '测试连接', className: 'ue-test-btn', onClick: () => { void testConnection(); }});
        testBtn.id = 'ue-test';
        const pullBtn = createButton({label: '拉取模型列表', icon: 'refresh', iconSize: 12, className: 'ue-test-btn', onClick: () => { void pullModels(); }});
        pullBtn.id = 'ue-pull-models';
        const statusEl = h('span', 'ue-status', '未测试');
        statusEl.id = 'ue-status';
        testRow.append(testBtn, pullBtn, statusEl);

        const tempField = h('div', 'ue-field');
        const tempLabelRow = h('div', 'ue-label-row');
        tempLabelRow.append(h('label', 'ue-label', '温度'), h('span', 'ue-spacer'));
        const tempVal = h('span', 'ue-hint', '0.7');
        tempLabelRow.appendChild(tempVal);
        const tempInput = createInput({type: 'range', className: 'ue-input', min: 0, max: 2, step: 0.1, value: 0.7});
        tempInput.control.id = 'ue-temp';
        tempField.append(tempLabelRow, tempInput.element);

        const privacyField = h('div', 'ue-field');
        const privacyRow = h('div', 'ue-privacy-row');
        const privacyLabelWrap = h('div', 'ue-privacy-label');
        privacyLabelWrap.append(h('label', 'ue-label', '隐私模式'), h('div', 'ue-hint', '发往模型的内容自动脱敏，本地显示原文'));
        const privacyCtl = h('div', 'ue-privacy-ctl');
        // 不挂 ue-input：那是输入框外观，落在 .set-select 外壳上会与触发器自身的描边叠成双框
        const privacySelect = createSelect({options: PRIVACY_LEVELS});
        privacySelect.control.setAttribute('aria-label', '隐私保护等级');
        const privacySwitch = createSwitch({checked: false, title: '开启：发往该模型的内容自动脱敏'});
        privacySwitch.control.setAttribute('aria-label', '账号隐私模式');
        const rulesBtn = createButton({label: '识别规则…', className: 'ue-test-btn', onClick: () => {
            if (typeof deps.openPrivacySettings === 'function') void deps.openPrivacySettings();
            else deps.flash('请在设置页「隐私」分区配置识别规则');
        }});
        privacyCtl.append(privacySwitch.element, privacySelect.element, rulesBtn);
        privacyRow.append(privacyLabelWrap, privacyCtl);
        privacyField.appendChild(privacyRow);

        const details = document.createElement('details');
        details.className = 'ue-details';
        const summary = document.createElement('summary');
        summary.append(iconNode('chevron-right', 12, 'ue-chev'), h('span', undefined, '高级连接设置'));
        const detailsBody = h('div', 'ue-details-body');
        const advGrid = h('div', 'ue-grid2');
        const proxyField = h('div', 'ue-field');
        proxyField.appendChild(h('div', 'ue-label-row', '代理'));
        const proxySelect = createSelect({options: [
            {value: 'system', label: '跟随系统'}, {value: 'direct', label: '直连'}, {value: 'custom', label: '自定义'},
        ], className: 'ue-input'});
        const proxyWrap = h('div', 'ue-select-wrap');
        proxyWrap.appendChild(proxySelect.element);
        proxyField.appendChild(proxyWrap);
        const proxyUrlField = h('div', 'ue-field');
        proxyUrlField.appendChild(h('div', 'ue-label-row', '代理地址'));
        const proxyUrlInput = createInput({className: 'ue-input', placeholder: 'http://127.0.0.1:7890', spellcheck: false, autocomplete: 'off'});
        proxyUrlField.appendChild(proxyUrlInput.element);
        advGrid.append(proxyField, proxyUrlField);
        const headersField = h('div', 'ue-field');
        const headersLabel = h('div', 'ue-label-row');
        headersLabel.append(h('label', 'ue-label', '自定义请求头'), h('span', 'ue-hint', '最多 8 条，每行一条 Header-Name=value'));
        const headersInput = createTextarea({className: 'ue-textarea ue-mono', rows: 3, placeholder: 'X-Title=CaDt-DataLens', spellcheck: false});
        headersField.append(headersLabel, headersInput.element);
        const sysField = h('div', 'ue-field');
        const sysLabel = h('div', 'ue-label-row');
        sysLabel.append(h('label', 'ue-label', '系统提示词注入'), h('span', 'ue-hint', '非空时每轮拼在系统提示词最前面，三种协议通用'));
        const sysInput = createTextarea({className: 'ue-textarea', rows: 3, placeholder: "例如：You are Claude Code, Anthropic's official CLI for Claude.", spellcheck: false});
        sysField.append(sysLabel, sysInput.element);
        const bodyField = h('div', 'ue-field');
        const bodyLabel = h('div', 'ue-label-row');
        bodyLabel.append(h('label', 'ue-label', '请求体覆盖'), h('span', 'ue-hint', 'JSON 对象；顶层字段覆盖默认请求体，最多 32 个键'));
        const bodyInput = createTextarea({className: 'ue-textarea ue-mono', rows: 3, placeholder: '{\n  "temperature": 0.2\n}', spellcheck: false});
        bodyField.append(bodyLabel, bodyInput.element);
        detailsBody.append(advGrid, headersField, sysField, bodyField);
        details.append(summary, detailsBody);

        scroll.append(assoc, nameField, providerField, platformField, baseField, keyField, testRow, tempField, privacyField, details);
        accountView.append(head, scroll);
        Object.assign(ui, {
            acctHead: head, acctDesc: desc, acctLinkGroup: linkGroup, acctLinkModels: linkModels, assoc, assocText,
            name: nameInput.control, presetTag, nameHint, provider: providerSelect.control,
            platform: platformSelect.control, platformHint, baseURL: baseInput.control, fullUrl: fullUrlSwitch.control, webSocket,
            apiKey: keyInput.control, status: statusEl, temp: tempInput.control, tempVal,
            privacySwitch: privacySwitch.control, privacySelect: privacySelect.control,
            proxy: proxySelect.control, proxyUrl: proxyUrlInput.control, headers: headersInput.control,
            sysInject: sysInput.control, extraBody: bodyInput.control,
            testBtn, pullBtn,
        });

        // ---- 账号字段事件 ----
        nameInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.name = nameInput.control.value;
            touchAccount();
            renderLeftList();
        });
        providerSelect.control.addEventListener('change', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.provider = ['anthropic', 'responses'].includes(providerSelect.control.value) ? providerSelect.control.value : 'openai';
            d.preferWebSocket = false;
            touchAccount();
            fillAccountForm();
            syncModelView();
        });
        platformSelect.control.addEventListener('change', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.catalogPlatform = String(platformSelect.control.value || '').trim();
            touchAccount();
            fillPlatformField(d);
            syncModelView();
        });
        baseInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.baseURL = baseInput.control.value;
            d.preferWebSocket = false;
            webSocket.sync(d);
            touchAccount();
        });
        fullUrlSwitch.control.addEventListener('change', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.fullUrl = fullUrlSwitch.control.checked === true;
            d.preferWebSocket = false;
            webSocket.sync(d);
            baseInput.control.placeholder = baseUrlPlaceholder(d.provider, d.fullUrl);
            touchAccount();
        });
        keyInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.apiKey = keyInput.control.value;
            touchAccount();
            renderLeftList();
        });
        tempInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.temperature = Math.min(2, Math.max(0, Number(tempInput.control.value) || 0));
            tempVal.textContent = Number(d.temperature).toFixed(1);
            touchAccount();
        });
        privacySwitch.control.addEventListener('change', () => {
            syncPrivacyCtlState(privacySwitch.control);
            const d = currentAccountDraft(); if (!d) return;
            if (privacySwitch.control.checked) d.privacy = {enabled: true, level: normalizePrivacyLevel(privacySelect.control.value)};
            else delete d.privacy;
            touchAccount();
        });
        privacySelect.control.addEventListener('change', () => {
            const d = currentAccountDraft(); if (!d) return;
            if (privacySwitch.control.checked) d.privacy = {enabled: true, level: normalizePrivacyLevel(privacySelect.control.value)};
            else d.privacy = {enabled: false, level: normalizePrivacyLevel(privacySelect.control.value)};
            touchAccount();
        });
        proxySelect.control.addEventListener('change', () => {
            const d = currentAccountDraft(); if (!d) return;
            const mode = proxySelect.control.value;
            if (mode === 'custom') {
                proxyUrlInput.control.disabled = false;
                d.proxy = String(proxyUrlInput.control.value || '').trim() || 'http://';
            } else {
                proxyUrlInput.control.disabled = true;
                d.proxy = mode === 'direct' ? 'direct' : 'system';
            }
            touchAccount();
        });
        proxyUrlInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            if (proxySelect.control.value === 'custom') {
                d.proxy = proxyUrlInput.control.value.trim() || 'http://';
                touchAccount();
            }
        });
        headersInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            metaOf(String(d.id)).headersText = headersInput.control.value;
            touchAccount();
        });
        sysInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            d.systemPromptInject = sysInput.control.value;
            touchAccount();
        });
        bodyInput.control.addEventListener('input', () => {
            const d = currentAccountDraft(); if (!d) return;
            metaOf(String(d.id)).extraBodyText = bodyInput.control.value;
            touchAccount();
        });
    }

    function fillPlatformField(draft: Entry) {
        const choices = catalogPlatformChoices(deps.modelCatalog, draft.catalogPlatform);
        setSelectOptions(ui.platform, choices.options);
        ui.platform.value = choices.value;
        refreshSelect(ui.platform);
        ui.platformHint.textContent = choices.missing ? '当前值不在配置表内，已保留原值' : '';
    }

    function fillAccountForm() {
        const d = currentAccountDraft();
        if (!d) return;
        ui.name.value = String(d.name || '');
        ui.provider.value = ['anthropic', 'responses'].includes(d.provider) ? d.provider : 'openai';
        refreshSelect(ui.provider);
        fillPlatformField(d);
        ui.baseURL.value = String(d.baseURL || '');
        ui.baseURL.placeholder = baseUrlPlaceholder(String(d.provider || 'openai'), d.fullUrl === true);
        ui.fullUrl.checked = d.fullUrl === true;
        ui.webSocket.sync(d);
        ui.apiKey.value = String(d.apiKey || '');
        ui.apiKey.type = 'password';
        ui.temp.value = String(Number.isFinite(Number(d.temperature)) ? Number(d.temperature) : 0.7);
        ui.tempVal.textContent = Number(ui.temp.value).toFixed(1);
        const privacy = normalizeAccountPrivacy(d.privacy);
        ui.privacySwitch.checked = privacy.enabled === true;
        syncPrivacyCtlState(ui.privacySwitch);
        ui.privacySelect.value = privacy.level;
        refreshSelect(ui.privacySelect);
        const proxyVal = String(d.proxy || '');
        const mode = proxyVal === 'direct' ? 'direct' : (proxyVal && proxyVal !== 'system' ? 'custom' : 'system');
        ui.proxy.value = mode;
        refreshSelect(ui.proxy);
        ui.proxyUrl.value = mode === 'custom' ? proxyVal : '';
        ui.proxyUrl.disabled = mode !== 'custom';
        const meta = metaOf(String(d.id));
        ui.headers.value = meta.headersText;
        ui.extraBody.value = meta.extraBodyText;
        ui.sysInject.value = String(d.systemPromptInject || '');
        ui.status.textContent = state.statusText;
        ui.status.className = 'ue-status' + (state.statusKind ? ' ' + state.statusKind : '');
    }

    function renderAccountTabChrome() {
        const d = currentAccountDraft();
        if (!d) return;
        const isNew = state.mode === 'new';
        const gid = String(d.groupId || '');
        const g = gid ? ensureGroupDraft(gid) : null;
        const preset = isNew && state.presetId !== '__blank__' ? AI_PRESETS.find(p => p.id === state.presetId) : null;
        let desc = '该供应商下的模型共用以下参数';
        if (isNew) desc = preset ? '已按「' + preset.name + '」模板预填名称、协议与请求地址，填入 API Key 即可' : '选择左侧模板可自动预填；也可直接填写自定义配置';
        else if (state.mode === 'group' && g) desc = '分组内成员账号的连接参数（当前：' + String(d.name || '未命名') + '）';
        else if (g) desc = '该账号的连接参数；模型由分组「' + String(g.name || '账号分组') + '」统一维护';
        ui.acctDesc.textContent = desc;
        const showAssoc = !isNew && !!g && !!gid;
        ui.assoc.hidden = !showAssoc;
        ui.assoc.style.display = showAssoc ? '' : 'none';
        ui.acctLinkGroup.hidden = !showAssoc;
        if (showAssoc && g) {
            ui.assocText.replaceChildren();
            if (state.mode === 'group') {
                ui.assocText.append('正在编辑分组「');
                const b = h('b', undefined, String(g.name || '账号分组'));
                ui.assocText.append(b, '」内的成员账号，可在左侧切换成员');
            } else {
                ui.assocText.append('所属分组：');
                const b = h('b', undefined, String(g.name || '账号分组'));
                ui.assocText.append(b, ' · 模型清单由分组统一维护（' + groupModelsOf(gid).length + ' 个模型）');
            }
        }
        ui.presetTag.hidden = !(isNew && preset);
        ui.presetTag.style.display = isNew && preset ? '' : 'none';
        ui.nameHint.textContent = isNew ? (preset ? '模板已预填，可改成自己好认的名字' : '例如 DeepSeek 官方') : '';
        ui.apiKey.placeholder = isNew
            ? (preset ? '粘贴 API Key（地址已按模板填好）' : '请输入 API Key')
            : (String(d.apiKey || '').trim() ? '留空保持不变' : '请输入 API Key');
        if (ui.acctLinkModels) ui.acctLinkModels.hidden = isNew;
        ui.pullBtn.disabled = !d;
    }

    async function testConnection() {
        const d = currentAccountDraft();
        if (!d) return;
        if (typeof deps.backend.AITestConnection !== 'function') {
            state.statusText = '失败：当前版本不支持测试连接'; state.statusKind = 'error';
            ui.status.textContent = state.statusText; ui.status.className = 'ue-status error';
            return;
        }
        state.statusText = '测试中…'; state.statusKind = '';
        ui.status.textContent = state.statusText; ui.status.className = 'ue-status';
        const token = sessionToken;
        try {
            const profile = profileForRequest(d);
            const msg = await deps.backend.AITestConnection(deps.configForProfile(profile));
            if (token !== sessionToken) return;
            state.statusText = String(msg || '连接成功'); state.statusKind = 'ok';
        } catch (e) {
            if (token !== sessionToken) return;
            state.statusText = '失败：' + String((e as Error)?.message || e); state.statusKind = 'error';
        }
        if (ui.status) { ui.status.textContent = state.statusText; ui.status.className = 'ue-status ' + state.statusKind; }
        void d;
    }

    function profileForRequest(draft: Entry): Entry {
        const meta = metaOf(String(draft.id));
        const headersParsed = parseHeaderLines(meta.headersText);
        const bodyParsed = parseExtraBody(meta.extraBodyText);
        const out: Entry = {...draft};
        if (headersParsed.ok) out.extraHeaders = headersParsed.value;
        if (bodyParsed.ok) out.extraBody = bodyParsed.value;
        return out;
    }

    // ---------- 视图：分组页 ----------
    function buildGroupView() {
        groupView = h('div', 'ue-tab-view');
        groupView.dataset.view = 'group';
        groupView.hidden = true;
        const head = h('div', 'ue-sec-head');
        const title = h('span', 'ue-sec-title', '分组设置');
        const desc = h('span', 'ue-sec-desc', '分组内成员共用的轮换规则与模型清单');
        const spacer = h('span', 'ue-spacer');
        const modelsLink = createButton({
            label: '查看模型清单', appearance: 'plain', className: 'ue-link-btn',
            onClick: () => switchTab('models'),
        });
        modelsLink.id = 'ue-goto-group-models';
        head.append(title, desc, spacer, modelsLink);
        const scroll = h('div', 'ue-scroll');

        const nameField = h('div', 'ue-field');
        const nameLabel = h('div', 'ue-label-row');
        nameLabel.appendChild(h('label', 'ue-label', '分组名称'));
        const nameInput = createInput({className: 'ue-input', placeholder: '例如 DeepSeek 池', spellcheck: false, autocomplete: 'off'});
        nameInput.control.id = 'ue-group-name';
        nameField.append(nameLabel, nameInput.element);

        const rotCard = h('div', 'ue-card ue-card-row');
        const rotText = h('div');
        rotText.append(h('div', 'ue-card-title', '自动轮换'), h('div', 'ue-hint', '开启后，组内成员返回 401 / 429 时自动切换到下一个可用成员；关闭则只作分类，由你手动选择成员'));
        const rotSwitch = createSwitch({checked: true, title: '自动轮换'});
        rotSwitch.control.id = 'ue-group-rotation';
        rotCard.append(rotText, rotSwitch.element);

        const memberField = h('div', 'ue-field');
        const memberLabelRow = h('div', 'ue-label-row');
        const memberLabel = h('label', 'ue-label', '成员账号');
        const memberHint = h('span', 'ue-hint');
        memberLabelRow.append(memberLabel, memberHint, h('span', 'ue-spacer'));
        const memberBox = h('div', 'ue-member-list');
        memberField.append(memberLabelRow, memberBox);

        const callout = h('div', 'ue-callout');
        callout.append(iconNode('info', 14, 'ue-callout-ic'));
        const calloutText = h('div');
        callout.appendChild(calloutText);

        scroll.append(nameField, rotCard, memberField, callout);
        groupView.append(head, scroll);

        nameInput.control.addEventListener('input', () => {
            const g = currentGroupDraft(); if (!g) return;
            g.name = nameInput.control.value;
            touchGroup();
            renderLeftList();
        });
        rotSwitch.control.addEventListener('change', () => {
            const g = currentGroupDraft(); if (!g) return;
            g.rotation = rotSwitch.control.checked === true;
            touchGroup();
            renderLeftList();
        });
        Object.assign(ui, {grpName: nameInput.control, grpRot: rotSwitch.control, grpMemberBox: memberBox, grpMemberHint: memberHint, grpCalloutText: calloutText, grpModelsLink: modelsLink});
    }

    function renderGroupTab() {
        const g = currentGroupDraft();
        if (!g) return;
        ui.grpName.value = String(g.name || '');
        ui.grpRot.checked = g.rotation !== false;
        const gid = String(g.id);
        const members = groupMemberIds(gid);
        ui.grpMemberHint.textContent = members.length + ' 位成员 · 共用分组模型清单';
        ui.grpMemberBox.replaceChildren();
        if (!members.length) {
            ui.grpMemberBox.appendChild(h('div', 'ue-empty', '分组内还没有成员；点下方「添加成员」加入已有账号'));
        }
        for (const mid of members) {
            const m = ensureAccountDraft(mid);
            if (!m) continue;
            const row = h('div', 'ue-member-row');
            const grip = h('span', 'ue-grip');
            grip.appendChild(iconNode('grip', 13));
            row.appendChild(grip);
            row.appendChild(h('span', 'ue-avatar ' + accountAvatarTone(mid), accountAvatarText(String(m.name || '?'))));
            const info = h('span', 'ue-row-info');
            const nameLine = h('span', 'ue-row-name');
            nameLine.textContent = String(m.name || '未命名账号') + ' ';
            if (String(g.currentMemberId || '') === mid) {
                const tag = h('span', 'ue-tag', '当前默认');
                nameLine.appendChild(tag);
            }
            info.append(nameLine, h('span', 'ue-row-sub', (String(m.apiKey || '').trim() ? '已配置 API Key' : '未配置 API Key') + ' · ' + groupModelsOf(gid).length + ' 个模型'));
            row.appendChild(info);
            if (String(g.currentMemberId || '') !== mid) {
                row.appendChild(createButton({
                    label: '设为当前', appearance: 'plain', className: 'ue-link-btn',
                    onClick: () => {
                        const cur = currentGroupDraft(); if (!cur) return;
                        cur.currentMemberId = mid;
                        touchGroup();
                        renderGroupTab();
                    },
                }));
            }
            row.appendChild(createButton({
                label: '编辑账号', appearance: 'plain', className: 'ue-link-btn',
                onClick: () => { selectAccount(mid); state.tab = 'account'; renderAll(false); },
            }));
            const removeBtn = createIconButton({
                icon: 'close', iconSize: 12, accessibleName: '移出分组', appearance: 'plain', className: 'ue-member-remove',
                onClick: () => {
                    const cur = currentGroupDraft(); const md = ensureAccountDraft(mid);
                    if (!cur || !md) return;
                    removeMemberFromGroup(cur, md);
                    if (state.selectedAccountId === mid && !effectiveGroupId(mid)) {
                        // 成员留下变成散账号：分组视角里仍维持当前分组页
                    }
                    renderAll(false);
                },
            });
            row.appendChild(removeBtn);
            ui.grpMemberBox.appendChild(row);
        }
        ui.grpMemberBox.appendChild(createButton({
            label: '添加成员', icon: 'plus', iconSize: 12, appearance: 'plain', className: 'ue-add-member',
            onClick: () => openAddMemberDialog(),
        }));
        ui.grpCalloutText.replaceChildren();
        ui.grpCalloutText.append('模型清单归分组统一维护：共 ');
        ui.grpCalloutText.appendChild(h('b', undefined, String(Math.max(0, groupModelsOf(gid).length)) + ' 个模型'));
        ui.grpCalloutText.append('，组内成员共用；在「模型列表」页维护。成员各自的连接参数在「账号」页修改。');
        ui.grpModelsLink.textContent = '查看模型清单（' + groupModelsOf(gid).length + '）';
    }

    function openAddMemberDialog() {
        const g = currentGroupDraft();
        if (!g) return;
        const gid = String(g.id);
        const candidates = allAccountIds().filter(id => {
            const gidOf = effectiveGroupId(id);
            return !gidOf || gidOf === gid ? !groupMemberIds(gid).includes(id) : false;
        });
        if (!candidates.length) {
            deps.flash('没有可加入的独立账号（已在其他分组的账号需先移出）', true);
            return;
        }
        const body = h('div');
        body.style.cssText = 'display:flex;flex-direction:column;gap:6px;max-height:320px;overflow:auto;padding:4px 2px;';
        const boxes: Array<{id: string; control: HTMLInputElement}> = [];
        for (const id of candidates) {
            const a = rawAccount(id);
            if (!a) continue;
            const label = String(a.name || '未命名') + (effectiveGroupId(id) === gid ? '（当前组）' : '');
            const cb = createCheckbox({label, checked: false});
            cb.control.dataset.memberId = id;
            boxes.push({id, control: cb.control});
            body.appendChild(cb.element);
        }
        let dialog: {close: () => void} | null = null;
        const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
        const ok = createButton({
            label: '添加选中', variant: 'primary',
            onClick: () => {
                const chosen = boxes.filter(b => b.control.checked).map(b => b.id);
                dialog?.close();
                if (!chosen.length) return;
                const cur = currentGroupDraft();
                if (!cur) return;
                for (const id of chosen) {
                    const md = ensureAccountDraft(id);
                    if (md) addMemberToGroup(cur, md);
                }
                renderAll(false);
                deps.flash('已添加 ' + chosen.length + ' 个成员（保存后生效）');
            },
        });
        ok.id = 'ue-add-member-ok';
        dialog = openModal({id: 'ue-add-member-modal', mask: 'auto', tier: 'modal', initialFocus: boxes[0]?.control},
            {title: '添加分组成员', body, footer: [cancel, ok]});
    }

    // ---------- 视图：模型列表页（与账号列表互斥） ----------
    function buildModelsView() {
        modelsView = h('div', 'ue-models-view');
        modelsView.dataset.view = 'models';
        modelsView.hidden = true;
        const mlCol = h('aside', 'ue-ml-col');
        const mlHead = h('div', 'ue-ml-head');
        const mlTitle = h('span', 'ue-pane-title', '模型列表');
        const mlCount = h('span', 'ue-count-pill', '0');
        mlCount.id = 'ue-model-count';
        mlHead.append(mlTitle, mlCount);
        const toolbar = h('div', 'ue-ml-toolbar');
        const pullBtn = createButton({label: '拉取模型列表', icon: 'refresh', iconSize: 12, className: 'ue-ml-btn', onClick: () => { void pullModels(); }});
        pullBtn.id = 'ue-models-pull';
        const addBtn = createButton({label: '新增模型', icon: 'plus', iconSize: 12, className: 'ue-ml-btn', onClick: () => addModelEntry()});
        addBtn.id = 'ue-models-add';
        toolbar.append(pullBtn, addBtn);
        const searchSlot = h('div', 'ue-search-slot');
        const search = createInput({className: 'ue-search-input', placeholder: '搜索模型 ID…', spellcheck: false, autocomplete: 'off'});
        search.control.id = 'ue-model-search';
        search.control.setAttribute('aria-label', '搜索模型 ID');
        search.control.addEventListener('input', () => { state.modelQuery = search.control.value; renderModelListOnly(); });
        searchSlot.appendChild(search.element);
        const mlList = h('div', 'ue-ml-list');
        mlList.id = 'ue-model-list';
        mlCol.append(mlHead, toolbar, searchSlot, mlList);

        const mpCol = h('section', 'ue-mp-col');
        const banner = h('div', 'ue-banner');
        banner.id = 'ue-model-banner';
        banner.hidden = true;
        banner.append(iconNode('layers', 13, 'ue-banner-ic'));
        const bannerText = h('div');
        banner.appendChild(bannerText);
        const mpHead = h('div', 'ue-sec-head');
        const mpTitle = h('span', 'ue-sec-title', '模型参数');
        const defBadge = h('span', 'ue-def-badge', '默认');
        defBadge.hidden = true;
        const mpDesc = h('span', 'ue-sec-desc', '窗口与能力按模型单独生效');
        const mpSpacer = h('span', 'ue-spacer');
        const setDefBtn = createButton({label: '设为默认', appearance: 'plain', className: 'ue-link-btn', onClick: () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            owner.entity.lastModelId = String(entry.id);
            touchModelOwner(owner);
            renderModelsView();
        }});
        mpHead.append(mpTitle, defBadge, mpDesc, mpSpacer, setDefBtn);
        const mpScroll = h('div', 'ue-scroll');
        const emptyHint = h('div', 'ue-empty', '还没有模型，点左侧「新增模型」或「拉取模型列表」');
        emptyHint.style.textAlign = 'left';
        emptyHint.hidden = true;

        const modelField = h('div', 'ue-field');
        const modelLabelRow = h('div', 'ue-label-row');
        const modelLabel = h('label', 'ue-label', '模型 ID');
        modelLabelRow.append(modelLabel, h('span', 'ue-spacer'));
        const catalogFillBtn = createButton({label: '按配置表填充', appearance: 'plain', className: 'ue-link-btn', onClick: () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            const plan = planCatalogFill(deps.modelCatalog, owner.profileForLookup, entry, entry.model);
            if (!plan || !plan.hit) { deps.flash('配置表未收录该模型', true); return; }
            applyCatalogFill(entry, plan);
            touchModelOwner(owner);
            syncModelFieldValues();
            renderModelListOnly();
            syncModelView();
        }});
        catalogFillBtn.hidden = true;
        modelLabelRow.appendChild(catalogFillBtn);
        const modelInput = createInput({className: 'ue-input ue-mono', placeholder: '例如 qwen3.8-max', spellcheck: false, autocomplete: 'off'});
        modelInput.control.id = 'ue-model-id';
        modelField.append(modelLabelRow, modelInput.element);

        const grid3 = h('div', 'ue-grid3');
        const ctxField = h('div', 'ue-field');
        ctxField.append(h('div', 'ue-label-row', '上下文窗口'), createInput({className: 'ue-input', placeholder: '如 256K', spellcheck: false, inputmode: 'numeric'}).element);
        const ctxInput = ctxField.querySelector('input') as HTMLInputElement;
        const ctxHuman = h('div', 'ue-exact-line', '—');
        ctxField.appendChild(ctxHuman);
        const outField = h('div', 'ue-field');
        outField.append(h('div', 'ue-label-row', '最大输出'), createInput({className: 'ue-input', placeholder: '如 8K', spellcheck: false, inputmode: 'numeric'}).element);
        const outInput = outField.querySelector('input') as HTMLInputElement;
        const outHuman = h('div', 'ue-exact-line', '—');
        outField.appendChild(outHuman);
        const rpmField = h('div', 'ue-field');
        rpmField.append(h('div', 'ue-label-row', '频率上限'), createInput({className: 'ue-input', placeholder: '不限', spellcheck: false, inputmode: 'numeric'}).element);
        const rpmInput = rpmField.querySelector('input') as HTMLInputElement;
        rpmField.appendChild(h('div', 'ue-exact-line', '次 / 分钟（留空不限）'));
        const contextField = h('div', 'ue-field');
        const contextSelect = createSelect({options: [], className: 'ue-input'});
        const contextWrap = h('div', 'ue-select-wrap');
        contextWrap.appendChild(contextSelect.element);
        const contextHint = h('div', 'ue-exact-line');
        contextField.append(h('div', 'ue-label-row', '会话上下文'), contextWrap, contextHint);
        grid3.append(ctxField, outField, contextField);

        const roundField = h('div', 'ue-field');
        const roundInput = createInput({className: 'ue-input', placeholder: '不限', spellcheck: false, inputmode: 'numeric'});
        roundField.append(h('div', 'ue-label-row', '轮次上限'), roundInput.element,
            h('div', 'ue-exact-line', '含工具续轮，接近上限时自动压缩（留空不限）'));
        const limitsRow = h('div', 'ue-grid2');
        limitsRow.append(rpmField, roundField);

        const modField = h('div', 'ue-field');
        modField.appendChild(h('div', 'ue-label-row', '输入能力'));
        const modChips = h('div', 'ue-mod-chips');
        const modBoxes: Record<string, HTMLInputElement> = {};
        for (const [key, label] of [['text', '文本'], ['image', '图像'], ['video', '视频'], ['audio', '音频']] as const) {
            const cb = createCheckbox({label: label + (key === 'audio' ? '（待支持）' : ''), checked: false});
            cb.control.dataset.modality = key;
            modBoxes[key] = cb.control;
            cb.control.addEventListener('change', () => {
                const owner = modelOwner(); const entry = activeModelEntry(owner);
                if (!owner || !entry) return;
                entry.modalities = ueNormalizeModalities({...(entry.modalities || {}), [key]: cb.control.checked});
                touchModelOwner(owner);
                renderModelListOnly();
            });
            modChips.appendChild(cb.element);
        }
        modField.appendChild(modChips);

        const reasonField = h('div', 'ue-field');
        reasonField.id = 'ue-reasoning-field';
        const reasonLabelRow = h('div', 'ue-label-row');
        const reasonLabel = h('label', 'ue-label', '推理强度');
        const effortMeta = h('span', 'ue-hint');
        reasonLabelRow.append(reasonLabel, effortMeta, h('span', 'ue-spacer'));
        const effortSegHost = h('div');
        const reasonSelect = createSelect({options: [], className: 'ue-input'});
        const reasonWrap = h('div', 'ue-select-wrap');
        reasonWrap.appendChild(reasonSelect.element);
        const effortCtl = createEffortControl({
            select: reasonSelect.control, segHost: effortSegHost, selectWrap: reasonWrap,
        });
        reasonSelect.control.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.reasoningEffort = reasonSelect.control.value;
            touchModelOwner(owner);
        });
        reasonField.append(reasonLabelRow, effortSegHost, reasonWrap);

        const modeField = h('div', 'ue-field');
        modeField.id = 'ue-reasoning-mode-field';
        modeField.appendChild(h('div', 'ue-label-row', '推理模式'));
        const modeSelect = createSelect({options: REASONING_MODES.map(m => ({value: m.id, label: m.label})), className: 'ue-input'});
        const modeWrap = h('div', 'ue-select-wrap');
        modeWrap.style.maxWidth = '240px';
        modeWrap.appendChild(modeSelect.element);
        modeField.appendChild(modeWrap);

        const customField = h('div', 'ue-field');
        customField.id = 'ue-reasoning-custom-field';
        customField.hidden = true;
        const customLabel = h('div', 'ue-label-row');
        customLabel.append(h('label', 'ue-label', '自定义映射'), h('span', 'ue-hint'));
        const customInput = createTextarea({className: 'ue-textarea ue-mono', rows: 4, placeholder: '{"levels":[{"id":"low","label":"低","body":{"reasoning_effort":"low"}}]}', spellcheck: false});
        customField.append(customLabel, customInput.element);
        customInput.control.addEventListener('input', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.reasoningCustom = customInput.control.value;
            touchModelOwner(owner);
            syncReasoningControls();
        });

        const thinkField = h('div', 'ue-field');
        thinkField.id = 'ue-thinking-field';
        const thinkLabelRow = h('div', 'ue-label-row');
        const thinkLabel = h('label', 'ue-label', '扩展思考');
        const thinkSwitch = createSwitch({checked: false, title: '扩展思考'});
        thinkSwitch.control.id = 'ue-thinking';
        thinkLabelRow.append(thinkLabel, h('span', 'ue-spacer'), thinkSwitch.element);
        const thinkRow = h('div', 'ue-label-row');
        const budgetLabel = h('span', 'ue-hint', '思考预算');
        const budgetInput = createInput({type: 'number', className: 'ue-input', min: 1024, max: 393215, step: 256});
        budgetInput.control.style.width = '106px';
        budgetInput.control.id = 'ue-thinking-budget';
        const thinkHint = h('p', 'ue-hint');
        thinkHint.style.margin = '0';
        thinkRow.append(budgetLabel, budgetInput.element, h('span', 'ue-hint', 'tokens'));
        thinkField.append(thinkLabelRow, thinkRow, thinkHint);
        thinkSwitch.control.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.thinking = thinkSwitch.control.checked === true;
            touchModelOwner(owner);
            syncAccountTempAvailability();
        });
        budgetInput.control.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.thinkingBudget = clampEditorInt(budgetInput.control.value, 1024, 393215, 8000);
            budgetInput.control.value = String(entry.thinkingBudget);
            touchModelOwner(owner);
        });

        const noteField = h('div', 'ue-field');
        noteField.appendChild(h('div', 'ue-label-row', '备注'));
        const noteInput = createInput({className: 'ue-input', placeholder: '仅自己可见，会显示在模型选择器里', spellcheck: false, autocomplete: 'off'});
        noteField.appendChild(noteInput.element);
        noteInput.control.addEventListener('input', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.note = noteInput.control.value.trim();
            touchModelOwner(owner);
        });

        const grid2 = h('div', 'ue-grid2');
        grid2.append(modeField, noteField);
        mpScroll.append(emptyHint, modelField, grid3, modField, reasonField, grid2, customField, thinkField, limitsRow);
        mpCol.append(banner, mpHead, mpScroll);
        modelsView.append(mlCol, mpCol);

        Object.assign(ui, {
            mlCount, mlList, modelSearch: search.control, banner, bannerText, defBadge, mpDesc,
            modelInput: modelInput.control, ctxInput, ctxHuman, outInput, outHuman, rpmInput, roundInput: roundInput.control, contextSelect: contextSelect.control, contextHint,
            modBoxes, reasonField, effortMeta, reasonSelect: reasonSelect.control, effortCtl,
            modeField, modeSelect: modeSelect.control, customField, customHint: customLabel.querySelector('.ue-hint'), customInput: customInput.control,
            thinkField, thinkLabel, thinkSwitch: thinkSwitch.control, budgetLabel, budgetInput: budgetInput.control, thinkHint,
            noteInput: noteInput.control, catalogFillBtn, emptyHint, mpHead, setDefBtn, mpScroll,
        });

        // ---- 模型字段事件 ----
        modelInput.control.addEventListener('input', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.model = modelInput.control.value.trim();
            autoFillEntryForAccount(deps.modelCatalog, owner.profileForLookup, entry);
            touchModelOwner(owner);
            syncModelFieldValues();
            syncReasoningControls();
            renderModelListOnly();
        });
        ctxInput.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.contextWindow = editorWindowValue(ctxInput.value, EDITOR_CONTEXT_MIN, EDITOR_CONTEXT_MAX, entry.contextWindow);
            entry.autoFilled = false;
            ctxInput.value = formatTokenAmount(entry.contextWindow);
            ctxHuman.textContent = exactTokenLabel(entry.contextWindow);
            syncContextChoices(entry);
            touchModelOwner(owner);
            renderModelListOnly();
        });
        outInput.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.outputWindow = editorWindowValue(outInput.value, EDITOR_OUTPUT_MIN, EDITOR_OUTPUT_MAX, entry.outputWindow);
            entry.autoFilled = false;
            outInput.value = formatTokenAmount(entry.outputWindow);
            outHuman.textContent = exactTokenLabel(entry.outputWindow);
            touchModelOwner(owner);
            renderModelListOnly();
        });
        contextSelect.control.addEventListener('change', () => {
            const owner = modelOwner(), entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.defaultCtxLimit = Number(contextSelect.control.value);
            syncContextChoices(entry);
            touchModelOwner(owner);
        });
        roundInput.control.addEventListener('change', () => {
            const owner = modelOwner(), entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            const value = Number(roundInput.control.value);
            entry.roundLimit = Number.isSafeInteger(value) && value > 0 ? value : 0;
            roundInput.control.value = String(entry.roundLimit || '');
            touchModelOwner(owner);
        });
        rpmInput.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.rpm = clampEditorInt(String(rpmInput.value || '').replace(/[^\d]/g, '') || 0, 0, 6000, 0);
            rpmInput.value = entry.rpm > 0 ? String(entry.rpm) : '';
            touchModelOwner(owner);
        });
        modeSelect.control.addEventListener('change', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.reasoningMode = normalizeReasoningMode(modeSelect.control.value);
            entry.reasoningEffort = '';
            entry.thinkingIntent = 'auto';
            touchModelOwner(owner);
            syncReasoningControls();
        });
        noteInput.control.addEventListener('input', () => {
            const owner = modelOwner(); const entry = activeModelEntry(owner);
            if (!owner || !entry) return;
            entry.note = noteInput.control.value.trim();
            touchModelOwner(owner);
        });
    }

    function activeModelEntry(owner: ReturnType<typeof modelOwner>): Entry | null {
        if (!owner) return null;
        const models = Array.isArray(owner.entity.models) ? owner.entity.models : [];
        const sel = state.modelSel.get(owner.key) || '';
        const wanted = sel || String(owner.entity.lastModelId || '');
        return models.find((m: Entry) => String(m.id) === wanted) || models[0] || null;
    }

    function touchModelOwner(owner: ReturnType<typeof modelOwner>) {
        if (!owner) return;
        if (owner.kind === 'group') touchGroup(String(owner.entity.id));
        else touchAccount(String(owner.entity.id));
        if (state.mode !== 'new' && owner.kind === 'group') {
            const sel = state.selectedAccountId;
            if (sel) touchAccount(sel);
        }
    }

    function syncModelView() {
        syncModelFieldValues();
        syncReasoningControls();
    }

    function syncContextChoices(entry: Entry) {
        const tiers = ctxLimitTiersFor(entry.contextWindow, Number(entry.defaultCtxLimit) || 0);
        if (!tiers.includes(entry.defaultCtxLimit)) entry.defaultCtxLimit = 0;
        setSelectOptions(ui.contextSelect, [
            {value: '0', label: '跟随窗口'},
            ...tiers.map(value => ({value: String(value), label: formatTokenAmount(value)})),
        ]);
        ui.contextSelect.value = String(entry.defaultCtxLimit);
        refreshSelect(ui.contextSelect);
        ui.contextHint.textContent = exactTokenLabel(entry.defaultCtxLimit || entry.contextWindow);
    }

    function syncModelFieldValues() {
        const owner = modelOwner();
        const entry = activeModelEntry(owner);
        if (!owner || !entry) return;
        ui.modelInput.value = String(entry.model || '');
        ui.ctxInput.value = formatTokenAmount(entry.contextWindow);
        ui.outInput.value = formatTokenAmount(entry.outputWindow);
        ui.ctxHuman.textContent = exactTokenLabel(entry.contextWindow);
        ui.outHuman.textContent = exactTokenLabel(entry.outputWindow);
        syncContextChoices(entry);
        ui.roundInput.value = String(entry.roundLimit || '');
        ui.rpmInput.value = Number(entry.rpm) > 0 ? String(entry.rpm) : '';
        ui.noteInput.value = String(entry.note || '');
        const mods = ueNormalizeModalities(entry.modalities);
        for (const key of ['text', 'image', 'video', 'audio']) {
            if (ui.modBoxes[key]) ui.modBoxes[key].checked = mods[key] === true;
        }
        ui.modeSelect.value = normalizeReasoningMode(entry.reasoningMode);
        refreshSelect(ui.modeSelect);
        ui.customInput.value = String(entry.reasoningCustom || '');
        ui.thinkSwitch.checked = entry.thinking === true;
        ui.budgetInput.value = String(Number(entry.thinkingBudget) || 8000);
        const isDef = String(owner.entity.lastModelId || '') === String(entry.id);
        ui.defBadge.hidden = !isDef;
        const hint = catalogHintFor(deps.modelCatalog, owner.profileForLookup, entry);
        ui.catalogFillBtn.hidden = !(hint && !canAutoFill(entry));
    }

    function syncReasoningControls() {
        const owner = modelOwner();
        const entry = activeModelEntry(owner);
        if (!owner || !entry) return;
        const profile = owner.profileForLookup || {provider: 'openai', catalogPlatform: ''};
        const view = thinkingControlView(deps.modelCatalog, profile, entry);
        const mode = normalizeReasoningMode(entry.reasoningMode);
        const anthropic = profile.provider === 'anthropic';
        ui.reasonField.hidden = !view.reasoningVisible;
        ui.modeField.hidden = !view.reasoningVisible;
        ui.customField.hidden = !(view.reasoningVisible && mode === 'custom');
        ui.thinkField.hidden = !view.thinkingVisible;
        ui.thinkLabel.textContent = anthropic ? '扩展思考' : '思考';
        const isAdaptive = !!view.adaptive;
        ui.budgetInput.disabled = isAdaptive;
        ui.budgetLabel.hidden = !anthropic;
        ui.budgetInput.hidden = !anthropic;
        if (anthropic) {
            ui.thinkHint.textContent = view.thinkingUnsupported
                ? '该模型不支持扩展思考。'
                : (isAdaptive
                    ? '该模型使用自适应思考（深度由服务端决定），思考预算不生效；开启后请求省略 temperature。'
                    : '开启后请求省略 temperature，预算须小于最大输出，调整时会自动修正。');
        } else {
            ui.thinkHint.textContent = view.toggleMode === 'forced'
                ? '该模型始终开启思考，无法关闭。'
                : view.toggleMode === 'toggle'
                    ? '关闭后按厂商协议下发关闭字段；开启后按服务商默认思考。'
                    : (mode === 'default'
                        ? (view.offDeclared ? '可在「推理强度」里选择「关」显式关闭思考；自动不注入参数。' : '模型未声明关闭方式：自动不注入参数，选档位才发强度。')
                        : '');
        }
        ui.thinkSwitch.disabled = view.toggleMode === 'forced' || view.thinkingUnsupported;
        if (ui.thinkSwitch.disabled) ui.thinkSwitch.checked = entry.thinking === true;
        if (mode === 'custom') {
            const parsed = parseReasoningCustom(entry.reasoningCustom);
            ui.customHint.textContent = parsed.error || ('JSON 合法：已解析 ' + parsed.levels.length + ' 个档位。');
        } else {
            ui.customHint.textContent = 'JSON 需含 levels 数组，每档给出 id / label / body；body 会合并进请求体。';
        }
        const options = editorEffortOptions(String(profile.provider || 'openai'), String(entry.model || ''), mode, String(entry.reasoningCustom || ''));
        if (!options.length) options.push({value: '', label: '自动'});
        if (entry.reasoningEffort && !options.some(o => o.value === entry.reasoningEffort)) {
            options.push({value: String(entry.reasoningEffort), label: String(entry.reasoningEffort)});
        }
        ui.effortCtl.sync(options, String(entry.reasoningEffort || ''), false);
        ui.effortMeta.textContent = options.length + ' 档可选';
        syncAccountTempAvailability();
    }

    function syncAccountTempAvailability() {
        const d = currentAccountDraft();
        if (!d || !ui.temp) return;
        const owner = modelOwner();
        const entry = activeModelEntry(owner);
        const tempOff = d.provider === 'anthropic' && entry && entry.thinking === true;
        ui.temp.disabled = !d || tempOff;
    }

    function renderModelListOnly() {
        const owner = modelOwner();
        if (!owner) return;
        const models = Array.isArray(owner.entity.models) ? owner.entity.models : [];
        const active = activeModelEntry(owner);
        if (active) state.modelSel.set(owner.key, String(active.id));
        ui.mlCount.textContent = String(models.length);
        renderModelListRows(
            ui.mlList, models as any,
            active ? String(active.id) : '',
            String(owner.entity.lastModelId || ''),
            state.modelQuery, false,
            {
                onSelect: (id: string) => {
                    const cur = modelOwner();
                    if (!cur) return;
                    state.modelSel.set(cur.key, id);
                    renderModelListOnly();
                    syncModelView();
                },
                onSetDefault: (id: string) => {
                    const cur = modelOwner();
                    if (!cur) return;
                    cur.entity.lastModelId = id;
                    touchModelOwner(cur);
                    renderModelListOnly();
                    syncModelFieldValues();
                },
                onDelete: (id: string) => {
                    const cur = modelOwner();
                    if (!cur) return;
                    const list = Array.isArray(cur.entity.models) ? cur.entity.models : [];
                    if (list.length <= 1) { deps.flash('至少保留一个模型', true); return; }
                    const idx = list.findIndex((m: Entry) => String(m.id) === String(id));
                    if (idx < 0) return;
                    list.splice(idx, 1);
                    if (String(cur.entity.lastModelId || '') === String(id)) {
                        cur.entity.lastModelId = String(list[0]?.id || '');
                    }
                    if (state.modelSel.get(cur.key) === String(id)) state.modelSel.delete(cur.key);
                    touchModelOwner(cur);
                    renderModelListOnly();
                    syncModelView();
                },
            },
        );
        syncModelView();
    }

    function renderModelsView() {
        const owner = modelOwner();
        if (!owner) return;
        const models = Array.isArray(owner.entity.models) ? owner.entity.models : [];
        const active = activeModelEntry(owner);
        const isGroup = owner.kind === 'group';
        ui.banner.hidden = !isGroup;
        if (isGroup) {
            ui.bannerText.replaceChildren();
            if (state.mode === 'group') {
                ui.bannerText.append('分组模型清单：组内 ');
                ui.bannerText.appendChild(h('b', undefined, String(groupMemberIds(String(owner.entity.id)).length)));
                ui.bannerText.append(' 个成员共用，此处修改对所有成员生效。');
            } else {
                ui.bannerText.append('模型清单由分组「');
                ui.bannerText.appendChild(h('b', undefined, String(owner.entity.name || '账号分组')));
                ui.bannerText.append('」统一维护，组内 ' + groupMemberIds(String(owner.entity.id)).length + ' 个账号共用；此处修改对所有成员生效。');
            }
        }
        ui.mpDesc.textContent = isGroup && state.mode !== 'group'
            ? '窗口与能力按模型单独生效（模型挂在该分组上）'
            : '窗口与能力按模型单独生效';
        const hasEntry = !!active;
        ui.emptyHint.hidden = hasEntry;
        for (const control of [ui.modelInput, ui.ctxInput, ui.outInput, ui.contextSelect, ui.rpmInput, ui.roundInput, ui.noteInput, ui.modeSelect, ui.reasonSelect, ui.customInput, ui.thinkSwitch, ui.budgetInput]) {
            control.disabled = !hasEntry;
        }
        ui.setDefBtn.hidden = !hasEntry;
        if (active) {
            ui.modelInput.value = String(active.model || '');
            state.modelSel.set(owner.key, String(active.id));
            syncModelFieldValues();
            syncReasoningControls();
            renderModelListOnly();
        } else {
            ui.mlCount.textContent = '0';
            ui.mlList.replaceChildren(h('div', 'ue-empty', state.modelQuery ? '没有匹配的模型' : '暂无模型，点上方「新增模型」或「拉取模型列表」'));
            ui.defBadge.hidden = true;
        }
    }

    function addModelEntry() {
        const owner = modelOwner();
        if (!owner) return;
        if (!Array.isArray(owner.entity.models)) owner.entity.models = [];
        let entry = owner.entity.models.find((m: Entry) => !String(m.model || '').trim());
        if (!entry) {
            entry = newModelEntry();
            owner.entity.models.push(entry);
        }
        if (!entry.id) entry.id = aiNowId('model-');
        state.modelSel.set(owner.key, String(entry.id));
        if (!owner.entity.lastModelId) owner.entity.lastModelId = String(entry.id);
        touchModelOwner(owner);
        renderModelsView();
        window.setTimeout(() => { ui.modelInput?.focus(); ui.modelInput?.select?.(); }, 20);
    }

    async function pullModels() {
        const owner = modelOwner();
        if (!owner) return;
        const profile = owner.kind === 'group' ? owner.profileForLookup : owner.entity;
        if (!profile) {
            deps.flash('分组还没有成员，先加一个子账号再拉取', true);
            return;
        }
        if (typeof deps.backend.AIListModels !== 'function') {
            deps.flash('当前版本不支持拉取模型列表', true);
            return;
        }
        const pullId = ++modelPullId;
        const isCurrent = () => pullId === modelPullId && modelOwner()?.entity === owner.entity;
        state.statusText = '获取中…'; state.statusKind = '';
        if (state.tab === 'account' && ui.status) { ui.status.textContent = state.statusText; ui.status.className = 'ue-status'; }
        try {
            const raw = await deps.backend.AIListModels(deps.configForProfile(profileForRequest(profile)));
            if (!isCurrent()) return;
            const list = (Array.isArray(raw) ? raw : [])
                .map((item: any) => String(typeof item === 'string' ? item : (item && item.id) || '').trim())
                .filter(Boolean);
            if (!list.length) {
                state.statusText = '未返回模型'; state.statusKind = '';
                deps.flash('未返回模型');
                updateStatusEl();
                return;
            }
            state.statusText = '可用模型 ' + list.length + ' 个，勾选后添加'; state.statusKind = 'ok';
            updateStatusEl();
            openModelPicker(owner, list);
        } catch (e) {
            if (!isCurrent()) return;
            state.statusText = '失败：' + String((e as Error)?.message || e); state.statusKind = 'error';
            updateStatusEl();
        }
    }
    function updateStatusEl() {
        if (ui.status) { ui.status.textContent = state.statusText; ui.status.className = 'ue-status' + (state.statusKind ? ' ' + state.statusKind : ''); }
    }

    function closeModelPicker() {
        modelPicker?.close();
        modelPicker = null;
    }

    function openModelPicker(owner: ReturnType<typeof modelOwner>, list: string[]) {
        if (!owner) return;
        closeModelPicker();
        const existing = new Set((owner.entity.models || []).map((m: Entry) => String(m.model || '').trim()).filter(Boolean));
        const body = h('div');
        body.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
        const search = createInput({className: 'ue-input', placeholder: '搜索模型 ID…', spellcheck: false, autocomplete: 'off'});
        const listWrap = h('div');
        listWrap.style.cssText = 'display:flex;flex-direction:column;gap:5px;max-height:300px;overflow:auto;padding:2px;';
        body.append(search.element, listWrap);
        const checks: Array<{id: string; control: HTMLInputElement}> = [];
        const renderChecks = (q: string) => {
            listWrap.replaceChildren();
            checks.length = 0;
            const kw = q.trim().toLowerCase();
            for (const id of list) {
                if (kw && !id.toLowerCase().includes(kw)) continue;
                const already = existing.has(id);
                const cb = createCheckbox({label: id + (already ? '（已添加）' : ''), checked: false, disabled: already});
                checks.push({id, control: cb.control});
                listWrap.appendChild(cb.element);
            }
        };
        renderChecks('');
        search.control.addEventListener('input', () => renderChecks(search.control.value));
        const cancel = createButton({label: '取消', onClick: closeModelPicker});
        const ok = createButton({
            label: '添加选中', variant: 'primary',
            onClick: () => {
                const cur = modelOwner();
                if (!cur || cur.entity !== owner.entity) { closeModelPicker(); return; }
                const chosen = checks.filter(c => c.control.checked && !existing.has(c.id)).map(c => c.id);
                closeModelPicker();
                if (!chosen.length) return;
                if (!Array.isArray(cur.entity.models)) cur.entity.models = [];
                for (const id of chosen) {
                    const blank = cur.entity.models.find((m: Entry) => !String(m.model || '').trim());
                    if (blank) blank.model = id;
                    else {
                        const entry = newModelEntry();
                        entry.model = id;
                        autoFillEntryForAccount(deps.modelCatalog, cur.profileForLookup, entry);
                        cur.entity.models.push(entry);
                    }
                }
                if (!cur.entity.lastModelId || !cur.entity.models.some((m: Entry) => String(m.id) === String(cur.entity.lastModelId) && String(m.model || '').trim())) {
                    const first = cur.entity.models.find((m: Entry) => String(m.model || '').trim());
                    if (first) cur.entity.lastModelId = String(first.id);
                }
                const added = cur.entity.models.find((m: Entry) => String(m.model) === chosen[0]);
                if (added) state.modelSel.set(cur.key, String(added.id));
                touchModelOwner(cur);
                renderAll(false);
            },
        });
        ok.id = 'ue-picker-ok';
        modelPicker = openModal({id: 'ue-model-picker', mask: 'auto', tier: 'modal', initialFocus: search.control,
            onClose: () => { modelPicker = null; }},
            {title: '选择要添加的模型', body, footer: [cancel, ok]});
    }

    // ---------- 视图：用量页 ----------
    function buildUsageView() {
        usageView = h('div', 'ue-tab-view');
        usageView.dataset.view = 'usage';
        usageView.hidden = true;
        // mountUsagePane replaces host children each render; give it a stable inner container
        const inner = h('div', 'ue-usage-inner');
        inner.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;';
        usageView.replaceChildren(inner);
        usagePane = mountUsagePane(inner, {
            getAccount: () => currentAccountDraft(),
            isGroupOverview: () => state.mode === 'group' && !state.usageFocus,
            getGroupMembers: () => groupMemberIds(state.groupId).map(id => {
                const a = rawAccount(id);
                return {id, name: String((a && a.name) || id)};
            }),
            getFocusedMemberId: () => state.usageFocus,
            openMemberUsage: (id: string) => {
                state.selectedAccountId = id;
                state.usageFocus = id;
                ensureAccountDraft(id);
                state.tab = 'usage';
                renderAll(false);
            },
            backToOverview: () => {
                state.usageFocus = null;
                renderAll(false);
            },
            testUsageConfig: (profile: any, draft: any) => deps.testUsageConfig(profileForRequest(profile), draft),
            getAccountById: (id: string) => ensureAccountDraft(id),
            peekUsage: deps.peekUsage,
            refreshUsage: deps.refreshUsage,
            oauth: deps.oauth,
            onDirty: () => { touchAccount(); },
            flash: deps.flash,
        });
    }

    // ---------- 总渲染 ----------
    function updateTitle() {
        if (!titleEl) return;
        if (state.mode === 'new') titleEl.textContent = '新建模型账号';
        else if (state.mode === 'group') {
            const g = currentGroupDraft();
            titleEl.textContent = g && isNewGroup(String(g.id)) ? '新建账号分组' : '编辑账号分组';
        } else titleEl.textContent = '编辑模型账号';
    }

    function syncSegments() {
        if (!tabsCtl) return;
        const tabs = tabsFor();
        const owner = modelOwner();
        const modelsCount = owner && Array.isArray(owner.entity.models) ? owner.entity.models.length : 0;
        let usageDot = false;
        const acc = currentAccountDraft();
        if (acc && acc.usage && acc.usage.enabled === true) usageDot = true;
        const items = tabs.map(t => ({
            value: t,
            label: TAB_LABELS[t] + (t === 'usage' && usageDot ? ' ●' : ''),
            badge: t === 'models' ? String(modelsCount) : undefined,
        }));
        tabsCtl.setItems(items, state.tab);
        tabsCtl.refreshThumb();
    }

    function renderAll(locate = false) {
        if (!opened || !shell) return;
        if (locate) state.locate = true;
        normalizeTab();
        updateTitle();
        syncSegments();
        const modelsMode = state.tab === 'models';
        bodyEl.classList.toggle('ue-models-mode', modelsMode);
        renderLeftPane();
        accountView.hidden = state.tab !== 'account';
        groupView.hidden = state.tab !== 'group';
        modelsView.hidden = state.tab !== 'models';
        usageView.hidden = state.tab !== 'usage';
        if (state.tab === 'account') {
            renderAccountTabChrome();
            fillAccountForm();
        } else if (state.tab === 'group') {
            renderGroupTab();
        } else if (state.tab === 'models') {
            renderModelsView();
        } else if (state.tab === 'usage') {
            usagePane?.render();
        }
        saveBtn.textContent = state.mode === 'new' ? '创建账号' : '保存';
    }

    // ---------- 保存 / 校验 ----------
    function validateModelEntry(entry: Entry): string | null {
        const mode = normalizeReasoningMode(entry.reasoningMode);
        entry.reasoningMode = mode;
        if (mode === 'custom') {
            const parsed = parseReasoningCustom(entry.reasoningCustom);
            if (parsed.error) return '自定义推理映射：' + parsed.error;
        }
        entry.reasoningEffort = normalizeReasoningEffortForMode(mode, entry.reasoningEffort, entry.reasoningCustom);
        return null;
    }

    function buildProfileFromDraft(draft: Entry): {ok: true; profile: Entry} | {ok: false; error: string} {
        const id = String(draft.id || '');
        const isNew = isNewAccount(id);
        const name = String(draft.name == null ? '' : draft.name).trim();
        if (!name) return {ok: false, error: '账号名称不能为空'};
        if (name.length > 80) return {ok: false, error: '账号名称过长（最多 80 字）'};
        const provider = ['anthropic', 'responses'].includes(draft.provider) ? draft.provider : 'openai';
        const baseURL = String(draft.baseURL || '').trim();
        if (baseURL.length > 2048 || /[\u0000-\u001f\u007f]/.test(baseURL)) {
            return {ok: false, error: '接口地址包含非法字符或过长'};
        }
        const gid = String(draft.groupId || '');
        const grouped = !!gid && !!rawGroup(gid);
        const meta = metaOf(id);
        const headersParsed = parseHeaderLines(meta.headersText);
        if (!headersParsed.ok) return {ok: false, error: headersParsed.error};
        const bodyParsed = parseExtraBody(meta.extraBodyText);
        if (!bodyParsed.ok) return {ok: false, error: bodyParsed.error};
        const inject = String(draft.systemPromptInject == null ? '' : draft.systemPromptInject).trim();
        if (inject.length > 16384) return {ok: false, error: '系统提示词注入过长（上限 16KB）'};
        let models: Entry[] = [];
        if (!grouped) {
            const rawModels = Array.isArray(draft.models) ? draft.models : [];
            for (const raw of rawModels) {
                const entry = normalizeDraftEntry(raw);
                if (!entry.model) continue;
                const err = validateModelEntry(entry);
                if (err) return {ok: false, error: err};
                models.push(entry);
            }
            if (!models.length) return {ok: false, error: '至少填写一个模型 ID'};
        }
        const privacy = normalizeAccountPrivacy(draft.privacy);
        const next: Entry = {
            ...deepClone(draft),
            id,
            name,
            provider,
            baseURL,
            catalogPlatform: String(draft.catalogPlatform || '').trim(),
            apiKey: String(draft.apiKey || '').trim(),
            temperature: Math.min(2, Math.max(0, Number(draft.temperature) || 0)),
            fullUrl: draft.fullUrl === true,
            preferWebSocket: accountWebSocketEnabled(draft),
            proxy: String(draft.proxy || 'system'),
            extraHeaders: headersParsed.value,
            extraBody: bodyParsed.value,
            systemPromptInject: inject,
            usage: normalizeUsageConfig(draft.usage),
            models: grouped ? [] : models,
        };
        if (privacy.enabled) next.privacy = {enabled: true, level: privacy.level};
        else delete next.privacy;
        if (!grouped) {
            const wanted = String(draft.lastModelId || '');
            const active = models.find(m => String(m.id) === wanted) || models[0];
            next.lastModelId = String(active.id);
            next.model = String(active.model || '');
            next.maxTokens = Number(active.outputWindow) || 4096;
            next.contextWindow = Number(active.contextWindow) || 262144;
            next.thinking = active.thinking === true;
            next.thinkingBudget = Number(active.thinkingBudget) || 8000;
            next.reasoningMode = active.reasoningMode;
            next.reasoningEffort = active.reasoningEffort;
            next.reasoningCustom = active.reasoningCustom;
        } else {
            next.lastModelId = '';
            next.model = '';
        }
        if (!isNew) {
            // 保留原 profile 里我们未覆盖的未知字段（草稿是原 profile 的深拷贝，已天然保留）
        }
        return {ok: true, profile: next};
    }

    function buildGroupFromDraft(draft: Entry): {ok: true; group: Entry} | {ok: false; error: string} {
        const name = String(draft.name == null ? '' : draft.name).trim();
        if (!name) return {ok: false, error: '分组名称不能为空'};
        if (name.length > 80) return {ok: false, error: '分组名称过长（最多 80 字）'};
        const models: Entry[] = [];
        for (const raw of (Array.isArray(draft.models) ? draft.models : [])) {
            const entry = normalizeDraftEntry(raw);
            if (!entry.model) continue;
            const err = validateModelEntry(entry);
            if (err) return {ok: false, error: err};
            models.push(entry);
        }
        const next: Entry = {
            ...deepClone(draft),
            id: String(draft.id),
            name,
            rotation: draft.rotation !== false,
            models,
        };
        const wanted = String(draft.lastModelId || '');
        next.lastModelId = models.some(m => String(m.id) === wanted)
            ? wanted : (models[0] ? String(models[0].id) : '');
        return {ok: true, group: next};
    }

    async function save() {
        if (saving || !opened) return;
        const original = cfg();
        if (!original || typeof original !== 'object') return;
        const next = deepClone(original);
        if (!Array.isArray(next.profiles)) next.profiles = [];
        if (!Array.isArray(next.profileGroups)) next.profileGroups = [];

        const accountsToSave = new Set<string>([...dirtyAccounts, ...newAccountIds]);
        const groupsToSave = new Set<string>([...dirtyGroups, ...newGroupIds]);

        // 先校验账号草稿
        const builtProfiles = new Map<string, Entry>();
        for (const id of accountsToSave) {
            const draft = accountDrafts.get(id);
            if (!draft) continue;
            const built = buildProfileFromDraft(draft);
            if (!built.ok) { jumpToError('account', id, built.error); return; }
            builtProfiles.set(id, built.profile);
        }
        // 校验分组草稿
        const builtGroups = new Map<string, Entry>();
        for (const gid of groupsToSave) {
            const draft = groupDrafts.get(gid);
            if (!draft) continue;
            const built = buildGroupFromDraft(draft);
            if (!built.ok) { jumpToError('group', gid, built.error); return; }
            builtGroups.set(gid, built.group);
        }
        // 应用分组（新组先入表，成员归属在账号里）
        for (const gid of groupsToSave) {
            const built = builtGroups.get(gid);
            if (!built) continue;
            const idx = next.profileGroups.findIndex((g: any) => g && String(g.id) === gid);
            if (idx >= 0) next.profileGroups[idx] = built;
            else next.profileGroups.push(built);
        }
        // 应用账号
        let createdNewId = '';
        for (const id of accountsToSave) {
            const built = builtProfiles.get(id);
            if (!built) continue;
            const idx = next.profiles.findIndex((p: any) => p && String(p.id) === id);
            if (idx >= 0) next.profiles[idx] = built;
            else {
                next.profiles.push(built);
                if (isNewAccount(id) && !createdNewId) createdNewId = id;
            }
        }
        // 分组当前成员 / 组内成员一致性收口
        for (const group of next.profileGroups) {
            if (!group) continue;
            const gid = String(group.id);
            const members = next.profiles.filter((p: any) => p && String(p.groupId || '') === gid);
            if (!members.some((m: any) => String(m.id) === String(group.currentMemberId || ''))) {
                group.currentMemberId = members[0] ? String(members[0].id) : '';
            }
            for (const m of members) {
                m.models = [];
                m.lastModelId = '';
            }
        }
        // 选中态：新建账号保存后成为当前账号（沿用旧口径）；编辑已有账号不动当前账号
        if (createdNewId) {
            const created = next.profiles.find((p: any) => p && String(p.id) === createdNewId);
            if (created) {
                next.activeProfileId = createdNewId;
                next.activeGroupId = String(created.groupId || '');
                const gid = String(created.groupId || '');
                if (gid) {
                    const g = next.profileGroups.find((x: any) => x && String(x.id) === gid);
                    next.activeModelId = String((g && g.lastModelId) || (g && Array.isArray(g.models) && g.models[0] && g.models[0].id) || '');
                } else {
                    next.activeModelId = String(created.lastModelId || (Array.isArray(created.models) && created.models[0] && created.models[0].id) || '');
                }
            }
        }
        if (next.activeProfileId && !next.profiles.some((p: any) => p && String(p.id) === String(next.activeProfileId))) {
            next.activeProfileId = next.profiles[0] ? String(next.profiles[0].id) : '';
        }
        // 编辑的是窗口当前账号：默认模型变更同步到 activeModelId（与旧编辑器「设为默认」口径一致）
        const activeBuilt = builtProfiles.get(String(next.activeProfileId || ''));
        if (activeBuilt) {
            const gidA = String(activeBuilt.groupId || '');
            const gA = gidA ? next.profileGroups.find((x: any) => x && String(x.id) === gidA) : null;
            const modelsA = gA ? (Array.isArray(gA.models) ? gA.models : []) : (Array.isArray(activeBuilt.models) ? activeBuilt.models : []);
            const wantedA = String((gA ? gA.lastModelId : activeBuilt.lastModelId) || '');
            if (modelsA.some((m: any) => String(m.id) === wantedA)) next.activeModelId = wantedA;
        }
        // 当前账号模型条目兜底
        const active = next.profiles.find((p: any) => p && String(p.id) === String(next.activeProfileId || ''));
        if (active) {
            const gid = String(active.groupId || '');
            const g = gid ? next.profileGroups.find((x: any) => x && String(x.id) === gid) : null;
            const models = g ? (Array.isArray(g.models) ? g.models : []) : (Array.isArray(active.models) ? active.models : []);
            if (models.length && !models.some((m: any) => String(m.id) === String(next.activeModelId || ''))) {
                next.activeModelId = String((g && g.lastModelId) || (models[0] && models[0].id) || '');
            }
        }

        // 一次性写回同一 config 对象（外部持有的引用不失效）
        for (const key of Object.keys(original)) {
            if (!(key in next)) delete original[key];
        }
        Object.assign(original, next);
        saving = true;
        try {
            deps.saveAIConfig();
            const savedCount = builtProfiles.size;
            if (savedCount > 1) deps.flash('已保存 ' + savedCount + ' 个模型账号');
            else {
                const first = builtProfiles.values().next().value;
                if (first) deps.flash('模型账号已保存：' + String(first.name || ''));
                else {
                    const firstGroup = builtGroups.values().next().value;
                    if (firstGroup) deps.flash('账号分组已保存：' + String(firstGroup.name || ''));
                }
            }
            deps.onApplied();
            close();
        } finally {
            saving = false;
        }
    }

    function jumpToError(kind: 'account' | 'group', id: string, message: string) {
        if (kind === 'account') {
            if (rawAccount(id)) {
                state.mode = state.mode === 'new' ? 'new' : 'account';
                state.selectedAccountId = id;
                state.tab = 'account';
            }
        } else {
            state.mode = 'group';
            state.groupId = id;
            state.tab = 'group';
        }
        deps.flash(message, true);
        renderAll(false);
    }

    // 保存按钮 / 取消按钮由 shell 构建时绑定；额外暴露少量测试钩子
    return {openAccount, openGroup, close, isOpen: () => opened};
}
