// ai-takeover 测试：审批卡判定区的行描述（classifyVerdictRows）、ask 键盘导航（askNavAction），
// 以及非阻塞提问在接管区的接线（查询口 / 分发器优先级 / 卡片上的「×」与「不回答」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {classifyVerdictRows, askNavAction, manualClassifierNotice} from '../../../src/ai/chat/ai-takeover.ts';
import {createPendingInput} from '../../../src/ai/chat/ai-input-takeover.ts';
import {inBrowser} from '../../_helpers/ui-browser.ts';

test('classifyVerdictRows：端侧 + AI 复核双层输出两行', () => {
    const rows = classifyVerdictRows({engine: '线性', score: 1.0, threshold: 0.15, aiReason: '联网请求并写入文件，非只读'});
    assert.equal(rows.length, 2);
    assert.equal(rows[0].chip, '端侧·线性');
    assert.equal(rows[0].score, 1);
    assert.equal(rows[0].threshold, 0.15);
    assert.equal(rows[0].hot, true);
    assert.equal(rows[1].chip, 'AI 复核');
    assert.equal(rows[1].reason, '联网请求并写入文件，非只读');
});

test('classifyVerdictRows：低分贴阈值不着红；仅端侧 / 仅 AI 复核各一行', () => {
    const low = classifyVerdictRows({engine: '线性', score: 0.16, threshold: 0.15});
    assert.equal(low.length, 1);
    assert.equal(low[0].hot, false);
    const sem = classifyVerdictRows({engine: 'MiniLM 语义', score: 0.96, threshold: 0.15});
    assert.equal(sem[0].chip, '端侧·MiniLM 语义');
    assert.equal(sem[0].hot, true);
    const aiOnly = classifyVerdictRows({aiReason: '读取文件并写入剪贴板，超出只读范围'});
    assert.equal(aiOnly.length, 1);
    assert.equal(aiOnly[0].chip, 'AI 复核');
    assert.equal(aiOnly[0].reason, '读取文件并写入剪贴板，超出只读范围');
});

test('classifyVerdictRows：空 / 异常输入安全兜底', () => {
    assert.deepEqual(classifyVerdictRows(null), []);
    assert.deepEqual(classifyVerdictRows({}), []);
    assert.deepEqual(classifyVerdictRows({engine: '', aiReason: ''}), []);
    // 分数越界收敛到 [0,1]
    const clamped = classifyVerdictRows({engine: '线性', score: 5, threshold: -1})[0];
    assert.equal(clamped.score, 1);
    assert.equal(clamped.threshold, 0);
});

// ---- ask 键盘导航 ----
const askCtx = (over) => Object.assign({
    multi: true, questionCount: 3, idx: 1, focusIndex: 0, itemCount: 4, inInput: false,
}, over || {});

test('askNavAction：左右在多题间前后切换，边界不动', () => {
    assert.deepEqual(askNavAction('ArrowLeft', askCtx(undefined)), {type: 'question', idx: 0});
    assert.deepEqual(askNavAction('ArrowRight', askCtx(undefined)), {type: 'question', idx: 2});
    assert.equal(askNavAction('ArrowLeft', askCtx({idx: 0})), null);
    assert.equal(askNavAction('ArrowRight', askCtx({idx: 2})), null);
});

test('askNavAction：单题不切问题；焦点在输入框时左右让位给光标', () => {
    assert.equal(askNavAction('ArrowLeft', askCtx({multi: false})), null);
    assert.equal(askNavAction('ArrowRight', askCtx({multi: false})), null);
    assert.equal(askNavAction('ArrowLeft', askCtx({inInput: true})), null);
    assert.equal(askNavAction('ArrowRight', askCtx({inInput: true})), null);
});

test('askNavAction：上下在选项间移动焦点，首尾钳制不回绕', () => {
    assert.deepEqual(askNavAction('ArrowDown', askCtx({focusIndex: 0})), {type: 'focus', index: 1});
    assert.deepEqual(askNavAction('ArrowUp', askCtx({focusIndex: 2})), {type: 'focus', index: 1});
    assert.deepEqual(askNavAction('ArrowDown', askCtx({focusIndex: 3, itemCount: 4})), {type: 'focus', index: 3});
    assert.deepEqual(askNavAction('ArrowUp', askCtx({focusIndex: 0})), {type: 'focus', index: 0});
});

test('askNavAction：上下对单题同样生效；无焦点/异常索引从首项起；无选项返回 null', () => {
    assert.deepEqual(askNavAction('ArrowDown', askCtx({multi: false, focusIndex: -1})), {type: 'focus', index: 0});
    assert.deepEqual(askNavAction('ArrowDown', askCtx({focusIndex: 999})), {type: 'focus', index: 3});
    assert.equal(askNavAction('ArrowDown', askCtx({itemCount: 0})), null);
});

