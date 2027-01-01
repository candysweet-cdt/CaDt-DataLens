// p5-settings-pages-fixture.ts：P5 Batch 4 独立设置 AI 页面 / 存储防护与计划清理真 DOM 夹具。
// 只用合成配置、假后端、假危险动作；不连 Wails、不读写真实用户配置/密钥、不执行真实清理/还原。
import {installModalStack} from '../../src/core/ui/public.ts';
import {createVoiceInputSettings, voiceInputPreferences} from '../../src/settings/panes/voice-input-settings.ts';
import {createStandaloneAIPagesHost} from '../../src/settings/runtime/ai-settings-pages.ts';
import {createSettingsPaneWipeguard} from '../../src/settings/panes/settings-pane-wipeguard.ts';
import {createSettingsPanePlanCleanup} from '../../src/settings/panes/settings-pane-plan-cleanup.ts';
import * as planCleanupCore from '../../src/core/settings/plan-cleanup.ts';
import {catalogSourceKey} from '../../src/core/ai-settings/model-catalog-sync.ts';

type Check = (value: unknown, label: string) => void;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

function makeBackend(initialText: string) {
    let diskText = initialText;
    let writes = 0;
    let failNext = false;
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let catalogText = '';
    let catalogV2Text = '';
    let pendingV2Text = '';
    let catalogFetchedAt = 0;
    let catalogFail = false;
    let catalogSyncGate: ReturnType<typeof deferred<void>> | null = null;
    const syncCalls: string[] = [];
    const backend = {
        AIConfigRead: async () => diskText,
        AIConfigWrite: async () => { throw Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            writes++;
            if (gate) await gate.promise;
            if (failNext) throw Error('synthetic AI config write denied');
            if (diskText !== String(base == null ? '' : base)) return {written: false, current: diskText};
            diskText = String(data || '');
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'synthetic-sealed-backup',
        AIModelCatalogCached: async () => ({text: catalogText, fetchedAt: catalogFetchedAt}),
        AIModelCatalogCachedV2: async () => ({text: catalogV2Text, fetchedAt: catalogFetchedAt, revision: 0}),
        AIModelCatalogSync: async (url: string) => {
            syncCalls.push(url);
            if (catalogSyncGate) await catalogSyncGate.promise;
            if (catalogFail) throw Error('synthetic catalog sync denied');
            catalogText = JSON.stringify({version: 'probe-9', models: [{id: 'm-sync-1'}, {id: 'm-sync-2'}]});
            catalogFetchedAt = 1700000100;
            return {text: catalogText, fetchedAt: catalogFetchedAt};
        },
        // 默认源现在走 v2 同步：FetchV2 返回一次性票据 + 合法 v2 原文，CommitV2 只接受该票据。
        AIModelCatalogFetchV2: async (url: string) => {
            syncCalls.push(url);
            if (catalogSyncGate) await catalogSyncGate.promise;
            if (catalogFail) throw Error('synthetic catalog sync denied');
            pendingV2Text = JSON.stringify({
                schemaVersion: 2,
                revision: 9,
                source: 'probe-9',
                profiles: {p: {openai: {effort: ['low', 'high'], off: 'thinking.disabled'}}},
                models: [
                    {id: 'm-sync-1', profile: 'p', limits: {context: 8192, output: 1024}},
                    {id: 'm-sync-2', profile: 'p', limits: {context: 8192, output: 1024}},
                ],
            });
            return {ticket: 'ticket-probe-9', text: pendingV2Text, sourceKey: catalogSourceKey(url), revision: 9};
        },
        AIModelCatalogCommitV2: async (ticket: string) => {
            if (ticket !== 'ticket-probe-9' || !pendingV2Text) throw Error('invalid catalog ticket');
            catalogV2Text = pendingV2Text;
            catalogFetchedAt = 1700000100;
            return {text: catalogV2Text, fetchedAt: catalogFetchedAt, revision: 9};
        },
        GetDataSource: async () => 'gitee',
    };
    return {
        backend,
        disk: () => diskText,
        setDisk: (text: string) => { diskText = text; },
        writes: () => writes,
        fail(value: boolean) { failNext = value; },
        setGate(next: ReturnType<typeof deferred<void>> | null) { gate = next; },
        syncCalls: () => syncCalls,
        failCatalog(value: boolean) { catalogFail = value; },
        setCatalogSyncGate(next: ReturnType<typeof deferred<void>> | null) { catalogSyncGate = next; },
    };
}

function select(id: string, options: string[], cls = 'opt-select'): string {
    return '<select id="' + id + '" class="' + cls + '">' + options.map(v => '<option value="' + v + '">' + v + '</option>').join('') + '</select>';
}
function checkbox(id: string): string { return '<input type="checkbox" id="' + id + '">'; }
function numberInput(id: string): string { return '<input type="number" id="' + id + '">'; }
function button(id: string, label = 'x'): string { return '<button type="button" id="' + id + '">' + label + '</button>'; }

function fillPagesFixture() {
    document.body.innerHTML = ''
        + '<div id="settings-toast" class="hidden"></div>'
        + '<div class="settings-pane" data-pane="ai">'
        + select('ai-opt-display-mode', ['dock', 'fullscreen', 'float'])
        + checkbox('ai-opt-session-rail') + checkbox('ai-opt-show-usage') + checkbox('ai-opt-show-quota-pill')
        + '<input type="range" id="ai-opt-chatfont" min="10" max="32" step="1">' + numberInput('ai-opt-chatfont-val')
        + select('ai-opt-chatfont-en', ['follow']) + select('ai-opt-chatfont-cjk', ['follow']) + select('ai-opt-chatfont-code', ['follow'])
        + checkbox('ai-opt-show-thinking') + checkbox('ai-opt-always-collapse')
        + select('ai-opt-tool-chain-style', ['card', 'quote']) + checkbox('ai-opt-turn-meta-all')
        + checkbox('ai-opt-assistant-card') + checkbox('ai-opt-todos-expanded') + checkbox('ai-opt-inline-widgets')
        + '<div id="ai-opt-memory-path"></div>' + select('ai-opt-memory-mode', ['workspace', 'app'])
        + checkbox('ai-opt-autocompact') + checkbox('ai-opt-context-slim') + checkbox('ai-opt-cognition')
        + button('ai-opt-open-memory') + button('ai-opt-open-skills')
        + select('ai-opt-sendkey', ['enter', 'ctrl-enter']) + '<div id="ai-opt-long-paste-host"></div>'
        + select('ai-opt-output-lang', ['zh', 'en', 'auto'])
        + checkbox('ai-opt-auto-title') + checkbox('ai-opt-auto-title-refresh') + checkbox('ai-opt-suggest-next') + '<button id="ai-opt-view-style"></button>'
        + checkbox('ai-opt-auto-collapse-editor') + checkbox('ai-opt-expand-editor-on-tab')
        + checkbox('ai-opt-log-enabled') + '<span id="ai-opt-log-path"></span>' + button('ai-opt-open-logs')
        + checkbox('ai-opt-tool-exec-enabled') + select('ai-opt-tool-failure-max', ['0', '3', '5', '10', '20'])
        + '<span id="ai-opt-parallel-lite-read"></span><span id="ai-opt-parallel-scan"></span><span id="ai-opt-parallel-web"></span><span id="ai-opt-parallel-write"></span><span id="ai-opt-parallel-spawn"></span>'
        + numberInput('ai-opt-subagent-max') + numberInput('ai-opt-subagent-depth') + numberInput('ai-opt-subagent-rounds')
        + select('ai-opt-subagent-model', ['']) + '<span id="ai-opt-subagent-choices"></span>'
        + checkbox('ai-opt-notify-inapp') + button('ai-opt-notify-test') + checkbox('ai-opt-notify-system') + checkbox('ai-opt-notify-finish')
        + checkbox('ai-opt-notify-error') + checkbox('ai-opt-notify-ask') + checkbox('ai-opt-notify-approve') + checkbox('ai-opt-notify-sound')
        + select('ai-opt-idle-timeout', ['30', '300', '3600']) + select('ai-opt-ask-timeout', ['0', '300']) + select('ai-opt-ask-action', ['recommended', 'wait', 'abort', 'ai_decide'])
        + select('ai-opt-retry-max', ['0', '5', '10'])
        + checkbox('ai-opt-export-keys') + checkbox('ai-opt-export-persona') + button('ai-opt-export') + button('ai-opt-import')
        + '<div id="ai-clear-sessions-reason"></div><fieldset disabled><button type="button" id="ai-opt-clear-sessions">清空全部会话</button></fieldset>'
        + checkbox('ai-opt-voice-enabled') + checkbox('ai-opt-voice-waveform') + checkbox('ai-opt-voice-hold') + checkbox('ai-opt-voice-punctuation')
        + '<div id="ai-voice-source-controls"></div><div id="ai-voice-mcp-controls"></div>'
        + '</div>'
        + '<div class="settings-pane" data-pane="persona">'
        + '<input id="ai-persona-user-label">' + '<div id="ai-persona-name-hint"></div>' + '<input id="ai-persona-name">'
        + select('ai-persona-style', ['default', 'tangerine', 'professional', 'friendly'])
        + '<div id="ai-mascot-control"></div>'
        + '<span id="ai-persona-instructions-count"></span><textarea id="ai-persona-instructions"></textarea>'
        + '<span id="ai-persona-text-count"></span>' + button('ai-persona-text-load') + button('ai-persona-text-clear')
        + '<textarea id="ai-persona-text"></textarea>'
        + '<div id="ai-persona-memory-mode"></div>' + button('ai-persona-memory-open') + '<pre id="ai-persona-memory-preview"></pre>'
        + button('ai-persona-reset')
        + '</div>'
        + '<div class="settings-pane" data-pane="context">'
        + select('ai-opt-prompt', []) + button('ai-opt-prompt-default') + '<textarea id="ai-opt-prompt-text"></textarea>'
        + button('ai-opt-prompt-save') + button('ai-opt-prompt-new') + button('ai-opt-prompt-del')
        + checkbox('ai-opt-inject-root') + checkbox('ai-opt-inject-active') + checkbox('ai-opt-inject-caret') + checkbox('ai-opt-inject-viewport')
        + checkbox('ai-opt-inject-openfiles') + checkbox('ai-opt-inject-time') + checkbox('ai-opt-inject-agents')
        + numberInput('ai-opt-agents-budget') + checkbox('ai-opt-inject-memory') + checkbox('ai-opt-inject-skills') + numberInput('ai-opt-skill-index-max')
        + checkbox('ai-opt-inject-prefs') + checkbox('ai-opt-inject-persona') + checkbox('ai-opt-inject-envvars')
        + '<div id="ai-opt-inject-preview"></div><div id="ai-opt-inject-preview-project"></div><div id="ai-opt-inject-preview-persona"></div><div id="ai-opt-inject-preview-env"></div>'
        + '<div id="ai-opt-inject-preview-sample"></div><div id="ai-opt-inject-preview-project-sample"></div><div id="ai-opt-inject-preview-persona-sample"></div><div id="ai-opt-inject-preview-env-sample"></div>'
        + '</div>'
        + '<div class="settings-pane" data-pane="models">'
        + button('ai-model-create-group') + button('ai-model-create') + select('ai-opt-preset', ['']) + button('ai-opt-preset-add')
        + '<div id="ai-model-list"></div>'
        + '<div id="ai-opt-helper-per-task-host"></div>' + '<div id="ai-helper-unified-row">' + select('ai-opt-helper-model', ['']) + '</div>'
        + '<div id="ai-helper-row-title"><div id="ai-opt-helper-model-title-host"></div></div>'
        + '<div id="ai-helper-row-summary"><div id="ai-opt-helper-model-summary-host"></div></div>'
        + '<div id="ai-helper-row-suggest"><div id="ai-opt-helper-model-suggest-host"></div></div>'
        + '<div id="ai-catalog-status"></div>' + button('ai-catalog-sync') + checkbox('ai-catalog-auto') + '<input id="ai-catalog-url">'
        + button('ai-model-export') + button('ai-model-import')
        + '</div>'
        + '<div class="settings-pane" data-pane="permissions">'
        + checkbox('ai-opt-auto-classifier') + select('ai-opt-classifier-model', [''])
        + select('ai-opt-default-scope', ['read', 'edit', 'auto', 'full']) + '<span id="ai-default-desktop-install"></span>' + checkbox('ai-opt-default-desktop')
        + '<div id="ai-opt-perm-table"></div>' + select('ai-opt-perm-add-kind', ['command']) + select('ai-opt-perm-add-behavior', ['deny'])
        + '<input id="ai-opt-perm-add-pattern">' + button('ai-opt-perm-add-btn') + '<textarea id="ai-opt-perm-allow"></textarea><textarea id="ai-opt-perm-ask"></textarea><textarea id="ai-opt-perm-deny"></textarea>'
        + '<div id="ai-opt-perm-path"></div>' + button('ai-opt-perm-save') + button('ai-opt-perm-reload')
        + '<div id="ai-opt-sandbox-state"></div>' + button('ai-opt-sandbox-scan') + button('ai-opt-sandbox-revoke')
        + '<div id="ai-opt-approved"></div>' + button('ai-opt-approved-clear')
        + '<div id="turn-review-capture-slot"></div><div id="turn-review-history-slot"></div><div id="turn-review-max-slot"></div><div id="turn-review-days-slot"></div><div id="turn-review-clear-slot"></div>'
        + checkbox('ai-opt-worklog') + checkbox('ai-opt-app-control')
        + '<div id="ai-opt-perm-session"></div><fieldset disabled><button type="button" id="ai-opt-perm-session-clear">清除本会话授权</button></fieldset><div id="ai-opt-perm-log"></div>'
        + button('ai-opt-local-refresh') + select('ai-opt-local-linear', ['builtin', 'off']) + select('ai-opt-local-semantic', ['']) + select('ai-opt-local-strictness', ['loose', 'standard', 'strict'])
        + checkbox('ai-opt-local-personalize') + '<span id="ai-opt-local-status"></span>' + button('ai-opt-local-market')
        + '<input id="ai-opt-local-test">' + '<div id="ai-opt-local-test-result"></div>'
        + button('ai-opt-local-reset') + button('ai-opt-local-clear') + button('ai-opt-local-export')
        + '</div>'
        + modalEditorFixture();
}

function modalEditorFixture(): string {
    const modalities = ['text', 'image', 'video', 'audio']
        .map(m => '<label><input type="checkbox" data-modality="' + m + '">' + m + '</label>').join('');
    return ''
        + '<div id="dlg-model-editor-mask" class="ai-model-editor-mask hidden"></div>'
        + '<div id="dlg-model-editor" class="dialog ai-model-editor hidden" role="dialog" aria-label="模型账号配置">'
        + '<div class="dialog-head"><div class="me-head-left"><span class="dialog-title" id="dlg-model-title">新建模型账号</span>'
        + '<div id="ai-model-view-seg-host"></div></div>'
        + '<button type="button" id="ai-model-editor-close">x</button></div>'
        + '<div class="dialog-body ai-model-editor-body">'
        + '<div id="me-account-view" hidden>'
        + '<span id="ai-opt-account-count">0</span><div id="ai-account-search-host"></div>'
        + '<div id="ai-opt-supplier-list"></div><div id="ai-account-new-host"></div><div id="ai-goto-models-host"></div>'
        + '<div id="ai-opt-account-fields">'
        + '<input id="ai-opt-name" class="mcfg-input">'
        + '<select id="ai-opt-provider" class="mcfg-select"><option value="openai">openai</option><option value="anthropic">anthropic</option><option value="responses">responses</option></select>'
        + '<input type="range" id="ai-opt-temp" min="0" max="2" step="0.1" value="0.7"><span id="ai-opt-temp-val"></span>'
        + '<span id="ai-opt-temp-na" hidden></span>'
        + '<input id="ai-opt-baseurl" class="mcfg-input"><button type="button" id="ai-opt-baseurl-tip"></button>'
        + '<input type="checkbox" id="ai-opt-fullurl">'
        + '<input id="ai-opt-apikey" type="password" class="mcfg-input"><div id="ai-key-copy-host"></div>'
        + '<button type="button" id="ai-opt-key-toggle">显示</button>'
        + '<button type="button" id="ai-opt-test">测试连接</button><div id="ai-opt-models-acct-host"></div><span id="ai-opt-status">未测试</span>'
        + '<select id="ai-opt-proxy" class="mcfg-select"><option value="system">system</option><option value="direct">direct</option><option value="custom">custom</option></select>'
        + '<input id="ai-opt-proxy-url" class="mcfg-input">'
        + '<textarea id="ai-opt-headers" class="mcfg-input mcfg-textarea"></textarea>'
        + '<textarea id="ai-opt-extrabody" class="mcfg-input mcfg-textarea"></textarea>'
        + '<div id="ai-opt-sysinject-host"></div>'
        + '</div></div>'
        + '<div id="me-models-view">'
        + '<span id="ai-opt-model-count">1</span>'
        + '<div id="ai-opt-models-toolbar"><button type="button" id="ai-opt-models">拉取模型列表</button>'
        + '<button type="button" id="ai-opt-entry-add">新增模型</button></div>'
        + '<div id="ai-opt-group-toolbar-note" hidden>只读</div>'
        + '<div id="ai-model-search-host"></div><div id="ai-opt-entries" class="me-list"></div>'
        + '<div id="ai-opt-group-note" hidden>模型清单由账号分组 <strong id="ai-opt-group-name"></strong> 维护</div>'
        + '<span id="ai-opt-detail-default-tag" hidden>默认</span><span id="ai-opt-detail-sub"></span><div id="ai-opt-detail-actions-host"></div>'
        + '<fieldset id="ai-opt-model-fields-fs"><section id="ai-opt-model-card" class="mcfg-card">'
        + '<input id="ai-opt-model" class="mcfg-input">'
        + '<button type="button" id="ai-opt-catalog-fill" class="hidden"></button>'
        + '<input id="ai-opt-context" class="mcfg-input mcfg-input-sm"><span id="ai-opt-context-human"></span>'
        + '<input id="ai-opt-maxtokens" class="mcfg-input mcfg-input-sm"><span id="ai-opt-maxtokens-human"></span>'
        + '<input id="ai-opt-rpm" class="mcfg-input mcfg-input-sm">'
        + '<div id="ai-opt-modalities">' + modalities + '</div>'
        + '<div id="ai-opt-reasoning-group" hidden><span id="ai-opt-effort-meta"></span><div id="ai-opt-effort-seg-host"></div>'
        + '<div id="ai-opt-reasoning-select-wrap"><select id="ai-opt-reasoning" class="mcfg-select"><option value="">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></div></div>'
        + '<div id="ai-opt-mode-note-grid"><div id="ai-opt-reasoning-mode-group" hidden><div id="ai-opt-reasoning-mode-host"></div></div>'
        + '<div id="ai-opt-note-cell"><input id="ai-opt-note" class="mcfg-input"></div></div>'
        + '<div id="ai-opt-reasoning-custom-group" class="hidden"><div id="ai-opt-reasoning-custom-host"></div><span id="ai-opt-reasoning-custom-hint"></span></div>'
        + '<div id="ai-opt-thinking-group" hidden><span id="ai-opt-thinking-label"></span><input type="checkbox" id="ai-opt-thinking"><span id="ai-opt-budget-note"></span><input type="number" id="ai-opt-budget"><span id="ai-opt-budget-unit"></span><span id="ai-opt-thinking-hint"></span></div>'
        + '</section></fieldset></div>'
        + '<div id="ai-opt-dir" hidden></div>'
        + '</div>'
        + '<div class="dialog-footer"><div id="ai-dir-open-host"></div><button type="button" id="ai-model-editor-cancel">取消</button>'
        + '<button type="button" id="ai-model-editor-save">保存</button></div>'
        + '</div>';
}

function seedConfig() {
    return JSON.stringify({
        profiles: [{
            id: 'acct1', name: '合成账号', provider: 'openai', baseURL: 'https://secret.example/v1',
            apiKey: 'sk-synthetic-secret-9001', extraHeaders: {Authorization: 'Bearer synthetic-header'},
            models: [{id: 'm1', model: '合成模型A'}],
        }, {
            id: 'acct2', name: '组内账号', provider: 'openai', groupId: 'g1',
            apiKey: 'sk-synthetic-group-9002', models: [],
        }],
        profileGroups: [{id: 'g1', name: '分组甲', models: [{id: 'gm1', model: '分组模型乙'}]}],
        persona: {userLabel: '原称呼', assistantName: {custom: ''}, replyStyle: 'professional', personaText: '旧人设', customInstructions: '旧指令'},
        prompts: [{id: 'custom1', name: '自定义模板', content: '自定义正文', builtin: false}],
        defaultScope: 'read', defaultScopeExplicit: true, autoClassifier: true,
        approvedPaths: ['D:/approved/path'],
        helperModel: '', turnReview: {capture: false, history: true, maxTurns: 50, days: 14},
        unknownKeep: {a: 1}, preferences: [],
    });
}

function defaultSettings() {
    return {
        aiInjectRoot: true, aiInjectAgentsMd: false, aiAgentsBudgetKb: 64,
        aiCatalogAutoSync: false, aiCatalogURL: '', aiShowQuotaPill: false,
        aiChatFont: 15, aiSessionRail: true, aiShowUsage: true, aiShowThinking: true,
        aiToolChainStyle: 'card', aiSendKey: 'enter',
    } as Record<string, any>;
}

const change = (el: Element) => el.dispatchEvent(new Event('change', {bubbles: true}));
const input = (el: Element) => el.dispatchEvent(new Event('input', {bubbles: true}));
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

export async function verifyAIPagesPersonaAndContext(check: Check) {
    installModalStack(window);
    fillPagesFixture();
    const flashes: Array<[string, boolean]> = [];
    const made = makeBackend(seedConfig());
    const settings = defaultSettings();
    let applies = 0;
    const host = createStandaloneAIPagesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getSettings: () => settings,
        applySettings: () => { applies++; },
        now: () => 5000,
        id: (() => { let n = 0; return (prefix: string) => prefix + (++n); })(),
    });
    await host.open('persona');
    el<HTMLButtonElement>('ai-opt-view-style').click();
    check(document.body.textContent!.includes('本机样本'), '应能查看表达习惯');
    const closeProfile = Array.from(document.querySelectorAll('button')).find(b => b.textContent === '关闭' && b.closest('[role="dialog"]'));
    check(!!closeProfile, '表达习惯应能关闭');
    closeProfile?.click();
    await tick(5);
    check(el<HTMLInputElement>('ai-persona-user-label').value === '原称呼', '个性化页应读回已有称呼');
    check(el<HTMLSelectElement>('ai-persona-style').value === 'professional', '个性化页应读回已有回复风格');
    check(el<HTMLTextAreaElement>('ai-persona-text').value === '旧人设', '个性化页应读回已有入设正文');
    const view = host.store().getPageConfig();
    const keys = Object.keys(view);
    check(keys.includes('persona') && keys.includes('prompts') && keys.includes('defaultScope'), '页面视图暴露白名单字段');
    check(!keys.includes('profiles') && !keys.includes('apiKey'), '页面视图不得暴露 profiles / apiKey');
    check(!JSON.stringify(view).includes('sk-synthetic-secret-9001'), '视图序列化不含合成密钥');
    check(!document.body.innerHTML.includes('sk-synthetic-secret-9001'), '页面 DOM 不含合成密钥');
    check(!document.body.innerHTML.includes('created by synthetic'), '页面 DOM 不含伪造标记');

    // 读-改-存：称呼 + 风格；CAS 写盘保留账号密钥与未知字段。
    const label = el<HTMLInputElement>('ai-persona-user-label');
    label.value = '新称呼';
    input(label);
    change(label);
    await tick(30);
    check(made.writes() === 1, '修改称呼应经一次 CAS 写盘');
    const after1 = JSON.parse(made.disk());
    check(after1.persona.userLabel === '新称呼', '落盘应包含新称呼');
    check(after1.persona.replyStyle === 'professional' && after1.persona.personaText === '旧人设', '未改字段应保持原值');
    check(after1.profiles?.[0]?.apiKey === 'sk-synthetic-secret-9001', '写回应保留原账号密钥（不回写/不泄露）');
    check(after1.unknownKeep?.a === 1, '未知字段应原样保留');
    check(!JSON.stringify(flashes).includes('sk-synthetic-secret-9001'), '可见提示不得出现合成密钥');

    const style = el<HTMLSelectElement>('ai-persona-style');
    style.value = 'tangerine';
    change(style);
    await tick(30);
    check(JSON.parse(made.disk()).persona.replyStyle === 'tangerine', '回复风格应落盘');
    const mascot = el<HTMLSelectElement>('ai-persona-mascot');
    check(mascot.value === 'natural', '缺省陪伴程度为自然');
    mascot.value = 'lively';
    change(mascot);
    await tick(30);
    check(JSON.parse(made.disk()).persona.mascotMode === 'lively', '陪伴程度应落盘');
    el<HTMLButtonElement>('ai-persona-text-load').click();
    await tick(30);
    check(JSON.parse(made.disk()).persona.personaText.includes('甜澄'), '载入甜澄人设应写入配置');
    el<HTMLButtonElement>('ai-persona-text-clear').click();
    await tick(30);
    check(JSON.parse(made.disk()).persona.personaText === '', '清空人设应写入空串');

    // 保存失败：保留内存修改，原值不被覆盖；重试按钮不改值也能落盘。
    made.fail(true);
    const name = el<HTMLInputElement>('ai-persona-name');
    name.value = '失败后保留的名字';
    input(name);
    change(name);
    await tick(30);
    const banner = document.getElementById('ai-pages-save-status') as HTMLElement | null;
    check(!!banner && !banner.hidden && banner.dataset.state === 'save-failed', '保存失败应显示重试横幅');
    check(host.store().failed(), '保存失败状态应可查询');
    check(JSON.parse(made.disk()).persona.assistantName.custom !== '失败后保留的名字', '失败时不得假装已落盘');
    check(el<HTMLInputElement>('ai-persona-name').value === '失败后保留的名字', '失败后保留用户输入在界面中');
    check(flashes.some(([m, error]) => error && m.includes('AI 配置保存失败')), '失败应有可见错误提示');
    const writesAtFail = made.writes();
    made.fail(false);
    const retry = document.getElementById('ai-pages-retry') as HTMLButtonElement | null;
    check(!!retry && !retry.disabled, '失败后重试按钮可用');
    retry!.click();
    await tick(30);
    check(made.writes() === writesAtFail + 1, '不改值重试应恰好再写一次');
    check(JSON.parse(made.disk()).persona.assistantName.custom === '失败后保留的名字', '重试成功应落盘最后修改');
    check(!host.store().failed() && !!banner && banner.hidden, '重试成功后失败态与横幅清除');

    // 上下文：模板读写、设默认、新建、删除内置保护、注入开关与预算。
    await host.open('context');
    await tick(5);
    const promptSelect = el<HTMLSelectElement>('ai-opt-prompt');
    const options = [...promptSelect.options].map(o => o.value);
    check(options.includes('builtin-default') && options.includes('custom1'), '模板下拉应含内置与已有自定义模板');
    promptSelect.value = 'custom1';
    change(promptSelect);
    check(el<HTMLTextAreaElement>('ai-opt-prompt-text').value === '自定义正文', '切换模板应显示对应正文');
    const promptText = el<HTMLTextAreaElement>('ai-opt-prompt-text');
    promptText.value = '更新后的模板正文';
    el<HTMLButtonElement>('ai-opt-prompt-save').click();
    await tick(30);
    check(JSON.parse(made.disk()).prompts.find((p: any) => p.id === 'custom1')?.content === '更新后的模板正文', '保存模板应落盘');
    el<HTMLButtonElement>('ai-opt-prompt-default').click();
    await tick(30);
    check(JSON.parse(made.disk()).activePromptId === 'custom1', '设为默认应写 activePromptId');
    promptSelect.value = 'builtin-default';
    change(promptSelect);
    check(el<HTMLButtonElement>('ai-opt-prompt-del').disabled === true, '内置模板删除按钮应禁用');
    promptSelect.value = 'custom1';
    change(promptSelect);
    el<HTMLButtonElement>('ai-opt-prompt-new').click();
    const nameField = document.getElementById('ai-prompt-name-dialog-input') as HTMLInputElement | null;
    check(!!nameField, '新建模板应打开命名对话框');
    nameField!.value = '新模板A';
    document.getElementById('ai-prompt-dialog-ok')!.click();
    await tick(30);
    const parsedPrompts = JSON.parse(made.disk());
    const created = parsedPrompts.prompts.find((p: any) => p.name === '新模板A');
    check(!!created && parsedPrompts.activePromptId === created.id, '新建模板应加入清单并设为当前');
    const injectRoot = el<HTMLInputElement>('ai-opt-inject-root');
    injectRoot.checked = false;
    change(injectRoot);
    check(settings.aiInjectRoot === false && applies >= 1, '上下文注入开关应写入设置快照并经既有 applySettings 落盘/广播');
    const budget = el<HTMLInputElement>('ai-opt-agents-budget');
    budget.value = '999';
    change(budget);
    check(settings.aiAgentsBudgetKb === 512, 'AGENTS 预算应钳到 512');
    const skill = el<HTMLInputElement>('ai-opt-skill-index-max');
    skill.value = '42';
    change(skill);
    await tick(30);
    check(JSON.parse(made.disk()).skillIndexMaxUser === 42, '技能索引上限应落盘');
    check((document.getElementById('ai-opt-inject-preview')?.textContent || '').includes('来源窗口查看注入预览'), '注入预览改为委托来源窗口并说明边界');
    const previewOpen = document.getElementById('ai-opt-inject-preview-open');
    check(!!previewOpen && (previewOpen as HTMLButtonElement).dataset.tip?.includes('委托来源编辑窗口'), '注入预览提供来源窗口委托入口');

    // 跨窗冲突：磁盘被另一窗口修改后本窗保存应合并两边改动。
    const external = JSON.parse(made.disk());
    external.theirsField = {changed: true};
    made.setDisk(JSON.stringify(external));
    skill.value = '43';
    change(skill);
    await tick(40);
    const merged = JSON.parse(made.disk());
    check(merged.theirsField?.changed === true, 'CAS 冲突合并应保留另一窗口新增字段');
    check(merged.skillIndexMaxUser === 43, 'CAS 冲突合并应保留本窗口修改');
    check(merged.profiles?.[0]?.apiKey === 'sk-synthetic-secret-9001', '冲突合并不得丢失账号密钥');

    // 重开：新宿主实例读回已保存内容，且读取不触发写盘。
    const writesBeforeReopen = made.writes();
    host.dispose();
    fillPagesFixture();
    const host2 = createStandaloneAIPagesHost({
        backend: made.backend, flash: () => {}, getSettings: () => settings, applySettings: () => {},
    });
    await host2.open('persona');
    await tick(10);
    check(el<HTMLInputElement>('ai-persona-user-label').value === '新称呼', '重开应读回已保存称呼');
    check(el<HTMLInputElement>('ai-persona-name').value === '失败后保留的名字', '重开应读回失败重试后保存的名字');
    check(el<HTMLSelectElement>('ai-persona-mascot').value === 'lively', '重开应读回陪伴程度');
    check(made.writes() === writesBeforeReopen, '重开读取不得触发写盘');
    host2.dispose();
}

