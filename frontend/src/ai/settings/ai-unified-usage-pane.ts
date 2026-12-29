// ai-unified-usage-pane.ts：模型账号编辑器「大一统」的「用量」页。
// 账号视角 = 该账号的用量查询配置（原独立用量弹窗的 7 类模板收进页内胶囊）；
// 分组视角 = 成员用量总览（点「配置」进入该成员用量表单，点返回回到总览）。
// 只读写调用方给的账号草稿（draft.usage），保存由编辑器统一落盘。
import {el as node} from '../../core/dom.ts';
import {
    createButton, createCheckbox, createInput, createSelect, createSwitch, createTextarea,
    refreshSelect,
} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {normalizeUsageConfig} from '../core/ai-config-model.ts';
import {
    OFFICIAL_USAGE_HOSTS,
    USAGE_NEWAPI_FIELDS,
    USAGE_OAUTH_PROVIDERS,
    USAGE_PLAN_FIELDS,
    USAGE_PLAN_PRESETS,
    USAGE_SCRIPT_HELP,
    USAGE_TEMPLATE_KEYS,
    USAGE_TEMPLATE_LABELS,
    USAGE_VAR_HINTS,
    usageTemplatePresetCode,
} from '../usage/ai-usage-templates.ts';
import {
    formatUsageAge, formatUsageAmount, formatUsageCountdown, usageItemText, usageTone,
} from '../usage/ai-usage-quota.ts';

export type OAuthDeps = {
    login: (provider: string, accountId: string, user: string, pass: string, remember: boolean) => Promise<{ok?: boolean; error?: string; username?: string}>;
    status: (provider: string, accountId: string) => Promise<{error?: string; loggedIn?: boolean; username?: string; expiresAt?: number; useProxy?: boolean; rememberPassword?: boolean}>;
    logout: (provider: string, accountId: string) => Promise<string | null>;
    setProxy?: (provider: string, accountId: string, useProxy: boolean) => Promise<string>;
};

export type UsagePaneContext = {
    getAccount: () => any | null;
    isGroupOverview: () => boolean;
    getGroupMembers: () => Array<{id: string; name: string}>;
    getFocusedMemberId: () => string | null;
    openMemberUsage: (id: string) => void;
    backToOverview: () => void;
    testUsageConfig: (profile: any, draft: any) => Promise<any>;
    getAccountById?: (id: string) => any | null;
    peekUsage?: (id: string) => any;
    refreshUsage?: (id: string) => Promise<unknown>;
    oauth?: OAuthDeps;
    onDirty?: () => void;
    flash: (message: string, isError?: boolean) => void;
};

const TEMPLATE_ICONS: Record<string, string> = {
    official: 'zap', general: 'layers', newapi: 'database', sub2api: 'globe',
    plan: 'key', oauth: 'user', custom: 'code',
};
const INTERVAL_PRESETS = [
    {value: 0, label: '手动'}, {value: 5, label: '5 分钟'}, {value: 15, label: '15 分钟'},
    {value: 30, label: '30 分钟'}, {value: 60, label: '60 分钟'},
];

