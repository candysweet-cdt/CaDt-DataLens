// ai-dom-refs.ts：AI 面板的 DOM 引用表。
//   · createAIDomRefs：94 个 `panel.querySelector` 结果 + panel 本身（宿主读作 `el.xxx`）
//   · createAISettingsDomRefs：设置页的 165 个 `document.getElementById` 结果（宿主读作 `opt.xxx`，
//     B30a 从 ai-panel.js 的 170 行字面量搬入；查询范围必须是 document，见该函数注释）
//
// 从 ai-panel.js:684-779 搬出（96 行）。搬它的理由不是「减行数」（只有 96 行），
// 而是让「面板认哪些 DOM 节点」有一处可读的单一清单：
//   · 原来这 94 行埋在 1.5 万行文件的第 684 行，改一个 id 要翻到文件顶部；
//   · 现在键名与选择器集中在此，`ai-dom-refs.test.ts` 直接解析它做守卫。
//
// **引用点一处未改**：宿主仍是 `el.input` / `el.messages`……405 处引用保持原样，
// 因为服务化的是「这个对象怎么构造」，不是「怎么读」。所以改动的风险只有一条：
// **键名必须与搬出前完全一致**——漏一个就是那处读取变 undefined（不报错、静默失效）。
// 这条由两层守：typecheck 管本文件，`ai-dom-refs.test.ts` 管「宿主引用的每个键这里都有」。
//
// 为什么这些查询不在构造期判空：面板 DOM 由 index.html 静态提供，缺节点是「模板改坏了」，
// 而不是运行时状态——判空只会把问题从「渲染异常」变成「某处静默无反应」。保持 null
// 原样传给调用方，谁用谁决定（与搬出前逐字一致）。

import {createButton, createIconButton, createSelect, createSwitch, createTextarea} from '../../core/ui/public.ts';
import {REASONING_MODES} from '../../core/reasoning/levels.ts';
import {ensureSuggestStyleControls} from '../../core/ai-settings/suggest-style-controls.ts';

/** 面板 DOM 引用表。键名即宿主的 `el.<key>`，选择器即元素来源。 */
export type AIDomRefs = ReturnType<typeof createAIDomRefs>;

/**
 * 设置页节点表（B30a 从 ai-panel.js 的 170 行字面量搬出）。
 *
 * 与 `el` 的区别是**查询范围**：这里必须用 `document.getElementById`——设置页还有浮窗宿主，
 * 节点可能在面板容器之外；改成 `panel.querySelector` 会让浮窗里的设置页整片拿到 null。
 * 仍然是构造期读一次、之后只读（节点身份不变），所以调用点 `opt.xxx` 一处未改。
 */
