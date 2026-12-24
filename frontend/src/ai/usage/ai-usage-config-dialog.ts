// ai-usage-config-dialog.js：账号额度查询配置弹窗——启用开关 / 预设模板 chips /
// 模板专属字段（apiKey / baseUrl / extraFields）/ 自定义脚本编辑器 / 测试脚本。
// 走 openAIDialog 动态构建（同 gen-settings 先例），DOM 不进 index.html；
// 查询管线在 ai-usage-quota.js，本模块只做表单与落盘。
import {el as domEl} from '../../core/dom.ts';
import {
    createInput, createNumber, createSegmentedControl, createSwitch, createTextarea,
    type SegmentedControl,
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

// 用量配置草稿（normalizeUsageConfig 产物，边界数据，字段按本模块读写收窄）。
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

// 账号 profile 的最小面。
interface UsageProfile {
    id?: string;
    name?: string;
    usage?: unknown;
    [key: string]: unknown;
}

// 配置对象最小面。
interface UsageConfig {profiles: UsageProfile[]; [key: string]: unknown}

// ctx 注入面（宿主经 getter 传）。
interface UsageDialogCtx {
    getConfig: () => UsageConfig;
    saveAIConfig: () => void;
    flash: (msg: string, isError?: boolean) => void;
    dialogButton: (label: string, className: string, onClick: (...args: any[]) => void) => HTMLButtonElement;
    openAIDialog: (title: string, body: unknown[], footer: unknown[], opts: Record<string, unknown>) => void;
    closeAIDialog: () => void;
}

// OAuth 状态 / 登录结果的最小面。
interface OAuthStatus {
    error?: string;
    loggedIn?: boolean;
    username?: string;
    canRenew?: boolean;
    expiresAt?: number;
    useProxy?: boolean;
    /** 本地存有密码（「记住密码」开关的当前值）。 */
    rememberPassword?: boolean;
    /** 连续自动重登失败次数。 */
    autoLoginFailures?: number;
    /** 已达上限：停止自动重登，等用户手动登录（密码仍保留）。 */
    autoLoginBlocked?: boolean;
}
interface OAuthResult {ok?: boolean; username?: string; error?: string}

// extras 注入面。
// OAuth 凭据按「provider + 账号」隔离（后端 profile.id 维度）：第二个参数是账号 id，
// 同一 provider 的多个账号各持独立登录态，不再共用一份 token。
interface UsageDialogExtras {
    oauth?: {
        status: (id: unknown, accountId: unknown) => Promise<OAuthStatus>;
        /** remember=true 时密码一并存进 DPAPI 加密的凭据文件（供失效后自动重登）。 */
        login: (id: unknown, accountId: unknown, user: string, pass: string, remember: boolean) => Promise<OAuthResult>;
        logout: (id: unknown, accountId: unknown) => Promise<string | null>;
        setProxy?: (id: unknown, accountId: unknown, useProxy: boolean) => Promise<string>;
    };
    testUsageConfig: (profile: UsageProfile | undefined, draft: UsageDraft) => Promise<unknown>;
    refreshSettingsPane: () => void;
    renderModelList: () => void;
    onUsageQuotaUpdated?: () => void;
}

// 测试快照的最小面。
interface TestSnapshot {
    state?: string;
    error?: string;
    items: Array<{
        isValid?: boolean; invalidMessage?: string; planName?: unknown;
        label?: unknown; value?: unknown; remaining?: unknown; used?: unknown;
        unit?: unknown; extra?: unknown;
    }>;
}

// 打开中的编辑态。
interface DialogState {profileId: string; draft: UsageDraft}

// ===== 对话框构建基建（createAIUsageConfigDialog：dialogNode / section / fieldRow / chipsRow 等 DOM 工厂） =====
export function createAIUsageConfigDialog(ctx: UsageDialogCtx, extras: UsageDialogExtras) {
    const getConfig = ctx.getConfig;
    const saveAIConfig = ctx.saveAIConfig;
    const flash = ctx.flash;
    const dialogButton = ctx.dialogButton;
    const openAIDialog = ctx.openAIDialog;
    const closeAIDialog = ctx.closeAIDialog;

    // 打开中的编辑态：{profileId, draft}；重开 / 保存后清空
    let state: DialogState | null = null;
    const choiceControls = new Set<SegmentedControl>();
    // OAuth 登录状态行的刷新入口：测试失败（如 refresh token 已失效被服务端清掉）后重读状态
    let refreshOAuthStatus: (() => Promise<OAuthStatus | null>) | null = null;

    function clearChoiceControls(): void {
        for (const control of choiceControls) control.destroy();
        choiceControls.clear();
    }

    function dialogNode(tag: string, className?: string, text?: unknown): HTMLElement {
        return domEl(tag, className, text == null ? undefined : String(text));
    }

    function section(title?: string): HTMLElement {
        const box = dialogNode('div', 'ai-usage-section');
        if (title) box.appendChild(dialogNode('div', 'ai-usage-section-title', title));
        return box;
    }

    function fieldRow(label: unknown, control: HTMLElement, hint?: unknown): HTMLElement {
        const row = dialogNode('div', 'ai-usage-field');
        if (label) row.appendChild(dialogNode('span', 'ai-usage-field-label', label));
        row.appendChild(control);
        if (hint) row.appendChild(dialogNode('div', 'ai-usage-field-hint', hint));
        return row;
    }

    function chipsRow(items: Array<{value: unknown, label: unknown}>, activeValue: unknown, onPick: (value: unknown) => void): HTMLElement {
        const wrap = dialogNode('div', 'ai-usage-chips');
        const control = createSegmentedControl(
            items.map((item) => ({value: String(item.value), label: String(item.label)})),
            {
                value: String(activeValue),
                ariaLabel: '选项',
                size: 'sm',
                semantics: 'radio',
                onChange: (value) => onPick(value),
            },
        );
        choiceControls.add(control);
        wrap.appendChild(control.element);
        return wrap;
    }

    // 密钥输入（password + 显隐切换）：配置随 ai-config.json 本地明文存储（与账号
    // apiKey 同语义），掩码只是防肩窥。
    function secretInput(value: unknown, placeholder: unknown, onInput: (value: string) => void): HTMLElement {
        const wrap = dialogNode('div', 'ai-usage-secret');
        const {control} = createInput({
            type: 'password',
            value: value || '',
            placeholder: placeholder || '留空则使用账号的 API Key',
            spellcheck: false,
            autocomplete: 'off',
            onInput: (event: Event) => onInput((event.target as HTMLInputElement).value),
        });
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'ai-usage-secret-toggle';
        toggle.textContent = '显示';
        let visible = false;
        toggle.addEventListener('click', () => {
            visible = !visible;
            control.type = visible ? 'text' : 'password';
            toggle.textContent = visible ? '隐藏' : '显示';
        });
        wrap.append(control, toggle);
        return wrap;
    }

    function numberInput(value: unknown, min: unknown, max: unknown, onInput: (value: string) => void): HTMLElement {
        // 收编 core/form-controls.js 的 createNumber：步进/钳制/非法回退内建
        const {element, control} = createNumber({
            value,
            min,
            max,
            onInput: () => onInput(control.value),
        });
        return element;
    }

    function scriptTextarea(code: unknown): HTMLElement {
        const {control} = createTextarea({
            rows: 12,
            value: code || '',
            spellcheck: false,
            className: 'dlg-input ai-settings-textarea ai-usage-script',
            placeholder: '粘贴或编写脚本：({ request: {...}, extractor: function (response) {...} })',
            onInput: (event: Event) => {
                state!.draft.code = (event.target as HTMLTextAreaElement).value;
            },
        });
        return control;
    }

    // 当前模板应显示的脚本文本（预设展示原脚本，便于照抄成自定义）。
    function draftScriptOf(draft: UsageDraft): string {
        if (draft.template === 'official') return '';
        if (draft.template === 'custom') return draft.code || '';
        return usageTemplatePresetCode(draft.template as string, draft.planProvider as string) || draft.code || '';
    }

    function renderStatus(statusNode: HTMLElement, snapshot: TestSnapshot | null | undefined): void {
        statusNode.innerHTML = '';
        statusNode.classList.remove('hidden');
        if (!snapshot) return;
        if (snapshot.state === 'error') {
            statusNode.appendChild(dialogNode('div', 'ai-usage-test error', '测试失败：' + (snapshot.error || '未知错误')));
            return;
        }
        const ok = dialogNode('div', 'ai-usage-test ok', '测试成功');
        statusNode.appendChild(ok);
        for (const item of snapshot.items.slice(0, 6)) {
            const text = item.isValid === false
                ? (item.invalidMessage || '已失效')
                : [item.planName, item.label && item.value ? item.label + ' ' + item.value : null,
                    Number.isFinite(item.remaining) ? '余额 ' + item.remaining + (item.unit ? ' ' + item.unit : '') : null,
                    Number.isFinite(item.used) ? '已用 ' + item.used + (item.unit ? ' ' + item.unit : '') : null,
                    item.extra]
                    .filter(Boolean).join(' · ');
            statusNode.appendChild(dialogNode('div', 'ai-usage-test-row', text || '（空条目）'));
        }
    }

// ===== OAuth 登录框与模板字段（buildOAuthLoginBox / buildTemplateFields） =====
    // OAuth 登录框：provider 选择后显示登录状态 + 用户名/密码 + 登录/登出。
    // 密码只在点登录时经绑定传给 Go 引擎（JWE 加密后发），不进配置、不落盘。
    // accountId 是账号维度（profile.id）：同 provider 的多个账号各登录各的。
    function buildOAuthLoginBox(providerID: unknown, accountId: unknown): HTMLElement {
        const box = section('控制台登录');
        const oauth = extras.oauth;
        if (!oauth) {
            box.appendChild(dialogNode('div', 'ai-usage-hint', '当前版本不支持 OAuth 登录（后端绑定缺失）'));
            return box;
        }
        const statusLine = dialogNode('div', 'ai-usage-hint', '读取登录状态…');
        box.appendChild(statusLine);
        let lastStatus: OAuthStatus | null = null;
        const refreshStatus = async () => {
            try {
                const status = await oauth.status(providerID, accountId);
                lastStatus = status;
                statusLine.textContent = status.error
                    ? '状态读取失败：' + status.error
                    : (status.loggedIn
                        ? '已登录' + (status.username ? '（' + status.username + '）' : '') +
                          (status.canRenew
                            ? ' · 到期自动续期，无需重新登录'
                            : status.expiresAt
                                ? ' · 当前令牌至 ' + new Date(status.expiresAt * 1000).toLocaleString() + '（无续期凭据，到期需重登）'
                                : '')
                        : (status.rememberPassword
                            ? (status.autoLoginBlocked
                                ? '未登录——已连续 ' + (status.autoLoginFailures || 0) + ' 次自动重登失败，请手动登录（密码已保留）'
                                : '未登录——令牌失效，将用已保存的密码自动重登')
                            : '未登录——填账号密码点「登录」'));
                syncProxySwitch();
                syncRememberSwitch();
                return status;
            } catch (e) {
                statusLine.textContent = '状态读取失败：' + String((e as {message?: string} | null)?.message || e);
                lastStatus = null;
                return null;
            }
        };
        // 代理开关：默认直连（SenseCore 是国内服务，走代理改出口 IP 会被判凭据盗用吊销 token）。
        // 企业内网等必须走代理的场景手动开启；未登录时也可切，下次登录生效。
        let proxySwitch: {element: HTMLElement; control: HTMLInputElement} | null = null;
        if (typeof oauth.setProxy === 'function') {
            proxySwitch = createSwitch({
                checked: false, // 初始态由 refreshStatus 按服务端值回填
                onChange: async () => {
                    const useProxy = proxySwitch!.control.checked;
                    proxySwitch!.control.disabled = true;
                    try {
                        const err = await oauth.setProxy!(providerID, accountId, useProxy);
                        if (err) {
                            flash('代理设置失败：' + err);
                            proxySwitch!.control.checked = !useProxy; // 回滚
                        } else {
                            flash(useProxy
                                ? '已开启系统代理（企业内网等场景）'
                                : '已关闭系统代理，直连（推荐）');
                        }
                    } finally {
                        proxySwitch!.control.disabled = false;
                    }
                },
            });
            const proxyRow = fieldRow('走系统代理', proxySwitch.element);
            proxyRow.appendChild(dialogNode('div', 'ai-usage-hint',
                '默认直连。开启后走系统代理（Clash 等），仅企业内网等必须走代理的场景需要。'));
            box.appendChild(proxyRow);
        }
        const syncProxySwitch = () => {
            if (proxySwitch) proxySwitch.control.checked = !!(lastStatus && lastStatus.useProxy);
        };
        // 记住密码：默认开（作者 2026-12-23 拍板）。存下的密码与 API key 同一安全等级——
        // 都在 DPAPI 加密、绑定当前用户与本机的凭据文件里。作用是 refresh token 被判失效后
        // 自动重登，而不是每次失效都让用户手填。
        const rememberSwitch = createSwitch({
            checked: true, // 初始态由 refreshStatus 按服务端值回填
            onChange: () => {
                // 只影响「下一次登录」是否存密码；已存的密码要等下次登录或登出才变。
                if (!lastStatus || !lastStatus.loggedIn) return;
                flash(rememberSwitch.control.checked
                    ? '下次登录会记住密码（本机加密保存，用于令牌失效后自动重登）'
                    : '下次登录不再保存密码（已保存的密码在下次登录时清除）');
            },
        });
        const rememberRow = fieldRow('记住密码', rememberSwitch.element);
        rememberRow.appendChild(dialogNode('div', 'ai-usage-hint',
            '本机 DPAPI 加密保存，与 API Key 同级。令牌失效时用它自动重登，免去每次手填。'));
        box.appendChild(rememberRow);
        const syncRememberSwitch = () => {
            // 未登录且没存过密码时保持默认开（首次登录即生效）
            if (lastStatus && typeof lastStatus.rememberPassword === 'boolean') {
                rememberSwitch.control.checked = lastStatus.rememberPassword;
            }
        };
        const userCtl = createInput({placeholder: '控制台账号', spellcheck: false, autocomplete: 'username'});
        const passCtl = createInput({type: 'password', placeholder: '密码（只用于本次登录）', autocomplete: 'current-password'});
        box.appendChild(fieldRow('账号', userCtl.control));
        box.appendChild(fieldRow('密码', passCtl.control));
        const loginBtn = dialogButton('登录', 'dlg-btn', async () => {
            loginBtn.disabled = true;
            loginBtn.textContent = '登录中…';
            try {
                const remember = rememberSwitch.control.checked;
                const result = await oauth.login(providerID, accountId, userCtl.control.value, passCtl.control.value, remember);
                statusLine.textContent = result.ok
                    ? '登录成功' + (result.username ? '（' + result.username + '）' : '')
                    : '登录失败：' + (result.error || '未知错误');
                if (result.ok) {
                    passCtl.control.value = ''; // 成功后清掉密码框
                    flash(remember
                        ? 'OAuth 控制台登录成功（密码已本机加密保存，令牌失效会自动重登）'
                        : 'OAuth 控制台登录成功（未保存密码，令牌失效需手动重登）');
                }
            } finally {
                loginBtn.disabled = false;
                loginBtn.textContent = '登录';
            }
        });
        const logoutBtn = dialogButton('登出', 'dlg-btn', async () => {
            const err = await oauth.logout(providerID, accountId);
            statusLine.textContent = err ? '登出失败：' + err : '已登出';
        });
        const refreshBtn = dialogButton('刷新状态', 'dlg-btn', () => refreshStatus());
        const row = dialogNode('div', 'ai-usage-secret');
        row.append(loginBtn, logoutBtn, refreshBtn);
        box.appendChild(row);
        refreshOAuthStatus = refreshStatus;
        refreshStatus(); // 打开时异步读状态（不阻塞 UI 构建）
        return box;
    }

    // 模板字段区（切模板 / 套餐时整块重建）。
    function buildTemplateFields(): {fields: HTMLElement, scriptBox?: HTMLElement} {
        const draft = state!.draft;
        const box = section('凭证与字段');
        if (draft.template === 'official') {
            box.appendChild(dialogNode('div', 'ai-usage-hint',
                '使用内置官方查询（DeepSeek / OpenRouter / SiliconFlow），按账号 Base URL 的域名匹配；' +
                '其他服务商请选脚本模板。'));
            return {fields: box};
        }
        if (draft.template === 'plan') {
            box.appendChild(dialogNode('div', 'ai-usage-hint', '自动使用账号的 API Key 和 Base URL 查询套餐额度'));
            box.appendChild(chipsRow(
                USAGE_PLAN_PRESETS.map((item) => ({value: item.id, label: item.label})),
                draft.planProvider,
                (value) => {
                    state!.draft.planProvider = value;
                    openDialog(); // 重建字段区（plan 专属 extraFields 跟着套餐走）
                },
            ));
        }
        if (draft.template === 'oauth') {
            box.appendChild(dialogNode('div', 'ai-usage-hint',
                'OAuth 模板用控制台账号登录取 token（不是 API Key）；登录后自动续期，额度随预设脚本解析。'));
            box.appendChild(chipsRow(
                USAGE_OAUTH_PROVIDERS.map((item) => ({value: item.id, label: item.label})),
                draft.planProvider,
                (value) => {
                    state!.draft.planProvider = value;
                    openDialog(); // 重建字段区（登录状态按 provider 重新读）
                },
            ));
            box.appendChild(buildOAuthLoginBox(draft.planProvider, state!.profileId));
            // OAuth 模板不用账号的 apiKey / baseUrl，直接返回（不往下走通用覆盖字段）
            return {fields: box};
        }
        if (draft.template === 'newapi') {
            for (const field of USAGE_NEWAPI_FIELDS) {
                const {control} = createInput({
                    value: String(draft.extraFields[field.key] || ''),
                    placeholder: field.placeholder,
                    spellcheck: false,
                    onInput: (event: Event) => {
                        state!.draft.extraFields[field.key] = (event.target as HTMLInputElement).value;
                    },
                });
                box.appendChild(fieldRow(field.label, control));
            }
        }
        if (draft.template === 'plan' && draft.planProvider === 'zhipu_team') {
            for (const field of USAGE_PLAN_FIELDS.zhipu_team) {
                const {control} = createInput({
                    value: String(draft.extraFields[field.key] || ''),
                    placeholder: field.placeholder,
                    spellcheck: false,
                    onInput: (event: Event) => {
                        state!.draft.extraFields[field.key] = (event.target as HTMLInputElement).value;
                    },
                });
                box.appendChild(fieldRow(field.label, control));
            }
        }
        // 通用 / NewAPI / Sub2API / Token Plan / 自定义：凭证覆盖（留空用账号的）
        if (draft.template !== 'newapi' && draft.template !== 'oauth') {
            box.appendChild(fieldRow('API Key（可选）',
                secretInput(draft.apiKey, '留空则使用账号的 API Key', (value) => {
                    state!.draft.apiKey = value;
                })));
        }
        if (draft.template !== 'plan' && draft.template !== 'oauth' || draft.template === 'plan' && (draft.planProvider === 'kimi' || draft.planProvider === 'zenmux')) {
            const {control} = createInput({
                value: draft.baseUrl,
                placeholder: '留空则使用账号的 Base URL',
                spellcheck: false,
                onInput: (event: Event) => {
                    state!.draft.baseUrl = (event.target as HTMLInputElement).value;
                },
            });
            box.appendChild(fieldRow('请求地址（可选）', control));
        }
        if (draft.template === 'custom') {
            const scriptBox = section('提取器代码');
            scriptBox.appendChild(fieldRow('', scriptTextarea(draftScriptOf(draft)),
                '返回对象需包含剩余额度等字段（extractor 在隔离沙箱执行，无网络与宿主 API）'));
            const help = dialogNode('details', 'ai-usage-help');
            help.appendChild(dialogNode('summary', '', '脚本编写说明'));
            for (const line of USAGE_SCRIPT_HELP) {
                help.appendChild(dialogNode('div', 'ai-usage-help-line', line));
            }
            scriptBox.appendChild(help);
            return {fields: box, scriptBox};
        }
        return {fields: box};
    }
// ===== 对话框装配与打开（buildDialogNodes / openDialog / openUsageConfigDialog） =====
    function buildDialogNodes(): {body: HTMLElement, footer: HTMLButtonElement[]} {
        const draft = state!.draft;
        const profile = getConfig().profiles.find((item) => item.id === state!.profileId);
        const body = dialogNode('div', 'ai-usage-dialog-body');

        const enableSection = section('');
        const {element: switchEl, control: enableControl} = createSwitch({
            checked: draft.enabled,
            onChange: (event: Event) => {
                state!.draft.enabled = (event.target as HTMLInputElement).checked;
            },
        });
        const enableRow = dialogNode('div', 'ai-usage-enable-row');
        enableRow.append(dialogNode('span', 'ai-usage-enable-label', '启用用量查询'), switchEl);
        enableSection.appendChild(enableRow);
        enableControl.checked = !!draft.enabled;
        body.appendChild(enableSection);

        const templateSection = section('预设模板');
        templateSection.appendChild(chipsRow(
            USAGE_TEMPLATE_KEYS.map((key) => ({value: key, label: (USAGE_TEMPLATE_LABELS as Record<string, string>)[key]})),
            draft.template,
            (value) => {
                // 切模板不清 draft.code：预设模板运行时走预设表（code 只在 custom 用），
                // 清空会让「custom → 其他 → custom」丢掉已写脚本
                state!.draft.template = value;
                openDialog();
            },
        ));
        body.appendChild(templateSection);

        const statusNode = dialogNode('div', 'ai-usage-testbox hidden');
        const templateFields = buildTemplateFields();
        if (templateFields.fields) body.appendChild(templateFields.fields);
        if (templateFields.scriptBox) body.appendChild(templateFields.scriptBox);

        const timing = section('查询节奏');
        timing.appendChild(fieldRow('超时时间（秒）',
            numberInput(draft.timeoutSec, 5, 60, (value) => {
                state!.draft.timeoutSec = Number(value) || 10;
            })));
        timing.appendChild(fieldRow('自动查询间隔（分钟，0 表示不自动查询）',
            numberInput(draft.autoIntervalMin, 0, 1440, (value) => {
                state!.draft.autoIntervalMin = Number(value) || 0;
            })));
        body.appendChild(timing);
        body.appendChild(statusNode);

        const testBtn = dialogButton('测试脚本', 'dlg-btn', async () => {
            testBtn.disabled = true;
            testBtn.textContent = '测试中…';
            try {
                const snapshot = await extras.testUsageConfig(profile, state!.draft) as TestSnapshot | null | undefined;
                renderStatus(statusNode, snapshot);
                // 失败可能是登录已失效（token 端点 invalid_grant）：后端会清掉失效凭据，
                // 重读状态让「控制台登录」一行如实显示未登录，而不是继续显示「到期自动续期」。
                if (snapshot && snapshot.state === 'error' && refreshOAuthStatus) void refreshOAuthStatus();
            } finally {
                testBtn.disabled = false;
                testBtn.textContent = '测试脚本';
            }
        });
        const cancelBtn = dialogButton('取消', 'dlg-btn', () => {
            state = null;
            clearChoiceControls();
            closeAIDialog();
        });
        const saveBtn = dialogButton('保存配置', 'dlg-btn primary', () => {
            const target = getConfig().profiles.find((item) => item.id === state!.profileId);
            if (!target) {
                flash('账号不存在，配置未保存', true);
                return;
            }
            target.usage = normalizeUsageConfig(state!.draft);
            saveAIConfig();
            state = null;
            clearChoiceControls();
            closeAIDialog();
            extras.refreshSettingsPane();
            extras.renderModelList();
            // 外显开关 / 启用状态变了：立即刷新 composer 胶囊
            if (typeof extras.onUsageQuotaUpdated === 'function') extras.onUsageQuotaUpdated();
            flash((target.usage as UsageDraft).enabled
                ? '已启用「' + (target.name || '账号') + '」的用量查询'
                : '已保存「' + (target.name || '账号') + '」的用量配置（未启用）');
        });

        return {body, footer: [testBtn, cancelBtn, saveBtn]};
    }

    function openDialog(): void {
        if (!state) return;
        clearChoiceControls();
        refreshOAuthStatus = null;
        const profile = getConfig().profiles.find((item) => item.id === state!.profileId);
        if (!profile) return;
        const nodes = buildDialogNodes();
        openAIDialog('配置用量查询 · ' + (profile.name || '未命名账号'), [nodes.body], nodes.footer, {top: true, wide: true});
    }

    function openUsageConfigDialog(profileId: unknown): void {
        const profile = getConfig().profiles.find((item) => item.id === profileId);
        if (!profile) return;
        state = {profileId: String(profileId), draft: normalizeUsageConfig(profile.usage) as UsageDraft};
        if (!state!.draft.code && state!.draft.template === 'custom') {
            // 自定义模板首开给一份通用底稿，可改可清
            state!.draft.code = usageTemplatePresetCode('custom');
        }
        openDialog();
    }

    return {openUsageConfigDialog};
}
