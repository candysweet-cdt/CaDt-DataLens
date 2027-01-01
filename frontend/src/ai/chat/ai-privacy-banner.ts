// 输入框上方隐私风险提醒条（带 Switch 单次放行）。会话开关入口在「权限」菜单的「隐私保护」子菜单。
// Switch 状态真源在 ai-privacy-queue.ts（按会话内存保存，切会话强制复位开、入队/提交受理即复位开）。

import {iconSvg} from '../../core/icons.ts';
import {
    createButton, createIconButton, openModal, createSwitch,
    attachDismissibleLayer, placePopover,
} from '../../core/ui/public.ts';
import {
    resolvePrivacyDecision, normalizeAccountPrivacy, disabledKindsFromMap,
    type AccountPrivacyConfig, type PrivacyKind,
} from '../../core/ai-settings/privacy-policy.ts';
import {
    redactPrivacyText, formatPrivacyByKindSummary, PRIVACY_KIND_SHORT_LABEL,
} from '../../core/ai-settings/privacy-redact.ts';
import {onAppEvent} from '../../core/app-events.ts';
import {resolvePrivacyScanDefaults} from '../security/ai-privacy-gateway.ts';
import {
    getComposerSwitchChecked, setComposerSwitchChecked, onComposerSwitchChange,
    getPrivacyRoundProgress, onPrivacyRoundProgress,
} from './ai-privacy-queue.ts';

export type PrivacyBannerViewInput = {
    text: string;
    attachmentsText?: string;
    hasMedia?: boolean;
    session: any;
    accountPrivacy?: AccountPrivacyConfig | null;
    switchChecked?: boolean;
    config?: {privacyKinds?: any; privacyCustomWords?: string[]; privacyStyle?: string; privacyMediaMode?: string} | null;
    roundProgress?: {count: number; byKind: Record<string, number>; running: boolean} | null;
};

export type PrivacyBannerViewModel = {
    visible: boolean;
    warn: boolean;
    passive: boolean;
    switchChecked: boolean;
    switchDisabled: boolean;
    resetSwitchToOn?: boolean;
    text: string;
    statusText: string;
    tip: string;
    previewTip: string;
    count: number;
    highSensitivity: boolean;
};