export function createAISettingsDomRefs() {
    // 表达习惯学习的一组控件：静态页只留宿主槽位，经公共工厂挂载（表单控件门禁）。
    ensureSuggestStyleControls();
    // 浮窗未必挂载设置页；重复创建面板时保留原控件、选中值和已绑定的监听器。
    const host = document.getElementById('ai-opt-long-paste-host');
    if (host && !document.getElementById('ai-opt-long-paste')) {
        const {element} = createSelect({
            id: 'ai-opt-long-paste', title: '长文本粘贴',
            options: [
                {value: 'off', label: '原样键入（最多 8192 字符）'},
                {value: 'attachment', label: '转为附件（默认）', selected: true},
            ],
        });
        host.appendChild(element);
    }
    // 工具并行与熔断总开关：静态页只留挂载点，控件经公共工厂创建（表单控件门禁）。
    const toolExecHost = document.getElementById('ai-opt-tool-exec-host');
    if (toolExecHost && !document.getElementById('ai-opt-tool-exec-enabled')) {
        const {element} = createSwitch({id: 'ai-opt-tool-exec-enabled'});
        toolExecHost.appendChild(element);
    }
    // 推理模式下拉：静态页只留挂载点，控件经公共工厂创建（表单控件门禁）。
    const reasoningModeHost = document.getElementById('ai-opt-reasoning-mode-host');
    if (reasoningModeHost && !document.getElementById('ai-opt-reasoning-mode')) {
        const {element} = createSelect({
            id: 'ai-opt-reasoning-mode',
            title: '推理模式',
            className: 'mcfg-select',
            attrs: {'aria-label': '推理模式'},
            options: REASONING_MODES.map((mode) => ({value: mode.id, label: mode.label})),
        });
        reasoningModeHost.appendChild(element);
    }
    // 自定义 JSON 映射输入框：同样经工厂挂载（避免静态裸 textarea 越过控件门禁）。
    const reasoningCustomHost = document.getElementById('ai-opt-reasoning-custom-host');
    if (reasoningCustomHost && !document.getElementById('ai-opt-reasoning-custom')) {
        const {element} = createTextarea({
            id: 'ai-opt-reasoning-custom',
            className: 'mcfg-input mcfg-textarea',
            rows: 4,
            placeholder: '{"levels":[{"id":"low","label":"低","body":{"reasoning_effort":"low"}}]}',
            spellcheck: false,
            autocomplete: 'off',
        });
        reasoningCustomHost.appendChild(element);
    }
    // 系统提示词注入输入框：同样经工厂挂载（静态裸 textarea 会记入 UI 债）。
    const systemInjectHost = document.getElementById('ai-opt-sysinject-host');
    if (systemInjectHost && !document.getElementById('ai-opt-sysinject')) {
        const {element} = createTextarea({
            id: 'ai-opt-sysinject',
            className: 'mcfg-input mcfg-textarea',
            rows: 3,
            placeholder: "例如：You are Claude Code, Anthropic's official CLI for Claude.",
            spellcheck: false,
            autocomplete: 'off',
        });
        systemInjectHost.appendChild(element);
    }
    return {
        modelList: document.getElementById('ai-model-list'),
        modelCreate: document.getElementById('ai-model-create'),
        modelCreateGroup: document.getElementById('ai-model-create-group'),
        modelEditorMask: document.getElementById('dlg-model-editor-mask'),
        modelEditor: document.getElementById('dlg-model-editor'),
        modelTitle: document.getElementById('dlg-model-title'),
        modelEditorClose: document.getElementById('ai-model-editor-close'),
        modelEditorCancel: document.getElementById('ai-model-editor-cancel'),
        modelEditorSave: document.getElementById('ai-model-editor-save'),
        preset: document.getElementById('ai-opt-preset'),
        presetAdd: document.getElementById('ai-opt-preset-add'),
        name: document.getElementById('ai-opt-name'),
        provider: document.getElementById('ai-opt-provider'),
        baseURL: document.getElementById('ai-opt-baseurl'),
        baseURLTip: document.getElementById('ai-opt-baseurl-tip'),
        fullUrl: document.getElementById('ai-opt-fullurl'),
        fullUrlTip: document.getElementById('ai-opt-fullurl-tip'),
        extraBody: document.getElementById('ai-opt-extrabody'),
        systemPromptInject: document.getElementById('ai-opt-sysinject'),
        apiKey: document.getElementById('ai-opt-apikey'),
        keyToggle: document.getElementById('ai-opt-key-toggle'),
        modelEntries: document.getElementById('ai-opt-entries'),
        modelCard: document.getElementById('ai-opt-model-card'),
        modelCount: document.getElementById('ai-opt-model-count'),
        catalogFill: document.getElementById('ai-opt-catalog-fill'),
        catalogSync: document.getElementById('ai-catalog-sync'),
        catalogAuto: document.getElementById('ai-catalog-auto'),
        catalogUrl: document.getElementById('ai-catalog-url'),
        catalogStatus: document.getElementById('ai-catalog-status'),
        entryAdd: document.getElementById('ai-opt-entry-add'),
        modalities: document.getElementById('ai-opt-modalities'),
        model: document.getElementById('ai-opt-model'),
        models: document.getElementById('ai-opt-models'),
        temp: document.getElementById('ai-opt-temp'),
        tempVal: document.getElementById('ai-opt-temp-val'),
        maxTokens: document.getElementById('ai-opt-maxtokens'),
        maxTokensHuman: document.getElementById('ai-opt-maxtokens-human'),
        rpm: document.getElementById('ai-opt-rpm'),
        note: document.getElementById('ai-opt-note'),
        contextHuman: document.getElementById('ai-opt-context-human'),
        reasoningModeGroup: document.getElementById('ai-opt-reasoning-mode-group'),
        reasoningMode: document.getElementById('ai-opt-reasoning-mode'),
        reasoningGroup: document.getElementById('ai-opt-reasoning-group'),
        reasoning: document.getElementById('ai-opt-reasoning'),
        reasoningCustomGroup: document.getElementById('ai-opt-reasoning-custom-group'),
        reasoningCustom: document.getElementById('ai-opt-reasoning-custom'),
        reasoningCustomHint: document.getElementById('ai-opt-reasoning-custom-hint'),
        thinkingGroup: document.getElementById('ai-opt-thinking-group'),
        thinkingLabel: document.getElementById('ai-opt-thinking-label'),
        thinking: document.getElementById('ai-opt-thinking'),
        thinkingHint: document.getElementById('ai-opt-thinking-hint'),
        budget: document.getElementById('ai-opt-budget'),
        budgetNote: document.getElementById('ai-opt-budget-note'),
        budgetUnit: document.getElementById('ai-opt-budget-unit'),
        contextWindow: document.getElementById('ai-opt-context'),
        test: document.getElementById('ai-opt-test'),
        status: document.getElementById('ai-opt-status'),
        dir: document.getElementById('ai-opt-dir'),
        proxy: document.getElementById('ai-opt-proxy'),
        proxyURL: document.getElementById('ai-opt-proxy-url'),
        headers: document.getElementById('ai-opt-headers'),
        memoryMode: document.getElementById('ai-opt-memory-mode'),
        memoryPath: document.getElementById('ai-opt-memory-path'),
        threshold: document.getElementById('ai-opt-threshold'),
        autoCompact: document.getElementById('ai-opt-autocompact'),
        openMemory: document.getElementById('ai-opt-open-memory'),
        openSkills: document.getElementById('ai-opt-open-skills'),
        injectRoot: document.getElementById('ai-opt-inject-root'),
        injectActive: document.getElementById('ai-opt-inject-active'),
        injectCaret: document.getElementById('ai-opt-inject-caret'),
        injectViewport: document.getElementById('ai-opt-inject-viewport'),
        injectOpenFiles: document.getElementById('ai-opt-inject-openfiles'),
        injectTimeContext: document.getElementById('ai-opt-inject-time'),
        // 工作区上下文注入预览（设置 → AI → 上下文注入）：文本由真实组装路径产出，见 ai-settings-dialog 的 refreshInjectPreview
        injectPreview: document.getElementById('ai-opt-inject-preview'),
        // 「示例」徽标：独立设置窗没有会话、也不绑定工作区，预览一律走示例输入，这里标一行
        injectPreviewSample: document.getElementById('ai-opt-inject-preview-sample'),
        // 项目与记忆 / 个性化 / 环境变量三张卡的注入预览框（同上，injectionPreview 异步产出）
        // 每框各带一个「示例」徽标：设置窗示例模式下显示，明确这些内容不是当前状态。
        injectPreviewProject: document.getElementById('ai-opt-inject-preview-project'),
        injectPreviewProjectSample: document.getElementById('ai-opt-inject-preview-project-sample'),
        injectPreviewPersona: document.getElementById('ai-opt-inject-preview-persona'),
        injectPreviewPersonaSample: document.getElementById('ai-opt-inject-preview-persona-sample'),
        injectPreviewEnv: document.getElementById('ai-opt-inject-preview-env'),
        injectPreviewEnvSample: document.getElementById('ai-opt-inject-preview-env-sample'),
        injectAgents: document.getElementById('ai-opt-inject-agents'),
        agentsBudget: document.getElementById('ai-opt-agents-budget'),
        injectMemory: document.getElementById('ai-opt-inject-memory'),
        injectSkills: document.getElementById('ai-opt-inject-skills'),
        skillIndexMax: document.getElementById('ai-opt-skill-index-max'),
        injectPrefs: document.getElementById('ai-opt-inject-prefs'),
        injectEnvVars: document.getElementById('ai-opt-inject-envvars'),
        injectPersona: document.getElementById('ai-opt-inject-persona'),
        sendKey: document.getElementById('ai-opt-sendkey'),
        // 开关本体由 JS 动态创建后回填到 historyRecall（构造期 DOM 里尚无该 input，初值为 null）
        historyRecall: document.getElementById('ai-opt-history-recall'),
        historyRecallHost: document.getElementById('ai-opt-history-recall-host'),
        // 「新聊天默认配图」下拉同理：由 AI 设置页动态创建后回填（构造期初值为 null）
        chatVisualMode: document.getElementById('ai-opt-chat-visual-mode'),
        longPaste: document.getElementById('ai-opt-long-paste'),
        outputLang: document.getElementById('ai-opt-output-lang'),
        displayMode: document.getElementById('ai-opt-display-mode'),
        sessionRail: document.getElementById('ai-opt-session-rail'),
        chatFont: document.getElementById('ai-opt-chatfont'),
        chatFontVal: document.getElementById('ai-opt-chatfont-val'),
        chatFontEn: document.getElementById('ai-opt-chatfont-en'),
        chatFontCjk: document.getElementById('ai-opt-chatfont-cjk'),
        chatFontCode: document.getElementById('ai-opt-chatfont-code'),
        showThinking: document.getElementById('ai-opt-show-thinking'),
        alwaysCollapse: document.getElementById('ai-opt-always-collapse'),
        toolChainStyle: document.getElementById('ai-opt-tool-chain-style'),
        showUsage: document.getElementById('ai-opt-show-usage'),
        showQuotaPill: document.getElementById('ai-opt-show-quota-pill'),
        turnMetaAll: document.getElementById('ai-opt-turn-meta-all'),
        contextSlim: document.getElementById('ai-opt-context-slim'),
        cognition: document.getElementById('ai-opt-cognition'),
        assistantCard: document.getElementById('ai-opt-assistant-card'),
        inlineWidgets: document.getElementById('ai-opt-inline-widgets'),
        todosExpanded: document.getElementById('ai-opt-todos-expanded'),
        autoCollapseEditor: document.getElementById('ai-opt-auto-collapse-editor'),
        expandEditorOnTab: document.getElementById('ai-opt-expand-editor-on-tab'),
        autoTitle: document.getElementById('ai-opt-auto-title'),
        autoTitleRefresh: document.getElementById('ai-opt-auto-title-refresh'),
        suggestNext: document.getElementById('ai-opt-suggest-next'),
        suggestStyle: document.getElementById('ai-opt-suggest-style'),
        suggestAdaptive: document.getElementById('ai-opt-suggest-adaptive'),
        suggestBehavior: document.getElementById('ai-opt-suggest-behavior'),
        suggestBehaviorUse: document.getElementById('ai-opt-suggest-behavior-use'),
        defaultScope: document.getElementById('ai-opt-default-scope'),
        defaultDesktop: document.getElementById('ai-opt-default-desktop'),
        // 桌面控制未安装时的「去安装…」按钮容器：按钮由 createButton 工厂生成（UI 边界），
        // 保留 data-open-app-page 交给 settings-ui 的点击委托。
        defaultDesktopInstall: document.getElementById('ai-default-desktop-install'),
        logEnabled: document.getElementById('ai-opt-log-enabled'),
        worklog: document.getElementById('ai-opt-worklog'),
        appControl: document.getElementById('ai-opt-app-control'),
        notifyInApp: document.getElementById('ai-opt-notify-inapp'),
        notifySystem: document.getElementById('ai-opt-notify-system'),
        notifyTest: document.getElementById('ai-opt-notify-test'),
        notifyFinish: document.getElementById('ai-opt-notify-finish'),
        notifyError: document.getElementById('ai-opt-notify-error'),
        notifyAsk: document.getElementById('ai-opt-notify-ask'),
        notifyApprove: document.getElementById('ai-opt-notify-approve'),
        notifySound: document.getElementById('ai-opt-notify-sound'),
        retryMax: document.getElementById('ai-opt-retry-max'),
        toolExecEnabled: document.getElementById('ai-opt-tool-exec-enabled'),
        toolFailureMax: document.getElementById('ai-opt-tool-failure-max'),
        subAgentMax: document.getElementById('ai-opt-subagent-max'),
        subAgentMaxDepth: document.getElementById('ai-opt-subagent-depth'),
        subAgentRounds: document.getElementById('ai-opt-subagent-rounds'),
        subAgentModel: document.getElementById('ai-opt-subagent-model'),
        helperModel: document.getElementById('ai-opt-helper-model'),
        helperPerTask: document.getElementById('ai-opt-helper-per-task'),
        helperUnifiedRow: document.getElementById('ai-helper-unified-row'),
        helperRowTitle: document.getElementById('ai-helper-row-title'),
        helperRowSummary: document.getElementById('ai-helper-row-summary'),
        helperRowSuggest: document.getElementById('ai-helper-row-suggest'),
        helperModelTitle: document.getElementById('ai-opt-helper-model-title'),
        helperModelSummary: document.getElementById('ai-opt-helper-model-summary'),
        helperModelSuggest: document.getElementById('ai-opt-helper-model-suggest'),
        subAgentChoices: document.getElementById('ai-opt-subagent-choices'),
        schedules: document.getElementById('ai-opt-schedules'),
        scheduleAdd: document.getElementById('ai-opt-schedule-add'),
        askTimeout: document.getElementById('ai-opt-ask-timeout'),
        askTimeoutAction: document.getElementById('ai-opt-ask-action'),
        idleTimeout: document.getElementById('ai-opt-idle-timeout'),
        parallelLiteRead: document.getElementById('ai-opt-parallel-lite-read'),
        parallelScan: document.getElementById('ai-opt-parallel-scan'),
        parallelWeb: document.getElementById('ai-opt-parallel-web'),
        parallelWrite: document.getElementById('ai-opt-parallel-write'),
        parallelSpawn: document.getElementById('ai-opt-parallel-spawn'),
        logPath: document.getElementById('ai-opt-log-path'),
        openLogs: document.getElementById('ai-opt-open-logs'),
        prompt: document.getElementById('ai-opt-prompt'),
        promptText: document.getElementById('ai-opt-prompt-text'),
        promptSave: document.getElementById('ai-opt-prompt-save'),
        promptNew: document.getElementById('ai-opt-prompt-new'),
        promptDel: document.getElementById('ai-opt-prompt-del'),
        promptDefault: document.getElementById('ai-opt-prompt-default'),
        exportKeys: document.getElementById('ai-opt-export-keys'),
        exportPersona: document.getElementById('ai-opt-export-persona'),
        exportBtn: document.getElementById('ai-opt-export'),
        importBtn: document.getElementById('ai-opt-import'),
        modelExportBtn: document.getElementById('ai-model-export'),
        modelImportBtn: document.getElementById('ai-model-import'),
        approved: document.getElementById('ai-opt-approved'),
        approvedClear: document.getElementById('ai-opt-approved-clear'),
        permissionClassifier: document.getElementById('ai-opt-auto-classifier'),
        permissionClassifierModel: document.getElementById('ai-opt-classifier-model'),
        localLinear: document.getElementById('ai-opt-local-linear'),
        localSemantic: document.getElementById('ai-opt-local-semantic'),
        localRefresh: document.getElementById('ai-opt-local-refresh'),
        localClassifierStrictness: document.getElementById('ai-opt-local-strictness'),
        localClassifierPersonalize: document.getElementById('ai-opt-local-personalize'),
        localClassifierStatus: document.getElementById('ai-opt-local-status'),
        localClassifierMarket: document.getElementById('ai-opt-local-market'),
        localClassifierTest: document.getElementById('ai-opt-local-test'),
        localClassifierTestResult: document.getElementById('ai-opt-local-test-result'),
        localClassifierReset: document.getElementById('ai-opt-local-reset'),
        localClassifierClear: document.getElementById('ai-opt-local-clear'),
        localClassifierExport: document.getElementById('ai-opt-local-export'),
        permissionsAllow: document.getElementById('ai-opt-perm-allow'),
        permissionsAsk: document.getElementById('ai-opt-perm-ask'),
        permissionsDeny: document.getElementById('ai-opt-perm-deny'),
        permissionsSave: document.getElementById('ai-opt-perm-save'),
        permissionsReload: document.getElementById('ai-opt-perm-reload'),
        permissionTable: document.getElementById('ai-opt-perm-table'),
        permissionAddKind: document.getElementById('ai-opt-perm-add-kind'),
        permissionAddBehavior: document.getElementById('ai-opt-perm-add-behavior'),
        permissionAddPattern: document.getElementById('ai-opt-perm-add-pattern'),
        permissionAddBtn: document.getElementById('ai-opt-perm-add-btn'),
        permissionsPath: document.getElementById('ai-opt-perm-path'),
        permissionsSession: document.getElementById('ai-opt-perm-session'),
        permissionsSessionClear: document.getElementById('ai-opt-perm-session-clear'),
        permissionsLog: document.getElementById('ai-opt-perm-log'),
        sandboxState: document.getElementById('ai-opt-sandbox-state'),
        sandboxScanBtn: document.getElementById('ai-opt-sandbox-scan'),
        sandboxRevokeBtn: document.getElementById('ai-opt-sandbox-revoke'),
        prefs: document.getElementById('ai-opt-prefs'),
        prefAdd: document.getElementById('ai-opt-pref-add'),
        prefFilter: document.getElementById('ai-opt-pref-filter'),
        prefCount: document.getElementById('ai-opt-pref-count'),
    };
}

