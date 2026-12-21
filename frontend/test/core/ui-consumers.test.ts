import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const css = ['styles/components/buttons.css', 'styles/components/inputs.css', 'styles/components/select.css',
    'styles/components/dialogs.css', 'styles/components/overlays.css', 'styles/components/feedback.css',
    'styles/app.css', 'styles/settings.css', 'styles/overlay.css', 'orchestration/orchestration.css', 'devtools/devtools.css']
    .map(file => readFileSync(new URL('../../src/' + file, import.meta.url), 'utf8')).join('\n');

test('编排控制入口：默认焦点、关闭/取消/Esc 不调用后端；确认恰好一次；两套主题的危险按钮', t => {
    inBrowser(t, ['./src/orchestration/orchestration-ui.ts', './src/core/ui/overlay-stack.ts',
        './src/core/theme/theme-model.ts', './src/core/ui/public.ts'], async (api, check) => {
        const {createOrchestrationDomain, overlayStack, BUILTIN_UI_THEMES, Button} = api;
        overlayStack.install(window);
        const calls = [];
        const domain = createOrchestrationDomain({getAI: () => null, backend: {
            OrchestrationControl: req => { calls.push(JSON.parse(req)); return {message: 'mock'}; },
        }});
        const session = {id: 'synthetic', scope: 'full', orchestration: {role: 'arbiter', generation: 1}};
        const invoker = Button({label: '发起'});
        document.body.append(invoker);
        function luminance(color: string) {
            const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(v => {
                const c = Number(v) / 255;
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
            return .2126 * r + .7152 * g + .0722 * b;
        }
        for (const action of ['close', 'cancel', 'escape', 'ok']) {
            invoker.focus();
            const result = domain.runTool('orchestration_control', {action: 'stop'}, {session});
            const card = document.querySelector<HTMLElement>('.orch-dialog');
            const close = card.querySelector<HTMLButtonElement>('.orch-icon-btn');
            const [cancel, ok] = card.querySelectorAll<HTMLButtonElement>('.orch-dialog-foot button');
            check(close.getAttribute('aria-label') === '关闭' && close.dataset.tip === '关闭', '关闭名和提示');
            check(document.activeElement === cancel && !cancel.classList.contains('danger'), '默认聚焦取消');
            check(ok.classList.contains('danger') && overlayStack.size() === 1, '危险确认只占一个栈位');
            for (const theme of BUILTIN_UI_THEMES) {
                for (const [key, value] of Object.entries(theme.vars)) document.documentElement.style.setProperty(key, String(value));
                const s = getComputedStyle(ok);
                const bg = luminance(s.backgroundColor), fg = luminance(s.color);
                const ratio = (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05);
                check(s.backgroundColor !== 'rgba(0, 0, 0, 0)' && ratio >= (theme.id === 'dark' ? 3 : 4.5),
                    theme.id + ' 危险态实际对比度 ' + ratio + ' (' + s.color + ' / ' + s.backgroundColor + ')');
            }
            if (action === 'escape') {
                const key = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});
                cancel.dispatchEvent(key);
                check(key.defaultPrevented, 'Esc 已由栈消费');
            } else (action === 'cancel' ? cancel : action === 'ok' ? ok : close).click();
            check(!card.isConnected && !overlayStack.size(), '关闭并清除栈 ' + action);
            check(document.activeElement === invoker, '焦点恢复 ' + action);
            const message = await result;
            check(message.includes(action === 'ok' ? '已受理' : '取消'), '退出结果 ' + action);
            check(calls.length === Number(action === 'ok'), '只有确认才能提交');
        }
        check(calls[0].action === 'stop' && calls[0].arbiterSessionId === session.id, '保留控制参数');
    }, css);
});