export async function verifyAIPagesModelsPermissionsAndGuards(check: Check) {
    installModalStack(window);
    fillPagesFixture();
    const flashes: Array<[string, boolean]> = [];
    const made = makeBackend(seedConfig());
    const settings = defaultSettings();
    let applies = 0;
    let host = createStandaloneAIPagesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getSettings: () => settings,
        applySettings: () => { applies++; },
    });

    await host.open('models');
    await tick(5);
    const listText = document.getElementById('ai-model-list')?.textContent || '';
    check(listText.includes('合成账号') && listText.includes('1 个模型'), '模型页应展示脱敏账号摘要');
    check(listText.includes('Key 已配置'), '模型页只显示密钥是否已配置');
    check(!listText.includes('sk-synthetic-secret-9001') && !listText.includes('secret.example') && !listText.includes('Bearer'), '账号摘要不得泄露密钥/地址/请求头');
    const helper = el<HTMLSelectElement>('ai-opt-helper-model');
    check([...helper.options].some(o => o.value === 'acct1|m1'), '辅助任务模型应列出可用模型 ref');
    helper.value = 'acct1|m1';
    change(helper);
    await tick(30);
    check(JSON.parse(made.disk()).helperModel === 'acct1|m1', '辅助任务模型应落盘');
    const perTaskBox = el<HTMLInputElement>('ai-opt-helper-per-task');
    perTaskBox.checked = true;
    change(perTaskBox);
    await tick(30);
    const perTaskSaved = JSON.parse(made.disk());
    check(perTaskSaved.helperPerTask === true, '逐个配置开关应落盘');
    check(perTaskSaved.helperTaskModels?.title === 'acct1|m1' && perTaskSaved.helperTaskModels?.suggest === 'acct1|m1',
        '打开逐个配置时标题和输入建议应继承统一模型');
    check(perTaskSaved.helperTaskModels?.summary === '' && el<HTMLSelectElement>('ai-opt-helper-model-summary').value === '',
        '摘要下拉框和落盘值均应默认跟随会话模型');
    check(el('ai-helper-unified-row').classList.contains('hidden') && !el('ai-helper-row-title').classList.contains('hidden'),
        '逐个配置开启后隐藏统一模型行、展示任务行');
    const titleSel = el<HTMLSelectElement>('ai-opt-helper-model-title');
    titleSel.value = '';
    change(titleSel);
    await tick(30);
    const perTaskEdited = JSON.parse(made.disk());
    check(perTaskEdited.helperTaskModels?.title === '' && perTaskEdited.helperTaskModels?.summary === '' && perTaskEdited.helperTaskModels?.suggest === 'acct1|m1',
        '单项辅助模型可单独改为跟随会话模型且不影响其它项');
    perTaskBox.checked = false;
    change(perTaskBox);
    await tick(30);
    const unifiedBack = JSON.parse(made.disk());
    check(unifiedBack.helperPerTask === false && unifiedBack.helperModel === 'acct1|m1' && !el('ai-helper-unified-row').classList.contains('hidden'),
        '关闭逐个配置后回到统一模型且原统一模型不丢');
    await host.open('ai');
    await tick(5);
    const quotaInAi = el<HTMLInputElement>('ai-opt-show-quota-pill');
    check(quotaInAi.checked === (settings.aiShowQuotaPill === true), 'AI 页渲染应同步额度胶囊开关状态');
    await host.open('models');
    await tick(5);
    host.store().getPageConfig().helperModel = 'acct1|nope';
    await host.store().save();
    await tick(20);
    check(JSON.parse(made.disk()).helperModel === '', '不存在的模型引用应被清空回默认');
    const quota = el<HTMLInputElement>('ai-opt-show-quota-pill');
    quota.checked = true;
    change(quota);
    check(settings.aiShowQuotaPill === true && applies >= 1, '额度胶囊开关应写入设置快照');
    const catalogAuto = el<HTMLInputElement>('ai-catalog-auto');
    catalogAuto.checked = true;
    change(catalogAuto);
    check(settings.aiCatalogAutoSync === true, '配置表自动同步开关应写入设置快照');
    const catalogUrl = el<HTMLInputElement>('ai-catalog-url');
    catalogUrl.value = ' https://catalog.example/catalog.json ';
    change(catalogUrl);
    check(settings.aiCatalogURL === 'https://catalog.example/catalog.json', '同步地址应 trim 后写入设置快照');
    for (const id of ['ai-opt-preset', 'ai-opt-preset-add', 'ai-model-export', 'ai-model-import']) {
        const control = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLButtonElement;
        check(control.disabled === true, '模型页未接控件应禁用：' + id);
        check((control.dataset.tip || '').length > 0, '模型页禁用控件应解释原因：' + id);
    }
    const groupBtn = el<HTMLButtonElement>('ai-model-create-group');
    check(groupBtn.disabled === false && (groupBtn.dataset.tip || '').includes('新建账号分组'), '账号分组新建入口应可用并说明边界');
    groupBtn.click();
    await tick(10);
    check(!!document.getElementById('ai-group-name'), '账号分组编辑器应打开');
    const groupCancel = document.getElementById('ai-group-cancel') as HTMLButtonElement | null;
    if (groupCancel) groupCancel.click();
    await tick(10);
    check(!document.getElementById('ai-group-name'), '取消应关闭账号分组编辑器');
    const createBtn = el<HTMLButtonElement>('ai-model-create');
    const syncBtn = el<HTMLButtonElement>('ai-catalog-sync');
    check(createBtn.disabled === false, '新建模型账号应可用');
    check(syncBtn.disabled === false, '同步模型配置表应可用');

    // 目录同步：本地缓存为空 → 手动同步成功 → 自定义地址 / 失败保留旧缓存 / 单飞防重复点击。
    await tick(10);
    check((document.getElementById('ai-catalog-status')?.textContent || '').includes('尚未同步'), '无缓存时应显示尚未同步');
    settings.aiCatalogURL = '';
    syncBtn.click();
    await tick(30);
    check(made.syncCalls().length === 1 && made.syncCalls()[0].includes('gitee.com'), '同步应使用默认远端地址');
    check((document.getElementById('ai-catalog-status')?.textContent || '').includes('revision 9') &&
        (document.getElementById('ai-catalog-status')?.textContent || '').includes('2 个模型'), '同步成功应显示版本与模型数');
    check(flashes.some(([m, error]) => !error && m.includes('模型配置表 v2 已同步')), '同步成功应有可见提示');
    settings.aiCatalogURL = 'https://custom.example/catalog.json';
    made.failCatalog(true);
    syncBtn.click();
    await tick(30);
    check(made.syncCalls().length === 2 && made.syncCalls()[1] === 'https://custom.example/catalog.json', '自定义同步地址应传给后端');
    check((document.getElementById('ai-catalog-status')?.textContent || '').includes('同步失败'), '同步失败应显示失败状态');
    check(flashes.some(([m, error]) => error && m.includes('同步模型配置表失败')), '同步失败应有可见错误提示');
    made.failCatalog(false);
    settings.aiCatalogURL = '';
    const catalogGate = deferred<void>();
    made.setCatalogSyncGate(catalogGate);
    const beforeBurst = made.syncCalls().length;
    syncBtn.click();
    syncBtn.click();
    await tick(10);
    check(made.syncCalls().length === beforeBurst + 1, '同步进行中重复点击不应重复请求');
    catalogGate.resolve();
    made.setCatalogSyncGate(null);
    await tick(30);
    check(made.syncCalls().length === beforeBurst + 1, '单飞释放后同步结束');
    check((document.getElementById('ai-catalog-status')?.textContent || '').includes('已同步'), '重试同步成功后恢复成功状态');

    // 账号与密钥编辑（复用主窗口 #dlg-model-editor 丰富弹层）：新建 → 保存落盘 → 密钥不回显/不进 DOM/不进提示 → 编辑留空保留原密钥 → 清除密钥。
    const newKey = 'sk-synthetic-new-9101';
    const setInput = (id: string, value: string) => {
        const node = el<HTMLInputElement>(id);
        node.value = value;
        input(node);
    };
    createBtn.click();
    await tick(5);
    check(!!document.getElementById('ai-opt-name'), '新建账号应打开完整模型账号编辑器');
    check(!document.getElementById('dlg-model-editor')!.classList.contains('hidden'), '模型账号编辑器弹层应可见');
    check(document.getElementById('ai-opt-apikey')?.getAttribute('type') === 'password', '密钥输入必须为密码框');
    setInput('ai-opt-name', '新合成账号');
    const providerSel = el<HTMLSelectElement>('ai-opt-provider');
    providerSel.value = 'anthropic';
    change(providerSel);
    setInput('ai-opt-baseurl', 'https://new-synthetic.example/v1');
    setInput('ai-opt-apikey', newKey);
    setInput('ai-opt-model', 'model-x');
    el<HTMLButtonElement>('ai-opt-entry-add').click();
    setInput('ai-opt-model', 'model-y');
    el<HTMLButtonElement>('ai-opt-entry-add').click();
    setInput('ai-opt-model', 'model-x');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(40);
    let diskProfiles = JSON.parse(made.disk()).profiles as any[];
    const createdAcct = diskProfiles.find(p => p.name === '新合成账号');
    check(!!createdAcct, '新建账号应落盘');
    check(createdAcct.provider === 'anthropic' && createdAcct.baseURL === 'https://new-synthetic.example/v1', '新建账号字段应写入');
    check(createdAcct.apiKey === newKey, '新密钥应单向写入配置');
    check(createdAcct.models.length === 2 && createdAcct.models[0].model === 'model-x' && createdAcct.models[1].model === 'model-y', '模型条目应去重保序写入');
    check(createdAcct.models[0].contextWindow > 0 && createdAcct.models[0].modalities?.text === true, '模型条目应带完整默认窗口与输入能力');
    check(JSON.parse(made.disk()).activeProfileId === createdAcct.id, '新建账号应成为当前账号');
    check(!document.body.innerHTML.includes(newKey), '页面 DOM 不得包含新密钥');
    check(!JSON.stringify(flashes).includes(newKey), '提示不得包含新密钥');
    check(document.getElementById('dlg-model-editor')!.classList.contains('hidden'), '保存成功后应关闭编辑器');
    await tick(10);
    const listAfterCreate = document.getElementById('ai-model-list')?.textContent || '';
    check(listAfterCreate.includes('新合成账号') && listAfterCreate.includes('2 个模型') &&
        listAfterCreate.includes('Key 已配置'), '列表应显示新建账号摘要');
    check(!listAfterCreate.includes(newKey), '账号摘要不得包含密钥');

    // 编辑：密钥回填到密码框（可复制，眼睛切换明文）；模型行点选只切右侧条目，星标才改默认。
    el<HTMLButtonElement>('ai-model-edit-' + createdAcct.id).click();
    await tick(10);
    check(el<HTMLInputElement>('ai-opt-apikey').value === newKey, '编辑时密钥框应回填已保存密钥');
    check(el<HTMLInputElement>('ai-opt-apikey').type === 'password', '密钥框默认密码掩码');
    check(!document.getElementById('ai-opt-clearkey') && !document.getElementById('ai-opt-clearkey-row'), '不应再出现清除密钥勾选框');
    el<HTMLElement>('ai-opt-key-toggle').click();
    check(el<HTMLInputElement>('ai-opt-apikey').type === 'text' && el<HTMLInputElement>('ai-opt-apikey').value === newKey, '眼睛按钮应切换明文');
    el<HTMLElement>('ai-opt-key-toggle').click();
    const rows = [...document.querySelectorAll<HTMLElement>('#ai-opt-entries .me-ml-row')];
    check(rows.length === 2, '编辑时应回填左侧模型行列表');
    const firstRowId = rows[0].dataset.modelId || '';
    rows[1].querySelector<HTMLButtonElement>('.me-ml-main')!.click();
    check(el<HTMLInputElement>('ai-opt-model').value === 'model-y', '点击模型行应切换右侧正在编辑的模型');
    check(el<HTMLElement>('ai-opt-detail-default-tag').hidden === true, '点选第二行不改变默认模型标记');
    rows[1].querySelector<HTMLButtonElement>('.me-ml-star')!.click();
    check(el<HTMLElement>('ai-opt-detail-default-tag').hidden === false, '点星标后当前选中行成为默认模型');
    check(JSON.parse(made.disk()).profiles.find((p: any) => p.id === createdAcct.id).lastModelId === firstRowId, '草稿阶段星标改动不直接写盘');
    setInput('ai-opt-name', '新合成账号改');
    setInput('ai-opt-model', 'model-z');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(40);
    diskProfiles = JSON.parse(made.disk()).profiles as any[];
    let editedAcct = diskProfiles.find(p => p.id === createdAcct.id);
    check(editedAcct.name === '新合成账号改' && editedAcct.apiKey === newKey, '密钥回填未改时保存仍保留原密钥');
    check(editedAcct.models.length === 2 && editedAcct.models[1].model === 'model-z', '编辑应更新模型条目');
    check(editedAcct.lastModelId === editedAcct.models[1].id, '保存应把星标默认模型写入 lastModelId');

    // 多草稿切换：改 A 名称不落盘，切到 B 再切回 A 草稿仍在；取消全部丢弃。
    const writesBeforeSession = made.writes();
    el<HTMLButtonElement>('ai-model-edit-' + createdAcct.id).click();
    await tick(10);
    setInput('ai-opt-name', '会话内未保存草稿名');
    const supplierBtn = [...document.querySelectorAll<HTMLElement>('#ai-opt-supplier-list .me-al-row')]
        .find(r => r.dataset.accountId === 'acct1')?.querySelector<HTMLButtonElement>('.me-al-main');
    check(!!supplierBtn, '账号页供应商列表应包含其它账号（打开模型列表页时可经 Segment 切账号）');
    supplierBtn!.click();
    await tick(10);
    check(el<HTMLInputElement>('ai-opt-name').value === '合成账号', '点击供应商行切换到对应账号');
    const backBtn = [...document.querySelectorAll<HTMLElement>('#ai-opt-supplier-list .me-al-row')]
        .find(r => r.dataset.accountId === createdAcct.id)?.querySelector<HTMLButtonElement>('.me-al-main');
    check(!!backBtn, '供应商列表应保留新建回来的账号');
    backBtn!.click();
    await tick(10);
    check(el<HTMLInputElement>('ai-opt-name').value === '会话内未保存草稿名', '切回后未保存草稿内容仍在');
    el<HTMLButtonElement>('ai-model-editor-cancel').click();
    await tick(10);
    check(made.writes() === writesBeforeSession && JSON.parse(made.disk()).profiles.find((p: any) => p.id === createdAcct.id).name === '新合成账号改', '取消丢弃会话内全部草稿且不写盘');

    // 清除密钥：不再用勾选框，直接清空输入框保存即删除密钥。
    el<HTMLButtonElement>('ai-model-edit-' + createdAcct.id).click();
    await tick(10);
    check(el<HTMLInputElement>('ai-opt-apikey').value === newKey, '再次打开仍回填密钥');
    setInput('ai-opt-apikey', '');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(40);
    editedAcct = JSON.parse(made.disk()).profiles.find((p: any) => p.id === createdAcct.id);
    check(editedAcct.apiKey === '', '清空密钥输入框保存后应写入空串');
    await tick(10);
    check((document.getElementById('ai-model-list')?.textContent || '').includes('未配置'), '清空密钥后摘要应显示未配置');

    // 参数校验：空名称 / 空模型清单 → 提示并保留对话框；取消关闭不写盘。
    const writesBeforeInvalid = made.writes();
    createBtn.click();
    await tick(5);
    setInput('ai-opt-name', '  ');
    setInput('ai-opt-model', 'only-model');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(5);
    check(flashes.some(([m, error]) => error && m.includes('账号名称不能为空')), '空名称应有可见错误');
    check(!document.getElementById('dlg-model-editor')!.classList.contains('hidden'), '校验失败应保留对话框');
    setInput('ai-opt-name', '校验账号');
    setInput('ai-opt-model', '');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(5);
    check(flashes.some(([m, error]) => error && m.includes('至少填写一个模型 ID')), '空模型清单应有可见错误');
    el<HTMLButtonElement>('ai-model-editor-cancel').click();
    await tick(5);
    check(document.getElementById('dlg-model-editor')!.classList.contains('hidden'), '取消应关闭编辑器');
    check(made.writes() === writesBeforeInvalid, '取消 / 校验失败不得写盘');

    // 保存失败：保留内存修改、不冒充落盘；不改值重试落盘并清失败态。
    made.fail(true);
    el<HTMLButtonElement>('ai-model-edit-' + createdAcct.id).click();
    await tick(5);
    setInput('ai-opt-name', '失败保留账号名');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(40);
    const failBanner = document.getElementById('ai-pages-save-status') as HTMLElement | null;
    check(!!failBanner && !failBanner.hidden && failBanner.dataset.state === 'save-failed', '账号保存失败应显示保存失败横幅');
    check(flashes.some(([, error]) => error), '账号保存失败应有错误提示');
    check(JSON.parse(made.disk()).profiles.find((p: any) => p.id === createdAcct.id).name === '新合成账号改', '失败时磁盘保持旧名');
    await tick(10);
    check((document.getElementById('ai-model-list')?.textContent || '').includes('失败保留账号名'), '失败后列表保留内存修改');
    const writesAtAcctFail = made.writes();
    made.fail(false);
    el<HTMLButtonElement>('ai-pages-retry').click();
    await tick(40);
    check(made.writes() === writesAtAcctFail + 1, '不改值重试应恰好再写一次');
    check(JSON.parse(made.disk()).profiles.find((p: any) => p.id === createdAcct.id).name === '失败保留账号名', '重试成功后账号修改落盘');
    check(!host.store().failed() && !!failBanner && failBanner.hidden, '重试成功后失败态清除');

    // 重开读回：新宿主读取落盘账号，密钥仍不出现。
    const writesBeforeAcctReopen = made.writes();
    host.dispose();
    fillPagesFixture();
    const hostReopen = createStandaloneAIPagesHost({
        backend: made.backend, flash: () => {}, getSettings: () => settings, applySettings: () => {},
    });
    await hostReopen.open('models');
    await tick(20);
    const reopenedText = document.getElementById('ai-model-list')?.textContent || '';
    check(reopenedText.includes('失败保留账号名') && !reopenedText.includes(newKey), '重开应读回账号且不含密钥');
    check(made.writes() === writesBeforeAcctReopen, '重开读取不得触发写盘');
    hostReopen.dispose();

    // 重建宿主继续后续权限页断言（沿用同一份磁盘与假后端）。
    fillPagesFixture();
    host = createStandaloneAIPagesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getSettings: () => settings, applySettings: () => { applies++; },
    });
    await host.open('models');
    await tick(20);
    // 组内成员：模型清单只读（归分组），名称 / 密钥可改。
    const groupedCard = [...document.querySelectorAll('.ai-model-card')].find(n => (n.textContent || '').includes('组内账号'));
    check(!!groupedCard, '应展示组内成员账号');
    el<HTMLButtonElement>('ai-model-edit-acct2').click();
    await tick(10);
    check(el<HTMLFieldSetElement>('ai-opt-model-fields-fs').disabled === true, '组内成员模型字段集应禁用（只读预览）');
    check(el<HTMLElement>('ai-opt-model-card').style.display !== 'none', '组内成员模型卡片仍展示供只读预览');
    check(el<HTMLElement>('ai-opt-group-note').hidden === false && (document.getElementById('ai-opt-group-note')?.textContent || '').includes('分组甲'), '组内成员模型只读应显示分组横幅');
    check(el<HTMLInputElement>('ai-opt-model').value === '分组模型乙', '组内成员模型详情展示分组模型');
    setInput('ai-opt-name', '组内账号改');
    el<HTMLButtonElement>('ai-model-editor-save').click();
    await tick(40);
    check(JSON.parse(made.disk()).profiles.find((p: any) => p.id === 'acct2').name === '组内账号改', '组内成员名称可改');
    check(JSON.parse(made.disk()).profileGroups[0].models[0].model === '分组模型乙', '组内成员保存不得改写分组模型清单');

    // 删除账号：更多菜单 → 删除 → 确认框；取消不删。
    const deleteId = createdAcct.id;
    const writesBeforeDelete = made.writes();
    const openDeleteFor = async () => {
        el<HTMLButtonElement>('ai-model-more-' + deleteId).click();
        // 同步取菜单项：无焦点的 headless 页面会在下一微任务把浮层焦点移回 body 并收菜单。
        const item = [...document.querySelectorAll('.ai-model-card-menu .ai-model-card-menu-item')]
            .find(n => (n.textContent || '').trim() === '删除') as HTMLButtonElement | undefined;
        check(!!item, '更多菜单应提供删除账号');
        item!.click();
        await tick(5);
    };
    await openDeleteFor();
    check(!!document.getElementById('p5-settings-ai-confirm-ok'), '删除应弹确认框');
    el<HTMLButtonElement>('p5-settings-ai-confirm-cancel').click();
    await tick(10);
    check(made.writes() === writesBeforeDelete && JSON.parse(made.disk()).profiles.some((p: any) => p.id === deleteId), '取消删除不得写盘');
    await openDeleteFor();
    el<HTMLButtonElement>('p5-settings-ai-confirm-ok').click();
    await tick(40);
    check(!JSON.parse(made.disk()).profiles.some((p: any) => p.id === deleteId), '确认删除后账号应从磁盘移除');
    await tick(10);
    check(!(document.getElementById('ai-model-list')?.textContent || '').includes('失败保留账号名'), '删除后列表不应再显示该账号');

    await host.open('permissions');
    await tick(5);
    const scope = el<HTMLSelectElement>('ai-opt-default-scope');
    check(scope.value === 'read', '权限页应读回已有默认权限档');
    scope.value = 'full';
    change(scope);
    await tick(30);
    let disk = JSON.parse(made.disk());
    check(disk.defaultScope === 'full' && disk.defaultScopeExplicit === true, '默认权限档应落盘并标记显式选择');
    const classifier = el<HTMLInputElement>('ai-opt-auto-classifier');
    classifier.checked = false;
    change(classifier);
    await tick(30);
    disk = JSON.parse(made.disk());
    check(disk.autoClassifier === false, 'AI 分类器开关应落盘');
    const worklog = el<HTMLInputElement>('ai-opt-worklog');
    worklog.checked = false;
    change(worklog);
    await tick(30);
    check(JSON.parse(made.disk()).worklogEnabled === false, '工作日志开关应落盘');
    const strictness = el<HTMLSelectElement>('ai-opt-local-strictness');
    strictness.value = 'loose';
    change(strictness);
    const linear = el<HTMLSelectElement>('ai-opt-local-linear');
    linear.value = 'off';
    change(linear);
    await tick(40);
    disk = JSON.parse(made.disk());
    check(disk.localClassifierStrictness === 'loose' && disk.localClassifierLinear === 'off', '端侧分类器线性开关与严格度应落盘');
    const capture = el<HTMLInputElement>('turn-review-capture');
    check(!!capture, '轮次审阅应生成真实复选框控件');
    capture.checked = true;
    change(capture);
    const maxTurns = el<HTMLInputElement>('turn-review-max');
    maxTurns.value = '999';
    change(maxTurns);
    await tick(40);
    disk = JSON.parse(made.disk());
    check(disk.turnReview?.capture === true && disk.turnReview?.maxTurns === 500, '轮次审阅策略应落盘并钳制范围');
    check((document.getElementById('ai-opt-approved')?.textContent || '').includes('D:/approved/path'), '已授权路径应只读展示');
    const approvedDesc = Object.getOwnPropertyDescriptor(host.store().getPageConfig(), 'approvedPaths');
    check(!!approvedDesc && approvedDesc.set === undefined, '已授权路径在页面视图中应为只读 getter');
    try { (host.store().getPageConfig() as any).approvedPaths = []; } catch { /* 严格模式对只读属性赋值抛错 */ }
    await host.store().save();
    await tick(20);
    check(JSON.parse(made.disk()).approvedPaths?.[0] === 'D:/approved/path', '已授权路径为只读字段，页面赋值不得清空');
    for (const id of ['ai-opt-sandbox-scan', 'ai-opt-sandbox-revoke', 'ai-opt-approved-clear', 'ai-opt-local-semantic', 'ai-opt-local-refresh', 'ai-opt-local-test', 'ai-opt-local-reset', 'ai-opt-local-clear', 'ai-opt-local-export']) {
        const control = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLButtonElement;
        check(control.disabled === true, '权限页未接控件应禁用：' + id);
        check((control.dataset.tip || '').length > 0, '权限页禁用控件应解释原因：' + id);
    }
    check(el<HTMLButtonElement>('ai-opt-perm-session-clear').disabled === true, '清除本会话授权按钮保持禁用');
    check(el<HTMLButtonElement>('turn-review-clear').disabled === true, '清理当前会话差异正文按钮应禁用并解释');
    check(el<HTMLInputElement>('ai-opt-default-desktop').disabled === true, '默认桌面控制需安装检查，候选禁用');

    // 权限页的禁用不得误伤其它页控件（例如上下文页的注入总开关）。
    await host.open('context');
    await tick(5);
    check(el<HTMLInputElement>('ai-opt-inject-root').disabled === false, '访问权限页后上下文页注入总开关仍可用');

    await host.open('ai');
    await tick(5);
    check(el<HTMLButtonElement>('ai-opt-clear-sessions').disabled === true, '清空全部 AI 会话必须保持禁用');
    check(el<HTMLInputElement>('ai-opt-display-mode').disabled === true, '显示方式等主窗运行态控件应禁用');
    const compact = el<HTMLInputElement>('ai-opt-autocompact');
    compact.checked = false;
    change(compact);
    const output = el<HTMLSelectElement>('ai-opt-output-lang');
    output.value = 'en';
    change(output);
    await tick(40);
    disk = JSON.parse(made.disk());
    check(disk.autoCompact === false && disk.outputLanguage === 'en', 'AI 通用配置应落盘');
    const parallel = document.querySelector('#ai-opt-parallel-scan input') as HTMLInputElement | null;
    check(!!parallel, '工具并行上限应生成真实数字控件');
    parallel!.value = '99';
    change(parallel!);
    await tick(30);
    check(JSON.parse(made.disk()).toolParallelScan === 32, '工具并行上限应钳到 32');
    const execSwitch = el<HTMLInputElement>('ai-opt-tool-exec-enabled');
    check(!!execSwitch && execSwitch.checked === true, '工具执行总开关应渲染并默认开启');
    execSwitch.checked = false;
    change(execSwitch);
    await tick(40);
    check(JSON.parse(made.disk()).toolExecEnabled === false, '工具执行总开关关闭应落盘');
    check(parallel!.disabled === true, '总开关关闭后并行上限控件应禁用');
    execSwitch.checked = true;
    change(execSwitch);
    await tick(40);
    check(JSON.parse(made.disk()).toolExecEnabled === true, '工具执行总开关重新开启应落盘');
    check(parallel!.disabled === false, '重新开启后并行上限控件应恢复可用');
    const rail = el<HTMLInputElement>('ai-opt-session-rail');
    rail.checked = false;
    change(rail);
    check(settings.aiSessionRail === false, '聊天显示设置应写入设置快照');
    check(!JSON.stringify(flashes).includes('sk-synthetic-secret-9001'), '提示不得包含合成密钥');
    host.dispose();
}

