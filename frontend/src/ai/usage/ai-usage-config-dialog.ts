// ai-usage-config-dialog.ts：账号额度查询配置弹窗——左侧模板导航 + 右侧分卡内容 +
// 底部固定操作栏。外壳只经 openAIDialog 打开一次（固定宽高卡片类 ai-usage-dialog-card），
// 切模板 / 套餐 / 展开登录表单 / 出测试结果只更新右侧内容区，窗口尺寸与位置不变。
// 查询管线在 ai-usage-quota.ts，本模块只做表单与落盘。
import {el as domEl} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {
    Button, IconButton, createInput, createNumber, createSwitch, createTextarea,
} from '../../core/ui/public.ts';
import {normalizeUsageConfig} from '../core/ai-config-model.ts';
import {
    USAGE_NEWAPI_FIELDS,
    USAGE_OAUTH_PROVIDERS,
    USAGE_PLAN_FIELDS,
    USAGE_PLAN_PRESETS,
    USAGE_SCRIPT_HELP,
    USAGE_TEMPLATE_KEYS,
    USAGE_TEMPLATE_LABELS,
    usageTemplatePresetCode,
} from './ai-usage-templates.ts';
import {formatUsageAmount, formatUsageAge, formatUsageCountdown, usageItemText, usageTone} from './ai-usage-quota.ts';

interface UsageDraft {
    template?: unknown;
    planProvider?: unknown;
    code?: string;
    extraFields: Record<string, unknown>;
    apiKey?: string;
    baseUrl?: string;
    enabled?: boolean;
    timeoutSec?: unknown;
    autoIntervalMin?: unknown;
    [key: string]: unknown;
}

interface UsageProfile {
    id?: string;
    name?: string;
    usage?: unknown;
    [key: string]: unknown;
}

interface UsageConfig { profiles: UsageProfile[]; [key: string]: unknown }

interface UsageDialogCtx {
    getConfig: () => UsageConfig;
    saveAIConfig: () => void;
    flash: (msg: string, isError?: boolean) => void;
    dialogButton: (label: string, className: string, onClick: (...args: any[]) => void) => HTMLButtonElement;
    openAIDialog: (title: string, body: unknown[], footer: unknown[], opts: Record<string, unknown>) => void;
    closeAIDialog: () => void;
}

interface OAuthStatus {
    error?: string;
    loggedIn?: boolean;
    username?: string;
    canRenew?: boolean;
    expiresAt?: number;
    useProxy?: boolean;
    rememberPassword?: boolean;
    autoLoginFailures?: number;
    autoLoginBlocked?: boolean;
}
interface OAuthResult { ok?: boolean; username?: string; error?: string }

interface UsageDialogExtras {
    oauth?: {
        status: (id: unknown, accountId: unknown) => Promise<OAuthStatus>;
        login: (id: unknown, accountId: unknown, user: string, pass: string, remember: boolean) => Promise<OAuthResult>;
        logout: (id: unknown, accountId: unknown) => Promise<string | null>;
        setProxy?: (id: unknown, accountId: unknown, useProxy: boolean) => Promise<string>;
    };
    testUsageConfig: (profile: UsageProfile | undefined, draft: UsageDraft) => Promise<unknown>;
    /** 强制重查该账号的额度快照（登录 / 保存后调，覆盖登录前落盘的旧错误）。 */
    refreshUsage?: (profileId: string) => Promise<unknown>;
    refreshSettingsPane: () => void;
    renderModelList: () => void;
    onUsageQuotaUpdated?: () => void;
}

interface UsageItem {
    isValid?: boolean;
    invalidMessage?: string;
    planName?: unknown;
    label?: unknown;
    value?: unknown;
    remaining?: number;
    total?: number;
    used?: number;
    unit?: string;
    extra?: unknown;
    resetAt?: number;
}

interface TestSnapshot {
    state?: string;
    error?: string;
    items: UsageItem[];
}

interface DialogState { profileId: string; draft: UsageDraft }

const TEMPLATE_ICONS: Record<string, string> = Object.freeze({
    official: 'zap', general: 'layers', newapi: 'database', sub2api: 'globe',
    plan: 'key', oauth: 'user', custom: 'code',
});

const INTERVAL_PRESETS = [
    { value: 0, label: '手动' }, { value: 5, label: '5 分钟' },
    { value: 15, label: '15 分钟' }, { value: 30, label: '30 分钟' },
];

const CUSTOM_SCRIPT_VARS = ['{{baseUrl}}', '{{apiKey}}'];

