// ai-session-list：会话右键菜单组装（buildSessionMenuItems）纯函数测试。
// 规则：不适用的项直接不出现——支线才有「提升为独立会话」、信箱有积压才有「清空信箱」、
// 磁盘存储才有「复制会话路径」；普通对话不再出现一排灰掉的无关项。
import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSessionMenuItems, buildWorkspaceMenuItems, buildSubgroupMenuItems, subgroupFolded, aggregateSessionBadge, planPendingNeedsAttention, workspaceGroupExpanded, sessionOverLimitOf, sessionOverLimitTip, sessionFilterHit, buildWorkspaceSubgroups, subgroupPageKey, sessionMetaText, sessionScheduleTasksOf, sessionScheduleTip, resolveWorkspaceSortMode, compareWorkspaceGroups} from '../../../src/ai/session/ai-session-list.ts';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {bindSessionMenuActions, sessionAttentionKind, sessionStopAction, normalizeWorkspaceOrder, moveWorkspaceKey, emptyWorkspaceKeys} from '../../../src/ai/session/session-list-model.ts';
import {sessionScopeMismatch, createComposerSessionContext} from '../../../src/ai/session/composer-session-context.ts';
import {ICONS} from '../../../src/core/icons.ts';
import {createSessionListIncremental} from '../../../src/ai/session/ai-session-list-incremental.ts';

const baseEnv = {pendingNoticeCount: () => 0, diskStorage: true};
test('聊天不占工作最近分页，置顶、归档、重新读盘也不混入', () => {
    const work = {id:'work', _stub:true, _endTs:100, tags:['设计', '前端']};
    const chat = {...work, id:'chat', mode:'chat', _endTs:200};
    const list = createSessionListIncremental({
        listEl: () => { throw new Error('结构计算不应逐行读取 DOM'); },
        sessions: () => [chat, work], currentSession: () => chat, scheduleTasks: () => [],
        aiWorkspaceKey: () => '', sessionWorkspacePath: () => '',
        pending: () => false, filterText: () => '', archivedOpen: () => true, sectionFolded: () => false,
        isMultiWorkspace: () => false, windowWorkspaceKey: () => '', focusedWorkspaceKey: () => '',
        sortMode: () => 'recent', workspaceOrder: () => [], groupOverrideOf: () => undefined, pageCountOf: () => 1,
        subgroupFoldedOf: () => false,
    } as any);
    for (const flags of [{}, {pinned:true}, {archivedAt:300}, {_stub:false, messages:[], archivedAt:0}]) {
        Object.assign(chat, flags);
        const {nodes, ordered} = list.computeStructure(240);
        assert.deepEqual(ordered.map(s => s.id), ['work']);
        assert.deepEqual(nodes.flatMap(n => n.kind === 'recentItem' ? [n.id] : []), ['work']);
    }
    assert.notEqual(list.computeStructure(240).key, list.computeStructure(600).key, '宽度跨过标签换行阈值后重新布局');
    const labels = allLabelsOf(buildSessionMenuItems(chat, baseEnv));
    assert.ok(labels.includes('新建聊天'));
    const inEditor = deepItems(buildSessionMenuItems({...chat,archivedAt:0},{...baseEnv,canOpenTab:true}));
    assert.ok(inEditor.some(item=>item.act==='openTab'));
    assert.ok(!inEditor.some(item=>item.act==='newSide'));
    assert.ok(!labels.includes('新建侧聊'));
    const offersSide = (data: any) => deepItems(buildSessionMenuItems({id:'p',...data},baseEnv)).some(item=>item.act==='newSide');
    assert.equal(offersSide({messages:[],draft:'尚未发送'}),false);
    assert.equal(offersSide({_stub:true,_msgCount:0}),false);
    assert.equal(offersSide({_stub:true,_msgCount:2}),true);
    assert.equal(offersSide({messages:[] ,_msgCount:2}),false);
    assert.equal(offersSide({messages:[{role:'user'}]}),true);
    assert.ok(!deepItems(buildSessionMenuItems({id:'s',sideOf:'p'},baseEnv)).some(item=>item.act==='newSide'));
});
const labelsOf = (items) => items.filter((item) => item.label).map((item) => item.label);
// 含子菜单的递归展开与标签收集（工作区菜单有「分组显示 / 最近打开 / 更多」三个子菜单）
const deepItems = (items) => items.reduce(
    (acc, item) => acc.concat(item.row ? deepItems(item.row) : item, Array.isArray(item.submenu) ? deepItems(item.submenu) : []),
    [],
);
const allLabelsOf = (items) => labelsOf(deepItems(items));

test('普通会话：不出现「提升为独立会话」「清空信箱」，出现两个复制项', () => {
    const session = {id: 's1', pinned: false, messages:[{role:'user',content:'你好'}]};
    const items = buildSessionMenuItems(session, {...baseEnv, canOpenTab: true});
    const labels = allLabelsOf(items);
    assert.ok(!labels.includes('提升为独立会话'), '非支线不应有提升项');
    assert.ok(!labels.some((l) => l.startsWith('清空信箱')), '无积压不应有清空信箱');
    assert.deepEqual(items[0].row.map(i => i.act), ['new', 'newSide', 'openTab', 'togglePin']);
    assert.equal(new Set(items[0].row.map(i => i.icon)).size, 4);
    assert.equal(labelsOf(items).length, 7);
    const copy = items.find(i => i.label === '复制');
    assert.deepEqual(copy.submenu.map(i => i.act), ['copyId', 'copyPath']);
    assert.equal(copy.defaultSub, 'id');
    assert.equal(copy.submenu[1].subId, undefined);
    for (const item of deepItems(items)) {
        if (!item.sep && !item.submenu) assert.ok(item.act, '菜单项缺少 act 键: ' + JSON.stringify(item));
    }
});

test('主会话已归档时不单独提供侧聊恢复入口，仍可删除侧聊', () => {
    const side = {id:'s',sideOf:'p',sideChatMode:'work',archivedAt:12};
    const actions = (parentArchived:boolean) => buildSessionMenuItems(side,{...baseEnv,parentArchived}).map(item=>item.act);
    assert.ok(!actions(true).includes('archive'));
    assert.ok(actions(true).includes('remove'));
    assert.ok(actions(false).includes('archive'));
});

test('支线会话：出现「提升为独立会话」', () => {
    const items = buildSessionMenuItems({id: 's2', sideOf: 's1'}, baseEnv);
    const item = items.find((it) => it.act === 'promote');
    assert.ok(item, '支线应有提升项');
    assert.equal(item.label, '提升为独立会话');
});

test('会话菜单不再有「在新窗口打开」：强制新开出口已移除，复用是唯一行为', () => {
    // 移除该出口（作者裁定）：有工作区归属 / 兜底当前工作区都不再出现；
    // 工作区分组头菜单的「在新窗口打开此工作区」不受影响（buildWorkspaceMenuItems 单独测）
    const withWs = buildSessionMenuItems({id: 's7', workspace: 'D:/repos/foo'}, baseEnv);
    assert.ok(!withWs.some((it) => it.act === 'openNewWindow'), '有工作区也不应出现「在新窗口打开」');
    const fallback = buildSessionMenuItems(
        {id: 's7'},
        {pendingNoticeCount: () => 0, diskStorage: true, currentWorkspace: 'D:/repos/cur'},
    );
    assert.ok(!fallback.some((it) => it.act === 'openNewWindow'), '兜底当前工作区也不应出现「在新窗口打开」');
});

