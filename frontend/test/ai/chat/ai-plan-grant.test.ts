// ai-plan-grant.test.ts —— 计划批准卡「批准后本会话允许的命令」折叠区测试：
// 纯函数展开决策（planGrantExpanded）+ 真实 Chromium DOM 下的折叠交互、实时计数、勾选保留与危险自动展开。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planGrantExpanded} from '../../../src/ai/chat/ai-takeover.ts';
import {inBrowser} from '../../_helpers/ui-browser.ts';

test('planGrantExpanded：默认折叠，危险命令自动展开，范围变化自动展开，其余保留用户选择', () => {
    assert.equal(planGrantExpanded(null, {key: 'a', scopeSig: 's1', hasDanger: false}), false, '新计划默认折叠');
    assert.equal(planGrantExpanded(null, {key: 'a', scopeSig: 's1', hasDanger: true}), true, '含危险命令自动展开');
    const userCollapsed = {key: 'a', scopeSig: 's1', expanded: false};
    assert.equal(planGrantExpanded(userCollapsed, {key: 'a', scopeSig: 's1', hasDanger: false}), false,
        '用户手动收起后同范围重绘不弹开');
    const userExpanded = {key: 'a', scopeSig: 's1', expanded: true};
    assert.equal(planGrantExpanded(userCollapsed, {key: 'a', scopeSig: 's2', hasDanger: false}), true,
        '授权范围签名变化自动展开提醒');
    assert.equal(planGrantExpanded(userExpanded, {key: 'b', scopeSig: 's1', hasDanger: false}), false,
        '换到新计划重新默认折叠');
});

const css = ['tokens', 'base', 'components/buttons', 'components/inputs', 'app', 'ai', 'theme-light']
    .map(name => {
        try {
            return readFileSync(new URL('../../src/styles/' + name + '.css', import.meta.url), 'utf8');
        } catch {
            return '';
        }
    }).join('\n');

