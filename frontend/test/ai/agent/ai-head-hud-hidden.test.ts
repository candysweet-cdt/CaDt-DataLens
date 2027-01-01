// ai-head-hud-hidden.test.ts：后台浏览器（hidden_browser_read）在「终端」胶囊弹层里的展示与操作。
//
// 口径（用户拍板）：读取中显示进度与停止入口；读完后空闲保留期间显示「空闲 + 自动回收时间」；
// 点击行在可见浏览器标签页打开该地址；行尾按钮停止读取 / 释放实例。
// 状态真源是 Go 侧 BrowserHiddenStatus，本测试用桩验证 HUD 的取数、渲染与回调接线。
//
// DOM 用极简桩：只实现 createElement / append / classList / dataset / addEventListener，
// 断言结构与文案，不测样式。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIHeadHud} from '../../../src/ai/agent/ai-head-hud.ts';

function findByClass(node: any, cls: string): any {
    for (const child of node.children || []) {
        if (String(child.className || '').split(/\s+/).includes(cls)) return child;
        const hit = findByClass(child, cls);
        if (hit) return hit;
    }
    return null;
}

function findByKey(node: any, key: string): any {
    for (const child of node.children || []) {
        if (child.dataset && child.dataset.rowKey === key) return child;
        const hit = findByKey(child, key);
        if (hit) return hit;
    }
    return null;
}

function makeEl(tag = 'div') {
    const el: any = {
        tagName: tag, className: '', innerHTML: '', title: '', type: '', attrs: {},
        dataset: {}, children: [], listeners: {}, classes: new Set(),
        scrollTop: 0, offsetWidth: 0, style: {setProperty() {}},
    };
    let text = '';
    Object.defineProperty(el, 'textContent', {
        get() { return text; },
        set(v) { text = String(v); if (v === '') el.children.length = 0; },
    });
    el.classList = {
        add(n: string) { el.classes.add(n); },
        remove(n: string) { el.classes.delete(n); },
        toggle(n: string, on?: boolean) {
            if (on === undefined) {
                if (el.classes.has(n)) el.classes.delete(n);
                else el.classes.add(n);
            } else if (on) el.classes.add(n);
            else el.classes.delete(n);
        },
        contains(n: string) { return el.classes.has(n); },
        has(n: string) { return el.classes.has(n); },
    };
    el.appendChild = (node: any) => { el.children.push(node); return node; };
    el.append = (...nodes: any[]) => { el.children.push(...nodes); };
    el.addEventListener = (type: string, fn: any) => {
        (el.listeners[type] = el.listeners[type] || []).push(fn);
    };
    el.click = () => {
        for (const fn of el.listeners.click || []) fn({preventDefault() {}, stopPropagation() {}});
    };
    el.setAttribute = (k: string, v: string) => { el.attrs[k] = v; };
    el.getBoundingClientRect = () => ({width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0});
    el.querySelector = (sel: string) => {
        if (sel.startsWith('[data-row-key="')) {
            return findByKey(el, sel.slice('[data-row-key="'.length, -2));
        }
        if (sel.startsWith('.')) return findByClass(el, sel.slice(1));
        return null;
    };
    el.contains = (node: any): boolean => node === el
        || (el.children || []).some((c: any) => c && typeof c.contains === 'function' && c.contains(node));
    el.focus = () => {};
    return el;
}

// 整个测试文件共用一个桩 document：150ms 的弹层刷新定时器可能在用例结束后触发，
// 每例安装 / 卸载反而会让迟到的回调读到 undefined。
(globalThis as any).document = {
    createElement: (tag: string) => makeEl(tag),
    createTextNode: (text: string) => ({textContent: text, children: []}),
    activeElement: null,
};

function makeChip() {
    const chip = makeEl('button');
    const icon = makeEl('span');
    icon.className = 'ai-chip-icon';
    const count = makeEl('span');
    count.className = 'ai-chip-count hidden';
    count.classes.add('hidden');
    chip.appendChild(icon);
    chip.appendChild(count);
    return chip;
}

function textOf(node: any): string {
    if (!node) return '';
    let out = typeof node.textContent === 'string' ? node.textContent : '';
    for (const child of node.children || []) out += ' ' + textOf(child);
    return out;
}

function tick() {
    return new Promise((resolve) => setImmediate(resolve));
}