test('信箱积压：N 条才出现「清空信箱（N 条）」，0 条不出现', () => {
    const withPending = buildSessionMenuItems(
        {id: 's3'},
        {pendingNoticeCount: () => 2, diskStorage: false},
    );
    const item = withPending.find((it) => it.act === 'clearMailbox');
    assert.ok(item, '有积压应有清空信箱');
    assert.equal(item.label, '清空信箱（2 条）');
    const empty = buildSessionMenuItems({id: 's3'}, baseEnv);
    assert.ok(!empty.some((it) => it.act === 'clearMailbox'), '无积压不应有清空信箱');
});

test('内存/legacy 模式：不出现「复制会话路径」，保留「复制会话ID」', () => {
    const items = buildSessionMenuItems({id: 's4'}, {pendingNoticeCount: () => 0, diskStorage: false});
    const labels = labelsOf(items);
    assert.ok(!labels.includes('复制会话路径'));
    assert.ok(labels.includes('复制会话ID'));
});

test('置顶与归档：标签切换、归档会话不显示不可用的快捷栏', () => {
    const pinned = buildSessionMenuItems({id: 's5', pinned: true}, baseEnv);
    assert.ok(allLabelsOf(pinned).includes('取消置顶'));
    assert.equal(deepItems(pinned).find(i => i.act === 'togglePin').icon, 'pin-vertical');
    const archived = buildSessionMenuItems({id: 's5', archivedAt: 123}, baseEnv);
    const labels = labelsOf(archived);
    assert.ok(labels.includes('取消归档'));
    assert.ok(labels.includes('归档会话') === false);
    assert.equal(deepItems(archived).some(it => ['togglePin', 'newSide', 'openTab'].includes(it.act)), false);
    assert.equal(archived[0].act, 'new');
    const normal = buildSessionMenuItems({id: 's5'}, baseEnv);
    assert.ok(allLabelsOf(normal).includes('置顶会话'));
    assert.equal(deepItems(normal).find(i => i.act === 'togglePin').icon, 'pin');
    assert.ok(labelsOf(normal).includes('归档会话'));
});

test('结构不变量：「更多」收底、删除在其上且 danger、归档紧挨删除；分隔线不夹空段', () => {
    const items = buildSessionMenuItems({id: 's6'}, baseEnv);
    const moreIndex = items.findIndex((it) => it.label === '更多');
    assert.equal(moreIndex, items.length - 1, '「更多」必须是最后一项');
    assert.ok(Array.isArray(items[moreIndex].submenu) && items[moreIndex].submenu.length > 0, '「更多」必须是子菜单');
    assert.equal(items[moreIndex - 1].sep, true, '「更多」前应有分隔线');
    const remove = items[moreIndex - 2];
    assert.equal(remove.label, '删除会话');
    assert.equal(remove.danger, true);
    // 归档紧挨删除上方（图 2 的底部布局：归档 → 永久删除）
    assert.equal(items[moreIndex - 3].label, '归档会话');
    for (let i = 1; i < items.length; i++) {
        assert.ok(!(items[i].sep && items[i - 1].sep), '连续两条分隔线');
    }
    // 分隔线只负责划段（新建 / 会话操作 / 归档与删除 / 更多），不再每 2–3 项切一刀：
    // 2026-12-12 从 4 条收敛到 3 条，这里锁上限防回涨。
    assert.equal(items.filter((it) => it.sep).length, 3, '主菜单分隔线不宜再增加');
    assert.equal(items[0].row[0].label, '新建会话');
});

test('归档/取消归档：已归档会话用「取消归档」与 unarchive 图标', () => {
    const items = buildSessionMenuItems({id: 's9', archivedAt: 123}, baseEnv);
    const archive = items.find((it) => it.act === 'archive');
    assert.ok(archive, '归档项应存在');
    assert.equal(archive.label, '取消归档');
    assert.equal(archive.icon, 'unarchive');
    const normal = buildSessionMenuItems({id: 's9'}, baseEnv);
    const plain = normal.find((it) => it.act === 'archive');
    assert.equal(plain.label, '归档会话');
    assert.equal(plain.icon, 'archive');
});

test('「更多」子菜单：导出 / 诊断 / 监控 / 重新生成标题，顺序固定且不再留在顶层', () => {
    const items = buildSessionMenuItems({id: 's10'}, baseEnv);
    const more = items.find((it) => it.label === '更多');
    assert.ok(more && Array.isArray(more.submenu), '「更多」必须是子菜单');
    assert.deepEqual(more.submenu.map((s) => s.label), [
        '导出会话…', '会话数据诊断…', '在独立窗口打开（监控）', '重新生成标题',
    ]);
    for (const act of ['export', 'diagnostics', 'monitor', 'regenerateTitle']) {
        assert.ok(!items.some((it) => it.act === act), '顶层不应再有 ' + act);
        assert.ok(more.submenu.some((s) => s.act === act), '子菜单缺少 ' + act);
    }
});

test('「更多」的监控项：绑定缺失时灰置而不是消失', () => {
    const items = buildSessionMenuItems({id: 's11'}, {pendingNoticeCount: () => 0, diskStorage: false});
    const monitor = items.find((it) => it.label === '更多').submenu.find((s) => s.act === 'monitor');
    assert.equal(monitor.disabled, true);
    const enabled = buildSessionMenuItems({id: 's11'}, {pendingNoticeCount: () => 0, diskStorage: true, canMonitor: true});
    const live = enabled.find((it) => it.label === '更多').submenu.find((s) => s.act === 'monitor');
    assert.equal(live.disabled, false);
});

test('每个菜单项（含「更多」子项）都有已注册的图标（图标不缺、不拼错）', () => {
    for (const session of [{id: 'a'}, {id: 'b', sideOf: 'a'}, {id: 'c', archivedAt: 1}]) {
        const env = {pendingNoticeCount: () => 3, diskStorage: true, canOpenTab: true};
        const walk = (items) => {
            for (const item of items) {
                if (item.row) { walk(item.row); continue; }
                if (item.sep) continue;
                assert.ok(item.icon, '菜单项缺 icon: ' + item.label);
                assert.ok(ICONS[item.icon], '图标未注册: ' + item.icon + '（' + item.label + '）');
                if (Array.isArray(item.submenu)) walk(item.submenu);
            }
        };
        walk(buildSessionMenuItems(session, env));
    }
});

// 工作区分组头「⋯」菜单：有路径给完整工作区操作+关闭此工作区、无路径只给打开类。
// 关闭是全局语义，对所有带 path 的分组出现（不限当前工作区）。
const wsEnv = (recent = [], hidden = false) => ({recent, hidden, baseName: (p) => String(p || '').split('/').pop()});