test('askNavAction：输入框里上下仍可移出到选项；其他键不拦截', () => {
    assert.deepEqual(askNavAction('ArrowUp', askCtx({inInput: true, focusIndex: 2})), {type: 'focus', index: 1});
    assert.equal(askNavAction('Enter', askCtx(undefined)), null);
    assert.equal(askNavAction('Tab', askCtx(undefined)), null);
    assert.equal(askNavAction('ArrowLeft', null), null);
});

test('未评分：卡片说明本次人工和原因，不展示零分仪表；正常零分仍显示', () => {
    const text = manualClassifierNotice({manualRequired: true, classifyNote: '语义未就绪'});
    assert.match(text, /未评分.*语义未就绪.*人工.*本次/);
    assert.doesNotMatch(text, /0\.00|高风险/);
    assert.equal(manualClassifierNotice({}), '');
    assert.equal(classifyVerdictRows({engine: '语义', score: null})[0].reason, '未评分');
    assert.equal(classifyVerdictRows({engine: '语义', score: 0})[0].score, 0);
});

// ---------- 非阻塞提问（ask_user_async）在接管区 ----------

test('currentOpenAsyncAskEntry：按会话对象取最后登记且仍占着接管区的那条；没接 asyncRecords 就当没有', () => {
    const session = {id: 's1'};
    // 同 id 的另一个对象（重载前的 stub）：不该被它领走
    const stale = {id: 's1'};
    const records = [
        {id: 's1:c1', open: false, subject: {session}, ask: {state: 'pending'}},
        {id: 's1:c2', open: true, subject: {session}, ask: {state: 'pending'}},
        {id: 's1:c3', open: true, subject: {session: stale}, ask: {state: 'pending'}},
    ];
    const facade = {
        records: () => [],
        viewOf: (record: any) => ({key: record.id, record}),
        asyncRecords: () => records,
    };
    const host = {pick: () => null};
    const sessions = {currentSession: () => session, sessionById: (id: string) => (id === 's1' ? session : null)};
    const {currentOpenAsyncAskEntry} = createPendingInput(sessions as any, facade as any, host as any);
    assert.equal(currentOpenAsyncAskEntry().key, 's1:c2');
    assert.equal(currentOpenAsyncAskEntry('nope'), null, '查不到会话');
    // 旧测试桩只接了 records / viewOf：没有 asyncRecords 就当没有异步提问，不能崩
    const legacy = createPendingInput(sessions as any, {records: () => [], viewOf: () => null} as any, host as any);
    assert.equal(legacy.currentOpenAsyncAskEntry(), null);
});

test('分发器：非阻塞提问优先级最低——系统接管 / 阻塞提问 / 环境变量 / 审批 / 计划任一在场都盖过它', () => {
    const src = readFileSync(new URL('../../../src/ai/chat/ai-takeover.ts', import.meta.url), 'utf8');
    const at = src.indexOf('function updateComposerTakeover(');
    assert.ok(at > 0, '找不到分发器');
    const fn = src.slice(at, src.indexOf('requestPatchApproval,\n        planApprovalMessage', at));
    assert.match(fn, /const asyncAsk = \(systemEntry \|\| ask \|\| env \|\| approvalEntry \|\| planActive\) \? null/,
        '任一更高优先级的卡在场，异步提问就不占接管区（模型还在干活，审批不能被它挡住）');
    assert.match(fn, /else if \(asyncAsk\) key = 'ask-async:' \+ askTakeoverKey\(asyncAsk\);/);
    assert.match(fn, /else if \(asyncAsk\) renderAskTakeover\(asyncAsk\);/);
    // key 的判定顺序里它排在最后
    const asyncAt = fn.indexOf("key = 'ask-async:'");
    for (const higher of ["key = 'system:'", "key = 'ask:'", "key = 'env:'", "key = 'approval:'", "key = 'plan:'"]) {
        const at2 = fn.indexOf(higher);
        assert.ok(at2 > 0 && at2 < asyncAt, higher + ' 必须排在异步提问之前');
    }
});

