// orchestration-wiring.test.ts：编排域的多点接线守护。
//
// 编排不是单个工具：应用页面 / 虚拟标签页 / 事件范围 / 派发宿主 / 工具定义 / 工具执行
// 任何一处漏接都是静默降级（页面空白、事件无人收、模型看不到工具），所以逐点对账。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {APP_PAGES, appPageOf} from '../../src/core/app-pages.ts';
import {TAB_KINDS, tabKindByName} from '../../src/core/tab-kinds.ts';
import {EVENT_SCOPES} from '../../src/core/event-scope.ts';
import {AI_TOOL_CATALOG, AI_TOOL_DEFS, AI_TOOL_GROUPS} from '../../src/ai/tools/ai-tool-defs.ts';
import {ICONS} from '../../src/core/icons.ts';
import {createOrchestrationDomain} from '../../src/orchestration/orchestration-ui.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL('../../src/' + rel, import.meta.url), 'utf8');

test('应用页面与独立标签页都注册编排，图标已注册', () => {
    const page = appPageOf('orchestration');
    assert.ok(page, 'APP_PAGES 缺 orchestration');
    assert.equal(page.icon, 'branch');
    assert.ok(ICONS[page.icon], '编排图标没注册');
    const kind = tabKindByName('orchestration');
    assert.ok(kind, 'TAB_KINDS 缺 orchestration');
    assert.equal(kind.marker, 'orchestration');
    assert.ok(ICONS[kind.icon]);
    const resolved = TAB_KINDS.find((k) => k.kind === 'orchestration').resolve({
        orchestrationSpec: {title: '我的编排'},
    });
    assert.equal(resolved.label, '我的编排');
});

test('六个编排事件都登记为 workspace 范围', () => {
    for (const name of [
        'orchestration-dispatch', 'orchestration-changed', 'orchestration-stop',
        'orchestration-arbiter-event', 'orchestration-arbiter-handoff', 'orchestration-audit',
    ]) {
        assert.equal(EVENT_SCOPES[name], 'workspace', name + ' 的事件范围必须按工作区隔离');
    }
});