test('计划预授权区：默认一行折叠、整行展开收起、实时计数、折叠不丢勾选与授权、危险自动展开', t => {
    inBrowser(t, ['./src/ai/chat/ai-takeover.ts', './src/ai/security/ai-command-rules.ts'], async (api, check) => {
        const {createAITakeover, normalizePlanDeclaredCommands} = api;
        const host = document.createElement('div');
        document.body.appendChild(host);
        let accepted = null;
        const session = {id: 's-grant', planMode: true, activePlan: null};
        const ctx = {
            el: {takeover: host, composer: null, input: null},
            ui: {renderMarkdown: () => '<p>plan</p>', renderMessageQueue: () => {}},
            AI_CHEVRON_SVG: '<svg></svg>',
            flash: () => {},
            getApprovalTakeoverKey: () => '',
            setApprovalTakeoverKey: () => {},
            getApprovalTakeoverCollapsed: () => false,
            setApprovalTakeoverCollapsed: () => {},
            getDismissedPlanApproval: () => '',
            setDismissedPlanApproval: () => {},
            getStickBottom: () => false,
            currentScopeOf: () => 'edit',
            currentSession: () => session,
            compactOf: () => null,
            streamOf: () => null,
            pendingApprovals: {set: () => {}, get: () => null},
            systemTakeoverHost: {remainingSec: () => 0, get: () => null, settle: () => true},
            currentPendingApprovalEntry: () => null,
            currentPendingAskEntry: () => null,
            currentPendingEnvEntry: () => null,
            currentSystemTakeoverEntry: () => null,
            projectRulesPath: () => '',
            hasProjectScope: () => true,
            scrollToBottom: () => {},
            positionOverlays: () => {},
            setScope: () => {},
            draftOf: () => [],
            decideApproval: () => {},
            toolMeta: () => ({verb: '执行', icon: 'shield'}),
            openPlan: () => {},
            acceptPlan: (_s, grants) => { accepted = grants.map(g => g.command || g.signature); },
        };
        const takeover = createAITakeover(ctx);

        const makePlan = (commands, ts = 100, markdown = '1. 跑测试与构建') => ({
            status: 'pending', ts, markdown,
            declaredCommands: normalizePlanDeclaredCommands(commands),
        });
        const render = plan => {
            session.activePlan = plan;
            takeover.renderPlanTakeover(session, plan);
        };
        const toggleEl = () => host.querySelector('.ai-plan-grant-toggle') as HTMLButtonElement;
        const bodyEl = () => host.querySelector('.ai-plan-grant-body') as HTMLElement;
        const countText = () => host.querySelector('.ai-plan-grant-count').textContent;
        const boxes = () => [...host.querySelectorAll('.ai-plan-grant-item input[type="checkbox"]')] as HTMLInputElement[];
        const isShown = () => !bodyEl().hidden && getComputedStyle(bodyEl()).display !== 'none';

        // 1. 默认折叠：只占一行，勾选默认全选
        const plan1 = makePlan(['npm test', 'git status', 'npm run build']);
        render(plan1);
        check(!!toggleEl() && toggleEl().querySelector('svg'), '折叠标题行渲染 chevron SVG 图标');
        check(!isShown() && toggleEl().getAttribute('aria-expanded') === 'false', '默认折叠不可见');
        check(countText() === '已选 3 项', '折叠态显示总数：' + countText());
        check(toggleEl().textContent.includes('批准后本会话允许的命令'), '标题文案');
        check(toggleEl().getBoundingClientRect().width > 0, '折叠行实际可见');

        // 2. 点击整行展开，取消勾选实时更新计数
        toggleEl().click();
        check(isShown() && toggleEl().getAttribute('aria-expanded') === 'true', '点击整行展开');
        boxes()[1].click();
        check(!boxes()[1].checked && countText() === '已选 2 项', '取消勾选实时更新计数：' + countText());

        // 3. 收起再展开，勾选不丢；折叠状态点「执行计划」只授权勾选项
        toggleEl().click();
        check(!isShown(), '再次点击整行收起');
        toggleEl().click();
        check(boxes()[1] && !boxes()[1].checked, '收起再展开保留取消勾选');
        toggleEl().click();
        check(!isShown(), '执行前保持折叠');
        const buttons = [...host.querySelectorAll<HTMLButtonElement>('.ai-plan-takeover .ai-takeover-foot .dlg-btn')];
        const acceptBtn = buttons.find(b => b.textContent === '执行计划');
        check(!!acceptBtn, '找到执行计划按钮');
        acceptBtn.click();
        check(accepted && accepted.length === 2 && !accepted.includes('git status') && accepted.includes('npm test'),
            '折叠不影响授权范围：' + JSON.stringify(accepted));

        // 4. 同一计划重绘：保留用户的折叠态与勾选；手动收起后同范围再重绘不被弹开
        render(plan1);
        check(!isShown() && countText() === '已选 2 项', '同计划重绘保留折叠态与勾选数');

        // 5. 授权范围变化：同 key 但清单追加一项，即使当前是折叠态也自动展开提醒；
        //    新项默认勾选，原取消项（git status）仍不勾：npm test + npm run build + git diff = 3 项
        const plan1Changed = {...plan1, declaredCommands: normalizePlanDeclaredCommands(['npm test', 'git status', 'npm run build', 'git diff'])};
        render(plan1Changed);
        check(isShown() && countText() === '已选 3 项' && !boxes()[1].checked,
            '授权范围变化自动展开（新项默认勾选、保留原取消项）：' + countText());

        // 6. 新计划含危险命令：自动展开，危险项红标且无勾选框，不计入已选数
        const planDanger = makePlan(['npm test', 'rm -rf dist'], 200, '1. 清理并测试');
        render(planDanger);
        check(isShown(), '含危险命令自动展开');
        const dangerItem = host.querySelector('.ai-plan-grant-item-danger');
        check(!!dangerItem && !dangerItem.querySelector('input') && dangerItem.textContent.includes('单次确认'),
            '危险命令红标提示且不可预授权');
        check(countText() === '已选 1 项', '计数只算可勾选命令：' + countText());

        // 7. 再换一条无危险的新计划：回到默认折叠
        const planSafe = makePlan(['git status'], 300, '1. 查看状态');
        render(planSafe);
        check(!isShown() && countText() === '已选 1 项', '换无危险的新计划恢复默认折叠');
    }, css);
});