test('工作区菜单（有路径，非当前）：完整工作区操作，出现关闭此工作区', () => {
    const items = buildWorkspaceMenuItems({path: 'D:/repos/foo', current: false}, wsEnv());
    const labels = allLabelsOf(items);
    assert.ok(labels.includes('在文件资源管理器中显示'));
    assert.ok(labels.includes('复制工作区路径'));
    assert.ok(labels.includes('在新窗口打开此工作区'));
    assert.ok(labels.includes('在此工作区新建会话'));
    assert.ok(labels.includes('打开文件夹…'));
    assert.ok(labels.includes('关闭此工作区'), '非当前工作区也应能关闭（隐藏）');
    assert.ok(!labels.includes('关闭当前工作区'), '旧文案不应再出现');
    // 每个非分隔、非子菜单项都要有 act
    for (const item of deepItems(items)) {
        if (!item.sep && !item.submenu) assert.ok(item.act, '缺少 act: ' + JSON.stringify(item));
    }
});

test('工作区菜单（当前工作区）：新窗口项禁用，关闭此工作区仍出现', () => {
    const items = buildWorkspaceMenuItems({path: 'D:/repos/foo', current: true}, wsEnv());
    const labels = allLabelsOf(items);
    assert.ok(labels.includes('关闭此工作区'));
    assert.equal(deepItems(items).find((it) => it.act === 'openNewWindow').disabled, true);
});

test('工作区菜单（已隐藏）：给取消隐藏此工作区，不再给关闭', () => {
    const items = buildWorkspaceMenuItems({path: 'D:/repos/foo', current: false}, wsEnv([], true));
    const labels = allLabelsOf(items);
    assert.ok(labels.includes('取消隐藏此工作区'));
    assert.ok(!labels.includes('关闭此工作区'));
});

test('工作区菜单（未关联工作区）：只给打开类，无路径相关项与关闭', () => {
    const items = buildWorkspaceMenuItems({path: '', current: false}, wsEnv());
    const labels = allLabelsOf(items);
    assert.ok(labels.includes('打开文件夹…'));
    assert.ok(!labels.includes('复制工作区路径'));
    assert.ok(!labels.includes('关闭此工作区'));
    // 没有 path 就没有「更多」（里面只有窗口类动作）
    assert.ok(!labels.includes('更多'));
});

test('工作区菜单：每个项（含子菜单）都有已注册的图标；顶层分隔线不超过 3 条', () => {
    for (const group of [
        {path: 'D:/repos/foo', current: false},
        {path: 'D:/repos/foo', current: true},
        {path: '', current: false},
    ]) {
        const items = buildWorkspaceMenuItems(group, {...wsEnv([{path: 'D:/repos/bar', name: 'bar'}]), multiRoot: true});
        for (const item of deepItems(items)) {
            if (item.sep) continue;
            assert.ok(item.icon, '菜单项缺 icon: ' + item.label);
            assert.ok(ICONS[item.icon], '图标未注册: ' + item.icon + '（' + item.label + '）');
        }
        assert.ok(items.filter((it) => it.sep).length <= 3, '顶层分隔线不宜再增加');
    }
});

test('工作区菜单：展开/折叠收进「分组显示」子菜单，主菜单顶层不再出现', () => {
    const showOf = (expanded) => {
        const items = buildWorkspaceMenuItems({path: 'D:/repos/foo', current: false}, {...wsEnv(), expanded});
        const row = items.find((it) => it.label === '分组显示');
        assert.ok(row && Array.isArray(row.submenu), '应有「分组显示」子菜单');
        for (const act of ['expandOne', 'collapseOne', 'expandAll', 'collapseAll']) {
            assert.ok(!items.some((it) => it.act === act), '顶层不应再出现 ' + act);
        }
        return row.submenu.map((s) => s.act);
    };
    assert.deepEqual(showOf(true), ['collapseOne', 'expandAll', 'collapseAll']);
    assert.deepEqual(showOf(false), ['expandOne', 'expandAll', 'collapseAll']);
});

test('工作区菜单：最近打开以子菜单给出，act=openRecent 带路径', () => {
    const items = buildWorkspaceMenuItems(
        {path: 'D:/repos/foo', current: true},
        wsEnv([{path: 'D:/repos/bar', name: 'bar'}, {path: 'D:/repos/baz'}]),
    );
    const recentItem = items.find((it) => it.label === '最近打开的工作区');
    assert.ok(recentItem, '应有最近打开子菜单');
    assert.equal(recentItem.submenu.length, 2);
    assert.equal(recentItem.submenu[0].label, 'bar');
    assert.equal(recentItem.submenu[0].act, 'openRecent');
    assert.equal(recentItem.submenu[0].arg, 'D:/repos/bar');
    assert.equal(recentItem.submenu[1].label, 'baz', '无 name 时回退 baseName');
});

test('工作区快捷栏和管理动作可执行，最近工作区保留路径参数，瘦身只在达到阈值后显示', () => {
    const calls: string[] = [];
    const management = ['编辑', '移除'].map(label => ({label, action: () => calls.push(label)}));
    const raw = buildWorkspaceMenuItems({path: 'D:/a'}, {...wsEnv([{path: 'D:/b'}]), management, multiRoot: true});
    const keys = ['newSession', 'switchHere', 'reveal', 'copyPath'];
    assert.deepEqual(raw[0].row.map(i => i.act), keys);
    assert.equal(labelsOf(raw).length, 5);
    const actions = Object.fromEntries(keys.map(key => [key, () => calls.push(key)]));
    const items = bindSessionMenuActions(raw, {...actions, openRecent: path => calls.push(path)});
    for (const button of items[0].row) button.action();
    items.find(i => i.label === '工作区管理').submenu[0].action();
    items.find(i => i.label === '最近打开的工作区').submenu[0].action();
    assert.deepEqual(calls, [...keys, '编辑', 'D:/b']);
    assert.equal(items.at(-1).label, '更多');
    assert.ok(!items.some(i => i.defaultSubKey));
    for (const size of [16777215, 16777216]) {
        const menu = buildSessionMenuItems({}, {...baseEnv, canVacuumArchive: true, logSizeOf: () => size});
        assert.equal(menu.at(-1).submenu.some(i => i.act === 'vacuumArchive'), size === 16777216);
    }
});