test('main.js：常驻订阅、应用页面挂载器、桥视图工厂与 AI 适配器都接上', () => {
    // 装配参数已搬 shell/ai-panel-deps.ts
    const main = read('main.ts') + read('shell/ai-panel-deps.ts');
    const startup = read('shell/windows/window-ai.ts');
    assert.match(main, /if \(!window\.__aiFloatWindow\) aiStartup\.startOrchestration\(\)/, '编排常驻订阅只在主窗口建立（浮窗没有主窗口作用域）');
    assert.match(startup, /ensureOrchestrationHost\(\)\.subscribe\(ports\.events\.appEvents\)/, '主组合根没有登记编排常驻订阅');
    // 挂载器签名现带类型注解 (root: any, workspace: any)
    assert.match(read('shell/app-pages-host.ts'), /'orchestration': ports\.mountBoard,/);
    assert.match(main, /mountBoard: \(root, ws\) => ensureOrchestrationHost\(\)\.mountBoard\(root, ws \|\| currentRoot\(\)/, '应用页必须优先用绑定的工作区');
    assert.match(main, /openOrchestrationTab:\s*\(\.\.\.args[^)]*\)/, 'AI 面板缺打开编排标签页的宿主出口');
    assert.match(main, /ensureOrchestrationHost\(\)/, '缺编排域懒创建入口');
    assert.match(main, /createOrchestrationView/, 'editor-groups 依赖没有接编排视图工厂');
    assert.match(main, /orchestration:\s*(?:host\.)?ensureOrchestrationHost\(\)\.adapter/, 'AI 面板没有注入 orchestration 适配器');
    assert.match(main, /createHost: \(getAI, ensureAI\) => createOrchestrationHost\(\{\s*backend, getAI, ensureAI,/);
    assert.match(startup, /ports\.createHost\(getAiPanel, ensureAiPanel\)/, '派发宿主需要能惰性初始化 AI 面板');
    const bridge = read('bridge/views/bridge-orchestration-view.ts');
    assert.match(bridge, /marker:\s*'orchestration'\s*,\s*key/, '虚拟标签创建点必须成对传 marker + key');
    assert.match(bridge, /doc\.tabUnmount\s*=/, '编排标签页必须挂统一卸载契约');
});

test('四个编排工具定义、目录、分组与执行分支齐全', () => {
    const names = ['orchestration_plan', 'orchestration_report', 'orchestration_status', 'orchestration_control'];
    const groupKeys = new Set(AI_TOOL_GROUPS.map((g) => g.key));
    for (const name of names) {
        assert.ok(AI_TOOL_DEFS[name], name + ' 缺定义');
        assert.ok(AI_TOOL_CATALOG[name], name + ' 缺目录');
        assert.ok(groupKeys.has(AI_TOOL_CATALOG[name].group), name + ' 的目录组未注册');
    }
    assert.equal(AI_TOOL_CATALOG.orchestration_report.group, 'orchestration');
    // B7：构造区 forwardEntries 搬进 tools-factory.ts；两处一起扫，编排四工具仍须有执行分支
    const panel = stripTypes(read('ai/ai-panel.ts')) + read('ai/compose/tools-factory.ts');
    // tool-action-registry P1：编排四工具已迁出 switch，走构造区 forwardEntries labels——
    // 两种承载（switch case 或注册表键）都算接线齐全，两边都不在才算缺。
    for (const name of names) {
        assert.ok(
            new RegExp("case '" + name + "'").test(panel) || panel.includes("'" + name + "'"),
            name + ' 缺执行分支（switch case 或 toolRegistry labels）',
        );
    }
    // toolMeta 已搬 ai-tool-card-parts.ts（P2）
    const cards = read('ai/tools/ai-tool-cards.ts') + read('ai/tools/ai-tool-card-parts.ts');
    for (const name of names) {
        assert.match(cards, new RegExp("case '" + name + "'"), name + ' 缺工具卡元数据');
    }
});

test('Worker 工具裁剪与写闸都在宿主接线里，不靠 prompt', () => {
    const defs = read('ai/tools/ai-tool-defs.ts');
    assert.match(defs, /orcRole === 'work' \|\| orcRole === 'review'/, '缺 Worker/审查者工具裁剪');
    assert.match(defs, /orchestration_report/, 'Worker 必须能拿到 report');
    const panel = stripTypes(read('ai/ai-panel.ts'));
    // TE2：回合收尾在 ai/turn/ai-round-runner.ts（起轮事实仍在 panel 的 startSessionTurnInner）
    const runner = read('ai/turn/ai-round-runner.ts');
    // ：写闸与删闸都搬进 tools/ai-write-exec.ts / ai-delete-exec.ts（受控写入前必须调它）
    const writeExec = read('ai/tools/ai-write-exec.ts');
    const deleteExec = read('ai/tools/ai-delete-exec.ts');
    assert.match(writeExec, /orchestration\.authorizeWrite/, '受控写入前没有调用编排写闸');
    assert.match(deleteExec, /orchestration\.authorizeWrite/, '受控删除前没有调用编排写闸');
    void panel;
    assert.match(read('ai/turn/ai-turn-start.ts'), /orchestration\.onTurnStarted/, '起轮事实没有交给编排宿主');
    assert.match(runner, /orchestration\.onTurnFinished/, '回合结束事实没有交给编排宿主');
    const domain = read('orchestration/orchestration-ui.ts');
    assert.match(domain, /OrchestrationTurnEvent/, '编排宿主没有把回合生命周期事实写入 Go');
});

test('审批卡回归：mock this / audit 阈值 / 提交中关闭 / 跨工作区根 / 停止竞态', () => {
    const domain = read('orchestration/orchestration-ui.ts');
    assert.match(domain, /fn\.apply\(target, args\)/, '后端方法必须以 mock 对象为 this 调用');
    assert.match(domain, /computeAuditIdleMs\(/, '审批卡必须按逐批 timeout 重算审计阈值');
    assert.match(domain, /waitForSubmit/, '提交中关闭审批卡必须等创建落定再回报，避免误报未创建');
    assert.match(domain, /sessionWs \|\| windowWs/, '计划工作区必须优先取会话所属工作区');
    assert.match(domain, /workspace: \(o\.workspaces && o\.workspaces\[0\]\)/, '派发时必须显式绑定编排工作区');
    assert.match(domain, /d\.timeoutSec > 0[\s\S]{0,120}'wait'/, 'ask 不限时应转成 timeoutAction=wait');
    const panel = stripTypes(read('ai/ai-panel.ts'));
    assert.match(panel, /refreshProjections/, '磁盘重读后必须重放编排投影');
    // ：裁定的收尾顺序随审批登记簿搬进 approval/pending-registry.ts
    assert.match(read('ai/approval/pending-registry.ts'), /!deps\.toolHalted\(toolMessage\)/,
        '用户停止后不得再发回合恢复事实');
});

test('编排审批复用 composer 接管卡，首屏批次只留标题+描述，模型收进高级设置', () => {
    const domain = read('orchestration/orchestration-ui.ts');
    const takeover = read('ai/chat/ai-takeover.ts');
    assert.match(takeover, /renderOrchestrationTakeover/, '接管卡缺编排审批分支');
    assert.match(takeover, /orchestrationTakeoverCollapsed/, '编排审批卡必须可折叠');
    assert.match(domain, /bridgeRequestOrchestrationPlanApproval/, '审批必须走 composer 接管通道');
    assert.match(domain, /orch-batch-spec/, '批次描述必须以只读正文显示');
    assert.match(domain, /buildExecutionGraph\(/, '审批卡必须按 waves 画执行顺序图');
    assert.match(domain, /renderExecutionGraph\(/, '审批卡必须渲染 SVG 执行图');
    assert.match(domain, /orch-graph-card/, '执行顺序图必须是常驻卡片');
    assert.match(domain, /orch-board-dir-toggle/, '看板目录必须可折叠');
    assert.match(read('ai/session/ai-session-list.ts'), /ai-session-orch-open/, '母会话行必须有打开编排入口');
    assert.match(domain, /batchSessionSuffix/, 'orchestration_status 必须输出子会话 id/运行态');
    assert.match(domain, /bridgeListSessions/, 'orchestration_status 必须从会话列表取运行态');
    assert.match(domain, /finalReview = finalReviewBox\.control/, '终审 checkbox 必须保存原生 control');
    assert.match(domain, /allowModels = allowModelsBox\.control/, '模型授权 checkbox 必须保存原生 control');
    const css = read('orchestration/orchestration.css');
    assert.match(css, /orch-batch-card\.expanded \.orch-batch-spec/, '展开描述必须命中批次卡 class');
    assert.doesNotMatch(css, /var\(--fg[,)]/, '深色主题没有 --fg，必须用 --text');
    assert.match(css, /\.orch-plan-advanced \.orch-advanced-summary\s*\{[^}]*background: transparent/,
        '高级设置不能铺整条面板色矩形');
    const graph = read('orchestration/orchestration-graph.ts');
    assert.match(graph, /svg\.style\.width = layout\.width/, '执行图必须按原始宽度渲染，不能 width:100% 等比虚高');
    assert.match(graph, /Math\.max\(126,/, '单行图不能预留大块空白高度');
    assert.match(graph, /layout\.barrier \? \[layout\.barrier\]/, '汇合屏障节点必须画出来，不能只剩空泳道和悬空连线');
    assert.doesNotMatch(domain, /添加批次/, '计划结构不能由审批卡增删');
    assert.match(domain, /finalCountRow\.style\.display/, '终审数量必须在未勾选终审时隐藏');
    assert.match(domain, /roles?\s*=\s*'allowed'/, '模型选择必须收进高级设置');
    assert.match(domain, /继续编排/, '底部必须是继续编排而不是取消');
    assert.match(domain, /终审数量/, '高级设置缺终审数量');
    assert.match(domain, /留空 = 继承母会话/, '模型留空必须写明继承母会话');
    assert.doesNotMatch(domain, /!isMultiWorkspace\(\) && !acceptsWorkspace/, '编排事件不按窗口当前工作区过滤：主窗口全收');
    assert.match(domain, /cancelFromHost/, '停止生成必须让在飞的创建请求收口');
    // ：取消路径（含编排编辑器收尾）随审批登记簿搬进 approval/pending-registry.ts
    assert.match(read('ai/approval/pending-registry.ts'), /cancelFromHost/, 'AI 面板停止审批时要通知编排编辑器');
});

test('harness 跨根事件、看板旧回包与旧 attempt 归档都有防护', () => {
    const domain = read('orchestration/orchestration-ui.ts');
    const subscribe = domain.slice(domain.indexOf('function subscribe('));
    assert.match(subscribe, /appEvents\.onApp\(eventName/, '六类编排事件都要跨当前聚焦根接收');
    assert.doesNotMatch(subscribe, /acceptsWorkspace/, '订阅不按窗口当前工作区过滤（切换视图不能让运行中的编排停摆）');
    assert.match(domain, /seq !== refreshSeq/, '看板重叠刷新必须只让最后一次回写');
    assert.match(domain, /b\.title \|\| '', b\.deadline/, '详情签名必须覆盖标题与剩余时间');
    // 弹窗关闭按钮、Esc、回焦和可用名称由 test/core/ui-consumers.test.ts 通过 runTool 真 DOM 覆盖。
    const css = read('orchestration/orchestration.css');
    assert.match(css, /@container \(max-width: 1000px\)[\s\S]{0,500}flex: 0 0 auto/,
        '窄宽度目录必须固定内容高度，不能被详情压扁');
    assert.match(css, /@container \(max-width: 1000px\)[\s\S]{0,500}flex-direction: row/,
        '窄宽度目录必须改成横向选择器，不能竖着堆在详情上方');
    assert.match(domain, /\]\.includes\(b\.status\)[\s\S]{0,80}formatElapsed/,
        '已完成批次不应残留“剩余：0s”');
    const panel = stripTypes(read('ai/ai-panel.ts'));
    // 提交 3：投影计算搬进 ai/session/ai-orchestration-projection.ts，
    // 行为断言在 test/ai/session/ai-orchestration-projection.test.ts（21 例）；
    // 这里钉「规则没丢 + 宿主确实把结果应用回会话对象」。
    const projection = read('ai/session/ai-orchestration-projection.ts');
    assert.match(projection, /snapshotAttempt < sessionAttempt/, '旧 attempt 快照不能覆盖新投影');
    assert.match(projection, /sessionAttempt >= batchAttempt/, '旧快照不能归档当前 attempt');
    assert.match(projection, /s\.id === input\.activeSessionId/, '当前查看的会话不归档');
    assert.match(projection, /input\.isBusy\(s\.id\)/, '运行中的会话不归档');
    // 宿主应用：字段更新写回会话、归档写 archivedAt + superseded + 清信箱
    const owner = read('ai/session/ai-orchestration-sessions.ts');
    assert.match(panel, /bridgeApplyOrchestrationSnapshot:[\s\S]{0,180}orchestrationSessions\.applySnapshot\(\{/);
    assert.match(panel, /clearMailbox: \(id\) => noticesMod\.clearMailbox\(id\)/);
    assert.doesNotMatch(panel, /projectOrchestrationSnapshot|\._orchestrationSuperseded\s*=(?!=)/);
    assert.match(owner, /projectOrchestrationSnapshot\(\{/, '会话 owner 必须调用投影');
    assert.match(owner, /session\._orchestrationBatchStatus = update\.batchStatus/);
    assert.match(owner, /session\._orchestrationSuperseded = true/);
});

test('仲裁者上下文使用量取最后一次 API 用量，不能累加整会话 token', () => {
    // 实测：累加每条消息的 totalTokens 把历史每轮的输入输出重复计了多遍，
    // 227 条消息的会话算出 1207%，触发假的仲裁者交接、把编排甩给新会话。
    // B23：实现已迁 ai/session/ai-session-queries.ts 的 sessionUsage，
    // 行为断言在同目录 ai-session-queries.test.ts；这里对着真实实现钉三条不变式。
    const queries = read('ai/session/ai-session-queries.ts');
    const start = queries.indexOf('function sessionUsage(');
    assert.ok(start > 0, '缺 sessionUsage');
    const next = queries.indexOf('function getState(', start);
    const body = queries.slice(start, next > 0 ? next : start + 2000);
    assert.doesNotMatch(body, /used \+=/, '不能累加 token：会把历史每轮重复计入，算出 >100% 的假占用');
    assert.match(body, /messages\.length - 1/, '必须从最后一条往前找最近一次 usage');
    assert.match(body, /promptTokens/, '取 prompt+completion 才是当前上下文窗口占用的近似');
    assert.match(body, /contextWindow/, '窗口必须取模型条目/账号的 contextWindow');
    // 宿主只转发，不许把实现写回主文件
    const panel = stripTypes(read('ai/ai-panel.ts'));
    assert.match(panel, /bridgeSessionUsage: \(sessionId\) => sessionQueries\.sessionUsage\(sessionId\)/);
});

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('编排宿主：启动与迟到事件都以同一次详情的父子状态为准', async () => {
    const applied = [];
    const summary = {id: 'o', status: 'done', doneWork: 1, totalWork: 1};
    const stale = {id: 'o', status: 'running', doneWork: 0, totalWork: 1};
    const domain = createOrchestrationDomain({
        backend: {
            OrchestrationList: async () => [stale],
            OrchestrationGet: async () => ({
                orchestration: {id: 'o', parentSessionId: 'p', status: 'done'},
                batches: [{id: 'B', status: 'done'}], summary,
            }),
        },
        getAI: () => ({bridgeApplyOrchestrationSnapshot: (...args) => applied.push(args)}),
    } as any);
    await domain.bootstrapSessionProjections();
    domain.handleEvent('orchestration-changed', {orchestrationId: 'o', summary: stale});
    await settle();
    assert.deepEqual(applied.map(([, , parent, [child]]) => [parent.status, parent.doneWork, child.status]),
        [['done', 1, 'done'], ['done', 1, 'done']]);
});

test('编排看板：停止后只有显式恢复可继续，执行图沿用后端串行波次', async (t) => {
    const nodes: any[] = [];
    const makeNode = (tag: string) => {
        const children = [];
        const node: any = {
            tag, children, classList: {toggle() {}}, dataset: {}, style: {}, isConnected: true,
            append: (...items) => children.push(...items),
            appendChild: (item) => children.push(item),
            addEventListener: (event, fn) => { node[event] = fn; },
            setAttribute: (key, value) => { node[key] = value; },
        };
        nodes.push(node);
        return node;
    };
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        createElement: makeNode, createElementNS: (_, tag) => makeNode(tag),
        createTextNode: (text) => ({textContent: text}),
    }});
    t.after(() => {
        if (prior) Object.defineProperty(globalThis, 'document', prior);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const actions = [];
    const ws = 'D:/mock';
    const domain = createOrchestrationDomain({
        getWorkspace: () => ws, getAI: () => null,
        backend: {
            OrchestrationList: async () => [{id: 'o', status: 'stopped', workspace: ws}],
            OrchestrationGet: async () => ({
                orchestration: {id: 'o', status: 'stopped', policy: {maxParallel: 1}, stats: {}},
                batches: [{id: 'B', status: 'awaiting_user'}, {id: 'C', status: 'cancelled'}],
                waves: [['B'], ['C']],
            }),
            OrchestrationUserControl: async (json) => { actions.push(JSON.parse(json).action); },
        },
    } as any);
    const unmount = domain.mountBoard(makeNode('div'), ws, {});
    t.after(unmount);
    await settle();
    const button = (label: string) => nodes.find((n) => n.tag === 'button' && n.children.some((c) => c.textContent === label));
    assert.ok(button('恢复'), '停止后应允许显式恢复');
    assert.ok(!button('回答') && !button('重派') && !button('暂停'), '停止后不能误点导致暗中恢复');
    assert.ok(nodes.some((n) => n.textContent === '第 2 波'), '不能把并发上限 1 画成同波并行');
    await button('恢复').click();
    await settle();
    assert.deepEqual(actions, ['resume']);
});

test('编排派发：起轮回包在统一停止后到达，不启动占位会话', async () => {
    const started = [];
    const discarded = [];
    const ws = 'D:/mock';
    const payload = {root: ws, orchestrationId: 'o', batchId: 'B', expectedAttempt: 1};
    const domain = createOrchestrationDomain({
        getWorkspace: () => ws,
        getAI: () => ({
            bridgeCreateOrchestrationSession: async () => ({id: 's'}),
            bridgeAttachOrchestrationSession: async () => true,
            bridgeStopOrchestrationSessions: () => {},
            bridgeDiscardOrchestrationSession: (id) => discarded.push(id),
            bridgeOrchestrationStartTurn: async (id) => { started.push(id); return {ok: true}; },
        }),
        backend: {
            OrchestrationClaimBatch: async () => ({ok: true, claimToken: 'claim'}),
            OrchestrationGet: async () => ({orchestration: {id: 'o', workspaces: [ws]}, batches: [{id: 'B'}]}),
            OrchestrationStartBatch: async () => {
                domain.handleEvent('orchestration-stop', {root: ws, orchestrationId: 'o', sessionIds: ['s']});
                return {executionToken: 'mock', attempt: 1, prompt: 'test'};
            },
        },
    } as any);
    domain.handleEvent('orchestration-dispatch', payload);
    await settle();
    assert.deepEqual(started, []);
    assert.deepEqual(discarded, ['s']);
});

test('编排派发：回滚返回前的新广播不丢，重复广播只起一个新会话', async () => {
    const ws = 'D:/mock';
    const payload = {root: ws, orchestrationId: 'o', batchId: 'B', expectedAttempt: 1};
    const turns = [];
    let claims = 0;
    let creates = 0;
    const domain = createOrchestrationDomain({
        getWorkspace: () => ws,
        getAI: () => ({
            bridgeCreateOrchestrationSession: async () => {
                if (++creates === 1) throw new Error('第一次建会话失败');
                return {id: 's'};
            },
            bridgeAttachOrchestrationSession: async () => true,
            bridgeOrchestrationStartTurn: async (id) => { turns.push(id); return {ok: true}; },
        }),
        backend: {
            OrchestrationClaimBatch: async () => ({ok: ++claims <= 2, claimToken: 'c' + claims}),
            OrchestrationGet: async () => ({orchestration: {id: 'o', workspaces: [ws]}, batches: [{id: 'B'}]}),
            OrchestrationAbortStart: async () => {
                domain.handleEvent('orchestration-dispatch', payload);
                domain.handleEvent('orchestration-dispatch', payload);
            },
            OrchestrationStartBatch: async () => ({executionToken: 'mock', attempt: 1, prompt: 'test'}),
        },
    } as any);
    domain.handleEvent('orchestration-dispatch', payload);
    await settle();
    assert.deepEqual(turns, ['s']);
    assert.equal(claims, 2);
});