test('Redis 键页：只读不泄漏写控件；刷新后编辑当前值；预览取消和确认不串联', t => {
    inBrowser(t, ['./src/db/views/db-redis-view.ts', './src/core/ui/overlay-stack.ts'], async (api, check) => {
        const {createDbRedisKeyPane, overlayStack} = api;
        overlayStack.install(window);
        const writes = [], prompts = [];
        let text = 'first';
        const backend = {
            DBRedisFetchValue: async () => ({type: 'string', ttl: 70, text, length: text.length}),
            DBRedisApply: async (...args) => { writes.push(args); return {ok: true}; },
        };
        const tick = () => new Promise(resolve => setTimeout(resolve, 0));
        for (const editable of [false, true]) {
            const pane = createDbRedisKeyPane({backend, flash() {}, logActivity() {}, overlayStack,
                openConfirmDialog: (msg, yes, label, title, variant) => prompts.push({msg, yes, variant})},
                {id: 'fixture', editable}, 0, 'example');
            document.body.append(pane.el);
            await tick();
            const [refresh, ttl, del] = pane.el.querySelectorAll('.db-redis-headbtns button');
            const edit = pane.el.querySelector('.db-redis-strtoolbar > button.dlg-btn');
            check(refresh.getAttribute('aria-label') === '重新读取' && del.getAttribute('aria-label') === '删除键', '操作名');
            for (const btn of [ttl, del, edit]) check((getComputedStyle(btn).display !== 'none') === editable, '实际可见性：editable=' + editable + ' ' + btn.outerHTML.slice(0, 160));
            if (editable) {
                text = 'fresh'; refresh.click(); await tick();
                edit.focus(); edit.click();
                const input = document.querySelector<HTMLTextAreaElement>('.db-redis-stredit textarea');
                check(input.value === 'fresh', '不能编辑上一次加载的旧值');
                input.value = 'draft';
                document.querySelector<HTMLButtonElement>('.db-redis-stredit .primary').click();
                check(document.querySelector('.db-redis-cmd').textContent.includes('draft') && writes.length === 0, '预览不等于提交');
                window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', cancelable: true}));
                check(!overlayStack.size() && !writes.length && document.activeElement === edit, 'Esc 取消并回焦');
                edit.click();
                document.querySelector<HTMLButtonElement>('.db-redis-stredit .primary').click();
                document.querySelector<HTMLButtonElement>('.db-redis-confirm .primary').click();
                await tick();
                check(writes.length === 1 && writes[0][1][0].TTLSeconds === 70, '确认一次且保留 TTL');
                del.click();
                check(prompts[0].variant === 'danger' && writes.length === 1, '删除需再次确认');
            }
            pane.dispose();
            pane.el.remove();
        }
    }, css);
});

test('HTTP 调试页：键盘选单、地址与 Query 联动、异步失败保留表单、Esc 回焦与卸载', t => {
    inBrowser(t, ['./src/devtools/http/http-page.ts', './src/core/ui/overlay-stack.ts'], async (api, check) => {
        const {createHttpPage, overlayStack} = api;
        overlayStack.install(window);
        const host = document.createElement('section');
        document.body.append(host);
        const flashes = [];
        let save, sends = 0;
        const unmount = createHttpPage({
            flash: text => flashes.push(text),
            backend: {
                ListHttpCollections: async () => JSON.stringify({ok: true, collections: [],
                    environments: [{id: 'demo', name: '离线样例', vars: [{key: 'region', value: 'local'}]}]}),
                SaveHttpCollection: () => new Promise(resolve => { save = resolve; }),
                SendHttpRequest: () => { sends++; },
            },
        }).mount(host);
        const tick = () => new Promise(resolve => setTimeout(resolve, 0));
        const key = (target, key) => target.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
        const select = (s: string) => document.querySelector<HTMLElement>(s);
        const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text);
        await tick();
        const method = select('input[aria-label="请求方法"]') as HTMLInputElement;
        method.focus();
        check(overlayStack.size() === 1 && select('.fc-combo-panel'), '方法菜单已入栈');
        key(method, 'ArrowDown'); key(method, 'Enter');
        check(!overlayStack.size() && !select('.fc-combo-panel'), 'Enter 选择并移除面板');
        key(method, 'ArrowDown'); key(method, 'Escape');
        check(!overlayStack.size(), 'Esc 只收菜单');
        const url = select('input[aria-label="请求地址"]') as HTMLInputElement;
        url.value = 'https://sample.invalid/test?a=one&b=two';
        url.dispatchEvent(new Event('input', {bubbles: true}));
        const query = select('.devtools-http-req-panel.is-active');
        const values = query.querySelectorAll<HTMLInputElement>('.kv-value');
        check(values.length === 2 && values[1].value === 'two', 'URL 参数必须回填');
        query.querySelector<HTMLButtonElement>('.devtools-http-kv-del').click();
        check(url.value === 'https://sample.invalid/test?b=two', '删除行同步 URL');
        const collapse = select('.devtools-http-compose-toggle');
        collapse.click();
        check(collapse.getAttribute('aria-expanded') === 'false' && collapse.textContent.includes('展开'), '折叠文案与状态');
        collapse.click();
        const env = button('环境…');
        env.focus(); env.click();
        const input = select('input[aria-label="变量值"]') as HTMLInputElement;
        check(input.value === 'local', '环境变量回填');
        input.focus(); key(input, 'Escape');
        check(!overlayStack.size() && document.activeElement === env, '环境窗退出回焦');
        const add = button('存为收藏');
        add.focus(); add.click();
        const name = select('input[placeholder="收藏名称"]') as HTMLInputElement;
        name.value = '离线收藏';
        const ok = button('保存');
        ok.click();
        check(ok.disabled && name.isConnected, '等待保存时不提前关窗');
        save(JSON.stringify({ok: false, err: '模拟失败'}));
        await tick();
        check(!ok.disabled && name.isConnected && name.value === '离线收藏' && flashes.includes('模拟失败'), '失败后允许重试');
        ok.click(); save(JSON.stringify({ok: true})); await tick();
        check(!name.isConnected && document.activeElement === add, '成功后退出并回焦');
        button('cURL').click();
        check(overlayStack.size() === 1, '导入弹层');
        unmount();
        check(!overlayStack.size() && !select('.devtools-dialog') && sends === 0, '卸载移除孤儿，未发真实请求');
    }, css);
});

