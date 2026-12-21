// p5-settings-pages-fixture.ts：P5 Batch 4 独立设置 AI 页面 / 存储防护与计划清理真 DOM 夹具。
// 只用合成配置、假后端、假危险动作；不连 Wails、不读写真实用户配置/密钥、不执行真实清理/还原。
import {installModalStack} from '../../src/core/ui/public.ts';
import {createStandaloneAIPagesHost} from '../../src/settings/runtime/ai-settings-pages.ts';
import {createSettingsPaneWipeguard} from '../../src/settings/panes/settings-pane-wipeguard.ts';
import {createSettingsPanePlanCleanup} from '../../src/settings/panes/settings-pane-plan-cleanup.ts';
import * as planCleanupCore from '../../src/core/settings/plan-cleanup.ts';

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
    };
    return {
        backend,
        disk: () => diskText,
        setDisk: (text: string) => { diskText = text; },
        writes: () => writes,
        fail(value: boolean) { failNext = value; },
        setGate(next: ReturnType<typeof deferred<void>> | null) { gate = next; },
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
        + checkbox('ai-opt-session-rail') + checkbox('ai-opt-show-usage')
        + '<input type="range" id="ai-opt-chatfont" min="10" max="32" step="1">' + numberInput('ai-opt-chatfont-val')
        + select('ai-opt-chatfont-en', ['follow']) + select('ai-opt-chatfont-cjk', ['follow']) + select('ai-opt-chatfont-code', ['follow'])
        + checkbox('ai-opt-show-thinking') + checkbox('ai-opt-always-collapse')
        + select('ai-opt-tool-chain-style', ['card', 'quote']) + checkbox('ai-opt-turn-meta-all')
        + checkbox('ai-opt-assistant-card') + checkbox('ai-opt-todos-expanded') + checkbox('ai-opt-inline-widgets')
        + '<div id="ai-opt-memory-path"></div>' + select('ai-opt-memory-mode', ['workspace', 'app'])
        + numberInput('ai-opt-threshold') + checkbox('ai-opt-autocompact') + checkbox('ai-opt-context-slim') + checkbox('ai-opt-cognition')
        + button('ai-opt-open-memory') + button('ai-opt-open-skills')
        + select('ai-opt-sendkey', ['enter', 'ctrl-enter']) + '<div id="ai-opt-long-paste-host"></div>'
        + select('ai-opt-output-lang', ['zh', 'en', 'auto'])
        + checkbox('ai-opt-auto-title') + checkbox('ai-opt-auto-title-refresh') + checkbox('ai-opt-suggest-next')
        + checkbox('ai-opt-auto-collapse-editor') + checkbox('ai-opt-expand-editor-on-tab')
        + checkbox('ai-opt-log-enabled') + '<span id="ai-opt-log-path"></span>' + button('ai-opt-open-logs')
        + select('ai-opt-tool-failure-max', ['0', '3', '5', '10', '20'])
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
        + '<div id="ai-model-list"></div>' + select('ai-opt-helper-model', ['']) + checkbox('ai-opt-show-quota-pill')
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
        + '</div>';
}

function seedConfig() {
    return JSON.stringify({
        profiles: [{
            id: 'acct1', name: '合成账号', provider: 'openai', baseURL: 'https://secret.example/v1',
            apiKey: 'sk-synthetic-secret-9001', extraHeaders: {Authorization: 'Bearer synthetic-header'},
            models: [{id: 'm1', model: '合成模型A'}],
        }],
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
    check((document.getElementById('ai-opt-inject-preview')?.textContent || '').includes('注入预览依赖主窗口会话'), '注入预览应明确说明未接原因');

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
    const host = createStandaloneAIPagesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getSettings: () => settings,
        applySettings: () => { applies++; },
    });

    await host.open('models');
    await tick(5);
    const listText = document.getElementById('ai-model-list')?.textContent || '';
    check(listText.includes('合成账号') && listText.includes('1 个模型'), '模型页应展示脱敏账号摘要');
    check(listText.includes('API Key：已配置（不显示）'), '模型页只显示密钥是否已配置');
    check(!listText.includes('sk-synthetic-secret-9001') && !listText.includes('secret.example') && !listText.includes('Bearer'), '账号摘要不得泄露密钥/地址/请求头');
    const helper = el<HTMLSelectElement>('ai-opt-helper-model');
    check([...helper.options].some(o => o.value === 'acct1|m1'), '辅助任务模型应列出可用模型 ref');
    helper.value = 'acct1|m1';
    change(helper);
    await tick(30);
    check(JSON.parse(made.disk()).helperModel === 'acct1|m1', '辅助任务模型应落盘');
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
    for (const id of ['ai-model-create-group', 'ai-model-create', 'ai-opt-preset', 'ai-opt-preset-add', 'ai-catalog-sync', 'ai-model-export', 'ai-model-import']) {
        const control = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLButtonElement;
        check(control.disabled === true, '模型页未接控件应禁用：' + id);
        check((control.dataset.tip || '').length > 0, '模型页禁用控件应解释原因：' + id);
    }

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
    for (const id of ['ai-opt-perm-save', 'ai-opt-perm-reload', 'ai-opt-sandbox-scan', 'ai-opt-sandbox-revoke', 'ai-opt-approved-clear', 'ai-opt-local-semantic', 'ai-opt-local-refresh', 'ai-opt-local-test', 'ai-opt-local-reset', 'ai-opt-local-clear', 'ai-opt-local-export']) {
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
    const threshold = el<HTMLInputElement>('ai-opt-threshold');
    threshold.value = '0.95';
    change(threshold);
    const output = el<HTMLSelectElement>('ai-opt-output-lang');
    output.value = 'en';
    change(output);
    await tick(40);
    disk = JSON.parse(made.disk());
    check(disk.autoCompactThreshold === 0.95 && disk.outputLanguage === 'en', 'AI 通用配置应落盘');
    const parallel = document.querySelector('#ai-opt-parallel-scan input') as HTMLInputElement | null;
    check(!!parallel, '工具并行上限应生成真实数字控件');
    parallel!.value = '99';
    change(parallel!);
    await tick(30);
    check(JSON.parse(made.disk()).toolParallelScan === 32, '工具并行上限应钳到 32');
    const rail = el<HTMLInputElement>('ai-opt-session-rail');
    rail.checked = false;
    change(rail);
    check(settings.aiSessionRail === false, '聊天显示设置应写入设置快照');
    check(!JSON.stringify(flashes).includes('sk-synthetic-secret-9001'), '提示不得包含合成密钥');
    host.dispose();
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
