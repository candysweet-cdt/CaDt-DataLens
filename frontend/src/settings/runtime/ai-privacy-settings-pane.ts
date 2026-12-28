// 设置页「隐私」分区（tier 2 settings）：只依赖 core（tier 0），绝不 import ai/。
// 识别纯函数引擎与策略真源均在 core/ai-settings/privacy-policy.ts 与 privacy-redact.ts。
// 试算框输入只活在闭包内存里：不写 config、不写 localStorage、不经过后端 IPC。

import {createButton, createSelect, createSwitch, createTextarea} from '../../core/ui/public.ts';
import {
    PRIVACY_KIND_META, isPrivacyKindEnabled, setPrivacyKindEnabled,
    inspectCustomWords, normalizeCustomWords, normalizePrivacyKinds, normalizePrivacyStyle, normalizePrivacyMediaMode,
    type PrivacyKind, type PrivacyStyle, type PrivacyMediaMode,
} from '../../core/ai-settings/privacy-policy.ts';
import {
    redactPrivacyText, formatPrivacyByKindSummary,
} from '../../core/ai-settings/privacy-redact.ts';
import type {AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import {createStandaloneAIPageStore} from './ai-settings-standalone.ts';
import {loadWailsRuntime, createRuntimeAdapter} from '../../core/wails-runtime.ts';

export type PrivacyPaneStoreLike = {
    getPageConfig: () => Record<string, any>;
    save: () => Promise<boolean>;
    isLoaded?: () => boolean;
    load?: () => Promise<boolean>;
};

export type AIPrivacyPaneDeps = {
    store: PrivacyPaneStoreLike;
    flash?: (message: string, isError?: boolean) => void;
};

const SANDBOX_DEFAULT_TEXT = '我的手机号是 13838385438，测试密钥 sk-ABCDEFGHIJKLMNOPQRSTUV123456';

/** 每类用于设置页「掩码示例」的固定合成样本（不是真实数据）。 */
const KIND_SAMPLE_INPUT: Record<PrivacyKind, {sample: string; customWords?: string[]}> = {
    api_key: {sample: 'key sk-ABCDEFGHIJKLMNOPQRSTUV123456'},
    private_key: {sample: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'},
    phone: {sample: '13838385438'},
    id_card: {sample: '11010519491231002X'},
    bank_card: {sample: '6228480402564890018'},
    email: {sample: 'zhangsan@example.com'},
    cookie: {sample: 'Cookie: sessionid=abc123def456; theme=dark'},
    webhook: {sample: 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-1234-1234-1234-123456789012'},
    username: {sample: String.raw`C:\Users\zhangsan\project`},
    address: {sample: '收货地址：杭州市西湖区文三路100号'},
    custom: {sample: '代号 机密Alpha', customWords: ['机密Alpha']},
    credit_code: {sample: '91330100MA27Y4T2AL'},
    passport: {sample: '护照 E12345678'},
    iban: {sample: 'DE89370400440532013000'},
};

function sampleOutputFor(kind: PrivacyKind, style: PrivacyStyle): string {
    const meta = PRIVACY_KIND_META.find(m => m.kind === kind);
    if (style !== 'placeholder') return meta?.sampleSmart || '';
    const spec = KIND_SAMPLE_INPUT[kind];
    if (!spec) return meta?.sampleSmart || '';
    const r = redactPrivacyText(spec.sample, {style, customWords: spec.customWords || []});
    return r.pairs[0]?.masked || meta?.sampleSmart || '';
}

export function renderAIPrivacySettingsPane(container: HTMLElement, deps: AIPrivacyPaneDeps): void {
    if (!container) return;
    const {store} = deps;
    const flash = deps.flash || (() => {});
    const pageView = store.getPageConfig();

    // 页面局部真源：用户在页面上的即时操作先更新本地 map（试算框零延迟响应），保存成功后写盘完成。
    let kindsMap = normalizePrivacyKinds(pageView.privacyKinds);
    let style: PrivacyStyle = normalizePrivacyStyle(pageView.privacyStyle);
    let mediaMode: PrivacyMediaMode = normalizePrivacyMediaMode(pageView.privacyMediaMode);
    let words: string[] = normalizeCustomWords(pageView.privacyCustomWords);

    container.replaceChildren();

    // 1) 说明卡
    const introCard = document.createElement('div');
    introCard.className = 'set-card ai-privacy-intro-card';
    const introTitle = document.createElement('div');
    introTitle.className = 'set-group-title';
    introTitle.textContent = '隐私识别与出站脱敏';
    const introDesc = document.createElement('div');
    introDesc.className = 'set-desc';
    introDesc.textContent = '这里决定「识别哪些类型的敏感信息」。某类关闭后，发送前提醒与发往模型的脱敏都不再处理这一类；对哪些模型账号和会话启用脱敏，由账号编辑器里的「隐私模式」和会话「隐私」菜单分别控制。所有识别均在本地完成；聊天界面与本地记录始终显示原文。';
    introCard.append(introTitle, introDesc);
    container.appendChild(introCard);

    // 2) 全局显示选项卡（2 行）
    const optCard = document.createElement('div');
    optCard.className = 'set-card';

    const styleRow = document.createElement('div');
    styleRow.className = 'set-row';
    const styleMain = document.createElement('div');
    styleMain.className = 'set-main';
    const styleTitle = document.createElement('div');
    styleTitle.className = 'set-title';
    styleTitle.textContent = '掩码风格';
    const styleDesc = document.createElement('div');
    styleDesc.className = 'set-desc';
    styleDesc.textContent = '手机号等可读信息如何打码；密钥类始终保持编号占位不露首尾。';
    styleMain.append(styleTitle, styleDesc);
    const styleControl = document.createElement('div');
    styleControl.className = 'set-control';
    const styleSelect = createSelect({
        title: '掩码风格',
        options: [
            {value: 'smart', label: '智能掩码（手机号 138****5438）'},
            {value: 'placeholder', label: '全部编号占位（如 [PRIV_PHONE_1]）'},
        ],
        value: style,
    });
    styleSelect.setValue(style);
    styleControl.appendChild(styleSelect.element);
    styleRow.append(styleMain, styleControl);

    const mediaRow = document.createElement('div');
    mediaRow.className = 'set-row';
    const mediaMain = document.createElement('div');
    mediaMain.className = 'set-main';
    const mediaTitle = document.createElement('div');
    mediaTitle.className = 'set-title';
    mediaTitle.textContent = '图片/视频媒体处理';
    const mediaDesc = document.createElement('div');
    mediaDesc.className = 'set-desc';
    mediaDesc.textContent = 'L2 下图片本身不做文字识别；L3 等级始终默认省略媒体。';
    mediaMain.append(mediaTitle, mediaDesc);
    const mediaControl = document.createElement('div');
    mediaControl.className = 'set-control';
    const mediaSelect = createSelect({
        title: '媒体处理方式',
        options: [
            {value: 'keep', label: '按等级默认（L1/L2 照发并提示，L3 省略）'},
            {value: 'omit', label: '一律省略媒体（任何等级都不发图片/视频）'},
        ],
        value: mediaMode,
    });
    mediaSelect.setValue(mediaMode);
    mediaControl.appendChild(mediaSelect.element);
    mediaRow.append(mediaMain, mediaControl);

    optCard.append(styleRow, mediaRow);
    container.appendChild(optCard);

    // 4) 本地试算预览先建引用（类别行开关变化时立刻刷新它）
    const sandboxInput = createTextarea({
        rows: 3,
        placeholder: '输入想测试的文字…',
        attrs: {'aria-label': '隐私本地试算输入'},
    });
    sandboxInput.control.value = SANDBOX_DEFAULT_TEXT;
    const sandboxResult = document.createElement('pre');
    sandboxResult.className = 'ai-privacy-sandbox-result';
    const sandboxCount = document.createElement('div');
    sandboxCount.className = 'set-desc ai-privacy-sandbox-count';

    const currentWordsForScan = () => inspectCustomWords(wordsTextarea.control.value).words;

    function runSandbox() {
        const text = sandboxInput.control.value || '';
        const r = redactPrivacyText(text, {
            style, customWords: currentWordsForScan(),
            disabledKinds: new Set(PRIVACY_KIND_META.filter(m => !isPrivacyKindEnabled(m.kind, kindsMap)).map(m => m.kind)),
            tokenMap: new Map<string, string>(),
        });
        sandboxResult.textContent = r.text || '（空）';
        const summary = formatPrivacyByKindSummary(r.byKind);
        sandboxCount.textContent = r.count > 0 ? `命中 ${r.count} 处：${summary}` : '命中：无敏感信息';
    }

    // 3) 逐类别配置行
    const kindsCard = document.createElement('div');
    kindsCard.className = 'set-card';
    const kindsTitle = document.createElement('div');
    kindsTitle.className = 'set-group-title';
    kindsTitle.textContent = '识别类别开关（每个类别可单独控制）';
    kindsCard.appendChild(kindsTitle);

    const sampleNodes: Partial<Record<PrivacyKind, HTMLElement>> = {};
    function refreshSamples() {
        for (const meta of PRIVACY_KIND_META) {
            const node = sampleNodes[meta.kind];
            if (node) node.textContent = sampleOutputFor(meta.kind, style);
        }
    }

    const wordsTextarea = createTextarea({
        rows: 4,
        placeholder: '每行一个敏感词或短语，例如你的姓名、家庭住址关键词、公司代号（至少 2 个字）…',
        attrs: {'aria-label': '自定义敏感词表'},
    });
    wordsTextarea.control.value = words.join('\n');
    const wordsStatus = document.createElement('div');
    wordsStatus.className = 'set-desc ai-privacy-words-status';

    function updateWordsCount() {
        const {words: valid, ignored} = inspectCustomWords(wordsTextarea.control.value);
        wordsStatus.textContent = `有效 ${valid.length} 条 · 已忽略 ${ignored} 条（单字、重复或超长）`;
        runSandbox();
    }

    const saveWords = () => {
        const nextWords = normalizeCustomWords(wordsTextarea.control.value);
        words = nextWords;
        wordsTextarea.control.value = nextWords.join('\n');
        updateWordsCount();
        saveKey('privacyCustomWords', nextWords).then(ok => {
            if (ok) flash('已保存自定义敏感词');
        });
    };

    wordsTextarea.control.addEventListener('input', updateWordsCount);
    wordsTextarea.control.addEventListener('change', saveWords);

    const wordsWrap = document.createElement('div');
    wordsWrap.className = 'ai-privacy-words-box';
    const wordsSaveBtn = createButton({label: '保存词表', size: 'sm', onClick: saveWords});
    const wordsBtnRow = document.createElement('div');
    wordsBtnRow.className = 'ai-privacy-words-actions';
    wordsBtnRow.append(wordsSaveBtn);
    wordsWrap.append(wordsTextarea.element, wordsStatus, wordsBtnRow);

    function saveKey(key: 'privacyKinds' | 'privacyStyle' | 'privacyMediaMode' | 'privacyCustomWords', value: unknown): Promise<boolean> {
        if (store.isLoaded && !store.isLoaded()) {
            flash('AI 配置尚未成功读取，无法保存；请稍后重试。', true);
            return Promise.resolve(false);
        }
        (pageView as any)[key] = value;
        return Promise.resolve(store.save()).then(ok => {
            if (!ok) flash('隐私设置保存失败，请重试。', true);
            return ok;
        }).catch(err => {
            flash('隐私设置保存异常：' + String(err), true);
            return false;
        });
    }

    for (const meta of PRIVACY_KIND_META) {
        const row = document.createElement('div');
        row.className = 'set-row ai-privacy-kind-row';
        row.dataset.kind = meta.kind;

        const main = document.createElement('div');
        main.className = 'set-main';
        const title = document.createElement('div');
        title.className = 'set-title';
        title.textContent = meta.label;
        const desc = document.createElement('div');
        desc.className = 'set-desc';
        desc.textContent = meta.description;
        main.append(title, desc);

        const control = document.createElement('div');
        control.className = 'set-control ai-privacy-kind-control';
        const sampleCode = document.createElement('code');
        sampleCode.className = 'ai-privacy-kind-sample';
        sampleNodes[meta.kind] = sampleCode;

        const sw = createSwitch({
            checked: isPrivacyKindEnabled(meta.kind, kindsMap),
            title: '关闭后仅停用这一类信息的识别与掩码，其他类别不受影响；不会关闭隐私模式总开关。',
            attrs: {'aria-label': meta.label},
        });
        sw.control.addEventListener('change', () => {
            const next = setPrivacyKindEnabled(kindsMap, meta.kind, sw.control.checked);
            kindsMap = next;
            runSandbox(); // 立即生效试算，不等网络/磁盘往返
            saveKey('privacyKinds', next);
        });

        control.append(sampleCode, sw.element);
        row.append(main, control);
        kindsCard.appendChild(row);

        if (meta.kind === 'custom') {
            const customBox = document.createElement('div');
            customBox.className = 'set-row-top';
            const label = document.createElement('div');
            label.className = 'set-desc';
            label.textContent = '自定义敏感词（字面匹配，正则元字符按普通字符处理）：';
            customBox.append(label, wordsWrap);
            kindsCard.appendChild(customBox);
        }
    }

    // 4) 本地试算卡
    const sandboxCard = document.createElement('div');
    sandboxCard.className = 'set-card ai-privacy-sandbox-card';
    const sandboxHead = document.createElement('div');
    sandboxHead.className = 'ai-privacy-sandbox-head';
    const sandboxTitle = document.createElement('span');
    sandboxTitle.className = 'set-group-title';
    sandboxTitle.textContent = '试试识别效果（纯本地测试，不会发送或保存）';
    const sandboxBody = document.createElement('div');
    sandboxBody.className = 'ai-privacy-sandbox-body';
    sandboxBody.append(sandboxInput.element, sandboxResult, sandboxCount);
    const toggleSandboxBtn = createButton({
        label: '收起试算', size: 'sm', appearance: 'plain',
        onClick: () => {
            const hidden = sandboxBody.classList.toggle('hidden');
            toggleSandboxBtn.textContent = hidden ? '展开试算' : '收起试算';
            toggleSandboxBtn.setAttribute('aria-expanded', String(!hidden));
        },
    });
    toggleSandboxBtn.setAttribute('aria-expanded', 'true');
    sandboxHead.append(sandboxTitle, toggleSandboxBtn);
    sandboxCard.append(sandboxHead, sandboxBody);

    container.append(kindsCard, sandboxCard);

    styleSelect.control.addEventListener('change', () => {
        style = normalizePrivacyStyle(styleSelect.control.value);
        refreshSamples();
        runSandbox();
        saveKey('privacyStyle', style);
    });
    mediaSelect.control.addEventListener('change', () => {
        mediaMode = normalizePrivacyMediaMode(mediaSelect.control.value);
        saveKey('privacyMediaMode', mediaMode);
    });
    sandboxInput.control.addEventListener('input', runSandbox);

    refreshSamples();
    updateWordsCount();
}

// ---------- 单例挂载辅助：主窗口内置设置弹窗与独立设置窗共用 ----------

let sharedStore: AIPageConfigStore | null = null;
let lastContainer: HTMLElement | null = null;
let loadingStore: Promise<boolean> | null = null;

async function emitConfigChangedBroadcast(): Promise<void> {
    try {
        const native = await loadWailsRuntime();
        const rt = createRuntimeAdapter(native);
        // origin 置空：本窗口也会按既有分支重读磁盘 AI 配置到内存 getConfig()，其余窗口同样刷新。
        if (rt && typeof rt.EventsEmit === 'function') rt.EventsEmit('ai-config-changed', {origin: ''});
    } catch {
        // 浏览器 dev 环境无 Wails 事件总线时静默降级
    }
}

export async function mountAIPrivacySettingsInDocument(opts: {
    backend: any;
    flash: (message: string, isError?: boolean) => void;
    store?: AIPageConfigStore;
}): Promise<void> {
    const paneEl = document.querySelector<HTMLElement>('.settings-pane[data-pane="privacy"]');
    const target: HTMLElement | null = paneEl
        ? (paneEl.querySelector<HTMLElement>('#ai-privacy-settings-root') || paneEl)
        : document.getElementById('ai-privacy-settings-root');
    if (!target) return;

    if (opts.store) {
        // 若宿主已有自己的 CAS store（独立设置窗 aiPagesHost），整个窗口统一共用它
        sharedStore = opts.store;
    } else if (!sharedStore) {
        sharedStore = createStandaloneAIPageStore({
            backend: opts.backend,
            flash: opts.flash,
            onPersisted: () => { void emitConfigChangedBroadcast(); },
        });
    }
    const store = sharedStore!;

    if (!store.isLoaded() && !loadingStore && store.load) {
        loadingStore = store.load().finally(() => { loadingStore = null; });
    }
    if (loadingStore) await loadingStore;
    void lastContainer;

    renderAIPrivacySettingsPane(target, {store, flash: opts.flash});
    lastContainer = target;
}