// ===== 对话框构建（createAIUsageConfigDialog：外壳一次装配 + 局部区域更新） =====
export function createAIUsageConfigDialog(ctx: UsageDialogCtx, extras: UsageDialogExtras) {
    const getConfig = ctx.getConfig;
    const saveAIConfig = ctx.saveAIConfig;
    const flash = ctx.flash;

    let state: DialogState | null = null;
    let loginFormOpen = false;
    let loginError = '';
    let testing = false;
    let testSnapshot: TestSnapshot | null = null;
    let testDurationMs = 0;
    let lastTestAt = 0;
    let refreshOAuthStatus: (() => Promise<OAuthStatus | null>) | null = null;
    let syncProxyInPane: ((useProxy: boolean) => void) | null = null;

    // 持久外壳节点（打开一次后只换 pane 内部与状态文本，不动外壳）
    let navNode: HTMLElement | null = null;
    let paneNode: HTMLElement | null = null;
    let testBtn: HTMLButtonElement | null = null;
    let footStatusNode: HTMLElement | null = null;
    let quotaBodyNode: HTMLElement | null = null;
    let quotaMetaNode: HTMLElement | null = null;
    let quotaCountNode: HTMLElement | null = null;

    function node(tag: string, className?: string, text?: unknown): HTMLElement {
        return domEl(tag, className, text == null ? undefined : String(text));
    }

    function iconSpan(iconName: string, size = 14, cls = 'ai-usage-inline-icon'): HTMLElement {
        const span = node('span', cls);
        span.innerHTML = iconSvg(iconName, size);
        return span;
    }

    function switchWithLabel(
        checked: boolean,
        label: string,
        onChange: (checked: boolean) => void,
        tip?: string,
    ): { wrap: HTMLElement; control: HTMLInputElement } {
        const wrap = node('div', 'ai-usage-inline-switch');
        const sw = createSwitch({ checked, onChange: (event: Event) => onChange((event.target as HTMLInputElement).checked) });
        if (tip) sw.element.dataset.tip = tip;
        wrap.append(sw.element, node('span', 'ai-usage-switch-text', label));
        return { wrap, control: sw.control };
    }

    function infoBadge(tip: string): HTMLElement {
        const badge = node('span', 'ai-usage-info-badge');
        badge.dataset.tip = tip;
        badge.innerHTML = iconSvg('info', 14);
        return badge;
    }

    function secretInput(value: unknown, placeholder: unknown, onInput?: (value: string) => void): { wrap: HTMLElement; input: HTMLInputElement } {
        const wrap = node('div', 'ai-usage-secret');
        const { control } = createInput({
            type: 'password',
            value: value || '',
            placeholder: placeholder || '留空则使用账号的 API Key',
            spellcheck: false,
            autocomplete: 'off',
            onInput: onInput ? (event: Event) => onInput((event.target as HTMLInputElement).value) : undefined,
        });
        const toggle = IconButton({
            icon: 'eye', accessibleName: '显示或隐藏密钥', variant: 'ghost',
            tip: '显示 / 隐藏', className: 'ai-usage-eye-btn',
            onClick: () => {
                const visible = control.type === 'text';
                control.type = visible ? 'password' : 'text';
                toggle.dataset.tip = visible ? '显示密码' : '隐藏密码';
            },
        });
        wrap.append(control, toggle);
        return { wrap, input: control };
    }

    function field(labelText: unknown, control: HTMLElement, tip?: string): HTMLElement {
        const row = node('div', 'ai-usage-field');
        const labelRow = node('div', 'ai-usage-field-label-row');
        labelRow.appendChild(node('span', 'ai-usage-field-label', labelText));
        if (tip) labelRow.appendChild(infoBadge(tip));
        row.append(labelRow, control);
        return row;
    }

    function grid2(a: HTMLElement, b: HTMLElement): HTMLElement {
        const box = node('div', 'ai-usage-grid2');
        box.append(a, b);
        return box;
    }

    function stackOf(items: HTMLElement[]): HTMLElement {
        const box = node('div', 'ai-usage-stack');
        for (const item of items) box.appendChild(item);
        return box;
    }

    function cardBox(title: string, rightNodes: HTMLElement[] = [], extraClass = ''): { box: HTMLElement; body: HTMLElement } {
        const box = node('section', ('ai-usage-card ' + extraClass).trim());
        const head = node('div', 'ai-usage-card-head');
        head.appendChild(node('span', 'ai-usage-card-title', title));
        const right = node('div', 'ai-usage-card-head-right');
        for (const r of rightNodes) right.appendChild(r);
        head.appendChild(right);
        const body = node('div', 'ai-usage-card-body');
        box.append(head, body);
        return { box, body };
    }

    function tagEl(text: string, tone: 'green' | 'warn' | 'blue' | 'neutral'): HTMLElement {
        return node('span', 'ai-usage-tag ai-usage-tag-' + tone, text);
    }

    function alertRow(text: string, kind: 'warn' | 'error', actionBtn?: HTMLElement): HTMLElement {
        const row = node('div', 'ai-usage-alert ' + (kind === 'error' ? 'ai-usage-alert-error' : 'ai-usage-alert-warn'));
        row.appendChild(iconSpan(kind === 'error' ? 'circle-x' : 'warn', 14));
        row.appendChild(node('span', 'ai-usage-alert-text', text));
        if (actionBtn) row.appendChild(actionBtn);
        return row;
    }

    function chipButton(label: string, active: boolean, onPick: () => void): HTMLButtonElement {
        const btn = Button({
            label, appearance: 'plain',
            className: 'ai-usage-chip' + (active ? ' on' : ''),
            onClick: onPick,
        });
        btn.setAttribute('aria-pressed', String(active));
        return btn;
    }

    function chipsRow(
        items: Array<{ value: unknown; label: unknown }>,
        activeValue: unknown,
        onPick: (value: unknown) => void,
    ): HTMLElement {
        const wrap = node('div', 'ai-usage-chips');
        for (const item of items) {
            wrap.appendChild(chipButton(String(item.label), String(item.value) === String(activeValue), () => onPick(item.value)));
        }
        return wrap;
    }

    // ===== 左侧模板导航（一次构建，切模板只切 active 类） =====
    function syncNavActive(): void {
        if (!navNode || !state) return;
        const current = String(state.draft.template || 'official');
        navNode.querySelectorAll<HTMLElement>('.ai-usage-nav-item').forEach((btn) => {
            const on = btn.dataset.tpl === current;
            btn.classList.toggle('on', on);
            if (on) btn.setAttribute('aria-current', 'true');
            else btn.removeAttribute('aria-current');
        });
    }

    function pickTemplate(key: string): void {
        if (!state || state.draft.template === key) return;
        state.draft.template = key;
        loginError = '';
        resetTestState();
        syncNavActive();
        renderPane(true);
        renderTestControls();
    }

    function buildNav(): HTMLElement {
        const nav = node('aside', 'ai-usage-nav');
        nav.setAttribute('aria-label', '查询方式');
        nav.appendChild(node('div', 'ai-usage-nav-caption', '查询方式'));
        for (const key of USAGE_TEMPLATE_KEYS) {
            const label = (USAGE_TEMPLATE_LABELS as Record<string, string>)[key] || String(key);
            const btn = Button({
                label,
                icon: TEMPLATE_ICONS[key] || 'layers',
                iconSize: 16,
                appearance: 'plain',
                className: 'ai-usage-nav-item',
                onClick: () => pickTemplate(key),
            });
            btn.dataset.tpl = key;
            btn.title = label;
            nav.appendChild(btn);
        }
        navNode = nav;
        syncNavActive();
        return nav;
    }

    function resetTestState(): void {
        testSnapshot = null;
        lastTestAt = 0;
        testDurationMs = 0;
        if (quotaCountNode) quotaCountNode.textContent = '';
        renderQuotaBody();
        renderFootStatus();
    }

    // ===== 各模板内容卡 =====
    function buildOfficialFields(): HTMLElement {
        const wrap = node('section', 'ai-usage-card');
        const inner = node('div', 'ai-usage-official-hero');
        inner.appendChild(iconSpan('zap', 20, 'ai-usage-official-icon'));
        const text = node('div', 'ai-usage-official-text');
        text.appendChild(node('div', 'ai-usage-official-title', '内置官方余额查询'));
        text.appendChild(node('div', 'ai-usage-official-sub', '按账号 Base URL 域名自动匹配，直接使用账号的 API Key：'));
        const hosts = node('div', 'ai-usage-chips');
        for (const name of ['DeepSeek', 'OpenRouter', 'SiliconFlow']) hosts.appendChild(tagEl(name, 'blue'));
        text.appendChild(hosts);
        inner.appendChild(text);
        wrap.appendChild(inner);
        return wrap;
    }

    function buildExtraFieldsRows(fields: Array<{ key: string; label: string; placeholder: string }>): HTMLElement {
        const inputs = fields.map((f) => {
            const { control } = createInput({
                value: String(state!.draft.extraFields[f.key] || ''),
                placeholder: f.placeholder,
                spellcheck: false,
                onInput: (event: Event) => {
                    state!.draft.extraFields[f.key] = (event.target as HTMLInputElement).value;
                },
            });
            return field(f.label, control);
        });
        if (inputs.length === 2) return grid2(inputs[0], inputs[1]);
        return stackOf(inputs);
    }

    function buildCredentialOverrides(showBaseUrl: boolean): HTMLElement {
        const draft = state!.draft;
        const keyRow = field('API Key（可选）',
            secretInput(draft.apiKey, '留空则使用账号的 API Key', (value) => { draft.apiKey = value; }).wrap);
        if (!showBaseUrl) return keyRow;
        const { control } = createInput({
            value: draft.baseUrl,
            placeholder: '留空则使用账号的 Base URL',
            spellcheck: false,
            onInput: (event: Event) => { draft.baseUrl = (event.target as HTMLInputElement).value; },
        });
        return grid2(keyRow, field('请求地址（可选）', control));
    }

    function buildPlanFields(): HTMLElement {
        const draft = state!.draft;
        const hint = node('span', 'ai-usage-head-note', '自动使用账号 API Key');
        const card = cardBox('套餐平台', [hint]);
        card.body.appendChild(chipsRow(
            USAGE_PLAN_PRESETS.map((item) => ({ value: item.id, label: item.label })),
            draft.planProvider,
            (value) => {
                if (state!.draft.planProvider === value) return;
                state!.draft.planProvider = value;
                resetTestState();
                renderPane(false);
            },
        ));
        if (draft.planProvider === 'zhipu_team') {
            card.body.appendChild(buildExtraFieldsRows(USAGE_PLAN_FIELDS.zhipu_team));
        }
        if (draft.planProvider === 'kimi' || draft.planProvider === 'zenmux') {
            const { control } = createInput({
                value: draft.baseUrl,
                placeholder: '留空则使用账号的 Base URL',
                spellcheck: false,
                onInput: (event: Event) => { state!.draft.baseUrl = (event.target as HTMLInputElement).value; },
            });
            card.body.appendChild(field('请求地址（可选）', control));
        }
        return card.box;
    }

    // ===== OAuth 登录卡与网络折叠卡 =====
    function buildOAuthTopFields(): HTMLElement[] {
        const draft = state!.draft;
        const providerRow = node('div', 'ai-usage-provider-row');
        const left = node('div', 'ai-usage-provider-left');
        left.appendChild(node('span', 'ai-usage-field-label', '登录平台'));
        const providers = USAGE_OAUTH_PROVIDERS.length > 1
            ? chipsRow(USAGE_OAUTH_PROVIDERS.map((p) => ({ value: p.id, label: p.label })), draft.planProvider, (value) => {
                if (state!.draft.planProvider === value) return;
                state!.draft.planProvider = value;
                loginFormOpen = false;
                loginError = '';
                resetTestState();
                renderPane(false);
            })
            : tagEl(USAGE_OAUTH_PROVIDERS.find((p) => p.id === draft.planProvider)?.label || 'SenseNova', 'blue');
        left.appendChild(providers);
        const authTag = tagEl('控制台授权', 'blue');
        authTag.dataset.tip = '用控制台账号登录取 token（非 API Key），登录后令牌自动续期';
        providerRow.append(left, authTag);
        return [providerRow, buildOAuthLoginCard()];
    }

    function buildOAuthLoginCard(): HTMLElement {
        const providerID = state!.draft.planProvider;
        const profileId = state!.profileId;
        const oauth = extras.oauth;
        const providerLabel = USAGE_OAUTH_PROVIDERS.find((p) => p.id === providerID)?.label || String(providerID || '控制台');

        const card = node('section', 'ai-usage-card ai-usage-login-card');
        const top = node('div', 'ai-usage-login-top');
        const infoRow = node('div', 'ai-usage-login-info-row');
        const identity = node('div', 'ai-usage-login-identity');

        const avatar = node('div', 'ai-usage-avatar');
        avatar.innerHTML = iconSvg('user', 20);
        const avatarDot = node('span', 'ai-usage-avatar-dot');
        avatar.appendChild(avatarDot);

        const textCol = node('div', 'ai-usage-login-textcol');
        const titleRow = node('div', 'ai-usage-login-title-row');
        const titleText = node('span', 'ai-usage-login-name', '读取登录状态…');
        const badgeSlot = node('span', 'ai-usage-login-badge-slot');
        titleRow.append(titleText, badgeSlot);
        const subText = node('div', 'ai-usage-login-sub', '');
        textCol.append(titleRow, subText);
        identity.append(avatar, textCol);

        let lastStatus: OAuthStatus | null = null;
        const actions = node('div', 'ai-usage-login-actions');
        const refreshBtn = IconButton({
            icon: 'refresh', accessibleName: '刷新登录状态', tip: '刷新登录状态',
            onClick: () => { void refreshStatus(); },
        });
        const toggleBtn = Button({
            label: '切换账号', size: 'sm',
            onClick: () => {
                loginFormOpen = !loginFormOpen;
                loginError = '';
                paintFormVisibility();
                paintAlerts();
            },
        });
        const logoutBtn = Button({
            label: '登出', size: 'sm', appearance: 'plain', className: 'ai-usage-text-danger-btn',
            onClick: async () => {
                if (!oauth) return;
                logoutBtn.disabled = true;
                try {
                    const err = await oauth.logout(providerID, profileId);
                    if (err) {
                        flash('登出失败：' + err, true);
                    } else {
                        loginError = '';
                        loginFormOpen = false;
                        flash('已登出控制台');
                    }
                    await refreshStatus();
                    // 登出后旧额度快照立即作废（重查会落成「没有 OAuth 登录凭据」）
                    void refreshSavedUsage(profileId);
                } finally {
                    logoutBtn.disabled = false;
                }
            },
        });
        actions.append(refreshBtn, toggleBtn, logoutBtn);
        infoRow.append(identity, actions);
        top.appendChild(infoRow);

        const alertSlot = node('div', 'ai-usage-login-alert-slot');
        const formWrap = node('div', 'ai-usage-login-form');
        const userCtl = createInput({ placeholder: '控制台账号', spellcheck: false, autocomplete: 'username' });
        const passSecret = secretInput('', '密码（仅用于本次登录）');
        passSecret.input.autocomplete = 'current-password';

        const rememberSwitch = switchWithLabel(true, '记住密码', (checked) => {
            rememberHint.textContent = checked ? '密码本机加密存储' : '下次登录不保存密码';
            if (lastStatus && lastStatus.loggedIn) {
                flash(checked ? '下次登录会记住密码（本机加密保存，用于自动重登）' : '下次登录不再保存密码（已存的密码下次登录时清除）');
            }
        }, '默认开启。本机加密保存（与 API Key 同级），令牌失效时用它自动重登');

        const formActions = node('div', 'ai-usage-login-form-actions');
        const formBtnRight = node('div', 'ai-usage-login-form-btn-right');
        const cancelFormBtn = Button({
            label: '取消', size: 'sm',
            onClick: () => {
                loginFormOpen = false;
                loginError = '';
                paintFormVisibility();
                paintAlerts();
            },
        });
        const loginBtn = Button({
            label: '登录', size: 'sm', variant: 'primary', className: 'ai-usage-login-submit',
            onClick: async () => {
                if (!oauth) return;
                const user = userCtl.control.value.trim();
                const pass = passSecret.input.value;
                if (!user || !pass) {
                    loginError = '请填写控制台账号和密码';
                    paintAlerts();
                    paintFormVisibility();
                    return;
                }
                loginBtn.disabled = true;
                loginBtn.textContent = '登录中…';
                try {
                    const result = await oauth.login(providerID, profileId, user, pass, rememberSwitch.control.checked);
                    if (result.ok) {
                        passSecret.input.value = '';
                        loginError = '';
                        loginFormOpen = false;
                        flash(rememberSwitch.control.checked
                            ? 'OAuth 控制台登录成功（密码已本机加密保存，令牌失效会自动重登）'
                            : 'OAuth 控制台登录成功（未保存密码，令牌失效需手动重登）');
                        await refreshStatus();
                        void runTest();
                        // 已保存的配置已启用查询时，立即用新 token 覆盖旧错误快照
                        void refreshSavedUsage(profileId);
                    } else {
                        loginError = result.error || '未知错误';
                        paintAlerts();
                        paintFormVisibility();
                    }
                } catch (e) {
                    loginError = String((e as { message?: string } | null)?.message || e);
                    paintAlerts();
                    paintFormVisibility();
                } finally {
                    loginBtn.disabled = false;
                    loginBtn.textContent = '登录';
                }
            },
        });
        formBtnRight.append(cancelFormBtn, loginBtn);
        formActions.append(formBtnRight);
        formWrap.append(grid2(field('控制台账号', userCtl.control), field('密码', passSecret.wrap)), formActions);
        top.append(alertSlot, formWrap);

        const foot = node('div', 'ai-usage-login-foot');
        const footHint = node('span', 'ai-usage-login-foot-hint');
        const rememberHint = node('span', '', '密码本机加密存储');
        footHint.append(iconSpan('lock', 12), rememberHint);
        foot.append(rememberSwitch.wrap, footHint);
        card.append(top, foot);

        function paintAlerts(): void {
            alertSlot.replaceChildren();
            if (loginError) {
                alertSlot.appendChild(alertRow('登录失败：' + loginError, 'error'));
            } else if (lastStatus && !lastStatus.loggedIn && lastStatus.autoLoginBlocked) {
                alertSlot.appendChild(alertRow('已连续 ' + (lastStatus.autoLoginFailures || 0) + ' 次自动重登失败，请手动登录一次恢复。', 'warn'));
            }
            alertSlot.hidden = alertSlot.childNodes.length === 0;
        }

        function paintFormVisibility(): void {
            const loggedIn = !!(lastStatus && lastStatus.loggedIn);
            const showForm = !!oauth && (!loggedIn || loginFormOpen);
            formWrap.hidden = !showForm;
            cancelFormBtn.hidden = !loggedIn;
            toggleBtn.hidden = !loggedIn;
            logoutBtn.hidden = !loggedIn;
            toggleBtn.textContent = loginFormOpen ? '收起' : '切换账号';
        }

        function paintStatus(): void {
            badgeSlot.replaceChildren();
            avatarDot.className = 'ai-usage-avatar-dot';
            if (!oauth) {
                avatarDot.classList.add('is-off');
                titleText.textContent = '不支持控制台登录';
                subText.textContent = '当前版本缺少 OAuth 后端绑定';
                rememberHint.textContent = '';
            } else {
                const status = lastStatus;
                rememberHint.textContent = rememberSwitch.control.checked ? '密码本机加密存储' : '下次登录不保存密码';
                if (!status) {
                    avatarDot.classList.add('is-off');
                    titleText.textContent = '正在读取登录状态…';
                    subText.textContent = '';
                } else if (status.error) {
                    avatarDot.classList.add('is-warn');
                    titleText.textContent = '登录状态读取失败';
                    subText.textContent = status.error;
                    badgeSlot.appendChild(tagEl('状态异常', 'warn'));
                } else if (status.loggedIn) {
                    titleText.textContent = status.username || '已登录';
                    if (status.canRenew) {
                        subText.textContent = '已连接 ' + providerLabel + ' 控制台';
                        badgeSlot.appendChild(tagEl('自动续期', 'green'));
                    } else if (status.expiresAt) {
                        subText.textContent = '令牌至 ' + new Date(status.expiresAt * 1000).toLocaleString() + '，到期需重登';
                        badgeSlot.appendChild(tagEl('无续期凭据', 'warn'));
                    } else {
                        subText.textContent = '已连接 ' + providerLabel + ' 控制台';
                        badgeSlot.appendChild(tagEl('已登录', 'green'));
                    }
                } else if (status.autoLoginBlocked) {
                    avatarDot.classList.add('is-warn');
                    titleText.textContent = '自动重登已暂停';
                    subText.textContent = '密码已保留，手动登录一次即可恢复';
                    badgeSlot.appendChild(tagEl('重登受阻', 'warn'));
                } else {
                    avatarDot.classList.add('is-off');
                    titleText.textContent = '未登录控制台';
                    subText.textContent = status.rememberPassword ? '令牌失效，将用已存密码自动重登' : '登录控制台账号后自动查询套餐额度';
                    badgeSlot.appendChild(tagEl('未登录', 'neutral'));
                }
            }
            paintFormVisibility();
            paintAlerts();
        }

        const refreshStatus = async (): Promise<OAuthStatus | null> => {
            if (!oauth) { paintStatus(); return null; }
            try {
                const status = await oauth.status(providerID, profileId);
                lastStatus = status;
                rememberSwitch.control.checked = typeof status.rememberPassword === 'boolean' ? status.rememberPassword : true;
                if (syncProxyInPane) syncProxyInPane(!!status.useProxy);
                paintStatus();
                return status;
            } catch (e) {
                lastStatus = { error: String((e as { message?: string } | null)?.message || e) };
                paintStatus();
                return null;
            }
        };
        refreshOAuthStatus = refreshStatus;
        paintStatus();
        void refreshStatus();
        return card;
    }

    function buildProxyFold(): HTMLElement | null {
        const oauth = extras.oauth;
        if (!oauth || typeof oauth.setProxy !== 'function') return null;
        const details = document.createElement('details');
        details.className = 'ai-usage-card ai-usage-fold';
        const summary = document.createElement('summary');
        summary.className = 'ai-usage-fold-summary';
        const right = node('span', 'ai-usage-fold-summary-right');
        const stateText = node('span', 'ai-usage-fold-state', '直连（推荐）');
        right.append(stateText, iconSpan('chevron-right', 14, 'ai-usage-fold-chev'));
        summary.append(node('span', 'ai-usage-fold-title', '网络与高级选项'), right);

        const body = node('div', 'ai-usage-fold-body');
        const proxySwitch = switchWithLabel(false, '走系统代理', async (useProxy) => {
            proxySwitch.control.disabled = true;
            try {
                const err = await oauth.setProxy!(state!.draft.planProvider, state!.profileId, useProxy);
                if (err) {
                    flash('代理设置失败：' + err, true);
                    proxySwitch.control.checked = !useProxy;
                } else {
                    stateText.textContent = useProxy ? '系统代理' : '直连（推荐）';
                    proxyWarn.hidden = !useProxy;
                    flash(useProxy ? '已开启系统代理（企业内网等场景）' : '已关闭系统代理，直连（推荐）');
                }
            } finally {
                proxySwitch.control.disabled = false;
            }
        }, '默认直连；仅企业内网等必须走代理的场景手动开启');
        const proxyRow = node('div', 'ai-usage-row-between');
        proxyRow.append(proxySwitch.wrap, infoBadge('默认直连；仅企业内网等必须走代理的场景手动开启'));
        const proxyWarn = alertRow('开启后走系统代理出口，出口 IP 变动可能触发平台风控吊销 token。', 'warn');
        proxyWarn.hidden = true;
        body.append(proxyRow, proxyWarn);
        details.append(summary, body);

        syncProxyInPane = (useProxy: boolean) => {
            proxySwitch.control.checked = useProxy;
            stateText.textContent = useProxy ? '系统代理' : '直连（推荐）';
            proxyWarn.hidden = !useProxy;
        };
        return details;
    }

    // ===== 额度预览卡（测试结果直接内联展示在内容区） =====
    function buildQuotaCard(): HTMLElement {
        const countTag = node('span', 'ai-usage-tag ai-usage-tag-neutral');
        countTag.hidden = true;
        quotaCountNode = countTag;
        const metaText = node('span', 'ai-usage-quota-meta');
        quotaMetaNode = metaText;
        const refreshBtn = Button({
            label: '刷新', size: 'sm', appearance: 'plain', className: 'ai-usage-link-btn',
            onClick: () => { void runTest(); },
        });
        const card = cardBox('额度预览', [countTag, metaText, refreshBtn]);
        card.body.className = 'ai-usage-quota-body';
        quotaBodyNode = card.body;
        renderQuotaBody();
        return card.box;
    }

    function itemLeftPct(item: UsageItem): number | null {
        if (Number.isFinite(item.total) && Number(item.total) > 0 && Number.isFinite(item.remaining)) {
            return Math.min(100, Math.max(0, Number(item.remaining) / Number(item.total) * 100));
        }
        if (item.unit === '%' && Number.isFinite(item.used)) {
            return Math.min(100, Math.max(0, 100 - Number(item.used)));
        }
        return null;
    }

    function renderQuotaBody(): void {
        if (!quotaBodyNode) return;
        const body = quotaBodyNode;
        body.replaceChildren();
        if (quotaCountNode) {
            const count = testSnapshot && testSnapshot.state !== 'error' ? testSnapshot.items.length : 0;
            quotaCountNode.hidden = count === 0;
            quotaCountNode.textContent = count + ' 项';
        }
        if (quotaMetaNode) {
            quotaMetaNode.textContent = lastTestAt && !testing ? formatUsageAge(lastTestAt, Date.now()) : '';
        }
        if (testing) {
            const loading = node('div', 'ai-usage-quota-empty');
            loading.append(iconSpan('loader', 14), node('span', '', '正在请求额度接口…'));
            body.appendChild(loading);
            return;
        }
        if (!testSnapshot) {
            const empty = node('div', 'ai-usage-quota-empty');
            empty.append(iconSpan('chart', 14), node('span', '', '尚未查询额度，测试后在这里预览结果'));
            body.appendChild(empty);
            return;
        }
        if (testSnapshot.state === 'error') {
            const reloginBtn = state && state.draft.template === 'oauth'
                ? Button({
                    label: '去登录', size: 'sm', className: 'ai-usage-alert-btn',
                    onClick: () => {
                        loginFormOpen = true;
                        loginError = '';
                        renderPane(false);
                    },
                })
                : undefined;
            body.appendChild(alertRow('测试失败：' + (testSnapshot.error || '未知错误'), 'error', reloginBtn));
            return;
        }
        if (!testSnapshot.items.length) {
            body.appendChild(node('div', 'ai-usage-quota-empty', '查询成功，但没有返回可展示的额度条目'));
            return;
        }
        const grid = node('div', 'ai-usage-quota-grid');
        for (const item of testSnapshot.items.slice(0, 6)) {
            grid.appendChild(buildQuotaItemCard(item));
        }
        body.appendChild(grid);
        if (testSnapshot.items.length > 6) {
            body.appendChild(node('div', 'ai-usage-quota-more', '另有 ' + (testSnapshot.items.length - 6) + ' 项额度未在此展开，启用后可在账号卡片查看'));
        }
    }

    function buildQuotaItemCard(item: UsageItem): HTMLElement {
        const box = node('div', 'ai-usage-quota-item');
        const topRow = node('div', 'ai-usage-quota-item-top');
        topRow.appendChild(node('span', 'ai-usage-quota-label', String(item.planName || item.label || '额度')));
        box.appendChild(topRow);

        if (item.isValid === false) {
            topRow.appendChild(node('span', 'ai-usage-quota-invalid', item.invalidMessage || '已失效'));
            return box;
        }

        const pct = itemLeftPct(item);
        const tone = usageTone(item);
        const mainValue = item.label && item.value
            ? String(item.label) + ' ' + String(item.value)
            : usageItemText(item);
        if (pct != null) {
            const rightVal = node('div', 'ai-usage-quota-val-group');
            rightVal.append(node('span', 'ai-usage-quota-value is-' + tone, Math.round(pct) + '%'), node('span', 'ai-usage-quota-unit', '可用'));
            topRow.appendChild(rightVal);
        } else {
            topRow.appendChild(node('span', 'ai-usage-quota-value-plain', mainValue));
        }

        if (pct != null) {
            const track = node('div', 'ai-usage-bar-track');
            const fill = node('div', 'ai-usage-bar-fill is-' + tone);
            fill.style.width = pct.toFixed(1) + '%';
            track.appendChild(fill);
            box.appendChild(track);
        }

        const bottom = node('div', 'ai-usage-quota-bottom');
        const usedText = pct != null
            ? (item.unit === '%' && Number.isFinite(item.used)
                ? '已用 ' + formatUsageAmount(item.used, '%')
                : mainValue)
            : (item.extra ? String(item.extra) : '');
        if (usedText) bottom.appendChild(node('span', 'ai-usage-quota-bottom-text', usedText));
        const cd = formatUsageCountdown(item.resetAt);
        if (cd) bottom.appendChild(node('span', 'ai-usage-quota-cd', cd + ' 后重置'));
        if (bottom.childNodes.length) box.appendChild(bottom);
        return box;
    }

    // ===== 查询节奏卡（一行收纳：自动查询胶囊 + 超时步进） =====
    function buildRhythmCard(): HTMLElement {
        const draft = state!.draft;
        const box = node('div', 'ai-usage-card ai-usage-rhythm-card');
        const left = node('div', 'ai-usage-rhythm-left');
        const labelWrap = node('span', 'ai-usage-rhythm-label');
        labelWrap.append(iconSpan('clock', 14), node('span', '', '自动查询'));
        const group = node('div', 'ai-usage-chip-track');
        const cur = Math.max(0, Math.round(Number(draft.autoIntervalMin) || 0));
        const options = INTERVAL_PRESETS.some((o) => o.value === cur)
            ? INTERVAL_PRESETS
            : [...INTERVAL_PRESETS, { value: cur, label: cur + ' 分钟' }];
        const paintChips = () => {
            const active = Math.max(0, Math.round(Number(state!.draft.autoIntervalMin) || 0));
            group.querySelectorAll<HTMLButtonElement>('.ai-usage-chip').forEach((b) => {
                const on = Number(b.dataset.val) === active;
                b.classList.toggle('on', on);
                b.setAttribute('aria-pressed', String(on));
            });
        };
        for (const opt of options) {
            const chip = chipButton(opt.label, opt.value === cur, () => {
                state!.draft.autoIntervalMin = opt.value;
                paintChips();
            });
            chip.dataset.val = String(opt.value);
            group.appendChild(chip);
        }
        left.append(labelWrap, group);

        const right = node('div', 'ai-usage-rhythm-right');
        right.appendChild(node('span', 'ai-usage-rhythm-label-text', '超时'));
        const { element, control } = createNumber({
            value: draft.timeoutSec,
            min: 5,
            max: 60,
            step: 5,
            className: 'ai-usage-timeout-number',
            onInput: () => { state!.draft.timeoutSec = Number(control.value) || 10; },
        });
        right.append(element, node('span', 'ai-usage-rhythm-label-text', '秒'));
        box.append(left, right);
        return box;
    }

    // ===== 自定义脚本卡 =====
    function buildCustomScriptCard(): HTMLElement {
        const draft = state!.draft;
        const sandboxTag = node('span', 'ai-usage-script-tag');
        sandboxTag.dataset.tip = 'extractor 在隔离 Worker 沙箱执行，无网络与宿主 API';
        sandboxTag.append(iconSpan('info', 12), document.createTextNode('隔离沙箱'));
        const card = cardBox('提取器代码', [sandboxTag]);
        const toolbar = card.box.querySelector('.ai-usage-card-head-right') as HTMLElement;
        for (const variable of CUSTOM_SCRIPT_VARS) {
            const chip = chipButton(variable, false, () => insertVar(variable));
            chip.classList.add('ai-usage-var-chip');
            toolbar.appendChild(chip);
        }
        const { control } = createTextarea({
            rows: 8,
            value: draftScriptOf(draft),
            spellcheck: false,
            className: 'dlg-input ai-settings-textarea ai-usage-script',
            placeholder: '({ request: {...}, extractor: function (response) {...} })',
            onInput: (event: Event) => { state!.draft.code = (event.target as HTMLTextAreaElement).value; },
        });
        function insertVar(variable: string): void {
            const start = control.selectionStart != null ? control.selectionStart : control.value.length;
            const end = control.selectionEnd != null ? control.selectionEnd : start;
            control.value = control.value.slice(0, start) + variable + control.value.slice(end);
            state!.draft.code = control.value;
            control.focus();
            control.setSelectionRange(start + variable.length, start + variable.length);
        }

        card.body.appendChild(control);

        const help = document.createElement('details');
        help.className = 'ai-usage-help-fold';
        const summary = document.createElement('summary');
        summary.append(node('span', 'ai-usage-help-title', '脚本编写说明'), iconSpan('chevron-right', 14, 'ai-usage-fold-chev'));
        help.appendChild(summary);
        const helpBody = node('div', 'ai-usage-help-body');
        for (const line of USAGE_SCRIPT_HELP) helpBody.appendChild(node('div', 'ai-usage-help-line', line));
        help.appendChild(helpBody);
        card.body.appendChild(help);
        return card.box;
    }

    function draftScriptOf(draft: UsageDraft): string {
        if (draft.template === 'official') return '';
        if (draft.template === 'custom') return draft.code || '';
        return usageTemplatePresetCode(draft.template as string, draft.planProvider as string) || draft.code || '';
    }

    // ===== 右侧内容区装配（只重建 pane 内部，绝不动外壳） =====
    function buildCredentialFields(): HTMLElement {
        const draft = state!.draft;
        if (draft.template === 'newapi') {
            const card = cardBox('接入凭证');
            card.body.appendChild(buildExtraFieldsRows(USAGE_NEWAPI_FIELDS));
            const { control } = createInput({
                value: draft.baseUrl,
                placeholder: '留空则使用账号的 Base URL',
                spellcheck: false,
                onInput: (event: Event) => { draft.baseUrl = (event.target as HTMLInputElement).value; },
            });
            card.body.appendChild(field('请求地址（可选）', control));
            return card.box;
        }
        const card = cardBox(draft.template === 'sub2api' ? 'Sub2API 凭证' : '凭证覆盖');
        card.body.appendChild(node('div', 'ai-usage-card-desc', '留空自动复用当前账号的凭证与请求地址'));
        card.body.appendChild(buildCredentialOverrides(true));
        return card.box;
    }

    function renderPane(resetScroll: boolean): void {
        if (!paneNode || !state) return;
        refreshOAuthStatus = null;
        syncProxyInPane = null;
        const tpl = String(state.draft.template || 'official');
        const stack = node('div', 'ai-usage-pane-stack');
        if (tpl === 'official') {
            stack.appendChild(buildOfficialFields());
        } else if (tpl === 'plan') {
            stack.appendChild(buildPlanFields());
        } else if (tpl === 'oauth') {
            for (const part of buildOAuthTopFields()) stack.appendChild(part);
        } else if (tpl === 'custom') {
            const credFold = document.createElement('details');
            credFold.className = 'ai-usage-card ai-usage-fold';
            const summary = document.createElement('summary');
            summary.className = 'ai-usage-fold-summary';
            summary.append(node('span', 'ai-usage-fold-title', '凭证覆盖（可选，默认用账号的）'), iconSpan('chevron-right', 14, 'ai-usage-fold-chev'));
            const body = node('div', 'ai-usage-fold-body');
            body.appendChild(buildCredentialOverrides(true));
            credFold.append(summary, body);
            stack.appendChild(credFold);
            stack.appendChild(buildCustomScriptCard());
        } else {
            stack.appendChild(buildCredentialFields());
        }
        stack.appendChild(buildQuotaCard());
        stack.appendChild(buildRhythmCard());
        if (tpl === 'oauth') {
            const proxyFold = buildProxyFold();
            if (proxyFold) stack.appendChild(proxyFold);
        }
        paneNode.replaceChildren(stack);
        quotaBodyNode = stack.querySelector('.ai-usage-quota-body');
        renderQuotaBody();
        if (resetScroll) paneNode.scrollTop = 0;
    }

    // ===== 测试连接 / 测试脚本与底部状态 =====
    function testLabel(): string {
        return state && state.draft.template === 'custom' ? '测试脚本' : '测试连接';
    }

    function renderTestControls(): void {
        if (!testBtn) return;
        testBtn.disabled = testing;
        testBtn.textContent = testing ? '测试中…' : testLabel();
        renderFootStatus();
    }

    function renderFootStatus(): void {
        if (!footStatusNode) return;
        footStatusNode.replaceChildren();
        if (testing) {
            footStatusNode.append(iconSpan('loader', 14), node('span', 'ai-usage-foot-muted', '正在请求接口…'));
            return;
        }
        if (!testSnapshot) {
            footStatusNode.appendChild(node('span', 'ai-usage-foot-hint', '保存前可先测试，确认能取到额度'));
            return;
        }
        if (testSnapshot.state === 'error') {
            const err = node('span', 'ai-usage-foot-error');
            err.append(iconSpan('circle-x', 14), node('span', '', '测试失败'));
            err.dataset.tip = testSnapshot.error || '';
            footStatusNode.appendChild(err);
            return;
        }
        const ok = node('span', 'ai-usage-foot-ok');
        ok.append(iconSpan('circle-check', 14), node('span', '', '测试通过'));
        footStatusNode.append(ok, node('span', 'ai-usage-foot-ms', '· ' + testDurationMs + ' ms'));
    }

    async function runTest(): Promise<void> {
        if (!state || testing) return;
        const currentState = state;
        testing = true;
        testSnapshot = null;
        renderTestControls();
        renderQuotaBody();
        const startedAt = Date.now();
        try {
            const profile = getConfig().profiles.find((item) => item.id === currentState.profileId);
            const snapshot = await extras.testUsageConfig(profile, currentState.draft) as TestSnapshot | null | undefined;
            if (state !== currentState) return;
            testDurationMs = Math.max(0, Date.now() - startedAt);
            testSnapshot = snapshot && Array.isArray(snapshot.items)
                ? snapshot
                : { state: 'error', error: '测试未返回结果', items: [] };
            if (testSnapshot.state !== 'error') lastTestAt = Date.now();
        } catch (e) {
            if (state !== currentState) return;
            testSnapshot = { state: 'error', error: String((e as { message?: string } | null)?.message || e), items: [] };
        } finally {
            testing = false;
        }
        if (state !== currentState) return;
        renderTestControls();
        renderQuotaBody();
        if (testSnapshot && testSnapshot.state === 'error' && refreshOAuthStatus) {
            void refreshOAuthStatus();
        }
    }

    // 登录 / 保存后强制重查该账号已启用的额度快照：composer 选择器与胶囊只 peek 缓存，
    // 登录前落盘的凭据类失败（「没有 OAuth 登录凭据」）不会自己消失，必须主动覆盖。
    async function refreshSavedUsage(profileId: string): Promise<void> {
        if (typeof extras.refreshUsage !== 'function') return;
        const saved = getConfig().profiles.find((item) => item.id === profileId);
        const savedUsage = saved && saved.usage && typeof saved.usage === 'object' ? saved.usage as UsageDraft : null;
        if (!savedUsage || savedUsage.enabled !== true) return;
        try {
            await extras.refreshUsage(profileId);
        } catch {
            // 忽略原因：重查失败会落成新的错误快照，随节流冷却 / 手动刷新再试
        }
        extras.refreshSettingsPane();
        if (typeof extras.onUsageQuotaUpdated === 'function') extras.onUsageQuotaUpdated();
    }

    function closeDialog(): void {
        state = null;
        refreshOAuthStatus = null;
        syncProxyInPane = null;
        ctx.closeAIDialog();
    }

    function saveDraft(): void {
        if (!state) return;
        const target = getConfig().profiles.find((item) => item.id === state!.profileId);
        if (!target) {
            flash('账号不存在，配置未保存', true);
            return;
        }
        target.usage = normalizeUsageConfig(state.draft);
        saveAIConfig();
        const enabled = !!(target.usage as UsageDraft).enabled;
        const profileId = state.profileId;
        closeDialog();
        extras.refreshSettingsPane();
        extras.renderModelList();
        if (typeof extras.onUsageQuotaUpdated === 'function') extras.onUsageQuotaUpdated();
        if (enabled) void refreshSavedUsage(profileId);
        flash(enabled
            ? '已启用「' + (target.name || '账号') + '」的用量查询'
            : '已保存「' + (target.name || '账号') + '」的用量配置（未启用）');
    }

    // ===== 首次打开：装配固定尺寸外壳一次（切模板 / 套餐不再重开外壳） =====
    function openUsageConfigDialog(profileId: unknown): void {
        const profile = getConfig().profiles.find((item) => item.id === profileId);
        if (!profile) return;
        state = { profileId: String(profileId), draft: normalizeUsageConfig(profile.usage) as UsageDraft };
        if (!state.draft.code && state.draft.template === 'custom') {
            state.draft.code = usageTemplatePresetCode('custom');
        }
        loginFormOpen = false;
        loginError = '';
        testing = false;
        testSnapshot = null;
        lastTestAt = 0;
        testDurationMs = 0;
        refreshOAuthStatus = null;
        syncProxyInPane = null;

        const bodyShell = node('div', 'ai-usage-shell');
        bodyShell.appendChild(buildNav());
        paneNode = node('div', 'ai-usage-pane');
        bodyShell.appendChild(paneNode);

        const footWrap = node('div', 'ai-usage-foot');
        const footLeft = node('div', 'ai-usage-foot-left');
        testBtn = ctx.dialogButton('测试连接', '', () => { void runTest(); });
        footStatusNode = node('div', 'ai-usage-foot-status');
        footStatusNode.setAttribute('aria-live', 'polite');
        footLeft.append(testBtn, footStatusNode);

        const footRight = node('div', 'ai-usage-foot-right');
        const cancelBtn = ctx.dialogButton('取消', '', () => closeDialog());
        const saveBtn = ctx.dialogButton('保存配置', 'primary', () => saveDraft());
        footRight.append(cancelBtn, saveBtn);
        footWrap.append(footLeft, footRight);

        renderTestControls();
        ctx.openAIDialog('用量查询', [bodyShell], [footWrap], {
            top: true, wide: true, cardClass: 'ai-usage-dialog-card',
        });

        decorateHeader(profile, bodyShell, state.draft.enabled !== false);
        renderPane(true);
    }

    function decorateHeader(profile: UsageProfile, bodyShell: HTMLElement, enabledInit: boolean): void {
        const doc = bodyShell.ownerDocument;
        const head = bodyShell.closest('.ai-dialog-card')?.querySelector('.ai-dialog-head') || doc.querySelector('#ai-dialog .ai-dialog-head');
        if (!head) return;
        const titleEl = head.querySelector('#ai-dialog-title') || head.querySelector('span');
        if (titleEl) {
            const chip = node('span', 'ai-usage-acct-chip');
            chip.setAttribute('data-ai-dialog-extra', '1');
            chip.dataset.tip = '当前配置账号';
            chip.append(node('span', 'ai-usage-acct-dot'), node('span', 'ai-usage-acct-name', profile.name || '未命名账号'));
            titleEl.appendChild(chip);
        }
        const enableWrap = node('div', 'ai-usage-head-enable');
        enableWrap.setAttribute('data-ai-dialog-extra', '1');
        const swWrap = switchWithLabel(enabledInit, '启用', (checked) => {
            if (state) state.draft.enabled = checked;
        }, '启用用量查询');
        swWrap.control.setAttribute('aria-label', '启用用量查询');
        enableWrap.appendChild(swWrap.wrap);
        const closeBtn = head.querySelector('#ai-dialog-close');
        if (closeBtn) closeBtn.before(enableWrap);
        else head.appendChild(enableWrap);
    }

    return { openUsageConfigDialog };
}