// The desktop card holds the opt-in on the live approval, never on a saved message.
const shellCss = ['base', 'tokens',
    'components/buttons', 'components/inputs', 'components/select',
    'components/dialogs', 'components/overlays', 'components/feedback',
    'app', 'ai', 'settings', 'overlay', 'theme-light']
    .map(name => readFileSync(new URL('../../src/styles/' + name + '.css', import.meta.url), 'utf8')).join('\n');

test('动作审批：白名单默认关闭、仅本卡保留；拒绝不携带授权，过期无批准入口', t => {
    inBrowser(t, ['./src/ai/security/ai-action-approval-card.ts', './src/ai/desktop/app-approval.ts',
        './src/core/theme/theme-model.ts'], async (api, check) => {
        const {createAIActionApprovalCard, buildDesktopApproval, BUILTIN_UI_THEMES} = api;
        const host = document.createElement('div');
        document.body.appendChild(host);
        const decisions = [];
        let key = '', folded = false, entry;
        const card = createAIActionApprovalCard({
            el: {takeover: host}, AI_CHEVRON_SVG: '',
            decideApproval: (...args) => decisions.push(args),
            getApprovalTakeoverKey: () => key, setApprovalTakeoverKey: v => { key = v; },
            getApprovalTakeoverCollapsed: () => folded, setApprovalTakeoverCollapsed: v => { folded = v; },
        }, {updateComposerTakeover: () => card.renderActionTakeover(entry)});
        function show(approval, id) {
            entry = {approval, toolMessage: {approval, toolCallId: id}};
            card.renderActionTakeover(entry);
        }
        const fresh = () => buildDesktopApproval({name: '测试应用', id: 'fixture', token: 'f'.repeat(48), canAdd: true},
            'App', {mode: 'switch'}, {id: 'test'}, '', () => true);
        const box = () => host.querySelector<HTMLInputElement>('[data-ai-action-remember="desktop-app"]');
        const buttons = () => host.querySelectorAll<HTMLButtonElement>('.ai-approval-actions button');
        for (const theme of BUILTIN_UI_THEMES.filter(t => t.id === 'dark' || t.id === 'light')) {
            document.documentElement.dataset.theme = theme.id;
            for (const [k, v] of Object.entries(theme.vars)) document.documentElement.style.setProperty(k, String(v));
            decisions.length = 0;
            const live = fresh();
            show(live, 'one');
            check(!box().checked && box().labels[0].textContent.includes('同时加入白名单'), '默认不授权 + 语义标签');
            const [deny, approve] = buttons();
            check(deny.type === 'button' && approve.className === 'dlg-btn danger', theme.id + ' 拒绝/批准样式');
            check(approve.getBoundingClientRect().width > 0 && getComputedStyle(approve).color !==
                getComputedStyle(approve).backgroundColor, theme.id + ' 批准可见');
            box().focus(); check(document.activeElement === box(), '可聚焦');
            box().click();
            host.querySelector<HTMLButtonElement>('button.ai-takeover-collapse').click();
            host.querySelector<HTMLButtonElement>('.ai-takeover-bar').click();
            check(box().checked && !decisions.length, '折叠展开只恢复勾选，不触发授权');
            buttons()[0].click();
            check(decisions.length === 1 && decisions[0].length === 2 && !decisions[0][1], '拒绝不携带记住');
            show(fresh(), 'two');
            check(!box().checked, '不同审批互不继承');
            box().click(); buttons()[1].click();
            check(decisions.length === 2 && decisions[1][1] && decisions[1][2] === 'desktop-app', '明确勾选');
            show(fresh(), 'three'); buttons()[1].click();
            check(decisions[2][2] === '', '只允许一次');
            show({...live}, 'history');
            check(!box() && buttons()[1].disabled && buttons()[1].textContent === '审批已失效', '失效审批禁用');
            buttons()[1].click(); check(decisions.length === 3, '失效不可批准');
            show({rememberLabel: '仅本会话', actionName: 'browser_act', risk: 'medium'}, 'scope');
            host.querySelector<HTMLInputElement>('[data-ai-action-remember="session"]').click();
            buttons()[1].click();
            check(decisions[3][2] === 'session' && buttons()[1].className === 'dlg-btn primary', '会话授权独立');
        }
    }, shellCss);
});