function makeEnv(opts: any = {}) {
    const chipAgents = makeChip();
    const chipTerms = makeChip();
    const pop = makeEl('div');
    const headTitle = makeEl('span');
    const headTitleEdit = makeEl('button');
    const panel = makeEl('div');
    let popKind = '';
    const session: any = {id: 's1', title: '会话一', messages: [], ...(opts.session || {})};
    const env: any = {
        chipAgents, chipTerms, pop, headTitle, headTitleEdit, panel, session,
        state: {
            status: opts.status || {live: false},
            stops: [] as string[],
            opened: [] as string[],
            flashes: [] as any[],
            fetches: 0,
            browserFetches: 0,
            activated: [] as string[],
            closed: [] as string[],
            revoked: [] as string[],
            forgotten: [] as string[],
            jobStops: [] as string[],
            popKind: () => popKind,
        },
    };
    env.hud = createAIHeadHud({
        ui: {renderSessionList() {}},
        agentRegistry: opts.registry || new Map(),
        bgJobEntries: () => opts.bgJobs || [],
        currentSession: () => session,
        el: {headTitle, headTitleEdit, chipAgents, chipTerms, chipsPop: pop},
        flash: (text: string, error?: boolean) => env.state.flashes.push({text, error}),
        getChipsPopKind: () => popKind,
        getSessions: () => [session],
        panel,
        reconcileBgJobs: async () => {},
        sessionById: (id:string) => opts.sessions?.get(id) || (session.id === id ? session : null),
        setChipsPopKind: (kind: string) => { popKind = kind; },
        openTermTab: null,
        openAgentTeamTab: opts.openAgentTeamTab,
        hiddenBrowserStatus: opts.noStatus ? null : async () => {
            env.state.fetches++;
            return env.state.status;
        },
        hiddenBrowserStop: async (sessionId: string) => {
            env.state.stops.push(sessionId);
            return null;
        },
        openBrowserUrl: (url: string) => { env.state.opened.push(url); },
        // 会话自己的浏览器标签页（browser_* 工具操作的那张）
        browserState: opts.noBrowserState ? null : async (tabId: string) => {
            env.state.browserFetches++;
            return typeof opts.browserStatus === 'function' ? opts.browserStatus(tabId) : (opts.browserStatus || {id: tabId});
        },
        activateBrowserTab: (tabId: string) => { env.state.activated.push(tabId); return null; },
        closeBrowserTab: async (tabId: string) => { env.state.closed.push(tabId); return null; },
        revokeBrowserGrant: async (sessionId: string) => {
            env.state.revoked.push(sessionId);
            session.browserBackgroundGrant = false;
            return null;
        },
        forgetBrowserTab: async (sessionId: string) => {
            env.state.forgotten.push(sessionId);
            session.browserTabId = '';
            return null;
        },
        // 弹层里后台作业行的行内停止入口（宿主注入的是 bgJobs.stop）
        stopBgJob: opts.noJobStop ? null : async (jobId: string) => {
            env.state.jobStops.push(jobId);
            return {state: 'exited', code: -1};
        },
    } as any, {
        subAgents: new Map(),
        subAgentRecords: new Map(),
        advisorModel: opts.advisorModel,
        unseenInboxCount: () => 0,
        openAgentView: opts.openAgentView || (() => {}),
        onAgentsChanged: () => {},
    });
    env.termCount = chipTerms.querySelector('.ai-chip-count');
    return env;
}

test('会话标题编辑按钮在占位会话隐藏，载入正文后可用', () => {
    const env = makeEnv({session: {_stub: true}});
    env.hud.updateHeadIdentity();
    assert.equal(env.headTitleEdit.classList.contains('hidden'), true);
    delete env.session._stub;
    env.hud.updateHeadIdentity();
    assert.equal(env.headTitleEdit.classList.contains('hidden'), false);
});

function browserRow(pop: any) {
    return (pop.children || []).find((child: any) => String(child.className || '').includes('ai-chips-browser-row')) || null;
}

