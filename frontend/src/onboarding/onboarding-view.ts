// onboarding/onboarding-view.ts：按使用模式组织首次启动向导与设置草稿。
// 预览读取草稿，确认后才通过宿主应用窗口设置和 Agent Harness 偏好。
import {escapeHtml} from '../core/escape.ts';
import {iconSvg} from '../core/icons.ts';
import {themeRegistry} from '../core/theme/theme-registry.ts';
import {renderNotificationPreview, renderPreview, type Mode, type NotificationTargets} from './preview.ts';

type SettingValue = string | number | boolean;
type Font = {id: string; name: string; family: string};
type Setting = {
    key: string;
    label: string;
    detail?: string;
    choices?: Array<readonly [SettingValue, string]>;
};
type Values = Record<string, unknown>;

export type OnboardingDeps = {
    root: HTMLElement;
    getSettings: () => Record<string, unknown>;
    commitSettings: (changes: Record<string, SettingValue>) => void;
    harness: {
        read: () => Promise<Record<string, boolean>>;
        write: (changes: Record<string, boolean>) => Promise<void>;
    };
    notificationTargets: NotificationTargets;
    fonts: {ui: Font[]; cjk: Font[]};
    markDone: (mode: Mode | null) => void;
    setVisible: (open: boolean) => void;
    openAIPanel: () => void;
};