export function evaluatePrivacyBannerView(input: PrivacyBannerViewInput): PrivacyBannerViewModel {
    const defaults = resolvePrivacyScanDefaults({
        customWords: input.config?.privacyCustomWords,
        style: input.config?.privacyStyle as any,
        privacyKinds: input.config?.privacyKinds,
    });
    const mediaMode = input.config?.privacyMediaMode ?? defaults.mediaMode;
    const policy = resolvePrivacyDecision({
        sessionMode: input.session?.privacyMode,
        sessionLevel: input.session?.privacyLevel,
        accountPrivacy: input.accountPrivacy,
        mediaMode,
    });
    const switchChecked = input.switchChecked !== undefined
        ? input.switchChecked
        : getComposerSwitchChecked(input.session?.id);
    const combined = String(input.text || '') + (input.attachmentsText ? '\n' + input.attachmentsText : '');
    const scan = combined.trim() ? redactPrivacyText(combined, {
        customWords: defaults.customWords, style: defaults.style,
        disabledKinds: disabledKindsFromMap(input.config?.privacyKinds ?? defaults.privacyKinds),
        tokenMap: new Map<string, string>(),
    }) : {count: 0, byKind: {} as Record<string, number>, pairs: []};

    const highSensitivity = !!(scan.byKind.api_key || scan.byKind.private_key || scan.byKind.id_card);
    const previewTip = (scan.pairs || []).slice(0, 3).map(p => {
        const label = p.kind in PRIVACY_KIND_SHORT_LABEL ? PRIVACY_KIND_SHORT_LABEL[p.kind as PrivacyKind] : p.kind;
        return `${label} → ${p.masked}`;
    }).join('\n');

    if (switchChecked === false && scan.count === 0 && !(input.roundProgress?.running && (input.roundProgress?.count || 0) > 0)) {
        // 敏感内容已被用户删光：自动复位 Switch 为开并隐藏提醒条
        return {
            visible: false, warn: false, passive: false, switchChecked: true, switchDisabled: false,
            resetSwitchToOn: true, text: '', statusText: '', tip: '', previewTip: '', count: 0, highSensitivity: false,
        };
    }

    if (policy.active && scan.count >= 1) {
        const summary = formatPrivacyByKindSummary(scan.byKind);
        const mediaHint = input.hasMedia && !policy.mediaOmit ? ' · 图片/视频未做文字识别' : '';
        const text = !switchChecked
            ? (input.hasMedia ? '本次将原文发送（文本与图片/视频）· 仅本条有效，发出后自动恢复' : '本次将原文发送（含高敏信息）· 仅本条有效，发出后自动恢复')
            : `检测到 ${scan.count} 处敏感信息：${summary}${mediaHint}`;
        const forcedNote = policy.accountForced ? '当前由账号底线保护（会话设为关也不会关闭账号底线）；' : '';
        const tip = forcedNote + (switchChecked
            ? '只改发给模型的内容，界面与本地记录保留原文。关闭仅本条有效（作用一个完整回合），且不会关闭敏感文件读前门禁；需要模型用密钥时建议走环境变量 env_create。'
            : '本条将把原文发给模型服务商；关闭不会关闭 L3 敏感文件读前门禁。');
        return {
            visible: true, warn: !switchChecked, passive: false, switchChecked,
            switchDisabled: false, text,
            statusText: switchChecked ? (policy.level === 'l1' ? '本次输入脱敏' : '本次脱敏') : '原文发送',
            tip, previewTip, count: scan.count, highSensitivity,
        };
    }

    const rp = input.roundProgress;
    if (policy.active && rp && rp.running && rp.count > 0) {
        return {
            visible: true, warn: false, passive: true, switchChecked: true, switchDisabled: true,
            text: `本回合工具/历史出站已脱敏 ${rp.count} 处`,
            statusText: '自动脱敏中',
            tip: '运行中的历史与工具结果自动按隐私模式脱敏；右侧开关只管你下一条输入。',
            previewTip: '', count: 0, highSensitivity: false,
        };
    }

    return {
        visible: false, warn: false, passive: false, switchChecked, switchDisabled: false,
        text: '', statusText: '', tip: '', previewTip: '', count: scan.count, highSensitivity,
    };
}

import {composerControl} from '../../core/text/composer-editor.ts';
export type PrivacyBannerHost = {
    before?:HTMLElement; signal?:AbortSignal;
    getInputEl: () => HTMLElement | null;
    getAttachments: () => any[];
    getCurrentSession: () => any;
    getAccountPrivacy: (session: any) => AccountPrivacyConfig;
    persistSession: (session: any) => void;
    renderMessages?: () => void;
    openPrivacySettings: () => void;
};

const NOOP_BANNER = {
    element: null,
    scheduleRefresh: () => {}, refreshNow: () => {},
    refreshForSession: (_session?: any) => {}, applyView: () => {},
};