function iconSpan(name: string, size = 14, cls = ''): HTMLElement {
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.style.display = 'inline-flex';
    span.innerHTML = iconSvg(name, size);
    return span;
}
function avatarEl(name: string, id: string): HTMLElement {
    const n = String(name || '?').trim() || '?';
    const sum = Array.from(String(id || n)).reduce((acc, ch) => (acc + ch.charCodeAt(0)) % 4, 0);
    const el = node('span', 'ue-avatar t' + (sum + 1), n.slice(0, 1).toUpperCase());
    return el;
}
function fieldEl(labelText: string, control: HTMLElement, hint?: string): HTMLElement {
    const wrap = node('div', 'ue-field');
    const labelRow = node('div', 'ue-label-row');
    labelRow.appendChild(node('label', 'ue-label', labelText));
    if (hint) labelRow.appendChild(node('span', 'ue-hint', hint));
    wrap.append(labelRow, control);
    return wrap;
}
function inputEl(value: unknown, placeholder: string, onInput: (value: string) => void, opts: {type?: string; mono?: boolean; min?: number; max?: number; step?: number} = {}): HTMLInputElement {
    const input = createInput({
        type: opts.type || 'text',
        value: String(value == null ? '' : value),
        placeholder,
        spellcheck: false,
        autocomplete: 'off',
        className: (opts.mono ? 'ue-input ue-mono' : 'ue-input'),
        min: opts.min, max: opts.max, step: opts.step,
    });
    if (opts.min != null) input.control.min = String(opts.min);
    if (opts.max != null) input.control.max = String(opts.max);
    input.control.addEventListener('input', () => onInput(input.control.value));
    return input.control;
}
function selectEl(value: string, options: Array<{value: string | number; label: string}>, onChange: (value: string) => void): HTMLSelectElement {
    const created = createSelect({options, value: String(value), className: 'ue-input'});
    created.control.value = String(value);
    refreshSelect(created.control);
    created.control.addEventListener('change', () => onChange(created.control.value));
    return created.control;
}