test('会话菜单实际 DOM：横排可点、方向键导航、复制路径不替换默认 ID、更多只展开、Esc 还焦', t => {
    const css = ['components/overlays.css', 'app.css'].map(file =>
        readFileSync(new URL('../../../src/styles/' + file, import.meta.url), 'utf8')).join('\n');
    inBrowser(t, ['./src/ai/session/session-list-model.ts', './src/core/ui/contextmenu.ts', './src/core/ui/overlay-stack.ts'], async (api, check) => {
        const menu = api.createContextMenu(), anchor = document.body.appendChild(document.createElement('button'));
        const calls: string[] = [];
        const raw = api.buildSessionMenuItems({id: 's',messages:[{role:'user',content:'问题'}]}, {diskStorage: true, canOpenTab: true, pendingNoticeCount: () => 0});
        const actions = Object.fromEntries(['new', 'newSide', 'openTab', 'togglePin', 'copyId', 'copyPath', 'export'].map(key => [key, () => calls.push(key)]));
        const open = () => menu.open(api.bindSessionMenuActions(raw, actions), 12, 12, {variant: 'command', anchor, focusFirst: true});
        const find = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.ctx-menu button')].find(b => b.querySelector('.mi-label')?.textContent === label)!;
        open();
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.ctx-command .menu-btn')];
        check(buttons.length === 4 && buttons.every(b => b.offsetTop === buttons[0].offsetTop), '四键同排');
        check(document.activeElement === buttons[0], '首项焦点');
        buttons[0].dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
        check(document.activeElement === buttons[1], '右键移到侧聊');
        buttons[1].click();
        open();
        find('复制').dispatchEvent(new MouseEvent('mouseenter'));
        check(find('会话路径').closest('.ctx-sub.ctx-command') && calls.join() === 'newSide', '悬停只侧开');
        find('会话路径').click();
        open(); find('复制').click();
        check(!menu.isOpen() && calls.join() === 'newSide,copyPath,copyId', '复制默认值固定');
        open(); find('更多').click();
        check(menu.isOpen() && find('导出会话…') && calls.length === 3, '更多不执行首项');
        api.overlayStack.dispatchEscape(new KeyboardEvent('keydown', {key: 'Escape'}));
        check(!menu.isOpen() && document.activeElement === anchor, '关闭后还焦');
    }, css);
});

// 活动栏会话图标状态点：按 error > pending > done 取最高，仅当前工作区，running 忽略。
const badgeEnv = (statusMap, {currentKey = 'ws-a', keyOf = () => 'ws-a'} = {}) => ({
    sessionStatus: (s) => statusMap[s.id] || '',
    workspaceKeyOf: keyOf,
    currentWorkspaceKey: () => currentKey,
});

test('状态点优先级：error > pending > done，全无则空', () => {
    const sessions = [{id: 'e'}, {id: 'p'}, {id: 'd'}];
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({e: 'error', p: 'pending', d: 'done'})), 'error');
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({p: 'pending', d: 'done'})), 'pending');
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({d: 'done'})), 'done');
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({})), '');
});

test('状态点忽略 running 与空状态', () => {
    const sessions = [{id: 'r'}, {id: 'n'}];
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({r: 'running', n: ''})), '');
    // running 不该压过 done
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({r: 'running', n: 'done'})), 'done');
});

test('状态点仅统计当前工作区；当前键为空一律不显示', () => {
    const sessions = [{id: 'e'}, {id: 'p'}];
    const keyOf = (s) => (s.id === 'e' ? 'ws-b' : 'ws-a');
    // keyOf 要按会话取值（(s) => key），而 deps 声明成无参回调 → 桩放宽
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({e: 'error', p: 'done'}, {keyOf} as any)), 'done',
        'error 属于别的工作区，不该计入');
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({e: 'error'}, {currentKey: ''})), '',
        '未打开工作区不显示');
});

test('状态点跳过归档会话', () => {
    const sessions = [{id: 'e', archivedAt: 123}, {id: 'p'}];
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({e: 'error', p: 'pending'})), 'pending',
        '归档的 error 不该计入');
});

test('状态点透传被抑制的状态（正在查看的会话返回空，不产生点）', () => {
    const sessions = [{id: 'viewed'}];
    assert.equal(aggregateSessionBadge(sessions, badgeEnv({viewed: ''})), '');
});

// 计划待批准的 pending/info 角标：AI 正在为该计划工作时（流挂着）不该报「待用户动手」。
const planSession = (over = {}) => ({
    id: 's1', planMode: true, activePlan: {status: 'pending', markdown: '# 计划'}, messages: [], ...over,
});

test('planPendingNeedsAttention：待批准且无流 → 需要用户注意', () => {
    assert.equal(planPendingNeedsAttention(planSession(), false), true);
});

test('planPendingNeedsAttention：AI 正在为该计划工作（有流）→ 不需要注意', () => {
    assert.equal(planPendingNeedsAttention(planSession(), true), false,
        '继续规划后新一轮在跑，列表应显示 running 而非 pending(info)');
});

test('planPendingNeedsAttention：非 pending / 非计划模式 / 无计划 → 不需要注意', () => {
    assert.equal(planPendingNeedsAttention(planSession({activePlan: {status: 'approved'}}), false), false);
    assert.equal(planPendingNeedsAttention(planSession({planMode: false}), false), false);
    assert.equal(planPendingNeedsAttention(planSession({activePlan: null}), false), false);
    assert.equal(planPendingNeedsAttention(null, false), false);
});

test('planPendingNeedsAttention：用户已对计划发言（继续规划讨论中）→ 不需要注意', () => {
    // 计划提交（ts=0）后用户发过修订意见：审批卡已收起、横条已收起，角标不该再挂「待批准」
    assert.equal(planPendingNeedsAttention(planSession({
        activePlan: {status: 'pending', markdown: '# 计划', ts: 0},
        messages: [{role: 'user', ts: 5}],
    }), false), false, '继续规划讨论轮结束后，info 角标不应出现');
});

test('planPendingNeedsAttention：计划重新提交（ts 晚于用户最后发言）→ 角标回来', () => {
    // 修订轮 AI 重新 submit_plan：新计划 awaiting 决策，角标应重新出现
    assert.equal(planPendingNeedsAttention(planSession({
        activePlan: {status: 'pending', markdown: '# 计划 v2', ts: 10},
        messages: [{role: 'user', ts: 5}],
    }), false), true);
});

// 工作区分组默认展开：只展开当前工作区，其余收起；用户显式切换过则尊重其选择。
const groupEnv = (currentKey, override = new Map(), firstKey = '') => ({override, currentKey: () => currentKey, firstKey});

test('分组默认展开：当前工作区展开，其余收起', () => {
    const env = groupEnv('ws-a', new Map(), 'ws-a');
    assert.equal(workspaceGroupExpanded('ws-a', {current: true}, env), true, '当前工作区默认展开');
    assert.equal(workspaceGroupExpanded('ws-b', {current: false}, env), false, '其他工作区默认收起');
    assert.equal(workspaceGroupExpanded('', {current: false}, env), false, '未关联分组默认收起');
});

test('分组默认展开：未打开工作区时展开第一个分组', () => {
    const env = groupEnv('', new Map(), 'ws-b');
    assert.equal(workspaceGroupExpanded('ws-b', {current: false}, env), true, '第一个分组展开');
    assert.equal(workspaceGroupExpanded('ws-c', {current: false}, env), false, '其余仍收起');
});