const STEP_LABELS = {
    mode: '使用模式',
    common: '常用设置',
    panel: 'AI 面板',
    harness: '任务提醒',
    appearance: '界面外观',
    review: '确认设置',
};
type Step = keyof typeof STEP_LABELS;
const NEXT_LABELS: Partial<Record<Step, string>> = {mode: '继续配置', appearance: '检查设置', review: '开始使用'};
const AI_STEPS: Step[] = ['mode', 'common', 'panel', 'harness', 'appearance', 'review'];
const LITE_STEPS: Step[] = ['mode', 'common', 'appearance', 'review'];
const GUIDE_KEYS = new Set(['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);

// 先于应用快捷键注册。向导和窗口按钮继续使用浏览器原生键盘行为。
export function installOnboardingInputLock(root: HTMLElement, target: Window): void {
    function lock(event: Event): void {
        if (root.classList.contains('hidden')) return;
        event.stopImmediatePropagation();
        const key = event as KeyboardEvent;
        if (!GUIDE_KEYS.has(key.key) || key.ctrlKey || key.altKey || key.metaKey) event.preventDefault();
    }
    for (const type of ['keydown', 'keyup', 'keypress', 'contextmenu', 'dragover', 'drop']) {
        target.addEventListener(type, lock, {capture: true});
    }
}

const MODES: Record<Mode, {name: string; icon: string; description: string; settings: Setting[]}> = {
    code: {
        name: '编程模式', icon: 'code', description: '编辑代码和配置文件，使用终端、Git 和 AI 助手。',
        settings: [
            {key: 'keyStyle', label: '快捷键风格', choices: [['candysweet', '混合'], ['jetbrains', 'JetBrains'], ['vscode', 'VS Code']]},
            {key: 'autoSave', label: '自动保存'},
            {key: 'treeGuides', label: '文件树层级线'},
            {key: 'codeGuides', label: '代码缩进线'},
            {key: 'codeWrap', label: '代码自动换行'},
        ],
    },
    office: {
        name: '办公模式', icon: 'doc', description: '整理文档和表格，用 AI 辅助写作。',
        settings: [
            {key: 'autoSave', label: '自动保存'},
            {key: 'mdScrollSync', label: 'Markdown 双栏滚动同步'},
            {key: 'mdLineNumbers', label: 'Markdown 代码块行号'},
            {key: 'showBanners', label: '显示文件提示条'},
        ],
    },
    lite: {
        name: '轻量模式', icon: 'zap', description: '快速浏览 CSV、JSON 和其他数据文件。',
        settings: [
            {key: 'treeExpandDefault', label: '文件树默认状态', choices: [['expand', '展开'], ['collapse', '折叠']]},
            {key: 'showBanners', label: '显示文件提示条'},
            {key: 'mdLineNumbers', label: 'Markdown 代码块行号'},
        ],
    },
};

const PANEL_LAYOUT: Setting[] = [
    {key: 'aiFloatMode', label: '显示方式', choices: [['dock', '分栏'], ['fullscreen', '全屏']]},
    {key: 'aiPanelSide', label: 'AI 面板停靠位置', choices: [['left', '左侧'], ['right', '右侧']]},
];
const CHAT_CONFIG: Setting[] = [
    {key: 'suggestNext', label: '预测下一句', detail: '回复结束后建议下一条消息，按 Tab 采纳。符合条件时会额外请求一次模型。'},
    {key: 'autoTitle', label: '自动生成会话标题', detail: '根据对话内容命名，方便日后查找。'},
];
const PANEL_CHAT: Setting[] = [
    {key: 'aiShowThinking', label: '显示思考过程'},
    {key: 'aiSendKey', label: '发送快捷键', choices: [['enter', 'Enter'], ['ctrl-enter', 'Ctrl+Enter']]},
    ...CHAT_CONFIG,
];

const HARNESS_GROUPS: Array<{title: string; fields: Setting[]}> = [
    {title: '通知方式', fields: [
        {key: 'notifySystem', label: 'Windows 系统通知', detail: '窗口失焦或最小化时弹出。'},
        {key: 'notifyInApp', label: '应用内弹出提醒', detail: '应用在前台且正在查看其他会话时弹出。'},
    ]},
    {title: '提醒事件', fields: [
        {key: 'notifyFinish', label: '任务完成时通知'},
        {key: 'notifyError', label: '任务失败时通知'},
        {key: 'notifyAsk', label: 'AI 提问时通知'},
        {key: 'notifyApprove', label: '待审批时通知'},
    ]},
];
const HARNESS_SETTINGS = HARNESS_GROUPS.flatMap(({fields}) => fields);
const AI_CONFIG_SETTINGS = [...CHAT_CONFIG, ...HARNESS_SETTINGS];
const AI_CONFIG_KEYS = new Set(AI_CONFIG_SETTINGS.map(({key}) => key));

function panelLayoutFields(values: Values): Setting[] {
    return PANEL_LAYOUT.filter(({key}) => key !== 'aiPanelSide' || values.aiFloatMode !== 'fullscreen');
}

function settingRow(setting: Setting, value: unknown): string {
    const {key, label, detail, choices} = setting;
    const labelId = `ob-label-${key}`;
    const detailId = `ob-detail-${key}`;
    const described = detail ? ` aria-describedby="${detailId}"` : '';
    const control = choices
        ? `<div class="ob-seg" role="group" aria-labelledby="${labelId}"${described}>${choices.map(([choice, text], index) =>
            `<button type="button" id="ob-${key}-${index}" data-ob-choice="${index}" aria-pressed="${value === choice}">${escapeHtml(text)}</button>`
        ).join('')}</div>`
        : `<button type="button" class="ob-sw" id="ob-${key}" aria-labelledby="${labelId}" aria-pressed="${Boolean(value)}"${described}><span></span></button>`;
    const copy = detail ? `<span class="ob-setting-copy"><span id="${labelId}">${label}</span><span id="${detailId}" class="ob-setting-detail">${detail}</span></span>`
        : `<span id="${labelId}">${label}</span>`;
    return `<div class="ob-row-setting" data-ob-setting="${key}">${copy}${control}</div>`;
}

function modeCards(selected: Mode): string {
    return `<div class="ob-modes" role="group" aria-labelledby="ob-heading">${Object.entries(MODES).map(([mode, item]) => `
        <button type="button" class="ob-mode" id="ob-mode-${mode}" data-ob-mode="${mode}" aria-pressed="${selected === mode}">
            <span class="ob-mode-icon">${iconSvg(item.icon, 20)}</span>
            <span class="ob-mode-copy"><strong>${item.name}</strong><span>${item.description}</span></span>
            <span class="ob-mode-check" aria-hidden="true">${iconSvg('check', 12)}</span>
        </button>`).join('')}</div>`;
}

function previewPanel(label: string, title: string, diagram: string, caption = ''): string {
    return `<figure class="ob-preview">
        <div class="ob-preview-head"><span>${label}</span><strong>${title}</strong></div>
        ${diagram}
        ${caption ? `<figcaption>${caption}</figcaption>` : ''}
    </figure>`;
}

function summaryGroup(title: string, fields: Setting[], values: Record<string, unknown>): string {
    return `<section class="ob-summary-card"><h2>${title}</h2><dl>${fields.map(({key, label, choices}) => {
        const value = values[key];
        const text = choices?.find(([choice]) => choice === value)?.[1]
            ?? (key === 'theme' ? themeRegistry.getUiTheme(String(value))?.name : value);
        return `<div><dt>${label}</dt><dd>${escapeHtml(choices ? text : (value ? '开启' : '关闭'))}</dd></div>`;
    }).join('')}</dl></section>`;
}

function settingsCard(fields: Setting[], values: Values, title?: string): string {
    return `<section class="ob-settings">${title ? `<h2>${title}</h2>` : ''}
        ${fields.map((field) => settingRow(field, values[field.key])).join('')}</section>`;
}

export function createOnboardingView(deps: OnboardingDeps) {
    const {root, fonts} = deps;
    const appearance: Setting[] = [
        {key: 'theme', label: '主题', choices: [['dark', '深色'], ['light', '浅色']]},
        {key: 'uiFont', label: '界面字体', choices: fonts.ui.map(({id, name}) => [id, name])},
        {key: 'uiCjkFont', label: '中文字体', choices: fonts.cjk.map(({id, name}) => [id, name])},
        {key: 'writingFontSize', label: '写作正文字号', choices: [[14, '14 px'], [16, '16 px'], [18, '18 px']]},
    ];
    let step = 0;
    let mode: Mode = 'code';
    let draft: Record<string, SettingValue> = {};
    let opened = false;
    let aiLoad: {values?: Record<string, boolean>; failed?: boolean} | null = null;
    let saving = false;
    let saveError = false;

    const steps = () => mode === 'lite' ? LITE_STEPS : AI_STEPS;
    const currentStep = () => steps()[step];
    const currentValues = (): Values => ({...deps.getSettings(), ...aiLoad?.values, ...draft});

    function fieldsFor(id: Step, values: Values): Setting[] {
        switch (id) {
            case 'common': return MODES[mode].settings;
            case 'panel': return [...panelLayoutFields(values), ...PANEL_CHAT];
            case 'harness': return HARNESS_SETTINGS;
            case 'appearance': return appearance;
            default: return [];
        }
    }

    function modePreview(values: Values, layoutExample = false): string {
        return renderPreview(mode, {
            aiFloat: layoutExample || values.aiFloatMode !== 'fullscreen' ? 'dock' : 'fullscreen',
            aiSide: values.aiPanelSide === 'left' ? 'left' : 'right',
            thinking: values.aiShowThinking !== false,
            suggestNext: values.suggestNext !== false,
            autoTitle: values.autoTitle !== false,
            sendKey: values.aiSendKey === 'ctrl-enter' ? 'Ctrl+Enter' : 'Enter',
            banner: values.showBanners !== false,
            expand: values.treeExpandDefault === 'collapse' ? 'collapse' : 'expand',
            live: Boolean((values.completion as {live?: boolean} | undefined)?.live),
            treeGuides: Boolean(values.treeGuides),
        });
    }

    function appearancePreview(values: Record<string, unknown>): string {
        const theme = themeRegistry.getUiTheme(String(values.theme));
        const ui = fonts.ui.find(({id}) => id === values.uiFont) ?? fonts.ui[0];
        const cjk = fonts.cjk.find(({id}) => id === values.uiCjkFont) ?? fonts.cjk[0];
        const size = Number(values.writingFontSize) || 16;
        const style = [
            `--ob-sample-bg:${theme?.vars?.['--bg'] ?? 'var(--bg)'}`,
            `--ob-sample-text:${theme?.vars?.['--text'] ?? 'var(--text)'}`,
            `--ob-sample-muted:${theme?.vars?.['--muted'] ?? 'var(--muted)'}`,
            `--ob-sample-size:${size}px`,
            `font-family:${ui.family}, ${cjk.family}, sans-serif`,
        ].join(';');
        return previewPanel('外观预览', escapeHtml(theme?.name ?? ''), `
            <div class="ob-fontcard" style="${escapeHtml(style)}">
                <p class="ob-sample-file">${iconSvg('doc', 14)} 项目笔记.md</p>
                <p class="ob-sample-title">数据整理笔记</p>
                <p>先检查表头、日期格式和缺失值，再把需要复核的记录标出来。</p>
                <p class="ob-sample-meta">Markdown · ${size} px</p>
            </div>`);
    }

    function stepContent(id: Step): [string, string, string] {
        const item = MODES[mode];
        const values = currentValues();
        if (id === 'mode') {
            const preview = previewPanel('界面预览', item.name, modePreview(values, true), '切换模式可预览对应的工作场景。');
            return ['选择你的使用模式', '按主要用途选择，接下来可以调整对应的常用设置。',
                `<div class="ob-columns">${modeCards(mode)}${preview}</div>`];
        }
        if (id === 'review') {
            const cards = steps().filter((section) => section !== 'mode' && section !== 'review').map((section) =>
                summaryGroup(section === 'common' ? item.name : STEP_LABELS[section], fieldsFor(section, values), values));
            return ['确认你的设置', '开始使用后，这些选项仍可在设置中调整。',
                `${saveError ? '<p class="ob-feedback" role="alert">保存 AI 偏好失败，请再试一次。</p>' : ''}
                <div class="ob-summary">${cards.join('')}</div>`];
        }
        if (id === 'harness') {
            const cards = HARNESS_GROUPS.map(({title, fields}) => settingsCard(fields, values, title)).join('');
            const preview = previewPanel('通知预览', '前台与后台', renderNotificationPreview(values, deps.notificationTargets));
            return ['Agent Harness · 任务提醒', '选择哪些任务事件需要提醒，以及提醒在哪里出现。',
                `<div class="ob-columns"><div class="ob-setting-stack">${cards}</div>${preview}</div>`];
        }
        if (id === 'panel') {
            const status = aiLoad?.failed
                ? '<div class="ob-feedback" role="alert">读取设置失败。<button type="button" class="ob-btn" data-ob-retry>重试</button></div>'
                : '<p class="ob-feedback" role="status">正在读取 AI 偏好…</p>';
            const cards = settingsCard(panelLayoutFields(values), values, '布局') + settingsCard(PANEL_CHAT, values, '对话体验');
            const preview = previewPanel('界面预览', '编辑区与会话', modePreview(values));
            return ['设置 AI 面板', '调整面板位置、会话标题和输入框里的建议。',
                aiLoad?.values ? `<div class="ob-columns"><div class="ob-setting-stack">${cards}</div>${preview}</div>` : status];
        }
        const preview = id === 'appearance' ? appearancePreview(values) : previewPanel('界面预览', item.name, modePreview(values));
        const content = `<div class="ob-columns">${settingsCard(fieldsFor(id, values), values)}${preview}</div>`;
        if (id === 'appearance') return ['调整界面外观', '预览主题、字体和写作正文字号。', content];
        return [`配置${item.name}`, '保留当前值，或按习惯调整以下选项。', content];
    }

    function paint({focusId = 'ob-heading', direction}: {focusId?: string; direction?: 'forward' | 'back'} = {}): void {
        const scrollTop = direction ? 0 : (root.querySelector('.ob')?.scrollTop ?? 0);
        const id = currentStep();
        const [title, description, content] = stepContent(id);
        const progress = steps().map((section, index) => `<li${index === step ? ' aria-current="step"' : ''}${index < step ? ' class="done"' : ''}>
            <span class="ob-step-icon" aria-hidden="true">${index < step ? iconSvg('check', 12) : index + 1}</span>
            <span>${STEP_LABELS[section]}</span></li>`).join('');
        const nextLabel = saving ? '正在保存…' : NEXT_LABELS[id] ?? '下一步';
        root.innerHTML = `<div class="ob"><div class="ob-shell">
            <header class="ob-hd">
                <div class="ob-hd-top">
                    <p id="ob-title">首次设置</p>
                    <button type="button" class="ob-skip" data-ob-skip${saving ? ' disabled' : ''}>跳过引导</button>
                </div>
                <ol class="ob-progress" aria-label="引导进度">${progress}</ol>
            </header>
            <section class="ob-bd" aria-labelledby="ob-heading"${direction ? ` data-ob-enter="${direction}"` : ''}>
                <h1 id="ob-heading" tabindex="-1">${title}</h1>
                <p class="ob-subtitle">${description}</p>
                ${content}
            </section>
            <footer class="ob-ft">
                ${step > 0 ? `<button type="button" class="ob-btn" data-ob-back${saving ? ' disabled' : ''}>${iconSvg('chevron-left', 14)}上一步</button>` : ''}
                <button type="button" class="ob-btn pri" data-ob-next${saving || (id === 'panel' && !aiLoad?.values) ? ' disabled' : ''}>
                    ${nextLabel}
                    ${iconSvg(id === 'review' ? 'check' : 'chevron-right', 14)}
                </button>
            </footer>
        </div></div>`;
        if (focusId !== 'ob-heading') root.querySelector('.ob')!.scrollTop = scrollTop;
        root.querySelector<HTMLElement>(`#${focusId}`)?.focus({preventScroll: true});
    }

    function close(): void {
        if (!opened) return;
        opened = false;
        root.innerHTML = '';
        deps.setVisible(false);
    }

    function loadAISettings(direction?: 'forward'): void {
        const load: NonNullable<typeof aiLoad> = {};
        aiLoad = load;
        void deps.harness.read().then((values) => {
            load.values = values;
        }).catch((error) => {
            load.failed = true;
            console.warn('[onboarding] 读取 AI 偏好失败', error);
        }).finally(() => {
            if (opened && aiLoad === load && currentStep() === 'panel') paint({direction});
        });
    }

    function draftChanges(fields: Setting[], baseline: Values): Record<string, SettingValue> {
        return Object.fromEntries(fields.filter(({key}) => key in draft && draft[key] !== baseline[key])
            .map(({key}) => [key, draft[key]]));
    }

    async function finish(save: boolean): Promise<void> {
        const selected = save ? mode : null;
        if (selected) {
            const load = aiLoad;
            const aiChanges = selected === 'lite' || !load?.values ? {} : draftChanges(AI_CONFIG_SETTINGS, load.values);
            if (Object.keys(aiChanges).length) {
                saving = true;
                saveError = false;
                paint();
                try {
                    await deps.harness.write(aiChanges as Record<string, boolean>);
                } catch (error) {
                    console.warn('[onboarding] 保存 AI 偏好失败', error);
                    if (opened && aiLoad === load) {
                        saving = false;
                        saveError = true;
                        paint();
                    }
                    return;
                }
                if (!opened || aiLoad !== load) return;
            }
            const values = currentValues();
            const fields = steps().flatMap((id) => fieldsFor(id, values)).filter(({key}) => !AI_CONFIG_KEYS.has(key));
            const changes = draftChanges(fields, deps.getSettings());
            if (Object.keys(changes).length) deps.commitSettings(changes);
        }
        try {
            deps.markDone(selected);
        } catch (error) {
            console.warn('[onboarding] 写入完成状态失败', error);
        }
        close();
        if (selected && selected !== 'lite') deps.openAIPanel();
    }

    /**
     * 打开向导。
     * @param seed 上次选过的模式（启动时由 onboarding.json 带出来）。向导版本升级导致
     *             done 变假时，mode 仍留在文件里，这里用它把那张卡预选上，用户不必重选。
     *             帮助菜单 / 设置页重进不传，落回默认。
     */
    function open(seed?: string | null): void {
        if (opened) return;
        opened = true;
        step = 0;
        mode = seed === 'code' || seed === 'office' || seed === 'lite' ? (seed as Mode) : 'code';
        draft = {};
        aiLoad = null;
        saving = false;
        saveError = false;
        deps.setVisible(true);
        paint();
    }

    root.addEventListener('click', (event) => {
        const button = (event.target as Element).closest<HTMLButtonElement>('button');
        if (!opened || saving || !button || button.disabled) return;
        if ('obMode' in button.dataset) {
            mode = button.dataset.obMode as Mode;
            paint({focusId: button.id});
        } else if ('obNext' in button.dataset) {
            if (currentStep() === 'review') void finish(true);
            else if (currentStep() !== 'panel' || aiLoad?.values) {
                step++;
                const loadingAI = currentStep() === 'panel' && !aiLoad;
                if (loadingAI) loadAISettings('forward');
                paint({direction: loadingAI ? undefined : 'forward'});
            }
        } else if ('obBack' in button.dataset) {
            step--;
            paint({direction: 'back', focusId: step === 0 ? `ob-mode-${mode}` : 'ob-heading'});
        } else if ('obSkip' in button.dataset) {
            void finish(false);
        } else if ('obRetry' in button.dataset) {
            loadAISettings();
            paint();
        } else {
            const key = button.closest<HTMLElement>('[data-ob-setting]')?.dataset.obSetting;
            const fields = fieldsFor(currentStep(), currentValues());
            const field = fields.find((item) => item.key === key);
            if (!field) return;
            draft[field.key] = field.choices ? field.choices[Number(button.dataset.obChoice)][0]
                : button.getAttribute('aria-pressed') !== 'true';
            paint({focusId: button.id});
        }
    });

    return {open, close, isOpen: () => opened};
}
