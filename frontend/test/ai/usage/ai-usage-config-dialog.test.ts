// ai-usage-config-dialog.test.ts：用量配置弹层重设计回归——
// 1) 固定宽高卡片：切模板 / 套餐 / 展开登录框 / 出测试结果，外层卡片宽高像素级不变；
// 2) 外壳只 openAIDialog 一次，不在切模板时反复重建；
// 3) 记住密码默认开启；已登录收起密码框，切换账号 / 未登录 / 令牌失效时展开；
// 4) 测试结果内联进右侧「额度预览」卡并在底部状态栏反馈；关闭后卡片附加类与头部注入节点清理干净。
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const css = [
    'styles/tokens.css', 'styles/components/buttons.css', 'styles/components/inputs.css',
    'styles/components/select.css', 'styles/components/dialogs.css', 'styles/overlay.css',
    'styles/ai.css',
].map((file) => readFileSync(new URL('../../../src/' + file, import.meta.url), 'utf8')).join('\n')
    + '\nbody { margin: 0; font-family: sans-serif; }'
    + '\n.ai-dialog.ai-dialog-top { width: 1280px; height: 800px; }';

const fixtureHtml = `<div id="host">
  <div id="ai-dialog" class="ai-dialog hidden">
    <div class="ai-dialog-card" role="dialog" aria-modal="true">
      <div class="ai-dialog-head">
        <span id="ai-dialog-title"></span>
        <button type="button" id="ai-dialog-close" class="ai-icon-btn" aria-label="关闭"><svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" fill="none"/></svg></button>
      </div>
      <div id="ai-dialog-body" class="ai-dialog-body"></div>
      <div id="ai-dialog-foot" class="ai-dialog-foot"></div>
    </div>
  </div>
</div>`;