// 多工作区（窗口没绑定工作区）默认展开的是**聚焦会话所在的组**，不是按名字序的第一组。
// 踩过的坑：把「不置顶排序」和「展开哪一组」当成同一个开关，结果重启后当前会话那组收着、
// 不相干的组开着。
test('分组默认展开：多工作区跟聚焦会话所在组，而不是第一个组', () => {
    const env = {
        override: new Map(),
        currentKey: () => '',            // 多工作区：窗口没有绑定工作区
        focusedKey: () => 'ws-modedev',  // 但聚焦会话属于 ws-modedev
        firstKey: 'ws-aaa',              // 名字序第一组是别人
    };
    assert.equal(workspaceGroupExpanded('ws-modedev', {current: false}, env), true,
        '聚焦会话所在的组必须展开');
    assert.equal(workspaceGroupExpanded('ws-aaa', {current: false}, env), false,
        '名字序第一组不该因为排序而展开');
    // 用户显式折叠过就听用户的
    const env2 = {...env, override: new Map([['ws-modedev', false]])};
    assert.equal(workspaceGroupExpanded('ws-modedev', {current: false}, env2), false,
        'override 优先于聚焦组');
});

test('分组默认展开：focusedKey 缺失时回落到旧规则（不破坏单工作区与老调用）', () => {
    const env = groupEnv('ws-a', new Map(), 'ws-a');
    assert.equal(workspaceGroupExpanded('ws-a', {current: true}, env), true, '仍按当前工作区展开');
    const env2 = groupEnv('', new Map(), 'ws-b');
    assert.equal(workspaceGroupExpanded('ws-b', {current: false}, env2), true, '仍展开第一个');
});

test('分组默认展开：显式切换覆盖默认（记住用户选择）', () => {
    const override = new Map([['ws-b', true], ['ws-a', false]]);
    const env = groupEnv('ws-a', override, 'ws-a');
    assert.equal(workspaceGroupExpanded('ws-b', {current: false}, env), true, '手动展开的非当前分组保持展开');
    assert.equal(workspaceGroupExpanded('ws-a', {current: true}, env), false, '手动收起的当前分组保持收起');
});

test('sessionOverLimitOf：判定线=读取上限 256 MB（严格超限）；live 主导/整理失败直接亮；占位不判定', () => {
    const READ = 256 * 1024 * 1024;
    assert.equal(sessionOverLimitOf(null), false);
    assert.equal(sessionOverLimitOf({id: 'a'}), false, '正常会话不亮');
    assert.equal(sessionOverLimitOf({id: 'b', _stub: true, _logStat: {exists: true, size: READ * 2}}), false, '占位没有 stat 不判定');
    assert.equal(sessionOverLimitOf({id: 'c', _liveDominant: true}), true, 'live 主导');
    assert.equal(sessionOverLimitOf({id: 'd', _tidyFailed: true}), true, '自动整理失败');
    assert.equal(sessionOverLimitOf({id: 'e', _logStat: {exists: true, size: READ + 1}}), true, '越过 256 MB 线');
    assert.equal(sessionOverLimitOf({id: 'f', _logStat: {exists: true, size: READ}}), false, '恰好等于上限不亮');
    assert.equal(sessionOverLimitOf({id: 'e64', _logStat: {exists: true, size: 221.5 * 1048576}}), false, '221 MB 能正常打开，不亮');
    assert.equal(sessionOverLimitOf({id: 'g', _logStat: {exists: false, size: READ * 9}}), false, '正文不存在不亮');
    assert.equal(sessionOverLimitOf({id: 'h', _stub: true, _liveDominant: true}), true, '失败标记优先于占位');
});

test('sessionOverLimitTip：按来源分级给动作指引', () => {
    assert.ok(sessionOverLimitTip({_liveDominant: true, _logStat: {exists: true, size: 270 * 1048576}}).includes('临时加载'), 'live 主导给临时加载指引');
    assert.ok(sessionOverLimitTip({_tidyFailed: true, _logStat: {exists: true, size: 300 * 1048576}}).includes('重试'), '整理失败给重试指引');
    assert.ok(sessionOverLimitTip({_logStat: {exists: true, size: 300 * 1048576}}).includes('自动整理'), 'stat 超限给自动整理说明');
    assert.ok(sessionOverLimitTip({_logStat: {exists: true, size: 300 * 1048576}}).includes('300 MB'), '带人可读体积');
});

// 会话过滤（侧栏漏斗）：sessionFilterHit 纯函数——标题 / 会话 ID 子串、大小写不敏感。
test('sessionFilterHit：按标题或会话 ID 子串命中，大小写不敏感', () => {
    const session = {id: 'sess-AbC-123', title: '重构 explorer 域'};
    assert.equal(sessionFilterHit(session, 'explorer'), true, '标题命中');
    assert.equal(sessionFilterHit(session, 'EXPLORER'), true, '标题大小写不敏感');
    assert.equal(sessionFilterHit(session, 'abc-123'), true, 'ID 命中（大小写不敏感）');
    assert.equal(sessionFilterHit(session, '不存在'), false, '都不含则不命中');
    assert.equal(sessionFilterHit({id: 's1'}, ''), true, '空词 = 不过滤，全命中');
    assert.equal(sessionFilterHit({id: 's1'}, '   '), true, '纯空白 = 不过滤，全命中');
});

test('sessionFilterHit：无标题会话按显示文案「新会话」命中', () => {
    // 列表里无标题会话显示「新会话」——过滤词跟着看到的文字走，输入「新」能命中
    assert.equal(sessionFilterHit({id: 's1', title: ''}, '新会话'), true);
    assert.equal(sessionFilterHit({id: 's1'}, '新'), true);
    assert.equal(sessionFilterHit(null, ''), true, '空词时缺会话对象也放行');
    assert.equal(sessionFilterHit(null, 'x'), false, '有词时缺会话对象不命中');
});

test('会话菜单有「设置分组…」项（tag 图标已注册）', () => {
    const item = buildSessionMenuItems({id: 's1'}, baseEnv).find((it) => it.act === 'setGroup');
    assert.ok(item, '应有设置分组项');
    assert.equal(item.label, '设置分组…');
    assert.ok(ICONS[item.icon], '设置分组图标应已注册');
});

test('buildWorkspaceSubgroups：按 group 切桶，未分组置底', () => {
    const list = [
        {id: 'a', group: '前端'},
        {id: 'b', group: ''},
        {id: 'c', group: '后端'},
        {id: 'd', group: '前端'},
        {id: 'e', group: '   '}, // 纯空白归未分组
    ];
    const subs = buildWorkspaceSubgroups(list);
    assert.deepEqual(subs.map((s) => s.name).slice().sort(), ['', '前端', '后端'], '三个桶齐全');
    assert.equal(subs[subs.length - 1].name, '', '未分组恒置底');
    const bucket = (name) => subs.find((s) => s.name === name);
    assert.deepEqual(bucket('前端').sessions.map((s) => s.id), ['a', 'd'], '同组会话归一起');
    assert.deepEqual(bucket('').sessions.map((s) => s.id), ['b', 'e'], '空与纯空白都归未分组');
    assert.equal(subs.reduce((n, s) => n + s.sessions.length, 0), 5, '不丢会话');
});

