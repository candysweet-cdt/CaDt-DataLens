// onboarding/onboarding-view.ts：按使用模式组织首次启动向导与设置草稿。
// 预览读取草稿，确认后才通过宿主应用窗口设置和 Agent Harness 偏好。
import {escapeHtml} from '../core/escape.ts';
import {iconSvg} from '../core/icons.ts';
import {themeRegistry} from '../core/theme/theme-registry.ts';
import {renderNotificationPreview, renderPreview, type Mode, type NotificationTargets} from './preview.ts';
import {createSegmentedControl, type SegmentedControl} from '../core/ui/segmented-control.ts';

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
    /** 打开设置 → 模型：向导先让出画面，设置窗关掉后由宿主负责把向导请回来（resume）。 */
    openModelSettings?: () => void;
    harness: {
        // 值域是布尔开关 + 权限档字符串；宿主侧的适配层（ai-panel-host）负责收窄到真实端口。
        read: () => Promise<Record<string, SettingValue>>;
        write: (changes: Record<string, SettingValue>) => Promise<void>;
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

// ===== 引导期间的输入锁 =====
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
    {key: 'aiPanelSide', label: 'AI 面板停靠位置', choices: [['left', '左侧'], ['right', '右侧']]},
];
// 界面显示：过程步骤（思考 / 工具调用链）的呈现样式。属于通用设置，完成时经 commitSettings 落盘。
const PANEL_DISPLAY: Setting[] = [
    {key: 'aiToolChainStyle', label: '过程步骤样式', detail: '思考与工具调用过程的呈现方式。',
     choices: [['quote', '引用块'], ['card', '胶囊卡片']]},
];
const PANEL_CHAT: Setting[] = [
    {key: 'suggestNext', label: '预测下一句', detail: '回复结束后建议下一条消息，按 Tab 采纳。符合条件时会额外请求一次模型。'},
];
// 权限与审批：默认档与首次启动的产品默认一致（自动审批 + AI 分类器复核）。
// 档位不提供「完全权限」——首次引导不放这一档，要开去设置 → 权限（那里有二次确认）。
const PANEL_PERMISSIONS: Setting[] = [
    {key: 'defaultScope', label: '默认读写权限', detail: '仅对新建会话生效；已有会话保持各自档位。',
     choices: [['read', '只读访问'], ['edit', '每次询问'], ['auto', '自动审批']]},
    {key: 'autoClassifier', label: 'AI 分类器复核', detail: '规则无法判定时由大模型判定；与端侧分类器结合时负责二次复核。'},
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
const AI_CONFIG_SETTINGS = [...PANEL_CHAT, ...PANEL_PERMISSIONS, ...HARNESS_SETTINGS];
const AI_CONFIG_KEYS = new Set(AI_CONFIG_SETTINGS.map(({key}) => key));

// ===== 步骤内的设置控件构造 =====
function settingRow(setting: Setting, value: unknown): string {
    const {key, label, detail, choices} = setting;
    const labelId = `ob-label-${key}`;
    const detailId = `ob-detail-${key}`;
    const described = detail ? ` aria-describedby="${detailId}"` : '';
    const control = choices
        ? `<div class="ob-seg" id="ob-${key}" data-ob-seg="${key}" role="group" aria-labelledby="${labelId}"${described}>${choices.map(([choice, text], index) =>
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

// ===== 工厂与步骤数据 =====
export function createOnboardingView(deps: OnboardingDeps) {
    const {root, fonts} = deps;
    const appearance: Setting[] = [
        {key: 'theme', label: '主题', choices: [['dark', '深色'], ['light', '浅色']]},
        {key: 'uiFont', label: '界面字体', choices: fonts.ui.map(({id, name}) => [id, name])},
        {key: 'uiCjkFont', label: '中文字体', choices: fonts.cjk.map(({id, name}) => [id, name])},
        {key: 'writingFontSize', label: '写作正文字号', choices: [[14, '14 px'], [16, '16 px'], [18, '18 px']]},
    ];
    let step = 0;
    // 上一次真正画出来的步骤。换步才让轨道播填充动画，同一档内的重绘（读取 AI 偏好回填等）不重播。
    let paintedStep = 0;
    let mode: Mode = 'code';
    let draft: Record<string, SettingValue> = {};
    let opened = false;
    let aiLoad: {values?: Record<string, SettingValue>; failed?: boolean} | null = null;
    // 去设置页配置模型时置位：画面让出去，状态原地保留，resume() 回到同一步。
    let paused = false;
    let saving = false;
    let saveError = false;
    const settingControls = new Map<string, SegmentedControl>();

    const steps = () => mode === 'lite' ? LITE_STEPS : AI_STEPS;
    const currentStep = () => steps()[step];
    const currentValues = (): Values => ({...deps.getSettings(), ...aiLoad?.values, ...draft});

// ===== 各步骤字段定义 =====
    function fieldsFor(id: Step, values: Values): Setting[] {
        switch (id) {
            case 'common': return MODES[mode].settings;
            case 'panel': return [...PANEL_LAYOUT, ...PANEL_DISPLAY, ...PANEL_CHAT, ...PANEL_PERMISSIONS];
            case 'harness': return HARNESS_SETTINGS;
            case 'appearance': return appearance;
            default: return [];
        }
    }

// ===== 模式与外观预览 =====
    function modePreview(values: Values, layoutExample = false): string {
        return renderPreview(mode, {
            aiFloat: layoutExample || values.aiFloatMode !== 'fullscreen' ? 'dock' : 'fullscreen',
            aiSide: values.aiPanelSide === 'right' ? 'right' : 'left',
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

// ===== 步骤内容拼装 =====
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
            const goto = `<div class="ob-goto">
                <button type="button" class="ob-btn ob-goto-btn" data-ob-models>${iconSvg('gear', 14)}前往模型配置</button>
                <p class="ob-goto-note">还没配置模型？去 设置 → 模型 添加账号，配好回来这里继续。</p>
            </div>`;
            const cards = settingsCard(PANEL_LAYOUT, values, '布局')
                + settingsCard(PANEL_DISPLAY, values, '界面显示')
                + settingsCard(PANEL_CHAT, values, '对话体验')
                + settingsCard(PANEL_PERMISSIONS, values, '权限与审批');
            const preview = previewPanel('界面预览', '编辑区与会话', modePreview(values));
            return ['设置 AI 面板', '调整面板位置、显示样式、默认权限和输入框里的建议。',
                aiLoad?.values ? `<div class="ob-columns"><div class="ob-setting-stack">${goto}${cards}</div>${preview}</div>` : status];
        }
        const preview = id === 'appearance' ? appearancePreview(values) : previewPanel('界面预览', item.name, modePreview(values));
        const content = `<div class="ob-columns">${settingsCard(fieldsFor(id, values), values)}${preview}</div>`;
        if (id === 'appearance') return ['调整界面外观', '预览主题、字体和写作正文字号。', content];
        return [`配置${item.name}`, '保留当前值，或按习惯调整以下选项。', content];
    }

    type LeavingBody = {node: HTMLElement; top: number; height: number; width: number};

    /** 换步时把旧正文摘下来。innerHTML 一覆盖旧节点就没了，留着它才能做「滑出」这一半。 */
    function takeBody(): LeavingBody | null {
        const body = root.querySelector<HTMLElement>('.ob-bd');
        const shell = root.querySelector<HTMLElement>('.ob-shell');
        if (!body || !shell) return null;
        // 假 root（单测）没有布局能力：量不到尺寸就跳过滑出层，动画本身不在断言范围内。
        if (typeof body.getBoundingClientRect !== 'function' || typeof body.remove !== 'function') return null;
        const shellBox = shell.getBoundingClientRect();
        const box = body.getBoundingClientRect();
        body.removeAttribute('data-ob-enter'); // 留着的话旧层会把自己的入场动画再播一遍
        body.remove();
        return {node: body, top: box.top - shellBox.top, height: box.height, width: box.width};
    }

    /** 旧正文按原尺寸钉在新正文之后，整屏推走，结束后自行移除。 */
    function mountLeaving({node, top, height, width}: LeavingBody, direction: 'forward' | 'back'): void {
        const anchor = root.querySelector<HTMLElement>('.ob-bd');
        const shell = root.querySelector<HTMLElement>('.ob-shell');
        if (!anchor) return;
        node.classList.add('ob-bd-leaving');
        node.dataset.obLeave = direction;
        node.style.top = `${top}px`;
        node.style.width = `${width}px`;
        node.style.height = `${height}px`;
        node.setAttribute('aria-hidden', 'true');
        node.setAttribute('inert', ''); // 推屏中的残影不可聚焦、不可点
        anchor.insertAdjacentElement('afterend', node); // 插在正文后：footer 在树序上仍压着它
        shell?.classList.add('ob-shell-sliding'); // 推屏期间夹住内容列，别让新正文露在两侧留白里
        const drop = () => {
            node.remove();
            shell?.classList.remove('ob-shell-sliding');
        };
        // 只认自己这一层的动画：正文里的预览面板也可能带 animationend，会冒泡上来提前收掉残影。
        const onEnd = (event: AnimationEvent): void => {
            if (event.target !== node) return;
            node.removeEventListener('animationend', onEnd);
            drop();
        };
        node.addEventListener('animationend', onEnd);
        // 兜底：动画被关掉（prefers-reduced-motion 或测试环境）时 animationend 不会来。
        setTimeout(drop, 400);
    }

// ===== 绘制与步骤切换动画 =====
    function paint({focusId = 'ob-heading', direction}: {focusId?: string; direction?: 'forward' | 'back'} = {}): void {
        for (const control of settingControls.values()) control.destroy();
        settingControls.clear();
        const scrollTop = direction ? 0 : (root.querySelector('.ob')?.scrollTop ?? 0);
        const id = currentStep();
        const [title, description, content] = stepContent(id);
        const list = steps();
        const progress = list.map((section, index) => `<li${index === step ? ' aria-current="step"' : ''}${index < step ? ' class="done"' : ''}>
            <span class="ob-step-icon" aria-hidden="true">${index < step ? iconSvg('check', 14) : index + 1}</span>
            <span class="ob-step-label">${STEP_LABELS[section]}</span></li>`).join('');
        // 只有真正换了步才做推屏动画：读取 AI 偏好回来会带着同一个 direction 重绘一次，
        // 那次不算换步，否则内容会平白再滑一遍。
        const changed = direction !== undefined && paintedStep !== step;
        paintedStep = step;
        const span = Math.max(1, list.length - 1);
        const from = direction === 'back' ? Math.min(list.length - 1, step + 1) : Math.max(0, step - 1);
        const railStyle = `--ob-step-count:${list.length};--ob-step-progress:${(step / span).toFixed(4)}`
            + (changed ? `;--ob-step-from:${(from / span).toFixed(4)}` : '');
        const railEnter = changed ? ' data-ob-rail' : '';
        const nextLabel = saving ? '正在保存…' : NEXT_LABELS[id] ?? '下一步';
        const leaving = changed ? takeBody() : null;
        const enter = changed ? ` data-ob-enter="${direction}"` : '';
        root.innerHTML = `<div class="ob"><div class="ob-shell">
            <header class="ob-hd">
                <div class="ob-hd-top">
                    <p id="ob-title">首次设置</p>
                    <button type="button" class="ob-skip" data-ob-skip${saving ? ' disabled' : ''}>跳过引导</button>
                </div>
                <ol class="ob-progress" aria-label="引导进度" style="${railStyle}"${railEnter}>${progress}</ol>
            </header>
            <section class="ob-bd" aria-labelledby="ob-heading"${enter}>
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
        if (leaving && direction) mountLeaving(leaving, direction);
        mountSettingControls();
        if (focusId !== 'ob-heading') root.querySelector('.ob')!.scrollTop = scrollTop;
        const focusTarget = root.querySelector<HTMLElement>(`#${focusId}`)
            || root.querySelector<HTMLElement>('[data-ob-seg="' + focusId.replace(/^ob-/, '').replace(/-\d+$/, '') + '"] .seg-ctl-item.active');
        focusTarget?.focus({preventScroll: true});
    }

    function mountSettingControls(): void {
        const fields = fieldsFor(currentStep(), currentValues());
        for (const field of fields) {
            if (!field.choices) continue;
            const host = root.querySelector<HTMLElement>(`[data-ob-seg="${field.key}"]`);
            if (!host) continue;
            // 向导测试使用静态 DOM 桩；真实 DOM 才把静态按钮替换成通用分段控件。
            if (typeof host.replaceChildren !== 'function') continue;
            host.replaceChildren();
            const control = createSegmentedControl(
                field.choices.map(([value, label], index) => ({
                    value: String(value),
                    label,
                    attrs: {id: `ob-${field.key}-${index}`, 'data-ob-choice': String(index)},
                })),
                {
                    value: String(currentValues()[field.key]),
                    ariaLabel: field.label,
                    size: 'sm',
                    semantics: 'radio',
                    onChange: (value) => {
                        const choice = field.choices?.find(([candidate]) => String(candidate) === value);
                        if (!choice) return;
                        draft[field.key] = choice[0];
                        paint({focusId: `ob-${field.key}-${field.choices!.indexOf(choice)}`});
                    },
                },
            );
            host.appendChild(control.element);
            settingControls.set(field.key, control);
        }
    }

    function close(): void {
        if (!opened) return;
        opened = false;
        paused = false;
        for (const control of settingControls.values()) control.destroy();
        settingControls.clear();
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

// ===== 收尾：落盘设置并关闭 =====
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
                    await deps.harness.write(aiChanges);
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

// ===== 打开 / 暂停 / 恢复 =====
    /**
     * 打开向导。
     * @param seed 上次选过的模式（启动时由 onboarding.json 带出来）。向导版本升级导致
     *             done 变假时，mode 仍留在文件里，这里用它把那张卡预选上，用户不必重选。
     *             帮助菜单 / 设置页重进不传，落回默认。
     */
    function open(seed?: string | null): void {
        if (opened) return;
        opened = true;
        paused = false;
        step = 0;
        mode = seed === 'code' || seed === 'office' || seed === 'lite' ? (seed as Mode) : 'code';
        draft = {};
        aiLoad = null;
        saving = false;
        saveError = false;
        deps.setVisible(true);
        paint();
    }

    /** 暂停向导（去设置页配置模型）：画面让出去，step / 草稿 / 读取状态原地保留。 */
    function pause(): void {
        if (!opened || paused) return;
        paused = true;
        deps.setVisible(false);
    }

    /** 设置页关闭后回到暂停时的那一步。 */
    function resume(): void {
        if (!opened || !paused) return;
        paused = false;
        deps.setVisible(true);
        paint();
    }

    root.addEventListener('click', (event) => {
        const button = (event.target as Element).closest<HTMLButtonElement>('button');
        if (!opened || paused || saving || !button || button.disabled) return;
        // 通用分段控件已在自身根节点处理点击并重绘；这里不再按静态按钮回退消费一次。
        const segmentedRoot = button.closest('.seg-ctl') as Element | null;
        if (segmentedRoot?.classList?.contains('seg-ctl')) return;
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
        } else if ('obModels' in button.dataset) {
            deps.openModelSettings?.();
        } else if ('obRetry' in button.dataset) {
            loadAISettings();
            paint();
        } else if ('obChoice' in button.dataset) {
            // 静态 DOM 桩 / 渐进增强回退：通用控件未接管时仍按原按钮工作。
            const key = button.closest<HTMLElement>('[data-ob-setting]')?.dataset.obSetting;
            const fields = fieldsFor(currentStep(), currentValues());
            const field = fields.find((item) => item.key === key);
            if (!field?.choices) return;
            draft[field.key] = field.choices[Number(button.dataset.obChoice)][0];
            paint({focusId: button.id});
        } else {
            const key = button.closest<HTMLElement>('[data-ob-setting]')?.dataset.obSetting;
            const fields = fieldsFor(currentStep(), currentValues());
            const field = fields.find((item) => item.key === key);
            if (!field || field.choices) return;
            draft[field.key] = button.getAttribute('aria-pressed') !== 'true';
            paint({focusId: button.id});
        }
    });

    return {open, close, pause, resume, isOpen: () => opened && !paused};
}
