// ai-schedule-page.test.ts —— 定时任务应用页面现代化接线守卫。
// 重设计点：竖排 nowrap → 表格式排程列表；筛选 chips + 搜索；空态 CTA；
// 编辑器改用 core/form-controls.js 工厂（修复裸控件违规）；跨窗口刷新走 main.js 的
// schedules-changed 订阅。这些都是源码级接线，漏一处会静默降级，故用守卫钉死。

import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import {inBrowser} from '../_helpers/ui-browser.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL('../../' + rel, import.meta.url)), 'utf8');
const scheduleSrc = read('src/ai/settings/ai-schedule.ts');
const mainSrc = readImpls(['main', 'ai-panel-events']) + read('src/shell/app-pages-host.ts');

test('定时任务应用页：表格式排程列表 + 列头', () => {
    assert.ok(/function renderScheduleTableRow\(s: any\)/.test(scheduleSrc),
        '必须有独立的表格行渲染（与弹层窄列表 renderScheduleRow 分开）');
    assert.ok(/ap-sched-thead/.test(scheduleSrc), '必须有表头容器');
    assert.ok(/ap-sched-table/.test(scheduleSrc), '必须有表格容器 class');
    assert.ok(/target\.classList\.contains\('ap-sched-table'\)/.test(scheduleSrc),
        'renderScheduleSettings 必须识别表格容器并走表格渲染分支');
});