test('buildWorkspaceSubgroups：无分组时只有一个未分组桶（渲染层据此不加子头）', () => {
    const subs = buildWorkspaceSubgroups([{id: 'a'}, {id: 'b'}]);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].name, '');
    assert.equal(subs[0].sessions.length, 2);
    assert.deepEqual(buildWorkspaceSubgroups(null), [], '空输入不报错');
});

test('subgroupPageKey：归档标志 + 工作区 + 子分组名三段唯一', () => {
    assert.equal(subgroupPageKey(false, 'ws1', '前端'), 'active:ws1:前端');
    assert.equal(subgroupPageKey(true, 'ws1', '前端'), 'archived:ws1:前端');
    assert.notEqual(subgroupPageKey(false, 'ws1', '前端'), subgroupPageKey(false, 'ws1', '后端'), '不同子分组分页互不影响');
    assert.equal(subgroupPageKey(false, 'ws1', ''), 'active:ws1:', '未分组桶也有独立键');
});

// 自定义子分组头「⋯」菜单：命名分组给重命名/新建/解散，未分组只给新建，归档区不给新建。
// groupKey 为空（未关联工作区）的桶没有工作区归属，新建会错绑当前工作区，故也不给新建。
test('子分组菜单（命名分组，进行中）：重命名 / 在此新建 / 解散，解散带条数', () => {
    const sub = {name: '前端', sessions: [{id: 'a'}, {id: 'b'}, {id: 'c'}]};
    const items = buildSubgroupMenuItems(sub, {archived: false, groupKey: 'ws1'});
    const labels = labelsOf(items);
    assert.ok(labels.includes('重命名分组…'));
    assert.ok(labels.includes('在此分组新建会话'));
    assert.ok(labels.some((l) => l.includes('解散分组') && l.includes('3 条')), '解散项带组内条数');
    for (const item of items) {
        if (!item.sep) assert.ok(item.act, '缺少 act: ' + JSON.stringify(item));
    }
});

test('子分组菜单（未分组，有工作区）：只给在此新建，无重命名/解散', () => {
    const items = buildSubgroupMenuItems({name: '', sessions: [{id: 'a'}]}, {archived: false, groupKey: 'ws1'});
    const labels = labelsOf(items);
    assert.deepEqual(labels, ['在此分组新建会话']);
});

test('子分组菜单（未关联工作区）：不给新建，只有命名分组的重命名/解散', () => {
    const ungrouped = buildSubgroupMenuItems({name: '', sessions: [{id: 'a'}]}, {archived: false, groupKey: ''});
    assert.deepEqual(labelsOf(ungrouped), [], '未关联工作区的未分组桶没有任何操作');
    const named = buildSubgroupMenuItems({name: '前端', sessions: [{id: 'a'}]}, {archived: false, groupKey: ''});
    assert.ok(!labelsOf(named).includes('在此分组新建会话'), '未关联工作区不该新建（会错绑当前工作区）');
    assert.ok(labelsOf(named).includes('重命名分组…'));
});

test('子分组菜单（归档区）：命名分组也不给新建，仍可重命名/解散', () => {
    const items = buildSubgroupMenuItems({name: '前端', sessions: [{id: 'a'}]}, {archived: true, groupKey: 'ws1'});
    const labels = labelsOf(items);
    assert.ok(!labels.includes('在此分组新建会话'), '归档区不该新建会话');
    assert.ok(labels.includes('重命名分组…'));
    assert.ok(labels.some((l) => l.includes('解散分组')));
});

test('子分组菜单：每个非分隔项图标已注册', () => {
    for (const sub of [{name: '前端', sessions: [{}, {}]}, {name: '', sessions: [{}]}]) {
        for (const item of buildSubgroupMenuItems(sub, {archived: false, groupKey: 'ws1'})) {
            if (item.sep) continue;
            assert.ok(item.icon, '菜单项缺 icon: ' + item.label);
            assert.ok(ICONS[item.icon], '图标未注册: ' + item.icon + '（' + item.label + '）');
        }
    }
});

test('subgroupFolded：默认展开，仅显式折叠过才收起', () => {
    const folded = new Set(['active:ws1:前端']);
    assert.equal(subgroupFolded('active:ws1:前端', {folded}), true, '显式折叠的桶收起');
    assert.equal(subgroupFolded('active:ws1:后端', {folded}), false, '没折叠过的默认展开');
    assert.equal(subgroupFolded('x', {}), false, '无 folded 集合不报错，默认展开');
});

// 会话条目副标题：条数走 core/humanize 千分位，只改 UI 文案，不动给模型看的数字字段。
test('sessionMetaText：条数带千分位，归档前缀与时间文案原样拼接', () => {
    assert.equal(sessionMetaText(12, false, '刚刚'), '12 条消息 · 刚刚');
    assert.equal(sessionMetaText(1234, false, '今天 10:00'), '1,234 条消息 · 今天 10:00');
    assert.equal(sessionMetaText(1234567, false, '昨天'), '1,234,567 条消息 · 昨天');
    assert.equal(sessionMetaText(1234, true, '2026-01-02'), '已归档 · 1,234 条消息 · 2026-01-02');
    assert.equal(sessionMetaText(0, false, '刚刚'), '0 条消息 · 刚刚');
});


test('sessionScheduleTasksOf：只统计绑定该会话且启用的任务', () => {
    const tasks = [
        {id: 't1', sessionId: 's1', enabled: true},
        {id: 't2', sessionId: 's1', enabled: false},
        {id: 't3', sessionId: 's2', enabled: true},
        {id: 't4', sessionId: 's1', enabled: true},
        {id: 't5', enabled: true},                 // 每次新建会话，不绑任何 sid
        {id: 't6', sessionId: 's1'},               // 缺 enabled 不算启用
        null,
    ];
    assert.deepEqual(sessionScheduleTasksOf(tasks, 's1').map((t) => t.id), ['t1', 't4']);
    assert.deepEqual(sessionScheduleTasksOf(tasks, 's2').map((t) => t.id), ['t3']);
    assert.deepEqual(sessionScheduleTasksOf(tasks, 's3'), []);
    assert.deepEqual(sessionScheduleTasksOf(tasks, ''), [], '空 sid 不统计');
    assert.deepEqual(sessionScheduleTasksOf(null, 's1'), [], '任务列表非数组返回空');
});