export async function verifyVoiceInputWiring(check: Check) {
    document.body.innerHTML = ''
        + '<input type="checkbox" id="ai-opt-voice-enabled">'
        + '<input type="checkbox" id="ai-opt-voice-waveform">'
        + '<input type="checkbox" id="ai-opt-voice-punctuation">'
        + '<input type="checkbox" id="ai-opt-voice-hold">'
        + '<div id="ai-voice-source-controls"></div>'
        + '<div id="ai-voice-mcp-controls"></div>'
        + '<div id="ai-voice-mcp-row"></div>'
        + '<div id="ai-voice-mcp-status"></div>'
        + '<div id="ai-voice-source-detail"></div>';
    const settings: any = {voiceInput: undefined};
    const writes: any[] = [];
    const opened: string[] = [];
    let listCalls = 0;
    const voice = createVoiceInputSettings({
        read: () => settings.voiceInput,
        write: prefs => { settings.voiceInput = prefs; writes.push(prefs); },
        listMcpTools: async () => { listCalls++; return ['mcp__synthetic_transcribe']; },
        openSource: source => { opened.push(source); },
        refreshSelect: () => {},
    });
    voice.refresh();
    const enabled = el<HTMLInputElement>('ai-opt-voice-enabled');
    check(enabled.checked === true, '语音偏好默认开启');
    const source = el<HTMLSelectElement>('ai-opt-voice-source');
    check(!!source && source.value === 'offline', '语音来源控件由真实 select 工厂生成并回显默认来源');
    const sourceControls = document.getElementById('ai-voice-source-controls')!;
    const actionButton = [...sourceControls.querySelectorAll('button')].find(b => b.textContent?.trim() === '查看离线插件');
    check(!!actionButton, '语音来源应有动作按钮');
    actionButton!.click();
    check(opened[opened.length - 1] === 'offline', '点击来源动作应按当前来源走 owner / 插件入口');

    enabled.checked = false;
    change(enabled);
    check(writes.length === 1 && settings.voiceInput.enabled === false, '关闭语音输入应写入 settings.voiceInput');
    check(el<HTMLSelectElement>('ai-opt-voice-source').disabled === true, '关闭后来源控件应禁用');
    check(el<HTMLInputElement>('ai-opt-voice-waveform').disabled === true, '关闭后波形开关应禁用');

    enabled.checked = true;
    change(enabled);
    const source2 = el<HTMLSelectElement>('ai-opt-voice-source');
    source2.value = 'mcp';
    change(source2);
    await tick(10);
    check(settings.voiceInput.source === 'mcp', '切换到指定 MCP 工具应写入设置');
    check(listCalls === 1, '切到 MCP 来源应读取一次可用转写工具');
    check(!document.getElementById('ai-voice-mcp-row')!.classList.contains('hidden'), 'MCP 来源应显示工具选择行');
    const toolSelect = el<HTMLSelectElement>('ai-opt-voice-mcp-tool');
    check([...toolSelect.options].some(o => o.value === 'mcp__synthetic_transcribe'), 'MCP 工具下拉应列出既有窄绑定返回的工具名');
    toolSelect.value = 'mcp__synthetic_transcribe';
    change(toolSelect);
    check(settings.voiceInput.mcpTool === 'mcp__synthetic_transcribe', '选中的 MCP 工具应写入设置');
    const waveform = el<HTMLInputElement>('ai-opt-voice-waveform');
    waveform.checked = false;
    change(waveform);
    const punctuation = el<HTMLInputElement>('ai-opt-voice-punctuation');
    punctuation.checked = false;
    change(punctuation);
    const hold = el<HTMLInputElement>('ai-opt-voice-hold');
    hold.checked = false;
    change(hold);
    const prefs = voiceInputPreferences(settings.voiceInput);
    check(prefs.waveform === false && prefs.chinesePunctuation === false && prefs.holdToRecord === false, '语音子开关应逐项写入设置');
    const source3 = el<HTMLSelectElement>('ai-opt-voice-source');
    source3.value = 'provider';
    change(source3);
    check(settings.voiceInput.source === 'provider', '切回跟随外部工具应写入设置');
    voice.selectSource('mcp');
    await tick(10);
    const action2 = [...document.getElementById('ai-voice-source-controls')!.querySelectorAll('button')]
        .find(b => b.textContent?.trim() === '管理 MCP');
    check(!!action2, 'MCP 来源动作按钮应随来源更新');
    action2!.click();
    check(opened[opened.length - 1] === 'mcp', 'MCP 来源动作应把来源传给宿主跳转');
}

