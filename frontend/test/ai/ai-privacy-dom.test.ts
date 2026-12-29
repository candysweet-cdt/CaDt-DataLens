import test from 'node:test';
import {inBrowser} from '../_helpers/ui-browser.ts';

const MODULES = [
    './src/ai/chat/ai-privacy-banner.ts',
    './src/ai/chat/ai-privacy-note.ts',
    './src/ai/chat/ai-privacy-queue.ts',
    './src/settings/runtime/ai-privacy-settings-pane.ts',
    './src/core/ai-settings/account-editor-view.ts',
    './src/core/ui/overlay-stack.ts',
    './src/ai/settings/ai-settings-menus.ts',
    './src/core/ui/contextmenu.ts',
];

test('隐私 DOM 集成：提醒条与 Switch、气泡提示与对照浮层 Esc 关闭、设置页开关与试算联动', t => {
    inBrowser(t, MODULES, async (api, check) => {
        const {
            createAIPrivacyBanner, buildPrivacyNoteElement, closePrivacyPreviewPopover,
            getComposerSwitchChecked, renderAIPrivacySettingsPane, ensureAccountPrivacyRowControls,
            overlayStack,
        } = api;
        overlayStack.install(window);

        // --- 1. 提醒条 ---
        const input = document.getElementById('ai-input') as HTMLTextAreaElement;
        const todos = document.getElementById('ai-todos')!;
        const sessionA: any = {id: 'dom-sess-a', privacyMode: 'inherit', privacyLevel: 'l2'};
        let currentSession: any = sessionA;
        let accountPrivacy: any = {enabled: true, level: 'l2'};
        const saved: any[] = [];
        const openedSettings: string[] = [];

        const banner = createAIPrivacyBanner({
            getInputEl: () => input,
            getAttachments: () => [],
            getCurrentSession: () => currentSession,
            getAccountPrivacy: () => accountPrivacy,
            persistSession: (s: any) => saved.push(s),
            openPrivacySettings: () => openedSettings.push('privacy'),
        });
        check(banner.element.parentElement === document.querySelector('.ai-bottom-stack'), '提醒条挂到 .ai-bottom-stack');
        check(banner.element.nextElementSibling === todos, '提醒条插在 #ai-todos 之前');
        check(banner.element.classList.contains('hidden'), '初始空输入提醒条隐藏');

        check(!document.querySelector('.ai-privacy-pill'), '底栏不再单独挂「隐私」胶囊入口');

        input.value = '我的手机号是 13838385438';
        banner.applyView();
        check(!banner.element.classList.contains('hidden'), '输入手机号后提醒条显示');
        check(banner.element.textContent.includes('13838385438') === false, '提醒条不重复泄露完整号码');
        check(banner.element.textContent.includes('手机号'), '提醒条含手机号类别');

        const switchInput = banner.element.querySelector('input[type="checkbox"]') as HTMLInputElement;
        check(switchInput && switchInput.checked === true, 'Switch 默认开启');

        // 输入删光敏感词后 Switch 自动复位为开
        switchInput.click(); // 普通手机号不弹确认，直接切为关
        check(getComposerSwitchChecked(sessionA.id) === false, '拨关后内存 Switch 状态为关');
        check(banner.element.classList.contains('warn'), '关闭后提醒条变 warn');
        input.value = '没有敏感信息了';
        banner.applyView();
        check(getComposerSwitchChecked(sessionA.id) === true, '删光敏感词后 Switch 自动复位开');
        check(banner.element.classList.contains('hidden'), '删光后提醒条收起');

        // 切会话强制复位 Switch
        switchInput; input.value = '手机号 13912345678';
        banner.applyView();
        switchInput.click();
        check(getComposerSwitchChecked(sessionA.id) === false, 'A 会话已拨关');
        const sessionB = {id: 'dom-sess-b', privacyMode: 'inherit'};
        currentSession = sessionB;
        banner.applyView();
        check(getComposerSwitchChecked('dom-sess-b') === true, '切到 B 会话后 Switch 强制复位为开');
        currentSession = sessionA;

        // --- 1b. 「隐私」入口在完全权限菜单里、桌面控制正下方，子菜单为原生 ctx-menu ---
        const permAnchor = document.createElement('button');
        permAnchor.textContent = '完全权限';
        document.body.appendChild(permAnchor);
        let persistCount = 0;
        let openedPane = '';
        const ctxMenu = api.createContextMenu();
        const menusMod = api.createAISettingsMenus({
            el: {permission: permAnchor} as any, panel: document.body, settings: {}, opt: {},
            modelCatalog: {} as any, showContextMenu: (items: any[], x: any, y: any, options: any) => ctxMenu.open(items, x, y, options),
            currentSession: () => currentSession, getConfig: () => ({profiles: []}) as any,
            view: {isOpen: () => true, renderMessages: () => {}, saveSettings: () => {}, applyPanelSettings: () => {}},
            layout: {} as any,
            permission: {
                currentScope: () => 'full', setScope: () => {}, togglePlanMode: () => {}, setVisualMode: () => true,
                isSessionBusy: () => false, availability: () => null, installed: () => true,
                activeOn: () => false, enabledOn: () => false, toggle: () => {},
                persistSessionMeta: () => { persistCount++; },
            },
            worktree: {} as any, sessionActions: {} as any, cross: {} as any,
            dialogs: {openSettings: (p: string) => { openedPane = p; }, prompt: () => {}, memory: () => {}, skills: () => {}, openLogDir: () => {}} as any,
            modelList: {} as any, usage: {} as any,
            handles: {} as any,
        });
        menusMod.showPermissionMenu();
        const rootPanel = document.querySelector('.ctx-menu:not(.ctx-sub)') as HTMLElement;
        check(!!rootPanel, '权限菜单根面板弹出');
        const topRows = Array.from(rootPanel.querySelectorAll(':scope > button.menu-item')) as HTMLElement[];
        const labels = topRows.map(r => r.textContent || '');
        const dtIdx = labels.findIndex(t => t.startsWith('桌面控制'));
        const pvIdx = labels.findIndex(t => t.startsWith('隐私保护'));
        check(dtIdx >= 0 && pvIdx === dtIdx + 1, '隐私保护紧跟在桌面控制下面，实际顺序 ' + JSON.stringify(labels.slice(0, 6)));
        check(!topRows[pvIdx].classList.contains('ctx-menu-pop'), '权限菜单项原生渲染');

        // 点击展开子菜单（父行无 defaultSubKey，点击只展开不切换）
        const beforeMode = sessionA.privacyMode;
        topRows[pvIdx].click();
        const sub = document.querySelector('.ctx-menu.ctx-sub') as HTMLElement;
        check(!!sub, '隐私子菜单弹出');
        check(sessionA.privacyMode === beforeMode, '点击父行只展开子菜单不改会话设置');
        const subStyle = getComputedStyle(sub);
        check(subStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' && subStyle.backgroundColor !== 'transparent',
            '子菜单背景为实色不透明（非穿字透明），实际 ' + subStyle.backgroundColor);
        const subBtns = Array.from(sub.querySelectorAll('button.menu-item')) as HTMLButtonElement[];
        const onOpt = subBtns.find(b => b.textContent!.includes('开启保护'))!;
        onOpt.click();
        check(sessionA.privacyMode === 'on' && persistCount === 1, '子菜单选「本会话开启」写入 privacyMode 并触发一次落盘');
        check(!document.querySelector('.ctx-menu.ctx-sub') && rootPanel.classList.contains('hidden'), '选择后菜单自动关闭');

        // 等级行：选择 L3 后开启并写入 privacyLevel
        menusMod.showPermissionMenu();
        const pvRow2 = Array.from((document.querySelector('.ctx-menu:not(.ctx-sub)') as HTMLElement).querySelectorAll(':scope > button.menu-item')).find(r => (r.textContent || '').startsWith('隐私保护')) as HTMLElement;
        pvRow2.click();
        const sub2 = document.querySelector('.ctx-menu.ctx-sub') as HTMLElement;
        const l3Btn = Array.from(sub2.querySelectorAll('button.menu-item')).find(b => b.textContent!.includes('L3 严格保护')) as HTMLButtonElement;
        l3Btn.click();
        check(sessionA.privacyMode === 'on' && sessionA.privacyLevel === 'l3' && persistCount === 2, '选 L3 写入 privacyLevel=l3 并落盘');

        // 底部「识别规则与本地试算…」跳设置页 privacy
        menusMod.showPermissionMenu();
        (Array.from((document.querySelector('.ctx-menu:not(.ctx-sub)') as HTMLElement).querySelectorAll(':scope > button.menu-item')).find(r => (r.textContent || '').startsWith('隐私保护')) as HTMLElement).click();
        const ruleBtn = Array.from((document.querySelector('.ctx-menu.ctx-sub') as HTMLElement).querySelectorAll('button.menu-item')).find(b => b.textContent!.includes('识别规则与本地试算')) as HTMLButtonElement;
        ruleBtn.click();
        check(openedPane === 'privacy', '菜单底部入口直达「隐私」识别规则页');

        // 菜单切换隐私后派发 ai-privacy-changed 让提醒条立即刷新（无需等防抖）
        sessionA.privacyMode = 'on';
        window.dispatchEvent(new CustomEvent('ai-privacy-changed'));
        check(!banner.element.classList.contains('hidden'), 'ai-privacy-changed 立即驱动提醒条按当前输入显示');

        // --- 2. 气泡提示与对照浮层 ---
        const info: any = {
            mode: 'masked', by: 'session', level: 'l2', count: 1, byKind: {phone: 1},
            pairs: [{kind: 'phone', raw: '13838385438', masked: '138****5438'}],
        };
        const note = buildPrivacyNoteElement(info, '我的手机号是：13838385438')!;
        check(note.tagName === 'BUTTON', '可点击提示使用真 button');
        check(note.textContent!.includes('本条已脱敏发送') && note.textContent!.includes('发送预览'), '提示文案含脱敏与预览入口');
        check(!buildPrivacyNoteElement(null as any, 'x'), '无 privacyInfo 返回 null');
        document.body.appendChild(note);
        note.click();
        const pop = document.querySelector('.ai-privacy-popover') as HTMLElement;
        check(!!pop, '点击后对照浮层打开');
        check(pop.textContent!.includes('13838385438 → 138****5438'), '浮层含原文 → 掩码对照');
        check(pop.querySelector('.ai-privacy-preview-box')!.textContent!.includes('138****5438'), '预览框显示掩码正文');
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
        check(!document.querySelector('.ai-privacy-popover'), 'Esc 由弹层栈统一关闭预览浮层');

        // 外点关闭
        note.click();
        check(!!document.querySelector('.ai-privacy-popover'), '再次打开浮层');
        await new Promise(r => setTimeout(r, 15)); // 等 overlayStack 打开帧 pendingActivate 复位
        document.body.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
        check(!document.querySelector('.ai-privacy-popover'), '外点关闭预览浮层');
        closePrivacyPreviewPopover();

        // --- 3. 设置页隐私分区 ---
        const container = document.createElement('div');
        document.body.appendChild(container);
        const viewData: any = {privacyKinds: {}, privacyCustomWords: [], privacyStyle: 'smart', privacyMediaMode: 'keep'};
        let saveCount = 0;
        const fakeStore = {
            getPageConfig: () => viewData,
            save: async () => { saveCount++; return true; },
        };
        renderAIPrivacySettingsPane(container, {store: fakeStore, flash: () => {}});
        const kindRows = container.querySelectorAll('.ai-privacy-kind-row');
        check(kindRows.length >= 11, '逐类别开关行按元信息表全部渲染，实际 ' + kindRows.length);
        const directGroups = Array.from(container.children).filter(el => el.classList.contains('set-group-title') || el.classList.contains('ai-privacy-group-bar'));
        check(directGroups.length === 3, '三个分组头都是 pane 容器直系子节点（在卡片外），实际 ' + directGroups.length);
        check(!container.querySelector('.set-card .set-group-title'), '卡片内部不出现 .set-group-title 分组头');
        const sandboxToggle = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '收起试算') as HTMLButtonElement;
        check(sandboxToggle && sandboxToggle.classList.contains('dlg-btn') && sandboxToggle.getAttribute('aria-expanded') === 'true', '收起试算为标准 dlg-btn 按钮');
        sandboxToggle.click();
        check(sandboxToggle.textContent === '展开试算' && (container.querySelector('.ai-privacy-sandbox-body') as HTMLElement).classList.contains('hidden'), '点击收起后试算体折叠');
        sandboxToggle.click();

        const phoneRow = container.querySelector('.ai-privacy-kind-row[data-kind="phone"]') as HTMLElement;
        const phoneSwitch = phoneRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
        phoneSwitch.click();
        const resultBox = container.querySelector('.ai-privacy-sandbox-result')!;
        check(resultBox.textContent!.includes('13838385438'), '关掉 phone 类别后试算结果手机号原样保留');
        check(resultBox.textContent!.includes('[PRIV_KEY_'), '关掉 phone 后试算结果 API Key 仍被打码');
        check(viewData.privacyKinds.phone === false && saveCount === 1, 'phone 开关覆盖写入 pageConfig 并触发一次 save');
        phoneSwitch.click();
        check(!('phone' in viewData.privacyKinds), '切回默认开启后 privacyKinds 自动删键回归干净');

        // 自定义词输入计数（未 change 前不写 store）
        const ta = container.querySelector('textarea[aria-label="自定义敏感词表"]') as HTMLTextAreaElement;
        ta.value = '机密代号X\n张';
        ta.dispatchEvent(new Event('input', {bubbles: true}));
        check(container.textContent!.includes('有效 1 条 · 已忽略 1 条'), '自定义词实时计数正确');
        check(viewData.privacyCustomWords.length === 0, 'input 过程不提前写词表');

        // --- 4. 账号隐私行：位于温度行正下方、幂等复用、控件与表单原生同款 ---
        const tempField = document.getElementById('ai-opt-temp-field')!;
        const r1 = ensureAccountPrivacyRowControls(() => {})!;
        const r2 = ensureAccountPrivacyRowControls(() => {})!;
        check(r1 === r2 && document.querySelectorAll('#ai-privacy-account-row').length === 1, '账号隐私行幂等复用不重复插入');
        check(r1.row.previousElementSibling === tempField, '账号隐私行紧接在温度行正下方（高级连接设置上方）');
        const rb = r1.row.querySelector('button.ai-privacy-rules-btn') as HTMLButtonElement;
        check(!!rb && rb.classList.contains('dlg-btn') && rb.classList.length >= 1, '识别规则按钮为标准 dlg-btn（非 plain 裸按钮）');
        check(!!r1.row.querySelector('.set-select.ai-privacy-level-select'), '等级下拉为单一自绘 set-select 控件且挂宽度类');
        check(r1.row.querySelector('label.set-switch.me-switch') !== null, '开关带 me-switch 与完整 URL 同尺寸');
    },
    `:root { --panel2: #ffffff; --line: #d0d7de; --elev-2: 0 8px 24px rgba(0,0,0,0.12); --r-md: 8px; --text: #1f2328; --muted: #59636e; --accent: #0969da; --accent-weak: #ddf4ff; --border: #d0d7de; --sp-1: 4px; --sp-2: 8px; --sp-3: 12px; --fs-11: 11px; --fs-12: 12px; --fs-13: 13px; } body { margin: 0; font-family: sans-serif; background: #ffffff; color: var(--text); } button { font: inherit; } .ctx-menu { position: fixed; min-width: 220px; padding: 4px; background: var(--panel2); border: 1px solid var(--line); border-radius: var(--r-md); box-shadow: var(--elev-2); } .ctx-menu.hidden { display: none; } .menu-item { display: flex; align-items: center; width: 100%; border: 0; background: transparent; color: var(--text); text-align: left; padding: 6px 8px; } .menu-item.ctx-rich { align-items: flex-start; gap: 8px; } .mi-icon { width: 16px; flex: none; } .mi-text { flex: 1; display: flex; flex-direction: column; } .mi-desc { color: var(--muted); font-size: 11px; } .mi-check { color: var(--accent); } .ctx-sub { min-width: 220px; }`,
    `<div class="ai-bottom-stack"><div id="ai-ctx-banner" class="hidden"></div><div id="ai-todos" class="hidden"></div></div>
     <div class="ai-composer-bottom"><button id="ai-worktree" type="button">隔离</button></div>
     <div class="me-field"><label class="me-inline-check" for="ai-opt-fullurl"><input type="checkbox" id="ai-opt-fullurl"></label></div>
     <div class="me-field" id="ai-opt-temp-field"></div>
     <textarea id="ai-input"></textarea>`);
});