test('sessionScheduleTip：列任务名+排程，超过 3 条折叠剩余', () => {
    assert.equal(sessionScheduleTip([]), '');
    const tip = sessionScheduleTip([
        {id: 't1', name: '每30分钟', kind: 'interval', intervalMinutes: 30, nextRunAt: 0, enabled: true},
        {id: 't2', name: '每晨巡检', kind: 'cron', cron: '0 9 * * *', nextRunAt: 0, enabled: true},
    ]);
    assert.ok(tip.includes('本会话有 2 个启用中的定时任务'));
    assert.ok(tip.includes('每30分钟：循环 · 每 30 分钟'));
    assert.ok(tip.includes('每晨巡检：cron（0 9 * * *）'));
    assert.ok(tip.includes('点击打开该会话的定时任务'));
    const many = sessionScheduleTip([
        {id: 'a', name: 'A', kind: 'once', nextRunAt: 0},
        {id: 'b', name: 'B', kind: 'once', nextRunAt: 0},
        {id: 'c', name: 'C', kind: 'once', nextRunAt: 0},
        {id: 'd', name: 'D', kind: 'once', nextRunAt: 0},
        {id: 'e', name: 'E', kind: 'once', nextRunAt: 0},
    ]);
    assert.ok(many.includes('本会话有 5 个启用中的定时任务'));
    assert.ok(many.includes('还有 2 个任务'), '超过 3 条折叠');
    assert.ok(!many.includes('D：'), '第 4 条不逐条列出');
});

test('resolveWorkspaceSortMode：用户选过以存储为准，没选过按窗口模式缺省', () => {
    assert.equal(resolveWorkspaceSortMode('name', false), 'name');
    assert.equal(resolveWorkspaceSortMode('recent', true), 'recent');
    assert.equal(resolveWorkspaceSortMode(null, false), 'recent', '单工作区缺省 recent');
    assert.equal(resolveWorkspaceSortMode(null, true), 'name', '多工作区缺省 name');
    assert.equal(resolveWorkspaceSortMode(undefined, true), 'name');
    assert.equal(resolveWorkspaceSortMode('脏值', false), 'recent', '非法存量回落缺省');
    assert.equal(resolveWorkspaceSortMode('', true), 'name');
});

test('compareWorkspaceGroups：current 恒优先、未关联恒置底（与模式无关）', () => {
    const cur = {key: 'k-cur', path: 'D:/zzz', latest: 1, current: true};
    const plain = {key: 'k-a', path: 'D:/aaa', latest: 999, current: false};
    const none = {key: '', path: '', latest: 100000, current: false};
    for (const mode of ['name', 'recent']) {
        assert.ok(compareWorkspaceGroups(cur, plain, mode) < 0, mode + '：current 优先');
        assert.ok(compareWorkspaceGroups(plain, none, mode) < 0, mode + '：未关联置底');
        assert.ok(compareWorkspaceGroups(none, plain, mode) > 0, mode + '：未关联不靠前');
    }
});

test('compareWorkspaceGroups：name 按路径名、recent 按 latest 倒序', () => {
    const a = {key: 'k-a', path: 'D:/beta', latest: 10, current: false};
    const b = {key: 'k-b', path: 'D:/alpha', latest: 99, current: false};
    assert.ok(compareWorkspaceGroups(a, b, 'name') > 0, 'name：alpha 在前');
    assert.ok(compareWorkspaceGroups(a, b, 'recent') > 0, 'recent：latest 大者在前');
    assert.ok(compareWorkspaceGroups(b, a, 'recent') < 0);
    const sorted = [a, b].sort((x, y) => compareWorkspaceGroups(x, y, 'name'));
    assert.deepEqual(sorted.map((g) => g.key), ['k-b', 'k-a']);
});

test('resolveWorkspaceSortMode：自定义顺序是第三种合法存储值', () => {
    assert.equal(resolveWorkspaceSortMode('custom', false), 'custom');
    assert.equal(resolveWorkspaceSortMode('custom', true), 'custom');
});

test('compareWorkspaceGroups：custom 按顺序表排，表外工作区排后且按名称，未关联仍置底', () => {
    const a = {key: 'k-a', path: 'D:/alpha', latest: 1, current: false};
    const b = {key: 'k-b', path: 'D:/beta', latest: 2, current: false};
    const c = {key: 'k-c', path: 'D:/gamma', latest: 3, current: false};
    const none = {key: '', path: '', latest: 999, current: false};
    const order = ['k-c', 'k-a'];
    const sorted = [a, b, c, none].sort((x, y) => compareWorkspaceGroups(x, y, 'custom', order));
    assert.deepEqual(sorted.map((g) => g.key), ['k-c', 'k-a', 'k-b', ''],
        '表内按表、表外排后并按名称、未关联置底');
    // 表外有多个时彼此按名称序（新打开的工作区落在最后，次序稳定）
    const two = [c, b, a].sort((x, y) => compareWorkspaceGroups(x, y, 'custom', ['k-c']));
    assert.deepEqual(two.map((g) => g.key), ['k-c', 'k-a', 'k-b']);
    // 不传顺序表 = 全在表外 = 名称序（从未拖过时选「自定义顺序」的呈现）
    const noOrder = [c, b, a].sort((x, y) => compareWorkspaceGroups(x, y, 'custom'));
    assert.deepEqual(noOrder.map((g) => g.key), ['k-a', 'k-b', 'k-c']);
});

test('compareWorkspaceGroups：custom 下当前工作区不再强制首位，name / recent 下仍优先且不吃顺序表', () => {
    const cur = {key: 'k-cur', path: 'D:/zzz', latest: 1, current: true};
    const plain = {key: 'k-a', path: 'D:/aaa', latest: 999, current: false};
    assert.ok(compareWorkspaceGroups(cur, plain, 'custom', ['k-a', 'k-cur']) > 0, 'custom：按表，当前组可以不在首位');
    assert.ok(compareWorkspaceGroups(cur, plain, 'custom', ['k-cur', 'k-a']) < 0);
    for (const mode of ['name', 'recent']) {
        assert.ok(compareWorkspaceGroups(cur, plain, mode, ['k-a', 'k-cur']) < 0,
            mode + '：顺序表不参与，当前组仍优先');
    }
    assert.deepEqual([plain, cur].sort((x, y) => compareWorkspaceGroups(x, y, 'name', ['k-a', 'k-cur']))
        .map((g) => g.key), ['k-cur', 'k-a']);
});

test('compareWorkspaceGroups：custom 下未关联工作区恒置底，即使顺序表里混进了空串', () => {
    const a = {key: 'k-a', path: 'D:/a', latest: 0, current: false};
    const none = {key: '', path: '', latest: 0, current: false};
    assert.ok(compareWorkspaceGroups(a, none, 'custom', ['', 'k-a']) < 0);
    assert.ok(compareWorkspaceGroups(none, a, 'custom', ['k-a']) > 0);
});

test('normalizeWorkspaceOrder：只留非空字符串、去重保序，脏值整项丢弃', () => {
    assert.deepEqual(normalizeWorkspaceOrder(['b', 'a', 'b', ' a ']), ['b', 'a']);
    assert.deepEqual(normalizeWorkspaceOrder(['', '  ', null, undefined, 3, {}, 'k']), ['k']);
    assert.deepEqual(normalizeWorkspaceOrder(null), []);
    assert.deepEqual(normalizeWorkspaceOrder('k-a'), []);
    assert.deepEqual(normalizeWorkspaceOrder([]), []);
});

