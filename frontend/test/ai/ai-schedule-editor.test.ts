// ai-schedule-editor.test.ts：定时任务编辑弹窗重设计的真实 DOM 交互测试。
// 覆盖：分段类型切换互斥显隐（无幽灵输入框）、倒计时/日期时间互斥、内置搜索目标会话、
// 模型随目标会话启用/只读、底部实时摘要与保存入参（模型仅新建会话提交）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {inBrowser} from '../_helpers/ui-browser.ts';

const TEST_CSS = `
.ai-sched-editor [hidden] { display: none !important; }
.ai-sched-col-left, .ai-sched-col-right { display: flex; flex-direction: column; }
.set-select { display: inline-flex; width: 180px; }
.seg-ctl { display: inline-flex; }
`;


test('定时任务编辑器：分段切换互斥、目标会话搜索与模型联动、摘要与保存入参', (t) => {
    inBrowser(t, ['./src/ai/settings/ai-schedule.ts'], async (api, check) => {
        const {createAISchedule} = api;
        const session = {id: 'session-target001', title: 'Git 提交与推送配置流程', scope: 'auto'};
        const other = {id: 'session-other9999', title: '提示词排查', scope: 'read'};
        const task = {id: 't1', sessionId: session.id, name: '巡检任务', prompt: '巡检正文', enabled: true, kind: 'once', scope: 'inherit'};
        const created: any[] = [];
        const updated: Array<{id: string; input: any}> = [];
        const messages: string[] = [];
        let dialog: any = null;
        let closed = 0;

        const data = createAISchedule({
            el: {dialog: {}}, sessionTitleById: (id: string) => (id === session.id ? session.title : other.title),
            getConfig: () => ({defaultScope: 'auto'}), getSessions: () => [session, other],
            currentSession: () => session, currentScopeOf: (s: any) => s.scope,
            closeAIDialog() { closed++; },
            flash: (text: string) => messages.push(text),
            openAIDialog: (title: string, bodyNodes: any[], footerNodes: any[], options: any) => {
                document.body.replaceChildren(bodyNodes[0], ...footerNodes); // 挂进真实文档，checkVisibility 才有 CSS 盒
                dialog = {title, body: bodyNodes[0], foot: footerNodes[0], options};
            },
            modelChoices: () => [{value: '', label: '跟随会话默认'}, {value: 'prof1|modelA', label: 'Model A'}],
            backend: {
                AIScheduleList: () => [task],
                AIScheduleCreate: (input: any) => { created.push(input); },
                AIScheduleUpdate: (id: string, input: any) => { updated.push({id, input}); },
            },
        });
        const host = document.createElement('div');
        document.body.append(host);
        data.mountSchedules(host);
        await new Promise((r) => setTimeout(r, 20));
        const editBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.getAttribute('aria-label') === '编辑任务');
        check(editBtn, '列表渲染出编辑任务按钮');
        editBtn.click();
        check(dialog && dialog.body, '弹窗已打开');
        check(dialog.options.cardClass === 'ai-dialog-card-sched', '使用专属 cardClass');

        const body: HTMLElement = dialog.body;
        const foot: HTMLElement = dialog.foot;
        const targetSel = body.querySelector('select[aria-label="目标会话"]') as HTMLSelectElement;
        const scopeSel = body.querySelector('select[aria-label="权限档"]') as HTMLSelectElement;
        const modelSel = body.querySelector('select[aria-label="模型"]') as HTMLSelectElement;
        const modelWrap = modelSel.parentElement as HTMLElement; // 内层 .set-select（真实可见性随外层容器走）
        const fixedModelEl = body.querySelector('.ai-sched-model-fixed') as HTMLElement;
        const visible = (el: HTMLElement) => (el as any).checkVisibility
            ? (el as any).checkVisibility() : getComputedStyle(el).display !== 'none';

        // 目标会话：内置搜索属性、选项无「唤醒会话：」前缀与 session- 尾巴
        check(targetSel.getAttribute('data-searchable') === '1', '目标会话开启内置搜索');
        check(targetSel.getAttribute('data-search-placeholder') === '搜索会话标题或 ID…', '搜索框占位文案');
        check(![...targetSel.options].some((o) => o.textContent.includes('唤醒会话')), '选项去掉唤醒会话前缀');
        const kw = [...targetSel.querySelectorAll('option')].map((o) => o.dataset.keywords || '').join(' ');
        check(kw.includes('session-other9999'), 'keywords 携带完整会话 ID 支持 ID 搜索');

        // 初始绑定会话：模型为只读「跟随会话默认」，model select 容器隐藏
        check(!visible(modelWrap) && visible(fixedModelEl),
            '绑定会话时模型下拉隐藏、只读提示可见 (targetVal=' + targetSel.value + ', mwVis=' + visible(modelWrap)
            + ', fixedVis=' + visible(fixedModelEl) + ', fixedHidden=' + fixedModelEl.hidden + ')');

        // 单次：倒计时/日期时间互斥，只显示一个输入框
        const oncePanes = () => [...body.querySelectorAll('.ai-sched-plan-pane')].filter(visible);
        check(oncePanes().length === 1, '三种触发类型只显示一个面板');
        const dtBox = body.querySelector('.ai-sched-datetime-box') as HTMLElement;
        const cdBox = body.querySelector('.ai-sched-suffix-box') as HTMLElement;
        check(visible(cdBox) && !visible(dtBox), '默认倒计时输入可见、日期时间隐藏');
        const dtRadio = [...body.querySelectorAll('.seg-ctl button')].find((b) => (b.textContent || '').includes('日期时间')) as HTMLButtonElement;
        dtRadio.click();
        check(!visible(cdBox) && visible(dtBox), '切日期时间后倒计时隐藏、日历输入可见（无幽灵框）');

        // 切 Cron 分段 + 模板 chip
        const cronTab = [...body.querySelectorAll('.seg-ctl button')].find((b) => (b.textContent || '').trim().includes('Cron')) as HTMLButtonElement;
        cronTab.click();
        check(oncePanes().length === 1 && visible(body.querySelectorAll('.ai-sched-plan-pane')[2] as HTMLElement), '切 Cron 后只显示 Cron 面板');
        const weekdayChip = [...body.querySelectorAll<HTMLButtonElement>('.ai-sched-chip')].find((b) => b.textContent === '工作日 09:00')!;
        weekdayChip.click();
        const cronInput = body.querySelector('input[aria-label="Cron 表达式"]') as HTMLInputElement;
        check(cronInput.value === '0 9 * * 1-5', 'Cron 快捷模板填入输入框');

        // 摘要随次数实时变化
        const runsInput = body.querySelector('input[aria-label="最多触发次数"]') as HTMLInputElement;
        runsInput.value = '0';
        runsInput.dispatchEvent(new Event('input', {bubbles: true}));
        check(!foot.textContent!.includes('执行 ') && foot.textContent!.includes('不限次数'), '次数 0 摘要显示不限次数');

        // 切「每次新建会话」：模型下拉解锁；选模型保存后提交 profileId/modelId
        targetSel.value = '';
        targetSel.dispatchEvent(new Event('change', {bubbles: true}));
        check(visible(modelWrap) && !visible(fixedModelEl), '每次新建会话时模型下拉可见可选、只读提示隐藏');
        modelSel.value = 'prof1|modelA';
        runsInput.value = '2';
        runsInput.dispatchEvent(new Event('input', {bubbles: true}));
        check(foot.textContent!.includes('新建会话') && foot.textContent!.includes('执行 2 次'), '摘要更新为新建会话 + 执行 2 次');

        const saveBtn = foot.querySelector('.dlg-btn.primary') as HTMLButtonElement;
        check(!!saveBtn, '底部存在主按钮');
        saveBtn.click();
        await new Promise((r) => setTimeout(r, 20));
        check(updated.length === 1 && created.length === 0, '编辑态保存调用 AIScheduleUpdate 一次');
        const u1 = updated[0].input;
        check(updated[0].id === 't1' && u1.kind === 'cron' && u1.cron === '0 9 * * 1-5' && u1.sessionId === '', 'Cron 新建会话保存字段正确');
        check(u1.profileId === 'prof1' && u1.modelId === 'modelA', '新建会话拆出 profileId / modelId');
        check(u1.maxRuns === 2 && closed === 1, '次数保存与关闭弹窗正常');
        const ta = body.querySelector('textarea') as HTMLTextAreaElement;
        check((body.querySelector('.ai-sched-char-count')?.textContent || '') === ta.value.length + ' 字符', '指令字符计数准确');

        // 再开一次切到绑定会话 + 间隔：间隔分钟入库，且不提交 profileId/modelId
        const editBtn2 = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.getAttribute('aria-label') === '编辑任务');
        check(editBtn2, '刷新后仍能拿到编辑按钮');
        editBtn2.click();
        const intervalTab = [...dialog.body.querySelectorAll('.seg-ctl button')].find((b) => (b.textContent || '').trim() === '间隔') as HTMLButtonElement;
        intervalTab.click();
        const hourChip = [...dialog.body.querySelectorAll('.ai-sched-chip')].find((b: any) => b.textContent === '1 小时') as HTMLButtonElement;
        hourChip.click();
        (dialog.foot.querySelector('.dlg-btn.primary') as HTMLButtonElement).click();
        await new Promise((r) => setTimeout(r, 20));
        check(updated.length === 2, '第二次保存写入更新');
        const u2 = updated[1].input;
        check(u2.kind === 'interval' && u2.intervalMinutes === 60 && u2.sessionId === session.id, '绑定会话间隔任务保存正确');
        check(!('profileId' in u2) && !('modelId' in u2), '绑定已有会话不得提交 profileId/modelId');
        void scopeSel;
    }, TEST_CSS);
});