const markup = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
function fixture(from: string, until: string) {
    const begin = markup.indexOf(from), end = markup.indexOf(until, begin + 1);
    if (begin < 0 || end < 0) throw Error('Missing UI fixture: ' + from);
    return markup.slice(begin, end);
}

test('环境变量：从真实 HTML 挂载按钮；Esc 回焦、Tab 不写占位提示、保存失败可重试、删除仍需确认', t => {
    const html = fixture('<button type="button" class="snav-item" data-pane="envvars"', '</button>') + '</button>' +
        fixture('<div class="settings-pane hidden" data-pane="envvars">', '<!-- 插件中心') +
        fixture('<div id="dlg-env-editor-mask"', '<!-- 通用小对话框');
    inBrowser(t, ['./src/settings/panes/settings-pane-envvars.ts', './src/settings/runtime/settings-tree.ts',
        './src/core/ui/overlay-stack.ts', './src/core/theme/theme-model.ts'], async (api, check) => {
        const {overlayStack, createSettingsPaneEnvvars, BUILTIN_UI_THEMES, findSettingsRow} = api;
        overlayStack.install(window);
        const pane = document.querySelector('.settings-pane');
        pane.classList.remove('hidden');
        let vars = [], attempts = 0, confirmations = 0;
        const mod = createSettingsPaneEnvvars({
            backend: {
                GetEnvVars: async () => ({vars, encrypted: false, supported: true}),
                SetEnvVars: async next => { if (!attempts++) throw Error('模拟失败'); vars = next; },
            },
            flash() {}, openConfirmDialog: () => { confirmations++; },
        });
        mod.setupEnvVarsSettings();
        await mod.renderEnvVarsPane();
        const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
        const add = button('envvar-add'), save = button('dlg-env-save'), close = button('dlg-env-editor-close');
        const tick = () => new Promise(resolve => setTimeout(resolve, 0));
        check(findSettingsRow('envvar-add').kind === 'action' && findSettingsRow('envvar-encrypted').kind === 'select', '设置树保留原 id 和类型');
        check(close.getAttribute('aria-label') === '关闭' && close.dataset.tip === '关闭' && close.querySelector('svg'), '关闭图标可访问名');
        check(document.querySelectorAll('#dlg-env-save').length === 1 && save.className === 'dlg-btn primary', '重复初始化不重复挂载');
        for (const theme of BUILTIN_UI_THEMES.filter(t => t.id === 'dark' || t.id === 'light')) {
            document.documentElement.dataset.theme = theme.id;
            for (const [k, v] of Object.entries(theme.vars)) document.documentElement.style.setProperty(k, String(v));
            add.focus(); add.click();
            const input = document.querySelector<HTMLInputElement>('#env-opt-name-slot input');
            check(document.activeElement === input && overlayStack.size() === 1, '打开后焦点在名称');
            check(save.getBoundingClientRect().width > 0 && close.getBoundingClientRect().height > 0, theme.id + ' 按钮可见');
            for (const field of document.querySelectorAll<HTMLInputElement>('#env-opt-fields input:not([type="checkbox"])')) {
                field.dispatchEvent(new KeyboardEvent('keydown', {key: 'Tab', bubbles: true}));
                check(!field.value && field.getAttribute('aria-label'), '提示文字不写入变量');
            }
            const esc = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});
            input.dispatchEvent(esc);
            check(esc.defaultPrevented && document.activeElement === add && !overlayStack.size(), 'Esc 回焦新增');
            add.click(); close.click(); check(!overlayStack.size(), '关闭按钮出栈');
            add.click(); button('dlg-env-cancel').click(); check(!attempts && !overlayStack.size(), '取消不写入');
        }
        add.focus(); add.click();
        const name = document.querySelector<HTMLInputElement>('#env-opt-name-slot input');
        const value = document.querySelector<HTMLInputElement>('#env-opt-value-slot input');
        name.value = 'TEST'; value.value = 'fixture';
        button('env-opt-value-toggle').click(); check(value.type === 'text', '切换显示');
        save.click(); await tick();
        check(attempts === 1 && value.value === 'fixture' && overlayStack.size() === 1, '失败保留表单，监听只绑定一次');
        save.click(); await tick();
        check(vars.length === 1 && vars[0].value === 'fixture' && !value.value && value.type === 'password', '保存后清空隐藏输入');
        document.querySelector<HTMLButtonElement>('.envvar-row > button').click();
        check(name.value === 'TEST' && value.value === 'fixture', '编辑时重新回填');
        button('dlg-env-cancel').click();
        document.querySelector<HTMLButtonElement>('.envvar-del').click();
        check(confirmations === 1 && attempts === 2, '删除只请求确认');
    }, shellCss, html);
});