test('moveWorkspaceKey：拖动项插到目标前 / 后，覆盖首尾与相邻换位', () => {
    const base = ['a', 'b', 'c', 'd'];
    assert.deepEqual(moveWorkspaceKey(base, 'c', 'a', true), ['c', 'a', 'b', 'd'], '向上拖到首位');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'c', true), ['b', 'a', 'c', 'd'], '向下拖到 c 之前');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'c', false), ['b', 'c', 'a', 'd'], '向下拖到 c 之后');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'd', false), ['b', 'c', 'd', 'a'], '向下拖到末位');
    assert.deepEqual(moveWorkspaceKey(base, 'd', 'a', true), ['d', 'a', 'b', 'c'], '向上拖过全部');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'b', false), ['b', 'a', 'c', 'd'], '与下一格换位');
    assert.deepEqual(moveWorkspaceKey(base, 'd', 'c', true), ['a', 'b', 'd', 'c'], '与上一格换位');
    assert.deepEqual(base, ['a', 'b', 'c', 'd'], '不改入参');
});

test('moveWorkspaceKey：无效落点返回等价的原序列', () => {
    const base = ['a', 'b', 'c'];
    assert.deepEqual(moveWorkspaceKey(base, 'x', 'a', true), base, '拖动项不在列表（拖动中列表变了）');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'x', true), base, '目标不在列表');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'a', true), base, '目标是自己');
    assert.deepEqual(moveWorkspaceKey(base, 'a', '', true), base, '没有目标');
    assert.deepEqual(moveWorkspaceKey(base, 'a', 'b', true), base, 'a 已在 b 之前');
    assert.deepEqual(moveWorkspaceKey(base, 'b', 'a', false), base, 'b 已在 a 之后');
    assert.deepEqual(moveWorkspaceKey(base, 'c', 'b', false), base, 'c 已在 b 之后');
    // 未关联工作区的空 key 不该进表
    assert.deepEqual(moveWorkspaceKey(['a', '', 'b'], 'b', 'a', true), ['b', 'a']);
});

test('emptyWorkspaceKeys：有配置但活动区没有会话归属的工作区，保持候选顺序、去重', () => {
    // beta 有配置但没有会话 → 空分组；alpha、gamma 有会话；未关联（''）永不计入
    assert.deepEqual(emptyWorkspaceKeys(['fixture:/alpha', 'fixture:/gamma'], ['fixture:/beta', 'fixture:/alpha', 'fixture:/gamma']), ['fixture:/beta']);
    // 候选顺序保留（只用来判「变了没有」，不参与排序）
    assert.deepEqual(emptyWorkspaceKeys([], ['fixture:/zeta', 'fixture:/beta']), ['fixture:/zeta', 'fixture:/beta']);
    // 候选里的重复与空串丢弃
    assert.deepEqual(emptyWorkspaceKeys([], ['fixture:/a', 'fixture:/a', '', 'fixture:/b']), ['fixture:/a', 'fixture:/b']);
    // 没有候选 / 没有会话
    assert.deepEqual(emptyWorkspaceKeys(['fixture:/a'], []), []);
    assert.deepEqual(emptyWorkspaceKeys([], []), []);
    // 会话侧的未关联键不占用任何候选
    assert.deepEqual(emptyWorkspaceKeys([''], ['fixture:/a']), ['fixture:/a']);
});


test('待回答、权限、环境、计划分别标记，异步提问无流时不能停止生成', () => {
    for (const [field, kind] of [['ask', 'question'], ['approval', 'approval'], ['envAsk', 'environment']]) {
        const message = {[field]: {state: 'pending'}};
        assert.equal(sessionAttentionKind({messages: [message]}, false), kind);
        assert.equal(sessionAttentionKind({messages: [message]}, true), kind);
    }
    assert.equal(sessionAttentionKind({messages: [{ask: {state: 'answered'}}]}, false), '');
    const session = {planMode: true, activePlan: {status: 'pending', markdown: '# 计划'}, messages: []};
    assert.equal(sessionAttentionKind(session, false), 'plan');
    assert.equal(sessionAttentionKind(session, true), '');
    assert.equal(sessionStopAction(null, false, false, false), '');
    assert.equal(sessionStopAction({}, false, false, false), 'generate');
    assert.equal(sessionStopAction({stopped: true}, true, false, false), '');
    assert.equal(sessionStopAction({finished: true}, false, false, false), '');
    assert.equal(sessionStopAction(null, true, false, false), 'starting');
    assert.equal(sessionStopAction(null, false, true, false), 'compact');
    assert.equal(sessionStopAction(null, false, false, true), 'preparing');
});

test('作用域只在浏览目录与会话不一致时出现，兼容 Windows 大小写和尾斜杠', () => {
    assert.equal(sessionScopeMismatch('D:/Repo/', 'd:/repo', false), null);
    assert.equal(sessionScopeMismatch('', '', true), null);
    assert.equal(sessionScopeMismatch('D:/Repo', '', false), null);
    assert.equal(sessionScopeMismatch('D:/Repo', '', true)?.label, '会话沙盒');
    assert.equal(sessionScopeMismatch('D:/Repo', 'C:/other/', false)?.label, '会话 · other');
});

test('输入区会话上下文只同步作用域提示，不再挂载后台生成跳转', () => {
    const notice = {hidden: true, textContent: '', dataset: {} as Record<string, string>};
    let current: any = {id: 'chat-1', mode: 'chat', noWorkspace: true};
    const sync = createComposerSessionContext({
        el: {scopeNotice: notice as any},
        sessions: {current: () => current},
        workspace: {viewRoot: () => 'D:/Repo', pathOf: () => ''},
    });
    sync();
    assert.equal(notice.hidden, false);
    assert.equal(notice.textContent, '会话沙盒');
    current = {id: 'work-1', workspace: 'D:/Repo'};
    sync();
    assert.equal(notice.hidden, true);
    assert.equal(notice.textContent, '');
});

test('单聊结构稳定复用原行，同步标题和选择，置顶及折叠触发结构更新', () => {
    const chat = {id:'a',title:'新标题',pinned:false,tags:['设计','前端']};
    const inc = createSessionListIncremental({currentSession:()=>chat,messageCount:()=>2} as any);
    const title = {textContent:'旧标题',setAttribute:()=>{}};
    let active = false;
    const row = {dataset:{aiSessionId:'a'},classList:{contains:()=>active,toggle:(_,v)=>{active=v;}},
        querySelector: q => q === '.ai-session-title' ? title : q === '.ai-session-meta' ? {} : null};
    const host = {childElementCount:1,querySelectorAll:()=>[row],
        get clientWidth() { throw new Error('聊天结构计算不应逐行读取宽度'); }} as any;
    const refresh = (folded=false, width=240) => inc.refreshChats(host,[chat],[],{folded,expanded:false,width});
    assert.equal(refresh(),false);
    assert.equal(refresh(),true);
    assert.equal(active,true);
    assert.equal(title.textContent,'新标题');
    assert.equal(refresh(false,600),false, '标签从换行改为同行时重建');
    assert.equal(refresh(false,610),true, '宽度变化但标签布局相同可复用');
    assert.equal(refresh(),false);
    chat.pinned = true;
    assert.equal(refresh(),false);
    assert.equal(refresh(true),false);
});