test('团队摘要只展示一个顾问，咨询中点亮角标，无团队标签页时也能打开顾问对话', () => {
    let opened: any;
    const env = makeEnv({session: {advisorModelRef: 'a|m'}, advisorModel: () => 'Strong',
        openAgentView: spec => { opened = spec; }});
    const {hud, session} = env;
    assert.deepEqual(hud.hudSummaryStats().advisor, {label: '待命', count: '未咨询'});
    const call = {role: 'tool', name: 'consult_advisor', status: 'running', advisorName: 'Strong', advisorRef: 'a|m'};
    session.messages.push({...call, status: 'done'}, call);
    hud.refreshHeadChips();
    assert.equal(env.chipAgents.classes.has('ai-chip-live'), true);
    assert.equal(hud.hudSummaryStats().agentsTotal, 1);
    assert.deepEqual(hud.hudSummaryStats().advisor, {label: '咨询中', count: '已咨询 2 次'});
    call.status = 'done';
    hud.refreshHeadChips();
    assert.equal(env.chipAgents.classes.has('ai-chip-live'), false);
    const host = makeEl();
    hud.renderChipsPop('agents', {host, showTitle: false, onNavigate() {}});
    assert.match(textOf(host), /顾问代理.*已回复.*已咨询 2 次.*Strong/);
    findByClass(host, 'ai-chips-row-main').click();
    assert.equal(opened.sessionId, session.id);
    assert.equal(opened.toolCallId, hud.listAgentsForHud(session.id)[0].toolCallId);
    assert.equal(opened.subId, '');
    assert.equal(hud.listAgentsForHud('other').length, 0);
});

test('主对话已压缩时仍能从根会话找到嵌套子代理，旧派单不重复，不混入其他会话',()=>{
    const {session,hud}=makeEnv({});
    const top={id:'sub-top',key:'k1',toolCallId:'c1',name:'执行',rootSessionId:session.id,parentSessionId:session.id,state:'done'};
    const nested={...top,id:'sub-nested',key:'k2',toolCallId:'c2',parentSessionId:top.id,state:'running'};
    session._agentHistory=[top,nested,{...top,id:'sub-foreign',key:'k3',toolCallId:'c3',rootSessionId:'elsewhere'}];
    session.messages=[];
    const rows=hud.listAgentsForHud(session.id);
    assert.deepEqual(rows.map(row=>row.subId),[top.id,nested.id]);
    assert.equal(rows[1].parentSessionId,top.id);
    assert.equal(rows[1].state,'interrupted');
    session.messages.push({role:'tool',name:'spawn_agent',toolCallId:top.toolCallId,agent:top});
    assert.equal(hud.listAgentsForHud(session.id).length,2);
});

test('摘要团队：仅 done 计入完成数，展示任务与档位，详情入口位于成员之后', () => {
    const states = ['done', 'error', 'stopped', 'interrupted', 'running'];
    const messages = states.map((state, i) => ({role: 'tool', name: 'spawn_agent', toolCallId: 'call-' + i,
        agent: {id: 'agent-' + i, state, depth: 1, task: '检查界面', sandboxMode: 'workspace-write'}}));
    let team = '';
    const env = makeEnv({session: {messages}, openAgentTeamTab: spec => { team = spec.sessionId; }});
    const stats = env.hud.hudSummaryStats();
    assert.deepEqual([stats.agentsTotal, stats.agentsDone, stats.agentsRunning], [5, 1, 1]);
    const host = makeEl();
    env.hud.renderChipsPop('agents', {host, showTitle: false, onNavigate() {}});
    assert.equal(findByClass(host, 'ai-sum-agent-task').textContent, '检查界面');
    assert.equal(findByClass(host, 'ai-chips-sub').textContent, '第 2 层 · 可写');
    assert.equal(host.children.at(-1).className, 'ai-sum-team-bar');
    findByClass(host, 'ai-chips-pop-action').click();
    assert.equal(team, 's1');
});

// ── 空闲实例 ───────────────────────────────────────────────────────────────