export async function verifyStorageGuardAndPlanCleanupWiring(check: Check) {
    installModalStack(window);
    document.body.innerHTML = '<div id="dlg-settings" class="dialog"></div><div class="settings-pane" data-pane="storage"></div>';
    const pane = document.querySelector('.settings-pane[data-pane="storage"]') as HTMLElement;

    // 工作区防护：渲染只读时间线；清空备份必须确认后才调用后端（假危险动作）。
    const wipeCalls: string[] = [];
    const configured: any[] = [];
    const gate = deferred<void>();
    let pendingConfirm: {message: string; action: () => unknown; okLabel?: string; title?: string} | null = null;
    const flashes: Array<[string, any]> = [];
    const settings: any = {wipeGuard: {enabled: true, snapshots: true, backupRoot: ''}};
    let applies = 0;
    const wipeBackend = {
        WipeGuardStatus: async () => ({mode: 'git', reason: 'git 可用'}),
        WipeGuardList: async () => [{id: 'b1', rel: 'synthetic/note.txt', at: 1000, tool: 'write_file', blob: true}],
        WipeGuardSnapshotList: async () => [],
        WipeGuardConfigure: async (value: any) => { configured.push(value); },
        WipeGuardClear: async () => { wipeCalls.push('clear'); await gate.promise; },
        WipeGuardRestore: async () => { wipeCalls.push('restore'); },
        WipeGuardSnapshotRestore: async () => { wipeCalls.push('snapshot-restore'); },
    };
    const wipe = createSettingsPaneWipeguard({
        backend: wipeBackend,
        root: 'D:/synthetic-ws',
        settings,
        applySettings: () => { applies++; },
        confirmAction: ((message: string, action: () => unknown, okLabel?: string, title?: string) => {
            pendingConfirm = {message, action, okLabel, title};
        }) as any,
        flash: (message: string, tone?: any) => flashes.push([message, tone]),
        syncConfig: async () => { await wipeBackend.WipeGuardConfigure(settings.wipeGuard); },
    });
    await wipe.renderSection();
    await tick(10);
    const section = document.getElementById('wipe-guard-section');
    check(!!section && (section.textContent || '').includes('synthetic/note.txt'), '工作区防护应渲染备份时间线');
    const clearBtn = [...section!.querySelectorAll('button')].find(b => b.textContent?.trim() === '清空备份') as HTMLButtonElement | undefined;
    check(!!clearBtn, '应渲染「清空备份」按钮');
    clearBtn!.click();
    await tick(5);
    check(wipeCalls.length === 0, '未确认前不得执行清空备份（假危险动作）');
    check(!!pendingConfirm && (pendingConfirm.message.includes('清空全部备份')), '清空备份应先弹确认框');
    const action = pendingConfirm!.action;
    const task = action() as Promise<unknown>;
    await tick(5);
    check(wipeCalls.length === 1, '确认后才调用后端清空备份');
    gate.resolve();
    await task;
    await tick(10);
    check(flashes.some(([m]) => m === '备份已清空'), '清空完成后给出明确提示');

    // 配置开关：写入 settings.wipeGuard 并推给后端。
    const gateHost = section!.querySelector('.set-switch input') as HTMLInputElement | null;
    check(!!gateHost, '应渲染防护总开关');
    gateHost!.click();
    await tick(20);
    check(settings.wipeGuard.enabled === false && applies >= 1, '防护开关应写入设置并 applySettings');
    check(configured.length >= 1 && configured[configured.length - 1].enabled === false, '防护配置应同步到后端');

    // 计划清理：扫描 → 默认只勾孤儿 → 确认后才删除 → 重复确认不重复执行。
    const cleared: any[] = [];
    const marked: any[] = [];
    let planConfirm: {message: string; action: () => unknown} | null = null;
    const planFlashes: Array<[string, any]> = [];
    const planBackend: any = {
        StorageScanPlanFiles: async () => [{name: 'plan-orphan.md', mtimeMs: Date.now() - 1000, size: 12}],
        AISessionList: async () => [],
        StorageReadPlanFile: async () => 'plan body',
        StorageClearPlanFiles: async (_root: string, items: any[]) => {
            cleared.push(items.map(i => i.name));
            return items.map(i => ({name: i.name, status: 'deleted'}));
        },
        AISessionMarkPlanCleared: async (ids: any[]) => { marked.push(ids); return 0; },
    };
    const plan = createSettingsPanePlanCleanup({
        planCleanup: planCleanupCore,
        backend: planBackend,
        root: 'D:/synthetic-ws',
        aiPanel: null,
        flash: (message: string, isError?: boolean) => planFlashes.push([message, isError]),
        confirmAction: ((message: string, action: () => unknown) => { planConfirm = {message, action}; }) as any,
    });
    plan.renderSection();
    const planHost = document.getElementById('plan-cleanup-section');
    check(!!planHost, '计划清理应追加到存储页');
    const scanBtn = [...planHost!.querySelectorAll('button')].find(b => (b.textContent || '').includes('扫描过期计划')) as HTMLButtonElement | undefined;
    check(!!scanBtn, '应渲染扫描按钮');
    scanBtn!.click();
    await tick(30);
    const planList = document.getElementById('plan-cleanup-list');
    check(!!planList && (planList.textContent || '').includes('plan-orphan.md'), '扫描后应列出计划文件');
    const checkboxes = [...planHost!.querySelectorAll<HTMLInputElement>('.stg-row input[type="checkbox"]')];
    check(checkboxes.length === 1 && checkboxes[0].checked === true, '孤儿计划文件默认勾选');
    const delBtn = [...planHost!.querySelectorAll('button')].find(b => (b.textContent || '').includes('删除选中')) as HTMLButtonElement | undefined;
    check(!!delBtn && !delBtn.disabled, '应可发起删除选中');
    delBtn!.click();
    await tick(5);
    check(cleared.length === 0, '未确认前不得删除计划文件（假危险动作）');
    check(!!planConfirm && planConfirm.message.includes('删除 1 份计划文件'), '计划删除应先弹确认框');
    const run = planConfirm!.action as () => Promise<void>;
    await run();
    await tick(40);
    check(cleared.length === 1 && cleared[0][0] === 'plan-orphan.md', '确认后才调用后端删除计划文件');
    check(planFlashes.some(([m]) => m.includes('已删除 1 份')), '删除完成应汇总提示');
    // 同一次确认重复调用不得再次删除（防重复点击/重放）。
    await run();
    await tick(20);
    check(cleared.length === 1, '重复确认不得重放删除动作');
    plan.dispose();
}