export function createAIDomRefs(panel: HTMLElement) {
    // 停靠或独立窗口都必须由同一份模板提供这些节点；其余节点允许缺省。
    const required = <E extends HTMLElement>(selector: string): E => {
        const element = panel.querySelector<E>(selector);
        if (!element) throw new Error('AI 面板缺少必需节点：' + selector);
        return element;
    };
    // 摘要开关与底部「变更」按钮经 core/ui 工厂创建（UI 边界禁裸 button）：插入标题栏与摘要底部。
    const advisorChip = createButton({label: '顾问', appearance: 'plain', className: 'ai-pill hidden'});
    advisorChip.id = 'ai-advisor-chip';
    advisorChip.setAttribute('aria-haspopup', 'listbox');
    advisorChip.setAttribute('aria-expanded', 'false');
    panel.querySelector<HTMLButtonElement>('#ai-model-chip')?.after(advisorChip);
    const summaryBtn = createIconButton({icon: 'summary-list', accessibleName: '摘要 · 查看任务与变更', tip: '摘要 · 查看任务与变更', appearance: 'plain', className: 'ai-icon-btn'});
    summaryBtn.id = 'ai-summary-btn';
    summaryBtn.setAttribute('aria-controls', 'ai-summary-panel');
    summaryBtn.setAttribute('aria-expanded', 'false');
    panel.querySelector<HTMLButtonElement>('#ai-side-btn')?.after(summaryBtn);

    const changesBtn = createButton({
        label: '变更', appearance: 'plain', className: 'ai-sum-changes-btn',
    });
    changesBtn.id = 'ai-changes';
    changesBtn.textContent = '';
    changesBtn.disabled = true;
    changesBtn.setAttribute('aria-disabled', 'true');
    changesBtn.setAttribute('aria-expanded', 'false');
    changesBtn.setAttribute('aria-controls', 'ai-sum-changes-list');
    const changesIco = document.createElement('span');
    changesIco.className = 'ai-sum-changes-ico';
    changesIco.setAttribute('aria-hidden', 'true');
    const changesLabel = document.createElement('span');
    changesLabel.className = 'ai-sum-changes-label';
    changesLabel.textContent = '变更';
    const changesCount = document.createElement('span');
    changesCount.id = 'ai-changes-count';
    changesCount.textContent = '0';
    const changesStat = document.createElement('span');
    changesStat.className = 'ai-sum-changes-stat';
    changesStat.setAttribute('aria-hidden', 'true');
    const changesChev = document.createElement('span');
    changesChev.className = 'ai-sum-changes-chev';
    changesChev.setAttribute('aria-hidden', 'true');
    changesBtn.append(changesIco, changesLabel, changesCount, changesStat, changesChev);
    panel.querySelector('.ai-summary-foot')?.appendChild(changesBtn);

    return {
        panel,
        head: panel.querySelector<HTMLDivElement>('#ai-head'),
        headTitle: panel.querySelector<HTMLSpanElement>('#ai-session-title'),
        chipAgents: panel.querySelector<HTMLButtonElement>('#ai-chip-agents'),
        chipTerms: panel.querySelector<HTMLButtonElement>('#ai-chip-terms'),
        chipTimers: panel.querySelector<HTMLButtonElement>('#ai-chip-timers'),
        chipQueue: panel.querySelector<HTMLButtonElement>('#ai-chip-queue'),
        chipSchedules: panel.querySelector<HTMLButtonElement>('#ai-chip-schedules'),
        chipWorktree: panel.querySelector<HTMLButtonElement>('#ai-chip-worktree'),
        headChips: panel.querySelector<HTMLDivElement>('#ai-head-chips'),
        chipsPop: panel.querySelector<HTMLDivElement>('#ai-chips-pop'),
        agentView: panel.querySelector<HTMLDivElement>('#ai-agent-view'),
        groupHost: panel.querySelector<HTMLDivElement>('#ai-group-host'),
        close: panel.querySelector<HTMLButtonElement>('#ai-close'),
        newBtn: panel.querySelector<HTMLButtonElement>('#ai-new-session'),
        gitBtn: panel.querySelector<HTMLButtonElement>('#ai-git'),
        changesBtn,
        changesCount,
        moreBtn: panel.querySelector<HTMLButtonElement>('#ai-more'),
        changesPop: panel.querySelector<HTMLDivElement>('#ai-changes-pop'),
        sideBtn: panel.querySelector<HTMLButtonElement>('#ai-side-btn'),
        summaryBtn,
        summaryPanel: panel.querySelector<HTMLElement>('#ai-summary-panel'),
        floatFullscreen: panel.querySelector<HTMLButtonElement>('#ai-float-fullscreen'),
        floatCollapse: panel.querySelector<HTMLButtonElement>('#ai-float-collapse'),
        todos: panel.querySelector<HTMLDivElement>('#ai-todos'),
        bottomStack: panel.querySelector<HTMLElement>('.ai-bottom-stack'),
        messages: required<HTMLDivElement>('#ai-messages'),
        scrollBtn: panel.querySelector<HTMLButtonElement>('#ai-scroll-btn'),
        slash: required<HTMLDivElement>('#ai-slash'),
        ctxBanner: panel.querySelector<HTMLDivElement>('#ai-ctx-banner'),
        ctxBannerText: panel.querySelector<HTMLSpanElement>('#ai-ctx-banner-text'),
        ctxBannerClose: panel.querySelector<HTMLButtonElement>('#ai-ctx-close'),
        ctxCompact: panel.querySelector<HTMLButtonElement>('#ai-ctx-compact'),
        dialog: required<HTMLDivElement>('#ai-dialog'),
        dialogTitle: panel.querySelector<HTMLSpanElement>('#ai-dialog-title'),
        dialogBody: panel.querySelector<HTMLDivElement>('#ai-dialog-body'),
        dialogFoot: panel.querySelector<HTMLDivElement>('#ai-dialog-foot'),
        dialogCard: panel.querySelector<HTMLElement>('.ai-dialog-card'),
        composer: panel.querySelector<HTMLElement>('.ai-composer'),
        archivedBanner: panel.querySelector<HTMLDivElement>('#ai-archived-banner'),
        unarchiveBtn: panel.querySelector<HTMLButtonElement>('#ai-unarchive-btn'),
        queue: required<HTMLDivElement>('#ai-queue'),
        takeover: required<HTMLDivElement>('#ai-takeover'),
        attach: panel.querySelector<HTMLDivElement>('#ai-attach'),
        attachBtn: panel.querySelector<HTMLButtonElement>('#ai-attach-btn'),
        permission: panel.querySelector<HTMLButtonElement>('#ai-permission'),
        chipDesktop: panel.querySelector<HTMLButtonElement>('#ai-chip-desktop'),
        desktopMarquee: panel.querySelector<HTMLDivElement>('#ai-desktop-marquee'),
        plan: panel.querySelector<HTMLButtonElement>('#ai-plan'),
        worktreeToggle: panel.querySelector<HTMLButtonElement>('#ai-worktree'),
        modelChip: panel.querySelector<HTMLButtonElement>('#ai-model-chip'),
        advisorChip,
        input: required<HTMLTextAreaElement>('#ai-input'),
        expandBtn: panel.querySelector<HTMLButtonElement>('#ai-expand-btn'),
        // 预测下一句的纯文本覆盖层（与 textarea 的文字区对齐，鼠标透传）
        suggestion: required<HTMLDivElement>('#ai-suggestion'),
        scopeNotice: panel.querySelector<HTMLSpanElement>('#ai-scope-notice'),
        // 「配图已禁用」提示：聊天会话的禁用档才显示（ai-session-permission-view.ts 渲染）
        visualNotice: panel.querySelector<HTMLSpanElement>('#ai-visual-notice'),
        hint: panel.querySelector<HTMLSpanElement>('#ai-hint'),
        send: panel.querySelector<HTMLButtonElement>('#ai-send'),
        stop: panel.querySelector<HTMLButtonElement>('#ai-stop'),
        statsWrap: panel.querySelector<HTMLElement>('.ai-stats-wrap'),
        // 空会话作用域行（本地 / 工作区 / 分支）：由 ai/chat/ai-scope-row.ts 填充，
        // 只在统计行隐藏时显示（与 renderStats 的 show 取反）。
        scope: panel.querySelector<HTMLDivElement>('#ai-scope'),
        stats: panel.querySelector<HTMLDivElement>('#ai-stats'),
        statsTurns: panel.querySelector<HTMLSpanElement>('#ai-stats-turns'),
        statsSpeed: panel.querySelector<HTMLSpanElement>('#ai-stats-speed'),
        statsTotal: panel.querySelector<HTMLSpanElement>('#ai-stats-total'),
        statsCache: panel.querySelector<HTMLSpanElement>('#ai-stats-cache'),
        statsSessionBtn: panel.querySelector<HTMLButtonElement>('#ai-stats-session'),
        statsTokenBtn: panel.querySelector<HTMLButtonElement>('#ai-stats-token'),
        statsSep: panel.querySelector<HTMLSpanElement>('#ai-stats-sep'),
        quotaPill: panel.querySelector<HTMLButtonElement>('#ai-quota-pill'),
        // quotaPillRing 已删：#ai-quota-pill-ring 元素还在 index.html 里，
        // 但全仓没有任何一处读 el.quotaPillRing —— 环形指示改走别的渲染，这个查询是残留。
        quotaPillText: panel.querySelector<HTMLSpanElement>('#ai-quota-pill-text'),
        sessionPop: panel.querySelector<HTMLDivElement>('#ai-session-pop'),
        sessionPopTurns: panel.querySelector<HTMLElement>('#ai-session-pop-turns'),
        sessionModel: panel.querySelector<HTMLElement>('#ai-session-model'),
        sessionTools: panel.querySelector<HTMLElement>('#ai-session-tools'),
        sessionTtft: panel.querySelector<HTMLElement>('#ai-session-ttft'),
        sessionTps: panel.querySelector<HTMLElement>('#ai-session-tps'),
        tokenPop: panel.querySelector<HTMLDivElement>('#ai-token-pop'),
        tokenPopTotal: panel.querySelector<HTMLElement>('#ai-token-pop-total'),
        tokenHit: panel.querySelector<HTMLElement>('#ai-token-hit'),
        tokenUncached: panel.querySelector<HTMLElement>('#ai-token-uncached'),
        tokenCached: panel.querySelector<HTMLElement>('#ai-token-cached'),
        tokenOutput: panel.querySelector<HTMLElement>('#ai-token-output'),
        ctxBtn: panel.querySelector<HTMLButtonElement>('#ai-ctx-btn'),
        ctxRing: panel.querySelector<HTMLSpanElement>('#ai-ctx-ring'),
        statsCtxPct: panel.querySelector<HTMLSpanElement>('#ai-stats-ctx-pct'),
        ctxPop: panel.querySelector<HTMLDivElement>('#ai-ctx-pop'),
        ctxPopPct: panel.querySelector<HTMLElement>('#ai-ctx-pop-pct'),
        ctxPopSize: panel.querySelector<HTMLSpanElement>('#ai-ctx-pop-size'),
        ctxSegSystem: panel.querySelector<HTMLElement>('#ai-ctx-seg-system'),
        ctxSegTools: panel.querySelector<HTMLElement>('#ai-ctx-seg-tools'),
        ctxSegMessages: panel.querySelector<HTMLElement>('#ai-ctx-seg-messages'),
        ctxTokSystem: panel.querySelector<HTMLElement>('#ai-ctx-tok-system'),
        ctxTokTools: panel.querySelector<HTMLElement>('#ai-ctx-tok-tools'),
        ctxTokMessages: panel.querySelector<HTMLElement>('#ai-ctx-tok-messages'),
        ctxTokSaved: panel.querySelector<HTMLElement>('#ai-ctx-tok-saved'),
        ctxSavedTip: panel.querySelector<HTMLButtonElement>('#ai-ctx-saved-tip'),
        ctxPopCompact: panel.querySelector<HTMLButtonElement>('#ai-ctx-pop-compact'),
    };
}