test('空闲实例：终端胶囊计数为 1，行显示地址与回收倒计时，点击行打开可见标签页', async () => {
    const env = makeEnv({
        status: {live: true, reading: false, ready: true, url: 'https://example.com/a', title: '示例页', idleMs: 60000},
    });
    env.hud.initHud();
    await tick();

    assert.equal(env.state.fetches, 1, 'initHud 应查一次后台浏览器状态');
    assert.equal(env.termCount.textContent, '1', '存活实例计入终端胶囊总数');
    assert.equal(env.chipTerms.classes.has('hidden'), false);
    assert.equal(env.chipTerms.classes.has('ai-chip-live'), false, '空闲不算运行中');

    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.ok(row, '弹层里应出现后台浏览器行');
    const text = textOf(row);
    assert.match(text, /后台浏览器 · 空闲/);
    assert.match(text, /示例页/);
    assert.match(text, /https:\/\/example\.com\/a/);
    assert.match(text, /约 60s 后自动回收/);

    // 行点击 → 可见浏览器标签页；弹层收起
    row.children[0].click();
    assert.deepEqual(env.state.opened, ['https://example.com/a']);
    assert.equal(env.pop.classes.has('hidden'), true);
});

// ── 读取中 ─────────────────────────────────────────────────────────────────

test('读取中：胶囊标运行中，行内停止按钮取消本次读取并清掉这一行', async () => {
    const env = makeEnv({
        status: {live: true, reading: true, ready: true, url: 'https://example.com/b', title: '', idleMs: 0},
    });
    env.hud.initHud();
    await tick();
    assert.equal(env.chipTerms.classes.has('ai-chip-live'), true, '读取中应标运行中');

    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.ok(row);
    assert.match(textOf(row), /后台浏览器 · 读取中/);
    const stop = row.children[1];
    assert.equal(stop.dataset.tip, '停止本次读取');

    stop.click();
    await tick();
    assert.deepEqual(env.state.stops, ['s1'], '停止应指向当前会话');
    assert.match(env.state.flashes.at(-1).text, /已停止后台浏览器读取/);
    assert.equal(env.termCount.classes.has('hidden'), true, '停止后角标立即隐藏（乐观清除）');
});

test('启动中：实例还没创建好时不提供打开入口，点击行给出提示', async () => {
    const env = makeEnv({
        status: {live: true, reading: true, ready: false, url: '', title: ''},
    });
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.ok(row);
    assert.match(textOf(row), /后台浏览器 · 启动中/);
    assert.match(textOf(row), /正在准备后台浏览器/);

    row.children[0].click();
    assert.equal(env.state.opened.length, 0);
    assert.match(env.state.flashes.at(-1).text, /还没有可打开的地址/);
});

// ── 起止通知 ───────────────────────────────────────────────────────────────

test('hidden_browser_read 起止通知：不用等弹层打开也会主动刷新角标', async () => {
    const env = makeEnv({status: {live: false}});
    env.hud.initHud();
    await tick();
    assert.equal(env.termCount.classes.has('hidden'), true);

    // 读取开始：Go 侧登记后状态变为读取中
    env.state.status = {live: true, reading: true, ready: false, url: 'https://example.com/c'};
    env.hud.noteHiddenBrowserActivity('start');
    await tick();
    assert.equal(env.chipTerms.classes.has('ai-chip-live'), true);
    assert.equal(env.termCount.textContent, '1');

    // 读取结束：实例转入空闲（保留 2 分钟），角标不再算运行中
    env.state.status = {live: true, reading: false, ready: true, url: 'https://example.com/c', idleMs: 0};
    env.hud.noteHiddenBrowserActivity('end');
    await tick();
    assert.equal(env.chipTerms.classes.has('ai-chip-live'), false);
    assert.equal(env.termCount.textContent, '1');
});

test('后端没有状态绑定时不渲染后台浏览器行', async () => {
    const env = makeEnv({noStatus: true, status: {live: true, reading: true, ready: true, url: 'https://example.com/d'}});
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    assert.equal(browserRow(env.pop), null);
    assert.equal(env.termCount.classes.has('hidden'), true);
});

// ── 会话自己的浏览器标签页（browser_* 常驻实例）────────────────────────────