test('用量配置弹层：切换查询方式与表单展开时窗口宽高恒定', async (t) => {
    inBrowser(t, [
        './src/ai/settings/ai-manage-dialogs.ts',
        './src/core/ui/overlay-stack.ts',
        './src/ai/usage/ai-usage-config-dialog.ts',
    ], async (api: any, check: (v: unknown, label: string) => void) => {
        const {overlayStack, createAIManageDialogs, createAIUsageConfigDialog} = api;
        overlayStack.install(window);
        const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

        const rootEl = document.getElementById('ai-dialog') as HTMLElement;
        const elRefs = {
            dialog: rootEl,
            dialogTitle: document.getElementById('ai-dialog-title'),
            dialogCard: rootEl.querySelector('.ai-dialog-card') as HTMLElement,
            dialogBody: document.getElementById('ai-dialog-body') as HTMLElement,
            dialogFoot: document.getElementById('ai-dialog-foot') as HTMLElement,
        };
        const manage = createAIManageDialogs({el: elRefs});

        const profile = {
            id: 'p1', name: 'SenseNova-hzc', baseUrl: 'https://api.sensenova.cn/v1',
            usage: { enabled: true, template: 'oauth', planProvider: 'sensenova', autoIntervalMin: 15, timeoutSec: 10 },
        };
        const cfg = { profiles: [profile] };
        const flashes: string[] = [];
        let openCalls = 0;
        let testCount = 0;
        let refreshCount = 0;
        let loggedIn = true;

        const ctx = {
            getConfig: () => cfg,
            saveAIConfig: () => {},
            flash: (m: string) => flashes.push(m),
            dialogButton: manage.dialogButton,
            openAIDialog: (...args: any[]) => { openCalls++; manage.openAIDialog(...args); },
            closeAIDialog: manage.closeAIDialog,
        };
        const extras = {
            oauth: {
                status: async () => ({ loggedIn, username: loggedIn ? 'OraSkyC' : undefined, canRenew: true, rememberPassword: true, useProxy: false }),
                login: async () => { loggedIn = true; return { ok: true, username: 'OraSkyC' }; },
                logout: async () => { loggedIn = false; return null; },
                setProxy: async () => '',
            },
            testUsageConfig: async () => {
                testCount++;
                return {
                    state: 'ok',
                    items: [
                        { planName: '默认池 · 5 小时', unit: '%', used: 18, remaining: 82, total: 100, resetAt: Date.now() + 3600_000 },
                        { planName: '默认池 · 每周', unit: '%', used: 36, remaining: 64, total: 100 },
                    ],
                };
            },
            refreshUsage: async () => { refreshCount++; return null; },
            refreshSettingsPane: () => {},
            renderModelList: () => {},
        };

        const dlg = createAIUsageConfigDialog(ctx as any, extras as any);
        dlg.openUsageConfigDialog('p1');
        await tick();

        const card = elRefs.dialogCard;
        check(card.classList.contains('ai-usage-dialog-card'), '挂上固定尺寸卡片类');
        const baseRect = card.getBoundingClientRect();
        const sizeOf = () => { const r = card.getBoundingClientRect(); return [Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100, Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100]; };
        const assertSameSize = (label: string) => {
            const now = sizeOf();
            check(now.every((v, i) => Math.abs(v - sizeOfAtBase[i]) < 0.5), label + ' 几何不变：' + now.join(',') + ' vs ' + sizeOfAtBase.join(','));
        };
        const sizeOfAtBase = sizeOf();
        check(Math.abs(baseRect.width - 820) <= 2, '桌面宽度下卡片宽上限 820px，实际 ' + baseRect.width);
        check(baseRect.height > 400, '卡片有固定高度，实际 ' + baseRect.height);
        check(openCalls === 1, '首次打开调用一次 openAIDialog');

        // 已登录态：密码表单默认收起，记住密码默认开启
        const rememberInput = card.querySelector<HTMLInputElement>('.ai-usage-login-foot input[type="checkbox"]');
        check(!!rememberInput && rememberInput.checked, '记住密码默认开启');
        const formEl = card.querySelector<HTMLElement>('.ai-usage-login-form')!;
        check(!!formEl && formEl.hidden && getComputedStyle(formEl).display === 'none', '已登录默认收起密码表单');
        assertSameSize('初始已登录态');

        // 点「切换账号」展开表单：尺寸仍不变
        const toggleBtn = Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === '切换账号')!;
        toggleBtn.click();
        await tick(10);
        check(!formEl.hidden && getComputedStyle(formEl).display !== 'none', '点切换账号展开密码表单');
        assertSameSize('展开切换账号表单');
        toggleBtn.click();
        await tick(10);
        check(formEl.hidden, '收起表单');

        // 遍历全部 7 种模板：openAIDialog 不重复调用，尺寸纹丝不动
        for (const key of ['official', 'general', 'newapi', 'sub2api', 'plan', 'custom', 'oauth']) {
            (card.querySelector(`.ai-usage-nav-item[data-tpl="${key}"]`) as HTMLButtonElement).click();
            await tick(15);
            check(card.querySelector(`.ai-usage-nav-item[data-tpl="${key}"]`)!.classList.contains('on'), '导航高亮跟随 ' + key);
            assertSameSize('切到模板 ' + key);
        }
        check(openCalls === 1, '切完所有模板 openAIDialog 仍只调用一次');

        // OAuth 模板展开「网络与高级选项」折叠条 + 切到 Token Plan 改套餐
        const fold = card.querySelector<HTMLDetailsElement>('.ai-usage-fold')!;
        if (fold) { fold.open = true; assertSameSize('展开网络高级折叠条'); fold.open = false; }

        (card.querySelector('.ai-usage-nav-item[data-tpl="plan"]') as HTMLButtonElement).click();
        await tick(15);
        const teamChip = Array.from(card.querySelectorAll<HTMLButtonElement>('.ai-usage-chip')).find((b) => b.textContent === '智谱 GLM 团队');
        if (teamChip) { teamChip.click(); await tick(15); }
        assertSameSize('切换套餐并展开额外字段');

        // 回到 OAuth 跑测试：结果内联进预览卡，底部出「测试通过」
        (card.querySelector('.ai-usage-nav-item[data-tpl="oauth"]') as HTMLButtonElement).click();
        await tick(15);
        const testBtn = Array.from(card.querySelectorAll<HTMLButtonElement>('.ai-dialog-foot button')).find((b) => b.textContent === '测试连接')!;
        check(!!testBtn, '底部测试按钮存在');
        testBtn.click();
        await tick(60);
        check(testCount >= 1, '测试函数被调用');
        check(card.querySelector('.ai-usage-foot-ok')?.textContent === '测试通过', '底部状态栏显示测试通过');
        check(card.querySelectorAll('.ai-usage-quota-item').length === 2, '额度预览卡渲染两条额度');
        assertSameSize('测试完成渲染预览后');

        // 登出 → 未登录态表单自动展开，尺寸仍不变
        const logoutBtn = Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === '登出')!;
        logoutBtn.click();
        await tick(40);
        check(!card.querySelector<HTMLElement>('.ai-usage-login-form')!.hidden, '登出后密码表单展开');
        assertSameSize('登出未登录态');

        // 保存关闭：卡片附加类与头部注入节点清理，再开普通弹窗不受污染
        const saveBtn = Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === '保存配置')!;
        const beforeSaveRefresh = refreshCount;
        saveBtn.click();
        await tick(10);
        check(refreshCount > beforeSaveRefresh, '保存已启用的配置后强制重查该账号额度快照');
        check(rootEl.classList.contains('hidden'), '保存后弹层关闭');
        check(!card.classList.contains('ai-usage-dialog-card'), '关闭后移除固定尺寸卡片类');
        check(card.querySelectorAll('[data-ai-dialog-extra]').length === 0, '头部注入的账号胶囊与启用开关已清理');
        manage.openAIDialog('其它弹窗', [], []);
        check(Math.round(card.getBoundingClientRect().height) !== Math.round(sizeOfAtBase[1]), '其它弹窗不复用固定高度');
        // 右上角 X 的绑定归弹层外壳：设置窗不跑 bindPanelInteractions 也必须能点 close-icon 关闭
        (document.getElementById('ai-dialog-close') as HTMLButtonElement).click();
        check(rootEl.classList.contains('hidden'), '点右上角 X 关闭弹层');
        check(flashes.length > 0, '保存有 flash 提示');
    }, css, fixtureHtml);
});