test('定时任务应用页：筛选 chips + 搜索 + 空态 CTA', () => {
    assert.ok(/filterChips\(\{/.test(scheduleSrc), '必须挂筛选 chips');
    assert.ok(/commandBar\(\{/.test(scheduleSrc), '必须挂搜索命令栏');
    assert.ok(/function filteredSchedules\(/.test(scheduleSrc), '必须有前端筛选纯函数');
    assert.ok(/stateBlock\('empty'/.test(scheduleSrc), '空态必须用 ui-kit 的 stateBlock');
    assert.ok(/新建第一个任务/.test(scheduleSrc), '空态必须有创建 CTA');
});

test('定时任务应用页：原生焦点、切换、停用试跑、编辑回填和确认删除', t => {
    inBrowser(t, ['./src/ai/settings/ai-schedule.ts', './src/core/ui/public.ts'], async (api, check) => {
        const {createAISchedule, createButton, IconButton} = api;
        let refused = false;
        try { IconButton({icon: 'trash', accessibleName: ' ', tip: '删除'}); } catch { refused = true; }
        check(refused, 'tooltip 不能代替可访问名');
        const disabled = createButton({label: '提交', variant: 'danger', size: 'sm', disabled: true, className: 'extra'});
        check(disabled.className === 'dlg-btn danger sm extra' && disabled.disabled, '保留基础类、危险态与禁用');
        const session = {id: 'test-session', title: '测试', scope: 'read'};
        const task = {id: 'n1', sessionId: session.id, name: '巡检', prompt: '合成样本', enabled: true,
            kind: 'interval', intervalMin: 30, nextRunAt: 1800000000000, scope: 'read'};
        const notices = [], toggles = [], removed = [], messages = [], confirm = [];
        let editor;
        const data = createAISchedule({
            opt: {}, el: {dialog: {}}, sessionTitleById: () => session.title,
            getConfig: () => ({defaultScope: 'read'}), getSessions: () => [session], currentSession: () => session,
            writeScope: () => false, closeAIDialog() {}, flash: text => messages.push(text),
            deliverAgentNotice: (target, notice) => { notices.push({target, notice}); return {ok: true}; },
            askConfirm: (text, yes) => confirm.push({text, yes}),
            openAIDialog: (title, [body]) => { editor = {title, body}; },
            backend: {
                AIScheduleList: () => [{...task}], AIScheduleCreate() {},
                AIScheduleToggle: (id, enabled) => { toggles.push([id, enabled]); task.enabled = enabled; },
                AIScheduleDelete: id => removed.push(id),
            },
        });
        const host = document.createElement('main');
        document.body.append(host);
        const unmount = data.mountSchedules(host);
        const tick = () => new Promise(resolve => setTimeout(resolve, 0));
        await tick();
        const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('.ap-sched-actions > button')];
        const names = ['暂停任务', '立即执行一次（不改下次触发时间）', '编辑任务', '删除任务'];
        check(buttons().length === 4, 'mountSchedules 未挂载四项操作: ' + host.textContent);
        buttons().forEach((button, i) => {
            button.focus();
            check(document.activeElement === button && button.type === 'button', '可聚焦且不提交表单');
            check(button.dataset.tip === names[i] && button.getAttribute('aria-label') === names[i], names[i]);
            check(button.classList.contains('ap-icon-btn-danger') === (i === 3), '仅删除有危险态');
        });
        buttons()[0].click(); await tick();
        check(buttons()[0].getAttribute('aria-label') === '启用任务' && messages.includes('已停用：巡检'), '停用后重新渲染');
        buttons()[1].click(); await tick();
        check(notices.length === 1 && notices[0].target === session && notices[0].notice.content.includes(task.prompt)
            && !task.enabled && task.nextRunAt === 1800000000000, '停用时仍能投递一次且排程不动');
        buttons()[0].click(); await tick();
        check(JSON.stringify(toggles) === '[["n1",false],["n1",true]]' && messages.includes('已启用：巡检'), '再次启用');
        buttons()[2].click();
        check(editor?.title === '编辑定时任务' && editor.body.querySelector('textarea').value === task.prompt, '编辑上下文');
        buttons()[3].click(); await tick();
        check(confirm.shift()?.text.includes(task.name) && removed.length === 0, '不确认不删除');
        buttons()[3].click();
        confirm.shift().yes(); await tick();
        check(removed.join() === task.id && messages.includes('已删除定时任务：巡检'), '确认才删除并提示');
        unmount();
    });
});

// 用户截图：「下次触发」列装不下含秒时间被截成 05:5…；会话 ID 列截前 8 位
// 恰好只剩「session-」前缀。两列都要显示有辨识度的短文本，完整信息留在 tooltip。
test('定时任务表格行：下次触发不截断、会话 ID 去掉 session- 前缀', t => {
    inBrowser(t, ['./src/ai/settings/ai-schedule.ts', './src/core/ui/public.ts'], async (api, check) => {
        const {createAISchedule} = api;
        const sid = 'session-mwpjsx19f56c0';
        const next = Date.now() + 6 * 60_000;
        const task = {id: 'n1', sessionId: sid, name: '巡检', prompt: '合成样本', enabled: true,
            kind: 'once', nextRunAt: next, scope: 'read'};
        const data = createAISchedule({
            opt: {}, el: {dialog: {}}, sessionTitleById: () => '测试会话',
            getConfig: () => ({defaultScope: 'read'}), getSessions: () => [{id: sid, title: '测试会话'}],
            currentSession: () => null, writeScope: () => false, closeAIDialog() {}, flash() {},
            deliverAgentNotice: () => ({ok: true}), askConfirm() {}, openAIDialog() {},
            backend: {
                AIScheduleList: () => [{...task}], AIScheduleCreate() {},
                AIScheduleToggle() {}, AIScheduleDelete() {},
            },
        });
        const host = document.createElement('main');
        document.body.append(host);
        const unmount = data.mountSchedules(host);
        await new Promise(resolve => setTimeout(resolve, 0));
        const nextEl = host.querySelector<HTMLElement>('.ap-sched-next');
        const sidBtn = host.querySelector<HTMLElement>('.ap-sched-sid .ap-copy-btn');
        check(!!nextEl && !nextEl.textContent.includes('…') && nextEl.textContent.length <= 16,
            '下次触发列应显示不截断的短时间：' + nextEl?.textContent);
        check(!!nextEl && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(nextEl.dataset.tip || ''),
            '下次触发列 tooltip 保留秒级完整时间：' + nextEl?.dataset.tip);
        check(!!sidBtn && !sidBtn.textContent.includes('session-') && sidBtn.textContent.includes('mwpjsx19'),
            '会话 ID 列应显示去前缀后的短 ID，而非 session-：' + sidBtn?.textContent);
        check(host.querySelector<HTMLElement>('.ap-sched-sid')?.dataset.tip === sid,
            '会话 ID 列 tooltip 保留完整 id');
        unmount();
    });
});

test('编辑器改用 form-controls 工厂，不再裸建 input/select/textarea', () => {
    const editorBody = scheduleSrc.slice(scheduleSrc.indexOf('function openScheduleEditor'), scheduleSrc.indexOf('// ---- 定时任务触发'));
    assert.ok(/createInput\(\{/.test(editorBody), '编辑器必须用 createInput');
    assert.ok(/createSelect\(\{/.test(editorBody), '编辑器必须用 createSelect');
    assert.ok(/createTextarea\(\{/.test(editorBody), '编辑器必须用 createTextarea');
    assert.ok(!/node\('(input|select|textarea)'/.test(editorBody), '编辑器不得再裸建原生控件');
});

// 用户截图：新建立项的输入框看起来「不是封装好的」。原因是工厂的 className 会
// **覆盖**默认封装类（applyCommon 里 control.className = o.className），只传 ai-settings-input
// 就丢掉了 .dlg-input 的 7px 圆角 / 12.5px 字号 / hover 边框 / focus 外发光。
// 正确写法是两个类并列：dlg-input 给外观，ai-settings-input 给域内布局（flex/min-width）。
test('编辑器输入框必须带 dlg-input（不能只用域内 class 覆盖掉封装外观）', () => {
    const editorBody = scheduleSrc.slice(scheduleSrc.indexOf('function openScheduleEditor'), scheduleSrc.indexOf('// ---- 定时任务触发'));
    const classNames = [...editorBody.matchAll(/className:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.ok(classNames.length >= 3, '编辑器应有多处 className 传参');
    for (const cn of classNames) {
        assert.ok(/\bdlg-input\b/.test(cn), '控件 className 必须包含 dlg-input，实际为：' + cn);
    }
});

test('定时任务弹窗：类型/单次方式走分段控件，执行环境三个下拉走统一下拉工厂', () => {
    const editor = scheduleSrc.slice(scheduleSrc.indexOf('function openScheduleEditor'), scheduleSrc.indexOf('// ---- 定时任务触发'));
    for (const name of ['kindSeg', 'onceModeSeg']) {
        const start = editor.indexOf('const ' + name + ' = createSegmentedControl(');
        assert.ok(start >= 0, name + ' 使用 createSegmentedControl 分段工厂');
        assert.ok(editor.includes(name + '.element'), name + ' 挂载完整分段控件');
    }
    for (const name of ['scopeCtl', 'targetCtl', 'modelCtl']) {
        const start = editor.indexOf('const ' + name + ' = createSelect({');
        assert.ok(start >= 0, name + ' 使用统一下拉工厂');
        assert.ok(editor.includes(name + '.element'), name + ' 挂载完整控件');
        const options = editor.slice(start, editor.indexOf(');', start));
        assert.doesNotMatch(options, /className:.*(?:dlg-input|ai-settings-input)/, '输入框样式会叠加边框');
    }
    assert.match(editor, /const targetCtl = createSelect\(\{searchable: true,/, '目标会话下拉内置搜索框（替代外置搜索框）');
});

test('跨窗口刷新：main.js 的 schedules-changed 订阅必须刷新应用页标签', () => {
    const sub = mainSrc.slice(mainSrc.indexOf("appEvents.onApp('schedules-changed'"), mainSrc.indexOf("appEvents.onApp('settings-changed'"));
    assert.ok(/d\.appPage === 'schedules'/.test(sub),
        'schedules-changed 必须找到打开的应用页标签并刷新（修复跨窗口陈旧）');
    assert.ok(/refreshScheduleSettings/.test(sub), '必须调 aiPanel.refreshScheduleSettings');
});

test('挂载器兜底：AI 面板惰性初始化，未碰过面板就开定时任务页要先建面板', () => {
    // 用户没开过 AI 面板时 aiPanel 是 null（initAIPanel 只在面板交互路径触发）：
    // 挂载器直接读 aiPanel 会返回 null → 标签页空白，且再激活被 doc.pane 守卫挡住不自愈。
    const mounter = mainSrc.slice(mainSrc.indexOf("'schedules': (root"), mainSrc.indexOf("'agents': (root)"));
    assert.ok(mounter.length > 0, 'appPageMounters 必须登记 schedules');
    assert.ok(/ports\.ensureAiPanel\(\)\?\.bridgeMountSchedules\(root\)/.test(mounter),
        'schedules 挂载器必须先兜底 ensureAiPanel（幂等，与设置页 AI 子页 / 外部工具页同款）');
    assert.ok(/bridgeMountSchedules\(root\)/.test(mounter), '兜底后必须仍经面板桥转发');
});