test('AI 浏览器：后台运行时行显示「后台运行」与已授权徽标，点击切前台、关闭走宿主', async () => {
    const env = makeEnv({
        session: {browserTabId: 'tab-1', browserBackgroundGrant: true},
        browserStatus: {id: 'tab-1', url: 'https://example.com/x', title: '页面X', place: 'stowed', visible: true},
    });
    env.hud.initHud();
    await tick();
    assert.equal(env.state.browserFetches, 1, 'initHud 应按会话 browserTabId 查一次状态');
    assert.equal(env.termCount.textContent, '1', 'AI 浏览器标签页计入终端胶囊总数');
    // 实例活着 = 运行中：后台离屏渲染的 WebView2 一直在跑，胶囊要亮起来而不是看着像已结束
    assert.equal(env.chipTerms.classes.has('ai-chip-live'), true);

    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.ok(row, '弹层里应出现 AI 浏览器行');
    const rowIcon = row.children[0].children[0];
    assert.match(rowIcon.className, /ai-status-browser/, '存活实例的行图标用 accent 运行态');
    assert.match(textOf(row), /AI 浏览器 · 后台运行 · 已授权/);
    assert.match(textOf(row), /页面X/);
    assert.match(textOf(row), /https:\/\/example\.com\/x/);

    // 行点击 → 切到内容区标签页；弹层收起
    row.children[0].click();
    assert.deepEqual(env.state.activated, ['tab-1']);
    assert.equal(env.pop.classes.has('hidden'), true);

    // 关闭标签页走宿主 close_browser_tab
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row2 = browserRow(env.pop);
    const close = (row2.children || []).find((c: any) => c.dataset && c.dataset.rowKey === 'ai-browser-close');
    assert.ok(close, '非接管标签应提供关闭按钮');
    close.click();
    await tick();
    assert.deepEqual(env.state.closed, ['tab-1']);
    assert.deepEqual(env.state.forgotten, ['s1'], '关闭后要清会话绑定，避免对失效 id 反复查状态');
    assert.match(env.state.flashes.at(-1).text, /已关闭浏览器标签页/);
});

test('AI 浏览器：用户正在查看时显示「正在查看」，撤销授权走宿主并清掉徽标', async () => {
    const env = makeEnv({
        session: {browserTabId: 'tab-2', browserBackgroundGrant: true},
        browserStatus: {id: 'tab-2', url: 'https://example.com/y', title: '页面Y', place: 'attached', visible: true},
    });
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.match(textOf(row), /AI 浏览器 · 正在查看 · 已授权/);

    const revoke = (row.children || []).find((c: any) => c.dataset && c.dataset.rowKey === 'ai-browser-revoke');
    assert.ok(revoke, '已授权的非接管标签应提供撤销授权按钮');
    revoke.click();
    await tick();
    assert.deepEqual(env.state.revoked, ['s1'], '撤销授权指向当前会话');
    assert.match(env.state.flashes.at(-1).text, /已撤销本会话的浏览器后台授权/);
});

test('AI 浏览器：导航中行图标转起来（运行态 + 进度）', async () => {
    const env = makeEnv({
        session: {browserTabId: 'tab-4'},
        browserStatus: {id: 'tab-4', url: 'https://example.com/n', title: '页面N', place: 'stowed', visible: true, loading: true},
    });
    env.hud.initHud();
    await tick();
    assert.equal(env.chipTerms.classes.has('ai-chip-live'), true);
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.match(row.children[0].children[0].className, /ai-status-running/, '导航中图标要旋转');
});

test('AI 浏览器：接管标签不提供关闭与撤销按钮（只能由用户处理）', async () => {
    const env = makeEnv({
        session: {browserTabId: 'tab-3', browserTabAdopted: true, browserBackgroundGrant: true},
        browserStatus: {id: 'tab-3', url: 'https://example.com/z', title: '页面Z', place: 'stowed', visible: true},
    });
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = browserRow(env.pop);
    assert.match(textOf(row), /AI 浏览器 · 后台运行/);
    assert.doesNotMatch(textOf(row), /已授权/, '接管标签不显示会话后台授权徽标');
    assert.equal((row.children || []).some((c: any) => c.dataset && c.dataset.rowKey === 'ai-browser-close'), false);
    assert.equal((row.children || []).some((c: any) => c.dataset && c.dataset.rowKey === 'ai-browser-revoke'), false);
});

test('AI 浏览器：会话没有绑定标签页时不查状态也不渲染行', async () => {
    const env = makeEnv({session: {}, browserStatus: {id: 'tab-x', place: 'stowed', visible: true}});
    env.hud.initHud();
    await tick();
    assert.equal(env.state.browserFetches, 0);
    env.hud.toggleChipsPop('terms', env.chipTerms);
    assert.equal(browserRow(env.pop), null);
    assert.equal(env.termCount.classes.has('hidden'), true);
});