test('AI 设置弹层：顶层打开、默认与危险态按钮、Esc 退出后回到来源控件并还原层级', t => {
    const html = '<section id="fixture-home">' + fixture('<div id="ai-dialog" class=', '</aside>') + '</section>';
    inBrowser(t, ['./src/ai/settings/ai-manage-dialogs.ts', './src/core/ui/overlay-stack.ts',
        './src/core/ui/public.ts'], async (api, check) => {
        const {overlayStack, createAIManageDialogs, Button, createInput} = api;
        overlayStack.install(window);
        const el = {
            dialog: document.getElementById('ai-dialog'), dialogTitle: document.getElementById('ai-dialog-title'),
            dialogCard: document.querySelector('.ai-dialog-card'), dialogBody: document.getElementById('ai-dialog-body'),
            dialogFoot: document.getElementById('ai-dialog-foot'),
        };
        const dialogs = createAIManageDialogs({el});
        const launch = Button({label: '管理'});
        document.body.append(launch); launch.focus();
        let saves = 0;
        const cancel = dialogs.dialogButton('取消', 'dlg-btn', dialogs.closeAIDialog);
        const save = dialogs.dialogButton('删除', 'dlg-btn danger extra', () => { saves++; });
        const field = createInput({value: 'fixture'}).control;
        dialogs.openAIDialog('设置', [field], [cancel, save], {top: true}); field.focus();
        check(save.className === 'dlg-btn danger extra' && cancel.className === 'dlg-btn', '保留额外布局类');
        check(el.dialog.parentElement === document.body && overlayStack.size() === 1, '顶部弹窗只占一层');
        field.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
        check(!saves && !overlayStack.size() && document.activeElement === launch, 'Esc 不提交且恢复焦点');
        check(el.dialog.parentElement.id === 'fixture-home' && el.dialog.classList.contains('hidden'), '还原原始位置');
    }, shellCss, html);
});
