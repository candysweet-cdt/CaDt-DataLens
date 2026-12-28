// 输入框上方隐私风险提醒条（带 Switch）+ 会话隐私胶囊与菜单。
// Switch 状态真源在 ai-privacy-queue.ts（按会话内存保存，切会话强制复位开、入队/提交受理即复位开）。

import {iconSvg} from '../../core/icons.ts';
import {
    createButton, createIconButton, openModal, createSwitch, createSelect,
    attachDismissibleLayer, placePopover,
} from '../../core/ui/public.ts';
import {
    resolvePrivacyDecision, normalizeAccountPrivacy, disabledKindsFromMap,
    type AccountPrivacyConfig, type PrivacyKind, type PrivacyLevel,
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

export type PrivacyBannerHost = {
    getInputEl: () => HTMLTextAreaElement | null;
    getAttachments: () => any[];
    getCurrentSession: () => any;
    getAccountPrivacy: (session: any) => AccountPrivacyConfig;
    persistSession: (session: any) => void;
    renderMessages?: () => void;
    openPrivacySettings: () => void;
};

const NOOP_BANNER = {
    element: null, pillElement: null,
    scheduleRefresh: () => {}, refreshNow: () => {},
    refreshForSession: (_session?: any) => {}, applyView: () => {},
};

export function createAIPrivacyBanner(deps: PrivacyBannerHost) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function'
        || typeof document.querySelector !== 'function' || !document.querySelector('.ai-bottom-stack')) {
        return NOOP_BANNER;
    }
    const root = document.createElement('div');
    root.className = 'ai-privacy-banner hidden';
    root.id = 'ai-privacy-banner';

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
    if (stack) stack.insertBefore(root, todosEl && todosEl.parentElement === stack ? todosEl : null);
    else root.classList.add('hidden');

    // 会话隐私胶囊（放在 #ai-worktree 旁）
    // 绝不能带 ai-mode-pill：该类在 ai.css 中默认 display:none、仅 .active 才显示，会把未开启时的入口藏起来。
    const pill = createButton({label: '隐私', icon: 'shield', iconSize: 14, appearance: 'plain', className: 'ai-privacy-pill ai-pill'});
    pill.setAttribute('aria-pressed', 'false');
    const worktreeEl = document.getElementById('ai-worktree');
    if (worktreeEl && worktreeEl.parentElement) worktreeEl.after(pill);
    else document.querySelector('.ai-composer-bottom')?.appendChild(pill);

    const confirmedHighRiskSessions = new Set<string>();
    let boundSessionId = '';
    let lastInputEl: HTMLTextAreaElement | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    function collectInputs() {
        const inputEl = deps.getInputEl();
        const text = inputEl ? String(inputEl.value || '') : '';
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
            updatePill();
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
        updatePill();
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

    function updatePill() {
        const session = deps.getCurrentSession();
        const accountPrivacy = session ? normalizeAccountPrivacy(deps.getAccountPrivacy(session)) : {enabled: false, level: 'l2' as const};
        const policy = resolvePrivacyDecision({
            sessionMode: session?.privacyMode, sessionLevel: session?.privacyLevel, accountPrivacy,
        });
        pill.classList.toggle('is-active', policy.active);
        pill.classList.toggle('active', policy.active);
        pill.setAttribute('aria-pressed', String(policy.active));
        if (!policy.active) pill.dataset.tip = '会话隐私保护：未开启（点击设置跟随账号 / 开启 / 关闭）';
        else if (policy.source === 'account') pill.dataset.tip = `隐私保护：账号已开启（${policy.level.toUpperCase()}）`;
        else pill.dataset.tip = `隐私保护：本会话已开启（${policy.level.toUpperCase()}）`;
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
        attachDismissibleLayer({id: 'ai-privacy-info-pop', kind: 'popover', element: pop, anchor, outside: true, close}, ac.signal);
    }

    let closeSessionMenu: (() => void) | null = null;
    pill.addEventListener('click', (e) => {
        e.stopPropagation();
        if (closeSessionMenu) { closeSessionMenu(); closeSessionMenu = null; return; }
        closeSessionMenu = openSessionPrivacyMenu(pill, () => { closeSessionMenu = null; }, () => {
            updatePill();
            refreshNow();
            deps.renderMessages?.();
        }, deps);
    });

    onComposerSwitchChange((sid, checked) => {
        const cur = String(deps.getCurrentSession()?.id || '');
        if (sid !== cur) return;
        switchBuilt.control.checked = checked;
        refreshNow();
    });
    onPrivacyRoundProgress((sid) => {
        if (sid === String(deps.getCurrentSession()?.id || '')) scheduleRefresh();
    });
    onAppEvent('ai-config-changed', () => scheduleRefresh());

    return {
        element: root,
        pillElement: pill,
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

function openSessionPrivacyMenu(anchor: HTMLElement, onClosed: () => void, onChanged: () => void, deps: PrivacyBannerHost): () => void {
    const session = deps.getCurrentSession();
    const pop = document.createElement('div');
    pop.className = 'ai-privacy-popover ai-privacy-menu-pop';
    pop.setAttribute('role', 'group');

    const title = document.createElement('div');
    title.className = 'ai-privacy-pop-title';
    title.textContent = '会话隐私保护';
    pop.appendChild(title);

    const accountPrivacy = session ? deps.getAccountPrivacy(session) : {enabled: false, level: 'l2' as const};
    const currentMode = session?.privacyMode === 'on' || session?.privacyMode === 'off' ? session.privacyMode : 'inherit';

    let closed = false;
    const ac = new AbortController();
    const close = () => {
        if (closed) return;
        closed = true;
        pop.remove();
        ac.abort();
        onClosed();
    };
    attachDismissibleLayer({id: 'ai-privacy-session-menu', kind: 'menu', element: pop, anchor, outside: true, close}, ac.signal);

    const persistChoice = (mode: 'inherit' | 'on' | 'off', level?: PrivacyLevel) => {
        if (!session) return;
        session.privacyMode = mode;
        if (level) session.privacyLevel = level;
        else session.privacyLevel = session.privacyLevel || 'l2';
        deps.persistSession(session);
        onChanged();
        close();
    };

    const optInherit = createButton({
        label: `跟随账号默认（当前：${accountPrivacy.enabled ? '开 · ' + String(accountPrivacy.level).toUpperCase() : '关'}）`,
        appearance: 'plain', className: 'ai-privacy-menu-opt',
        onClick: () => persistChoice('inherit'),
    });
    optInherit.dataset.mode = 'inherit';
    if (currentMode === 'inherit') optInherit.classList.add('is-selected');

    const optOn = createButton({
        label: '本会话开启隐私保护', appearance: 'plain', className: 'ai-privacy-menu-opt',
        onClick: () => persistChoice('on', currentLevel()),
    });
    optOn.dataset.mode = 'on';
    if (currentMode === 'on') optOn.classList.add('is-selected');

    const levelLabel = document.createElement('div');
    levelLabel.className = 'ai-privacy-menu-sub';
    levelLabel.textContent = '保护等级';
    const levelSelect = createSelect({
        title: '隐私保护等级',
        options: [
            {value: 'l2', label: 'L2 全量出站脱敏（推荐）'},
            {value: 'l1', label: 'L1 仅本条输入脱敏（不保护历史/工具）'},
            {value: 'l3', label: 'L3 源头门禁严格档（含高敏文件读前拦截）'},
        ],
        value: currentLevel(),
    });
    levelSelect.control.value = currentLevel();
    function currentLevel(): PrivacyLevel {
        return session?.privacyLevel === 'l1' || session?.privacyLevel === 'l3' ? session.privacyLevel : 'l2';
    }
    levelSelect.control.addEventListener('change', () => {
        if (!session) return;
        session.privacyLevel = (levelSelect.control.value as PrivacyLevel) || 'l2';
        if (session.privacyMode !== 'on') session.privacyMode = 'on';
        deps.persistSession(session);
        onChanged();
        close();
    });

    const optOff = createButton({
        label: '关闭会话级隐私增强', appearance: 'plain', className: 'ai-privacy-menu-opt',
        onClick: () => persistChoice('off'),
    });
    optOff.dataset.mode = 'off';
    if (currentMode === 'off') optOff.classList.add('is-selected');

    const note = document.createElement('div');
    note.className = 'ai-privacy-menu-note';
    note.textContent = '说明：气泡与本地记录始终显示原文，仅出站脱敏。L1 不保护历史消息与工具读取内容；L3 默认省略图片/视频并拦截 .env 等高敏文件读取。若账号本身已开隐私模式，「关闭会话级」不会关闭账号底线。';

    const settingsBtn = createButton({
        label: '识别规则设置 ›', appearance: 'plain', className: 'ai-privacy-menu-settings',
        onClick: () => { close(); deps.openPrivacySettings(); },
    });

    pop.append(optInherit, optOn, levelLabel, levelSelect.element, optOff, note, settingsBtn);
    document.body.appendChild(pop);
    placePopover(pop, anchor, {placement: 'top', align: 'left'});
    return close;
}