export function mountUsagePane(host: HTMLElement, ctx: UsagePaneContext) {
    // 任何输入 / 选择 / 点击都标记当前账号草稿为脏：用量配置只在保存时统一落盘
    const markDirty = () => { try { ctx.onDirty?.(); } catch { /* 忽略：标记失败不阻断输入 */ } };
    host.addEventListener('input', markDirty);
    host.addEventListener('change', markDirty);
    host.addEventListener('click', markDirty);
    let lastSnapshot: any = null;
    let lastTestAt = 0;
    let testing = false;
    let disposed = false;
    let renderToken = 0;

    function currentUsage(acc: any): any {
        if (!acc.usage || typeof acc.usage !== 'object') acc.usage = normalizeUsageConfig(null);
        return acc.usage;
    }

    function itemPct(item: any): number | null {
        if (Number.isFinite(Number(item.total)) && Number(item.total) > 0 && Number.isFinite(Number(item.remaining))) {
            return Math.min(100, Math.max(0, Number(item.remaining) / Number(item.total) * 100));
        }
        if (item.unit === '%' && Number.isFinite(Number(item.used))) {
            return Math.min(100, Math.max(0, 100 - Number(item.used)));
        }
        return null;
    }

    function quotaCardHtml(item: any): HTMLElement {
        const card = node('div', 'ue-quota-item');
        const top = node('div', 'ue-quota-top');
        top.appendChild(node('span', 'ue-quota-name', item.planName || item.label || '额度'));
        if (item.isValid === false) {
            top.appendChild(node('span', 'ue-quota-val', item.invalidMessage || '已失效'));
            card.appendChild(top);
            return card;
        }
        const pct = itemPct(item);
        const mainValue = item.label && item.value ? String(item.label) + ' ' + String(item.value) : usageItemText(item);
        const val = node('span', 'ue-quota-val');
        if (pct != null) {
            val.append(String(Math.round(pct)), node('small', undefined, '% 可用'));
        } else {
            val.textContent = mainValue;
        }
        top.appendChild(val);
        card.appendChild(top);
        if (pct != null) {
            const track = node('div', 'ue-quota-bar');
            const fill = node('span');
            fill.style.width = pct.toFixed(1) + '%';
            const tone = usageTone(item);
            if (tone === 'warning') fill.style.background = 'linear-gradient(90deg,#d08a00,#e8b23a)';
            if (tone === 'danger') fill.style.background = 'linear-gradient(90deg,#cf222e,#e5534b)';
            track.appendChild(fill);
            card.appendChild(track);
        }
        const footParts: string[] = [];
        if (pct != null && item.unit === '%' && Number.isFinite(Number(item.used))) {
            footParts.push('已用 ' + formatUsageAmount(Number(item.used), '%'));
        } else if (item.extra) {
            footParts.push(String(item.extra));
        }
        const cd = formatUsageCountdown(item.resetAt);
        if (cd) footParts.push(cd + ' 后重置');
        if (footParts.length) card.appendChild(node('div', 'ue-quota-foot', footParts.join(' · ')));
        return card;
    }

    function renderQuotaBlock(): HTMLElement {
        const block = node('div', 'ue-card');
        const head = node('div', 'ue-label-row');
        head.appendChild(node('span', 'ue-card-title', '额度预览'));
        const age = node('span', 'ue-hint');
        if (lastTestAt > 0) age.textContent = formatUsageAge(lastTestAt, Date.now());
        head.append(age);
        block.appendChild(head);
        if (testing) {
            const line = node('div', 'ue-quota-empty');
            line.append(iconSpan('refresh', 14), node('span', undefined, '正在请求额度接口…'));
            block.appendChild(line);
            return block;
        }
        const acc = ctx.getAccount();
        let snapshot = lastSnapshot;
        if (!snapshot && acc && ctx.peekUsage) {
            const cached = ctx.peekUsage(String(acc.id || ''));
            if (cached && typeof cached === 'object') snapshot = cached;
        }
        if (!snapshot) {
            const line = node('div', 'ue-quota-empty');
            line.append(iconSpan('chart', 14), node('span', undefined, '尚未查询额度；测试通过后在这里预览结果'));
            block.appendChild(line);
            return block;
        }
        if (snapshot.state === 'error') {
            const line = node('div', 'ue-quota-empty');
            line.style.color = 'var(--red, #cf222e)';
            line.append(iconSpan('circle-x', 14), node('span', undefined, '测试失败：' + String(snapshot.error || '未知错误')));
            block.appendChild(line);
            return block;
        }
        const items = Array.isArray(snapshot.items) ? snapshot.items : [];
        if (!items.length) {
            block.appendChild(node('div', 'ue-quota-empty', '查询成功，但没有可展示的额度条目'));
            return block;
        }
        for (const item of items.slice(0, 4)) block.appendChild(quotaCardHtml(item));
        if (items.length > 4) block.appendChild(node('div', 'ue-quota-foot', '另有 ' + (items.length - 4) + ' 项未展开'));
        return block;
    }

    function renderAccountUsage(acc: any): HTMLElement[] {
        const usage = currentUsage(acc);
        const meta = normalizeUsageConfig(usage);
        // 归一后的值回写：后续渲染/测试都用同一份合法值
        for (const key of Object.keys(meta)) usage[key] = (meta as any)[key];
        const out: HTMLElement[] = [];
        const inGroupFocus = ctx.isGroupOverview() === false && ctx.getFocusedMemberId() != null;
        if (inGroupFocus) {
            const back = createButton({
                label: '返回成员用量总览', appearance: 'plain', className: 'ue-back-link',
                icon: 'back', iconSize: 13,
                onClick: () => { ctx.backToOverview(); },
            });
            out.push(back);
        }

        // 启用开关
        const enableCard = node('div', 'ue-card ue-card-row');
        const enableText = node('div');
        enableText.append(node('div', 'ue-card-title', '启用用量查询'), node('div', 'ue-hint', '关闭后不对该账号发起额度请求，账号卡与状态栏不显示余额'));
        const enableRight = node('div', 'ue-usage-row-ctl');
        const chip = node('span', 'ue-state-chip' + (usage.enabled ? ' on' : ''), usage.enabled ? '已启用' : '未启用');
        const sw = createSwitch({checked: usage.enabled === true, title: '启用用量查询'});
        sw.control.setAttribute('aria-label', '启用用量查询');
        sw.control.addEventListener('change', () => {
            usage.enabled = sw.control.checked === true;
            render();
        });
        enableRight.append(chip, sw.element);
        enableCard.append(enableText, enableRight);
        out.push(enableCard);

        // 模板选择 + 模板字段
        const tplCard = node('div', 'ue-card');
        const tplHead = node('div', 'ue-label-row');
        tplHead.append(node('span', 'ue-card-title', '查询模板'), node('span', 'ue-hint', '原用量弹窗的 7 类模板收进这里'));
        tplCard.appendChild(tplHead);
        const chips = node('div', 'ue-tpl-chips');
        for (const key of USAGE_TEMPLATE_KEYS) {
            const label = (USAGE_TEMPLATE_LABELS as Record<string, string>)[key] || key;
            const btn = createButton({
                label, appearance: 'plain', icon: TEMPLATE_ICONS[key] || 'layers', iconSize: 13,
                className: 'ue-tpl-chip' + (usage.template === key ? ' active' : ''),
                onClick: () => {
                    if (usage.template === key) return;
                    usage.template = key;
                    lastSnapshot = null;
                    lastTestAt = 0;
                    if (key === 'custom' && !String(usage.code || '').trim()) usage.code = usageTemplatePresetCode('custom');
                    if (key === 'plan' && !usage.planProvider) usage.planProvider = 'kimi';
                    if (key === 'oauth' && !usage.planProvider) usage.planProvider = USAGE_OAUTH_PROVIDERS[0]?.id || 'sensenova';
                    render();
                },
            });
            chips.appendChild(btn);
        }
        tplCard.appendChild(chips);

        const tpl = String(usage.template || 'official');
        const descText: Record<string, string> = {
            official: '使用账号自己的 API Key 调内置官方余额接口：' + OFFICIAL_USAGE_HOSTS.map(h => h.replace(/^api\./, '')).join(' / ') + ' 等，无需额外配置。',
            general: '通用脚本模板：按账号 Base URL 拼 /user/balance，读取 remaining；可用凭证覆盖。',
            newapi: '兼容 NewAPI / One API 站点：填 Access Token 与用户 ID 读取站内余额。',
            sub2api: '从 Sub2API 兼容服务 /v1/usage 读取余额与订阅用量；留空复用账号凭证与地址。',
            plan: '按订阅套餐展示剩余额度（Kimi / 智谱 / MiniMax / ZenMux / OpenCode Go / Ollama Cloud），自动使用账号 API Key。',
            oauth: '用控制台账号密码登录取 token，再查询登录态额度；登录态按账号保存在本机。',
            custom: '自定义请求与提取脚本；在隔离 Worker 沙箱执行，可用 {{baseUrl}} / {{apiKey}} 与 extraFields 变量。',
        };
        const desc = node('div', 'ue-tpl-desc');
        desc.append(iconSpan('info', 13, 'ue-tpl-ic'), node('span', undefined, descText[tpl] || ''));
        tplCard.appendChild(desc);

        if (tpl === 'general' || tpl === 'sub2api') {
            const grid = node('div', 'ue-grid2');
            grid.append(
                fieldEl('API Key（可选）', inputEl(usage.apiKey, '留空则使用账号的 API Key', v => { usage.apiKey = v; }, {type: 'password', mono: true})),
                fieldEl('请求地址（可选）', inputEl(usage.baseUrl, '留空则使用账号的 Base URL', v => { usage.baseUrl = v; })),
            );
            tplCard.appendChild(grid);
        } else if (tpl === 'newapi') {
            const grid = node('div', 'ue-grid2');
            for (const item of USAGE_NEWAPI_FIELDS) {
                grid.appendChild(fieldEl(item.label, inputEl(usage.extraFields?.[item.key] || '', item.placeholder, v => {
                    usage.extraFields = usage.extraFields && typeof usage.extraFields === 'object' ? usage.extraFields : {};
                    usage.extraFields[item.key] = v;
                }, item.key === 'accessToken' ? {type: 'password', mono: true} : {})));
            }
            tplCard.appendChild(grid);
            tplCard.appendChild(fieldEl('请求地址（可选）', inputEl(usage.baseUrl, '留空则使用账号的 Base URL', v => { usage.baseUrl = v; })));
        } else if (tpl === 'plan') {
            const planChips = node('div', 'ue-tpl-chips');
            for (const item of USAGE_PLAN_PRESETS) {
                planChips.appendChild(createButton({
                    label: item.label, appearance: 'plain', className: 'ue-tpl-chip' + (usage.planProvider === item.id ? ' active' : ''),
                    onClick: () => { usage.planProvider = item.id; lastSnapshot = null; render(); },
                }));
            }
            tplCard.appendChild(planChips);
            if (usage.planProvider === 'zhipu_team') {
                const grid = node('div', 'ue-grid2');
                for (const item of USAGE_PLAN_FIELDS.zhipu_team) {
                    grid.appendChild(fieldEl(item.label, inputEl(usage.extraFields?.[item.key] || '', item.placeholder, v => {
                        usage.extraFields = usage.extraFields && typeof usage.extraFields === 'object' ? usage.extraFields : {};
                        usage.extraFields[item.key] = v;
                    })));
                }
                tplCard.appendChild(grid);
            }
            if (usage.planProvider === 'kimi' || usage.planProvider === 'zenmux') {
                tplCard.appendChild(fieldEl('请求地址（可选）', inputEl(usage.baseUrl, '留空则使用账号的 Base URL', v => { usage.baseUrl = v; })));
            }
        } else if (tpl === 'custom') {
            const grid = node('div', 'ue-grid2');
            grid.append(
                fieldEl('API Key（可选）', inputEl(usage.apiKey, '留空则使用账号的 API Key', v => { usage.apiKey = v; }, {type: 'password', mono: true})),
                fieldEl('请求地址（可选）', inputEl(usage.baseUrl, '留空则使用账号的 Base URL', v => { usage.baseUrl = v; })),
            );
            tplCard.appendChild(grid);
            const scriptRow = node('div', 'ue-label-row');
            scriptRow.appendChild(node('label', 'ue-label', '提取器脚本'));
            for (const hint of USAGE_VAR_HINTS.slice(0, 4)) {
                scriptRow.appendChild(createButton({
                    label: '{{' + hint.key + '}}', appearance: 'plain', className: 'ue-tpl-chip',
                    tip: hint.label,
                    onClick: () => {
                        const ta = tplCard.querySelector('textarea');
                        if (!ta) return;
                        const start = ta.selectionStart ?? ta.value.length;
                        const end = ta.selectionEnd ?? start;
                        const token = '{{' + hint.key + '}}';
                        ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
                        usage.code = ta.value;
                        ta.focus();
                    },
                }));
            }
            tplCard.appendChild(scriptRow);
            const scriptInput = createTextarea({
                rows: 7, spellcheck: false, value: String(usage.code || ''),
                className: 'ue-textarea ue-mono',
                placeholder: '({ request: {...}, extractor: function (response) {...} })',
            });
            scriptInput.control.addEventListener('input', () => { usage.code = scriptInput.control.value; });
            tplCard.appendChild(scriptInput.element);
            const details = document.createElement('details');
            details.className = 'ue-details';
            const summary = document.createElement('summary');
            summary.append(iconSpan('chevron-right', 12, 'ue-chev'), node('span', undefined, '脚本编写说明'));
            const body = node('div', 'ue-details-body');
            for (const line of USAGE_SCRIPT_HELP) body.appendChild(node('div', 'ue-hint', line));
            details.append(summary, body);
            tplCard.appendChild(details);
        } else if (tpl === 'oauth') {
            tplCard.appendChild(buildOAuthSection(acc, usage));
        }
        out.push(tplCard);

        // 查询节奏 + 测试
        const rhythm = node('div', 'ue-card');
        const freqRow = node('div', 'ue-usage-freq');
        const freqLeft = node('div', 'ue-usage-freq-left');
        freqLeft.appendChild(node('span', 'ue-label', '查询频率'));
        const curInterval = Math.max(0, Math.round(Number(usage.autoIntervalMin) || 0));
        const intervalOptions = INTERVAL_PRESETS.some(o => o.value === curInterval)
            ? INTERVAL_PRESETS
            : [...INTERVAL_PRESETS, {value: curInterval, label: curInterval + ' 分钟'}];
        const intervalSel = selectEl(String(curInterval), intervalOptions.map(o => ({value: String(o.value), label: o.label})), (v) => {
            usage.autoIntervalMin = Number(v) || 0;
        });
        freqLeft.appendChild(intervalSel);
        freqLeft.appendChild(node('span', 'ue-hint', '超时'));
        freqLeft.appendChild(inputEl(String(usage.timeoutSec || 10), '10', v => {
            const n = Number(v);
            usage.timeoutSec = Number.isFinite(n) ? Math.min(60, Math.max(5, Math.round(n))) : 10;
        }, {type: 'number', min: 5, max: 60, step: 5}));
        const timeoutInput = freqLeft.querySelector('input[type="number"]') as HTMLInputElement | null;
        if (timeoutInput) timeoutInput.style.width = '72px';
        freqLeft.appendChild(node('span', 'ue-hint', '秒'));
        const testBtn = createButton({
            label: testing ? '测试中…' : (usage.enabled ? '测试查询' : '测试查询（需先启用）'),
            className: 'ue-btn-sm', disabled: testing || usage.enabled !== true,
            onClick: () => { void runTest(acc); },
        });
        freqRow.append(freqLeft, testBtn);
        rhythm.appendChild(freqRow);
        out.push(rhythm);
        out.push(renderQuotaBlock());
        return out;
    }

    function buildOAuthSection(acc: any, usage: any): HTMLElement {
        const wrap = node('div', 'ue-field');
        const providerRow = node('div', 'ue-tpl-chips');
        for (const p of USAGE_OAUTH_PROVIDERS) {
            providerRow.appendChild(createButton({
                label: p.label, appearance: 'plain', className: 'ue-tpl-chip' + (usage.planProvider === p.id ? ' active' : ''),
                onClick: () => { usage.planProvider = p.id; lastSnapshot = null; render(); },
            }));
        }
        wrap.appendChild(providerRow);
        const providerId = String(usage.planProvider || USAGE_OAUTH_PROVIDERS[0]?.id || 'sensenova');
        const oauth = ctx.oauth;
        if (!oauth) {
            wrap.appendChild(node('div', 'ue-hint', '当前窗口不支持 OAuth 登录（请在来源编辑窗口配置）。'));
            return wrap;
        }
        const oa = oauth;
        const statusLine = node('div', 'ue-hint', '登录状态：读取中…');
        const logoutBtn = createButton({label: '登出', size: 'sm', className: 'ue-btn-sm', disabled: true, onClick: () => {
            void (async () => {
                try {
                    const err = await oa.logout(providerId, String(acc.id || ''));
                    if (err) ctx.flash('登出失败：' + err, true);
                    else ctx.flash('已登出控制台');
                    await refresh();
                } catch (e) {
                    ctx.flash('登出失败：' + String((e as Error)?.message || e), true);
                }
            })();
        }});
        const refreshBtn = createButton({label: '刷新状态', size: 'sm', className: 'ue-btn-sm', onClick: () => { void refresh(); }});
        const statusRow = node('div', 'ue-usage-row-ctl');
        statusRow.append(statusLine, refreshBtn, logoutBtn);
        wrap.appendChild(statusRow);

        const loginRow = node('div', 'ue-grid2');
        const userInput = inputEl('', '控制台账号', () => {});
        userInput.autocomplete = 'username';
        const passInput = inputEl('', '密码（仅用于本次登录）', () => {}, {type: 'password'});
        passInput.autocomplete = 'current-password';
        loginRow.append(fieldEl('控制台账号', userInput), fieldEl('密码', passInput));
        wrap.appendChild(loginRow);
        const optRow = node('div', 'ue-usage-row-ctl');
        const remember = createCheckbox({label: '记住密码', checked: false});
        const proxySwitch = oauth.setProxy ? createCheckbox({label: '登录走代理', checked: false}) : null;
        const loginBtn = createButton({
            label: '登录', size: 'sm', className: 'ue-btn-sm',
            onClick: () => {
                void (async () => {
                    loginBtn.disabled = true;
                    try {
                        const user = userInput.value.trim();
                        const pass = passInput.value;
                        if (!user || !pass) { ctx.flash('请填写控制台账号与密码', true); return; }
                        const res = await oauth.login(providerId, String(acc.id || ''), user, pass, remember.control.checked);
                        if (res && res.ok === false) {
                            ctx.flash('登录失败：' + String(res.error || '未知错误'), true);
                        } else {
                            ctx.flash('已登录' + (res && res.username ? '：' + res.username : ''));
                            passInput.value = '';
                            await refresh();
                        }
                    } catch (e) {
                        ctx.flash('登录失败：' + String((e as Error)?.message || e), true);
                    } finally {
                        loginBtn.disabled = false;
                    }
                })();
            },
        });
        optRow.append(remember.element);
        if (proxySwitch) optRow.appendChild(proxySwitch.element);
        optRow.appendChild(loginBtn);
        wrap.appendChild(optRow);

        async function refresh() {
            try {
                const st = await oa.status(providerId, String(acc.id || ''));
                if (!wrap.isConnected) return;
                if (!st) { statusLine.textContent = '登录状态：未知'; return; }
                if (st.loggedIn) {
                    statusLine.textContent = '已登录：' + (st.username || '控制台账号') + (st.expiresAt ? ' · 令牌有效' : '');
                    statusLine.style.color = 'var(--green, #1a7f37)';
                    logoutBtn.disabled = false;
                } else {
                    statusLine.textContent = '未登录' + (st.error ? '：' + st.error : '');
                    statusLine.style.color = '';
                    logoutBtn.disabled = true;
                }
                if (proxySwitch && typeof oa.setProxy === 'function') {
                    proxySwitch.control.checked = st.useProxy === true;
                    proxySwitch.control.onchange = () => {
                        void oa.setProxy!(providerId, String(acc.id || ''), proxySwitch.control.checked)
                            .then(err => { if (err) ctx.flash(err, true); })
                            .catch(e => ctx.flash('设置代理失败：' + String((e as Error)?.message || e), true));
                    };
                }
                if (st.rememberPassword) remember.control.checked = true;
            } catch (e) {
                if (wrap.isConnected) statusLine.textContent = '登录状态读取失败：' + String((e as Error)?.message || e);
            }
        }
        void refresh();
        return wrap;
    }

    async function runTest(acc: any): Promise<void> {
        if (testing) return;
        testing = true;
        lastSnapshot = null;
        lastTestAt = 0;
        render();
        try {
            const snap = await ctx.testUsageConfig(acc, acc.usage);
            if (disposed) return;
            lastSnapshot = snap && Array.isArray(snap.items) ? snap : {state: 'error', error: '测试未返回结果', items: []};
            if (lastSnapshot.state !== 'error') {
                lastTestAt = Date.now();
                if (typeof ctx.refreshUsage === 'function' && acc.id) {
                    // 仅刷新缓存展示；保存仍由编辑器统一落盘
                    void Promise.resolve(ctx.refreshUsage(String(acc.id))).catch(() => {});
                }
            }
        } catch (e) {
            if (disposed) return;
            lastSnapshot = {state: 'error', error: String((e as Error)?.message || e), items: []};
        } finally {
            testing = false;
        }
        if (!disposed) render();
    }

    function renderGroupOverview(): HTMLElement[] {
        const members = ctx.getGroupMembers();
        const out: HTMLElement[] = [];
        let enabledCount = 0;
        const rows: HTMLElement[] = [];
        for (const m of members) {
            const acc = ctx.getAccountById ? ctx.getAccountById(m.id) : null;
            const usage = acc ? normalizeUsageConfig(acc.usage) : normalizeUsageConfig(null);
            const enabled = usage.enabled === true;
            if (enabled) enabledCount++;
            const row = node('div', 'ue-usage-row');
            row.appendChild(avatarEl(m.name, m.id));
            const info = node('div', 'ue-row-info');
            info.appendChild(node('div', 'ue-row-name', m.name || '未命名账号'));
            const tplLabel = (USAGE_TEMPLATE_LABELS as Record<string, string>)[usage.template] || usage.template;
            const interval = Number(usage.autoIntervalMin) > 0 ? '每 ' + usage.autoIntervalMin + ' 分钟' : '手动查询';
            info.appendChild(node('div', 'ue-row-sub', enabled ? tplLabel + ' · ' + interval : '未配置用量查询'));
            row.appendChild(info);
            if (enabled) {
                const snap = ctx.peekUsage ? ctx.peekUsage(m.id) : null;
                const first = snap && snap.state !== 'error' && Array.isArray(snap.items) ? snap.items[0] : null;
                if (first) {
                    const pct = itemPct(first);
                    const mini = node('div');
                    mini.style.cssText = 'width:132px;flex:none;text-align:right;font-size:11.5px;color:var(--text-heading,#1b1f24);font-variant-numeric:tabular-nums;';
                    mini.textContent = usageItemText(first) + (pct != null ? ' · ' + Math.round(pct) + '%' : '');
                    row.appendChild(mini);
                } else {
                    row.appendChild(node('span', 'ue-state-chip on', '已启用'));
                }
            } else {
                row.appendChild(node('span', 'ue-state-chip', '未启用'));
            }
            const btn = createButton({
                label: enabled ? '配置' : '去配置', size: 'sm',
                className: enabled ? '' : 'ue-btn-soft',
                onClick: () => ctx.openMemberUsage(m.id),
            });
            row.appendChild(btn);
            rows.push(row);
        }
        const summary = node('div', 'ue-overview-summary');
        summary.appendChild(node('div', 'ue-ov-num', enabledCount + ' / ' + members.length));
        const sumText = node('div');
        sumText.append(node('div', 'ue-card-title', '位成员已启用查询'), node('div', 'ue-hint', '点「去配置 / 配置」进入该成员的用量设置'));
        summary.appendChild(sumText);
        out.push(summary);
        if (!rows.length) out.push(node('div', 'ue-empty', '分组内还没有成员'));
        else for (const row of rows) out.push(row);
        const callout = node('div', 'ue-callout');
        callout.append(iconSpan('info', 14, 'ue-callout-ic'), node('div', undefined, '用量配置属于账号而不是分组：轮换到哪个成员就查哪个成员的额度，切换成员不会共用查询密钥与登录态。'));
        out.push(callout);
        return out;
    }

    function render(): void {
        if (disposed) return;
        const token = ++renderToken;
        host.replaceChildren();
        const overview = ctx.isGroupOverview();
        const head = node('div', 'ue-sec-head');
        head.appendChild(node('span', 'ue-sec-title', overview ? '用量查询' : '用量查询'));
        const descText = overview
            ? '分组内成员用量配置总览；额度仍按账号各自维护，分组本身没有独立额度'
            : '配置该账号的额度查询；结果显示在账号卡与输入框状态栏';
        head.appendChild(node('span', 'ue-sec-desc', descText));
        host.appendChild(head);
        const scroll = node('div', 'ue-scroll');
        host.appendChild(scroll);
        if (overview) {
            for (const el of renderGroupOverview()) scroll.appendChild(el);
            return;
        }
        const acc = ctx.getAccount();
        if (!acc) {
            scroll.appendChild(node('div', 'ue-empty', '请选择账号'));
            return;
        }
        for (const el of renderAccountUsage(acc)) scroll.appendChild(el);
        void token;
    }

    return {render};
}

