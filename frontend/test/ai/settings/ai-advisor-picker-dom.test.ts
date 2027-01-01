// 顾问选择器真 DOM：独立选型不切主模型、清空、失效、忙碌与 Esc。
import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {readAllStyles} from '../../_helpers/css.ts';

const MODULES = ['./test/_helpers/ai-advisor-fixture.ts'];
test('团队详情（真 DOM）：顾问卡显示咨询次数，刷新后仍打开同一个对话，不把正文带入标签规格', t => {
    inBrowser(t, ['./src/ai/group/ai-team-view.ts', './src/ai/group/ai-team-model.ts'],
        async ({createAITeamView, makeAdvisorTeamNode}, check) => {
            const root = document.createElement('div');
            document.body.appendChild(root);
            const msg = {role: 'tool', name: 'consult_advisor', advisorName: 'Strong', status: 'done', content: '<b>回复</b>'};
            const session = {id: 's', advisorModelRef: 'a|m', messages: [msg, msg]};
            const opened: any[] = [];
            const api = createAITeamView({}, {listAgentsForHud: () => [makeAdvisorTeamNode(session, 'Strong')], openAgentView: spec => opened.push(spec)});
            const view = api.mountTeamView(root, {sessionId: 's'}, {});
            const card = () => root.querySelector<HTMLButtonElement>('button.agentteam-card-link')!;
            check(card().textContent?.includes('已咨询 2 次') && !root.querySelector('details,b'), '列表只显示概况');
            card().click();
            session.messages.push(msg);
            api.renderTeamView(view);
            card().click();
            check(card().textContent?.includes('已咨询 3 次') && opened.length===2 && opened[0].toolCallId &&
                opened[0].toolCallId===opened[1].toolCallId && opened[1].sessionId==='s', '刷新保持会话归属');
            check(!JSON.stringify(opened).includes('<b>回复</b>'), '标签页只传身份');
            api.unmountTeamView(root);
        }, '', '', {strict: true});
});
test('顾问选择器（真 DOM）：选择/过滤/清除、失效与浮层关闭', t => {
    inBrowser(t, MODULES, async ({verifyAdvisorPicker}, check) => {
        await verifyAdvisorPicker(check);
    }, readAllStyles(), '', {strict: true});
});