// ── 后台作业行（background_command）────────────────────────────────────────

function bgJobEntry(state: string, code?: number) {
    return {
        rootSessionId: 's1',
        session: {id: 's1', title: '会话一'},
        message: {bg: {state, code, jobId: 'job-1'}},
        command: 'npm run dev',
        startedAt: 1,
    };
}

function jobRow(pop: any) {
    return (pop.children || []).find((child: any) => String(child.className || '').includes('ai-chips-job-row')) || null;
}

test('运行中的后台作业：行内停止按钮在「›」左侧，点了只停命令、不打开标签页', async () => {
    const env = makeEnv({bgJobs: [bgJobEntry('running')]});
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = jobRow(env.pop);
    assert.ok(row, '弹层里应出现后台作业行');
    assert.match(textOf(row), /npm run dev/);

    // 子节点顺序：主按钮 → 停止 → 箭头
    const stop = (row.children || []).find((c: any) => String(c.className || '').includes('ai-chips-job-stop'));
    assert.ok(stop, '运行中必须有行内停止入口');
    assert.equal(row.children.indexOf(stop), row.children.length - 2, '停止按钮必须紧挨在「›」左侧');
    assert.equal(stop.dataset.rowKey, 'job-stop:job-1');
    assert.equal(stop.dataset.tip, '停止这条后台命令');

    stop.click();
    await tick();
    assert.deepEqual(env.state.jobStops, ['job-1'], '停止应指向该作业 id');
    assert.equal(env.state.flashes.length, 0, '停止不能顺带触发「打开标签页」的降级提示');
    assert.equal(env.pop.classes.has('hidden'), false, '点停止不应收起弹层');
});

test('非运行中的后台作业：不渲染停止入口，点击行照旧打开标签页', async () => {
    const env = makeEnv({bgJobs: [bgJobEntry('exited', 0)]});
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = jobRow(env.pop);
    assert.ok(row);
    assert.equal((row.children || []).some((c: any) => String(c.className || '').includes('ai-chips-job-stop')), false);

    // 桩里没有事件冒泡，所以直接点行本身（真机上点主按钮会冒泡到行，同一处理）
    row.click();
    assert.equal(env.pop.classes.has('hidden'), true, '点击行收起弹层');
    assert.match(env.state.flashes.at(-1).text, /不支持内容区标签页/, '悬浮窗等无标签页宿主给出降级提示');
});

test('旧宿主没注入 stopBgJob：运行中的行也不画停止按钮（不报错）', async () => {
    const env = makeEnv({bgJobs: [bgJobEntry('running')], noJobStop: true});
    env.hud.initHud();
    await tick();
    env.hud.toggleChipsPop('terms', env.chipTerms);
    const row = jobRow(env.pop);
    assert.ok(row);
    assert.equal((row.children || []).some((c: any) => String(c.className || '').includes('ai-chips-job-stop')), false);
});

test('摘要按侧聊任务树隔离，嵌套代理只展示后代与自己启动的终端', () => {
    const side = {id:'side',sideOf:'s1',messages:[]};
    const agent = {id:'a',parentSessionId:'side',rootSessionId:'side'};
    const sibling = {...agent,id:'b'};
    const registry = new Map(['a','b','c','d'].map((id,i) => [id, {
        subId:id, parentSessionId:['side','side','a','c'][i], rootSessionId:'side',
        name:id, task:id, state:'running', depth:[1,1,2,3][i],
    }]));
    const bgJobs = [side,agent,sibling].map(session => ({session,message:{bg:{state:'running'}}}));
    const {hud} = makeEnv({registry, bgJobs, sessions:new Map([['side',side]])});
    assert.equal(hud.hudSummaryStats().agentsTotal,0);
    assert.equal(hud.hudSummaryStats(side).agentsTotal,4);
    assert.equal(hud.hudSummaryStats(side).termsTotal,3);
    assert.equal(hud.hudSummaryStats(agent).agentsTotal,2);
    assert.equal(hud.hudSummaryStats(agent).termsRunning,1);
    assert.equal(hud.hudSummaryStats(sibling).agentsTotal,0);
    const host = makeEl();
    hud.renderChipsPop('agents',{host,session:agent,showTitle:false});
    assert.equal(findByClass(host,'ai-sum-agent-task').textContent,'c');
});