export function createAIPrivacyBanner(deps: PrivacyBannerHost) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function'
        || typeof document.querySelector !== 'function' || (!deps.before && !document.querySelector('.ai-bottom-stack'))) {
        return NOOP_BANNER;
    }
    const root = document.createElement('div');
    root.className = 'ai-privacy-banner hidden';
    if(!deps.before) root.id = 'ai-privacy-banner';

    const icon = document.createElement('span');
    icon.className = 'ai-privacy-banner-icon';
    icon.innerHTML = iconSvg('shield', 14);

    const textEl = document.createElement('span');
    textEl.className = 'ai-privacy-banner-text';
    const previewBtn = createButton({label: '对照预览', appearance: 'plain', className: 'ai-privacy-banner-preview', size: 'sm'});
    const statusEl = document.createElement('span');
    statusEl.className = 'ai-privacy-banner-status';
    const switchBuilt = createSwitch({
        checked: true,
        title: '开启：本次发送自动脱敏；关闭：仅本次发送原文，之后自动恢复',
        attrs: {role: 'switch', 'aria-label': '本次发送脱敏'},
    });
    const infoBtn = createIconButton({icon: 'info', accessibleName: '隐私保护说明', appearance: 'plain', tip: '只改发给模型的内容，界面与本地记录保留原文'});

    root.append(icon, textEl, previewBtn, statusEl, switchBuilt.element, infoBtn);

    // 挂载到 .ai-bottom-stack 的 #ai-ctx-banner 与 #ai-todos 之间
    const stack = document.querySelector<HTMLElement>('.ai-bottom-stack');
    const todosEl = document.getElementById('ai-todos');
    if(deps.before) deps.before.before(root);
    else if (stack) stack.insertBefore(root, todosEl && todosEl.parentElement === stack ? todosEl : null);
    else root.classList.add('hidden');

    const confirmedHighRiskSessions = new Set<string>();
    let boundSessionId = '';
    let lastInputEl: HTMLElement | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    function collectInputs() {
        const inputEl = deps.getInputEl();
        const text = inputEl ? String(composerControl(inputEl).value || '') : '';
        const atts = deps.getAttachments() || [];
        const attTexts: string[] = [];
        let hasMedia = false;
        for (const a of atts) {
            if (!a) continue;
            if (a.kind === 'image' || a.kind === 'video') hasMedia = true;
            else if (typeof a.text === 'string') attTexts.push(a.text);
            else if (typeof a.content === 'string') attTexts.push(a.content);
        }
        return {inputEl, text, attachmentsText: attTexts.join('\n'), hasMedia};
    }

    function applyView() {
        const session = deps.getCurrentSession();
        const sid = String(session?.id || '');
        if (sid !== boundSessionId) {
            boundSessionId = sid;
            // 切会话强制复位 Switch 为开，防 A 会话未发出的原文放行串到 B 会话
            if (sid) setComposerSwitchChecked(sid, true);
            switchBuilt.control.checked = true;
        }
        const {inputEl, text, attachmentsText, hasMedia} = collectInputs();
        if (inputEl && inputEl !== lastInputEl) {
            lastInputEl = inputEl;
        }
        const accountPrivacy: AccountPrivacyConfig = session ? deps.getAccountPrivacy(session) : {enabled: false, level: 'l2'};
        const vm = evaluatePrivacyBannerView({
            text, attachmentsText, hasMedia, session, accountPrivacy,
            switchChecked: getComposerSwitchChecked(sid),
            roundProgress: getPrivacyRoundProgress(sid),
        });
        if (vm.resetSwitchToOn && sid) {
            setComposerSwitchChecked(sid, true);
            switchBuilt.control.checked = true;
            root.classList.add('hidden');
            return;
        }
        root.classList.toggle('hidden', !vm.visible);
        root.classList.toggle('warn', !!vm.warn);
        root.classList.toggle('passive', !!vm.passive);
        if (vm.visible) {
            textEl.textContent = vm.text;
            statusEl.textContent = vm.statusText;
            root.dataset.tip = vm.tip;
            switchBuilt.element.dataset.tip = vm.tip;
            previewBtn.classList.toggle('hidden', !vm.previewTip);
            if (vm.previewTip) previewBtn.dataset.tip = vm.previewTip;
            else previewBtn.removeAttribute('data-tip');
            switchBuilt.control.checked = vm.switchChecked;
            switchBuilt.control.disabled = vm.switchDisabled;
        }
    }

    function scheduleRefresh() {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            applyView();
        }, 250);
    }

    function refreshNow() {
        if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
        applyView();
    }

    switchBuilt.control.addEventListener('change', () => {
        const session = deps.getCurrentSession();
        const sid = String(session?.id || '');
        if (!sid) { switchBuilt.control.checked = true; return; }
        if (switchBuilt.control.checked) {
            setComposerSwitchChecked(sid, true);
            refreshNow();
            return;
        }
        // 拨关：高敏类别首次弹一次确认
        const vm = evaluatePrivacyBannerView({
            ...(() => { const c = collectInputs(); return {text: c.text, attachmentsText: c.attachmentsText, hasMedia: c.hasMedia}; })(),
            session, accountPrivacy: deps.getAccountPrivacy(session), switchChecked: false,
        });
        const doOff = () => {
            if(deps.signal?.aborted || deps.getCurrentSession()?.id!==sid) return;
            confirmedHighRiskSessions.add(sid);
            setComposerSwitchChecked(sid, false);
            switchBuilt.control.checked = false;
            refreshNow();
        };
        if (vm.highSensitivity && !confirmedHighRiskSessions.has(sid)) {
            switchBuilt.control.checked = true; // 等用户确认再翻关
            openConfirmDialog('本条将把密钥/证件号原文发给模型服务商，确定仅本条关闭脱敏？', doOff, '仅本条原文发送', '关闭本次脱敏');
        } else {
            doOff();
        }
    });

    // 预览按钮：聚焦提醒条详情（tooltip 已展示掩码对照，点击也可直接展开对照说明）
    previewBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openInfoPopover(previewBtn);
    });
    infoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openInfoPopover(infoBtn);
    });

    function openInfoPopover(anchor: HTMLElement) {
        const pop = document.createElement('div');
        pop.className = 'ai-privacy-popover ai-privacy-info-pop';
        const title = document.createElement('div');
        title.className = 'ai-privacy-pop-title';
        title.textContent = '隐私保护说明';
        const body = document.createElement('div');
        body.className = 'ai-privacy-info-body';
        body.textContent = '开启后只改发往模型的内容，界面与本地会话记录始终保留原文。脱敏后的掩码不会自动回填真密钥（防密钥经命令外发）；需要模型使用真实密钥时，推荐用环境变量 env_create 由你亲手填写。开启前已发出的历史无法撤回。';
        const openBtn = createButton({
            label: '识别规则设置 ›', variant: 'primary', size: 'sm',
            onClick: () => { close(); deps.openPrivacySettings(); },
        });
        pop.append(title, body, openBtn);
        document.body.appendChild(pop);
        placePopover(pop, anchor, {placement: 'top', align: 'right'});
        let closed = false;
        const ac = new AbortController();
        const close = () => {
            if (closed) return;
            closed = true;
            pop.remove();
            ac.abort();
        };
        deps.signal?.addEventListener('abort',close,{once:true,signal:ac.signal});
        attachDismissibleLayer({id: 'ai-privacy-info-pop', kind: 'popover', element: pop, anchor, outside: true, close}, ac.signal);
    }

    const unsubscribe = onComposerSwitchChange((sid, checked) => {
        const cur = String(deps.getCurrentSession()?.id || '');
        if (sid !== cur) return;
        switchBuilt.control.checked = checked;
        refreshNow();
    });
    const untrack = onPrivacyRoundProgress((sid) => {
        if (sid === String(deps.getCurrentSession()?.id || '')) scheduleRefresh();
    });
    deps.signal?.addEventListener('abort',()=>{
        unsubscribe(); untrack(); root.remove();
        if(debounceTimer) clearTimeout(debounceTimer);
    },{once:true});
    if(!deps.signal) onAppEvent('ai-config-changed', () => scheduleRefresh());
    window.addEventListener('ai-privacy-changed', () => refreshNow(),{signal:deps.signal});

    return {
        element: root,
        scheduleRefresh,
        refreshNow,
        refreshForSession: (session: any) => {
            const sid = String(session?.id || '');
            if (sid) setComposerSwitchChecked(sid, true);
            switchBuilt.control.checked = true;
            boundSessionId = sid;
            refreshNow();
        },
        applyView,
    };
}

function openConfirmDialog(message: string, onOk: () => void, okLabel: string, title: string) {
    const body = document.createElement('div');
    body.className = 'set-desc';
    body.textContent = message;
    let dialog: {close: () => void} | null = null;
    const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
    const ok = createButton({label: okLabel, variant: 'primary', onClick: () => { dialog?.close(); onOk(); }});
    dialog = openModal({id: 'ai-privacy-confirm', mask: 'auto', tier: 'modal', initialFocus: cancel}, {title, body, footer: [cancel, ok]});
}
