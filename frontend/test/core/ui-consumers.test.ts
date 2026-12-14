import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const css = ['styles/app.css', 'styles/settings.css', 'styles/overlay.css', 'orchestration/orchestration.css', 'devtools/devtools.css']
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
