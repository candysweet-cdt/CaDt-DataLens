import test from 'node:test';
import {inBrowser} from '../_helpers/ui-browser.ts';

const MODULES = [
    './src/ai/chat/ai-privacy-banner.ts',
    './src/ai/chat/ai-privacy-note.ts',
    './src/ai/chat/ai-privacy-queue.ts',
    './src/settings/runtime/ai-privacy-settings-pane.ts',
    './src/core/ai-settings/account-editor-view.ts',
    './src/core/ui/overlay-stack.ts',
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

        // 回归：隐私未开启时胶囊入口也必须常驻可见（ai.css 的 .ai-mode-pill 默认 display:none）
        const prevSession = currentSession, prevAccount = accountPrivacy;
        accountPrivacy = {enabled: false, level: 'l2'};
        currentSession = {id: 'dom-sess-off', privacyMode: 'inherit'};
        banner.applyView();
        const modeRule = document.createElement('style');
        modeRule.textContent = '.ai-mode-pill { display: none; }';
        document.head.appendChild(modeRule);
        check(banner.pillElement.isConnected, '隐私胶囊已挂进 DOM');
        check(!banner.pillElement.classList.contains('ai-mode-pill'), '隐私胶囊不带默认隐藏的 ai-mode-pill 类');
        check(getComputedStyle(banner.pillElement).display !== 'none', '隐私未开启时胶囊入口仍可见');
        modeRule.remove();
        currentSession = prevSession; accountPrivacy = prevAccount;
        banner.applyView();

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

        // 胶囊菜单改会话 privacyMode 并持久化
        currentSession = sessionA;
        banner.pillElement.click();
        const menu = document.querySelector('.ai-privacy-menu-pop');
        check(!!menu, '胶囊菜单弹出');
        const onBtn = Array.from(menu!.querySelectorAll('button')).find(b => b.textContent === '本会话开启隐私保护') as HTMLButtonElement;
        onBtn.click();
        check(sessionA.privacyMode === 'on', '菜单选择「本会话开启」写入 session.privacyMode');
        check(saved.length >= 1, '菜单选择触发 persistSession');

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

        // --- 4. 账号隐私行幂等挂载 ---
        const r1 = ensureAccountPrivacyRowControls();
        const r2 = ensureAccountPrivacyRowControls();
        check(r1 === r2 && document.querySelectorAll('#ai-privacy-account-row').length === 1, '账号隐私行幂等复用不重复插入');
    },
    '',
    `<div class="ai-bottom-stack"><div id="ai-ctx-banner" class="hidden"></div><div id="ai-todos" class="hidden"></div></div>
     <div class="ai-composer-bottom"><button id="ai-worktree" type="button">隔离</button></div>
     <div class="me-field"><label class="me-inline-check" for="ai-opt-fullurl"><input type="checkbox" id="ai-opt-fullurl"></label></div>
     <textarea id="ai-input"></textarea>`);
});