test('异步提问接管卡（真实 DOM）：「×」只收起、次按钮是「不回答」、没有倒计时；阻塞提问卡不变', t => {
    inBrowser(t, ['src/ai/chat/ai-ask-cards.ts'], async ({createAIAskCards}, check) => {
        const el = {takeover: document.createElement('div')};
        const calls = [];
        const cards = createAIAskCards({
            el,
            AI_CHEVRON_SVG: '<svg data-chev></svg>',
            askCountdownText: () => '',
            decideEnvCreation: () => {},
            draftOf: () => [{id: 'q1', selected: [], custom: ''}],
            skipAsk: (entry) => { calls.push(['skip', entry.key]); },
            submitAskAnswers: () => {},
            toggleAskPause: () => {},
            closeAsk: (entry) => { calls.push(['close', entry.key]); },
        }, {askNavAction: () => null, updateComposerTakeover: () => { calls.push(['update']); }});

        const base = {
            questions: [{id: 'q1', question: '用哪个？', options: [{label: 'A'}, {label: 'B'}]}],
            answers: [{id: 'q1', selected: [], custom: ''}],
            state: 'pending',
        };
        const labels = () => [...el.takeover.querySelectorAll('.ai-takeover-foot button')].map((b) => b.textContent);

        // ① 异步卡
        cards.renderAskTakeover({key: 'c1', toolMessage: {toolCallId: 'c1'}, ask: {...base, async: true, deadline: 0}});
        let card = el.takeover.querySelector('.ai-takeover-card');
        check(!!card && el.takeover.dataset.takeoverKey === 'ask:c1', '画在接管区');
        check(!card.querySelector('.ai-ask-countdown') && !card.querySelector('.ai-ask-pause'), '不限时：没有倒计时与暂停键');
        check(labels().join(',') === '不回答,提交回答', '次按钮是「不回答」：' + labels().join(','));
        const close = card.querySelector('.ai-takeover-collapse') as HTMLElement;
        check(close.getAttribute('aria-label') === '收起，稍后再答', '右上角是「×」');
        check(!close.innerHTML.includes('data-chev'), '不是折叠箭头');
        close.click();
        check(calls.some((c) => c[0] === 'close' && c[1] === 'c1'), '「×」交给宿主收起（不结算）');
        check(!calls.some((c) => c[0] === 'update'), '异步卡不折成细条');
        (card.querySelector('.ai-takeover-foot button') as HTMLElement).click();
        check(calls.some((c) => c[0] === 'skip' && c[1] === 'c1'), '「不回答」走 skipAsk');

        // ② 阻塞提问卡：折叠箭头与「跳过」照旧
        cards.renderAskTakeover({key: 'k1', toolMessage: {toolCallId: 'k1'}, ask: {...base, deadline: Date.now() + 60000}});
        card = el.takeover.querySelector('.ai-takeover-card');
        check(card.querySelector('.ai-takeover-collapse').innerHTML.includes('data-chev'), '阻塞卡仍是折叠箭头');
        check(card.querySelector('.ai-takeover-collapse').getAttribute('aria-label') === '收起提问卡', '折叠箭头的无障碍标签不变');
        check(labels().join(',') === '跳过,提交回答', '阻塞卡是「跳过」');
    });
});

// ---------- 计划审批卡预览：可视化围栏不挂卡、不卡「正在生成可视化…」 ----------

test('计划审批卡预览：关掉可视化卡片，mermaid 交 renderMermaidBlocks 画静态图', t => {
    inBrowser(t, ['./src/ai/chat/ai-takeover.ts'], async ({createAITakeover}, check) => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const session = {id: 's-preview', planMode: true, activePlan: null};
        const renderOpts = [];
        const mermaidRoots = [];
        let hasMermaid = false;
        const ctx = {
            el: {takeover: host, composer: null, input: null},
            ui: {
                renderMarkdown: (_text, opts) => {
                    renderOpts.push(opts);
                    return hasMermaid ? '<div class="md-mermaid" data-src=""></div>' : '<p>plan</p>';
                },
                renderMermaidBlocks: (root) => { mermaidRoots.push(root); return Promise.resolve(); },
                renderMessageQueue: () => {},
            },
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
            acceptPlan: () => {},
        };
        const takeover = createAITakeover(ctx);
        const render = (markdown) => {
            const plan = {status: 'pending', ts: 100, markdown, declaredCommands: []};
            session.activePlan = plan;
            takeover.renderPlanTakeover(session, plan);
        };

        // 无围栏：正常渲染，不调 mermaid
        render('## 目标\n\n正文');
        check(renderOpts.length === 1 && renderOpts[0] && renderOpts[0].widgets === false,
            '预览必须关掉可视化卡片（否则占位永远卡在「正在生成可视化…」）');
        check(mermaidRoots.length === 0, '没有 mermaid 不调 renderMermaidBlocks');

        // 有 mermaid：静态 SVG 走 renderMermaidBlocks，目标是预览容器本身
        hasMermaid = true;
        render('## 目标\n\n```mermaid\ngraph LR\nA-->B\n```');
        check(renderOpts.length === 2 && renderOpts[1] && renderOpts[1].widgets === false, '有围栏时同样关掉卡片');
        check(mermaidRoots.length === 1 && mermaidRoots[0].classList.contains('ai-plan-preview'),
            'mermaid 占位交 renderMermaidBlocks 画成静态图');
        check(!!host.querySelector('.ai-plan-preview .md-mermaid'), '占位留在预览区里');
    });
});
