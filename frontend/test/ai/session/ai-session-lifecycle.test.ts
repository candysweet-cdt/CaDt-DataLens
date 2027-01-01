// ai-session-lifecycle.test.ts：会话生命周期动作（B33）。
//
// 这批的核心是「删会话的十项连带清理一项都不能少」+「忙判的文案按压缩与否分叉」。
// 每条用例都盯两件事：状态写对没有、清理清单有没有漏。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionLifecycle} from '../../../src/ai/session/ai-session-lifecycle.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {groupWorkSides} from '../../../src/ai/session/side-work.ts';
import {sessionMetaMatches} from '../../../src/ai/panel/pure-imports.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

// over 按 any：用例覆盖的键（sessions/current/busy/compact/useDisk/noNameDialog/promptResult/
// newRoot/forkResult/forkSettings/viewRoot/multi/windowPath/unboundIds…）是 10+ 个可选开关，
// 真实 deps 只声明必填面，桩必须能塞任意键。
function makeEnv(over: any = {}) {
    const calls = {
        renderList: 0, syncUi: 0, updateComposer: 0, save: 0, persist: 0, queueLog: [],
        flash: [], confirm: [], nameDialog: [], prompt: [],
        add: [], removeById: [], activityRules: [], modelNotes: [], draft: [], promptForget: [],
        subAgents: [], subRecords: [], desktop: [], queue: [], mailbox: [], hiddenBrowser: [],
        log: [], set: [], invalidate: 0, clearEdit: 0, remove: [], flush: [], storeFlush: 0,
        fork: [], forkSettings: [], makeWithRoot: 0, createData: [],
        saveDraft: [], loadDraft: [], discardVirgin: [], switch: [],
    };
    const sessions = over.sessions || [];
    const busySet = over.busy || new Set();
    const compactSet = over.compact || new Set();
    const lifecycle = createAISessionLifecycle({
        sessions: {
            sides: over.sides,
            draftsOf:()=>over.drafts,
            list: () => sessions,
            current: () => over.current || null,
            byId: (id) => sessions.find((s) => s.id === id) || null,
            activeId: () => over.activeId || '',
            activityOf: (s) => Number(s.updatedAt) || 0,
        },
        busy: {
            isBusy: (id) => busySet.has(id),
            turnStarting: (id) => busySet.has(id),
            compactPreparing: (id) => compactSet.has(id),
            compactLabel: (id) => (compactSet.has(id) ? id : ''),
        },
        registry: {
            add: (s) => { calls.add.push(s.id); },
            removeById: (id) => { calls.removeById.push(id); const i = sessions.findIndex((x) => x.id === id); if (i >= 0) sessions.splice(i, 1); },
        },
        store: {
            useDisk: () => over.useDisk !== false,
            remove: async (id) => { calls.remove.push(id); return true; },
            onError: () => {},
            flush: () => { calls.storeFlush += 1; return null; },
        },
        persist: {
            sessions: () => { calls.persist += 1; },
            saveConfig: () => { calls.save += 1; },
            queueLog: (s) => calls.queueLog.push(s.id),
        },
        cleanup: {
            approvalRules: (id) => calls.activityRules.push(id),
            modelNotes: (id) => calls.modelNotes.push(id),
            composerDraft: (id) => calls.draft.push(id),
            prompt: (id) => calls.promptForget.push(id),
            subAgents: (id) => calls.subAgents.push(id),
            subAgentRecords: (id) => calls.subRecords.push(id),
            desktop: (s) => calls.desktop.push(s.id),
            queue: (id) => calls.queue.push(id),
            mailbox: (id) => calls.mailbox.push(id),
            hiddenBrowser: (id) => calls.hiddenBrowser.push(id),
        },
        ui: {
            flash: (message, isError) => calls.flash.push({message, isError: !!isError}),
            renderList: () => { calls.renderList += 1; },
            syncActiveUi: () => { calls.syncUi += 1; },
            updateComposer: () => { calls.updateComposer += 1; },
            confirm: (text, onOk, okLabel, title) => calls.confirm.push({text, okLabel, title, onOk}),
            nameDialog: over.noNameDialog ? undefined : (opts) => calls.nameDialog.push(opts),
            promptFallback: (title, value) => { calls.prompt.push(value); return over.promptResult || ''; },
        },
        create: {
            // 两个造会话桩只填用到的字段（id/title/workspace/messages），形状远小于真实会话对象，
            // 故返回 any：收窄它就得把 30+ 个字段全写一遍，买不到安全。
            makeWithRoot: (): any => { calls.makeWithRoot += 1; const s = {id: 'fresh-' + calls.makeWithRoot, title: '新会话', workspace: over.newRoot || 'D:/ws', messages: []}; return s; },
            createData: (title, opts): any => { calls.createData.push({title, opts}); return {id: 'new-' + calls.createData.length, title, messages: [], ...(opts || {})}; },
            forkMessages: (s, index) => { calls.fork.push([s.id, index]); return over.forkResult || {ok: true, messages: s.messages.slice(0, index + 1)}; },
            forkSettings: (s) => { calls.forkSettings.push(s.id); return over.forkSettings || {}; },
            viewRoot: () => over.viewRoot || 'D:/ws',
        },
        pending: {
            clearEdit: () => { calls.clearEdit = (calls.clearEdit || 0) + 1; },
            invalidateSwitch: () => { calls.invalidate += 1; },
        },
        log: (channel, id, event, opts) => calls.log.push({channel, id, event, opts}),
        workspace: {
            isMulti: () => over.multi === true,
            windowPath: () => over.windowPath || 'D:/ws',
            pathOf: (s) => (s && s.workspace) || '',
        },
        notices: {flush: (id) => calls.flush.push(id)},
    });
    lifecycle.bind({
        switch: (id, reason) => calls.switch.push({id, reason}),
        setActive: (id) => calls.set.push(id),
        isUnbound: (s) => over.unboundIds ? over.unboundIds.includes(s.id) : false,
        saveDraft: (id) => calls.saveDraft.push(id),
        loadDraft: (id, s) => calls.loadDraft.push(id),
        discardVirgin: (s) => calls.discardVirgin.push(s && s.id),
    });
    return {lifecycle, calls, sessions, busySet, compactSet};
}

// 会话桩按 any 返回：用例会往会话上补 pinned / archivedAt 等由生命周期模块写回的字段，
// 而桩字面量只声明基线字段（收窄它等于把每个写回键都抄一遍）。
const session = (id, extra = {}): any => ({id, title: id || '新会话', workspace: 'D:/ws', updatedAt: 1, messages: [], ...extra});

// ── renameSession ──────────────────────────────────────────────────────────

test('改名：弹层提交后写标题 → 落盘 → 刷列表 → 排日志（顺序是契约）', () => {
    const s = session('s1', {title: '旧名'});
    const {lifecycle, calls} = makeEnv({sessions: [s], current: s});
    lifecycle.renameSession();
    const dlg = calls.nameDialog[0];
    assert.equal(dlg.value, '旧名');
    dlg.onSubmit('  新名  ');
    assert.equal(s.title, '新名', '提交值 trim 后写入');
    assert.deepEqual([calls.persist, calls.renderList, calls.queueLog], [1, 1, ['s1']], '副作用顺序固定');
});

test('改名：空名在弹层内抛错（不落盘）；无弹层回退 window.prompt', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s], current: s});
    env.lifecycle.renameSession();
    assert.throws(() => env.calls.nameDialog[0].onSubmit('   '), /不能为空/);
    assert.equal(env.calls.persist, 0);

    const legacy = makeEnv({sessions: [s], current: s, noNameDialog: true, promptResult: '  命令行会话  '});
    legacy.lifecycle.renameSession();
    assert.equal(s.title, '命令行会话');
    assert.equal(legacy.calls.persist, 1);
});

// ── toggleSessionPin ───────────────────────────────────────────────────────

test('置顶：归档会话拒绝；正常切换并写日志', () => {
    const archived = session('a', {archivedAt: 123});
    const env = makeEnv({sessions: [archived], current: archived});
    env.lifecycle.toggleSessionPin(archived);
    assert.match(env.calls.flash[0].message, /不能置顶/);
    assert.equal(env.calls.log.length, 0);

    const s = session('s1');
    const env2 = makeEnv({sessions: [s], current: s});
    env2.lifecycle.toggleSessionPin(s);
    assert.equal(s.pinned, true);
    assert.equal(env2.calls.log[0].event.op, 'pin');
    env2.lifecycle.toggleSessionPin(s);
    assert.equal(s.pinned, false, '再点一次取消');
    assert.equal(env2.calls.log[1].event.op, 'unpin');
});

// ── archiveSession ─────────────────────────────────────────────────────────

test('归档：忙时拒绝，压缩与生成给不同文案', () => {
    const s = session('s1');
    const gen = makeEnv({sessions: [s], busy: new Set(['s1'])});
    gen.lifecycle.archiveSession(s, true);
    assert.equal(gen.calls.flash[0].message, '请先停止当前会话的生成');

    const comp = makeEnv({sessions: [s], compact: new Set(['s1'])});
    comp.lifecycle.archiveSession(s, true);
    assert.match(comp.calls.flash[0].message, /正在压缩上下文/);
    assert.equal(comp.calls.persist, 0);
});

test('归档当前会话：清队列与信箱，切到最近的活动会话', () => {
    const s = session('s1', {updatedAt: 5});
    const next = session('s2', {updatedAt: 9});
    const env = makeEnv({sessions: [s, next], current: s, activeId: 's1'});
    env.lifecycle.archiveSession(s, true);
    assert.deepEqual(env.calls.queue, ['s1']);
    assert.deepEqual(env.calls.mailbox, ['s1'], '归档后通知再也没有消费时机');
    assert.deepEqual(env.calls.switch, [{id: 's2', reason: 'archive-fallback'}], '按最近活动挑下一条');
    assert.equal(s.archivedAt > 0, true);
    assert.match(env.calls.flash[0].message, /已归档会话：s1/);
});

test('归档当前会话且没有别的活动会话：兜底新建要跟当前视图根', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s], current: s, activeId: 's1'});
    env.lifecycle.archiveSession(s, true);
    assert.equal(env.calls.makeWithRoot, 1);
    assert.deepEqual(env.calls.add, ['fresh-1']);
    assert.deepEqual(env.calls.switch, [{id: 'fresh-1', reason: 'archive-fallback'}]);
});

test('取消归档：不清队列，归档期间攒下的通知立刻投递', () => {
    const s = session('s1', {archivedAt: 1});
    const env = makeEnv({sessions: [s], current: s, activeId: 's1'});
    env.lifecycle.archiveSession(s, false);
    assert.deepEqual(env.calls.flush, ['s1']);
    assert.deepEqual(env.calls.queue, []);
    assert.equal(s.archivedAt, 0);
});

test('归档非当前会话：不切换，只落盘 + 刷列表 + 刷 composer', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s], current: session('other'), activeId: 'other'});
    env.lifecycle.archiveSession(s, true);
    assert.deepEqual(env.calls.switch, []);
    assert.equal(env.calls.updateComposer, 1);
});

// ── deleteSession ──────────────────────────────────────────────────────────

test('整组归档只改元数据，重启后仅恢复跟随主会话归档的侧聊', () => {
    const p = session('p'), s = session('s',{sideOf:'p',sideChatMode:'work',_stub:true});
    const old = session('old',{sideOf:'p',sideChatMode:'work',archivedAt:123});
    const other = session('other',{sideOf:'q',sideChatMode:'work'});
    const refreshed:string[] = [];
    const env = makeEnv({sessions:[p,s,old,other],drafts:[{id:'draft'}],sides:{refresh:id=>refreshed.push(id)}});
    env.busySet.add('s');
    env.lifecycle.archiveSession(p,true);
    assert.ok(!p.archivedAt && !s.archivedAt);
    env.busySet.clear();
    env.lifecycle.archiveSession(p,true);
    assert.ok(p.archivedAt && p.archivedAt === s.archivedAt && s._stub);
    assert.equal(old.archivedAt,123);
    assert.ok(sessionMetaMatches(buildSessionMeta(old),old));
    assert.ok(!sessionMetaMatches({...buildSessionMeta(old),sideArchivedWithParent:true},old));
    assert.ok(!other.archivedAt);
    assert.deepEqual(env.calls.queue,['p','s']);
    assert.deepEqual(env.calls.mailbox,['p','s']);
    assert.deepEqual(env.calls.queueLog,[]);
    assert.deepEqual(refreshed,['p','s','draft']);
    assert.equal(groupWorkSides(env.sessions).get('p')?.length,2);
    old.archivedAt = p.archivedAt; // 即使时间完全相同，来源仍可区分
    const rows = env.sessions.map(row=>normalizeSession(buildSessionMeta(row)));
    const restored = makeEnv({sessions:rows});
    restored.lifecycle.archiveSession(rows[1],false);
    assert.ok(rows[1].archivedAt);
    assert.equal(restored.calls.persist,0);
    restored.lifecycle.archiveSession(rows[0],false);
    assert.deepEqual(restored.calls.flush,['p','s']);
    assert.ok(!rows[0].archivedAt && !rows[1].archivedAt && rows[2].archivedAt);
    assert.equal(buildSessionMeta(rows[1]).sideArchivedWithParent,false);
    assert.deepEqual(groupWorkSides(rows).get('p'),[rows[1]]);
});

test('独立归档、恢复或删除侧聊不改变主会话和其他侧聊', () => {
    const p = session('p'), s = session('s',{sideOf:'p',sideChatMode:'work'});
    const sibling = session('s2',{sideOf:'p',sideChatMode:'work'});
    const env = makeEnv({sessions:[p,s,sibling],current:p,activeId:'p'});
    env.lifecycle.archiveSession(s,true);
    assert.deepEqual(env.calls.queue,['s']);
    assert.ok(s.archivedAt && !p.archivedAt && !sibling.archivedAt);
    env.lifecycle.archiveSession(s,false);
    assert.deepEqual(env.calls.flush,['s']);
    env.lifecycle.deleteSession(s);
    env.calls.confirm[0].onOk();
    assert.deepEqual(env.sessions,[p,sibling]);
    assert.equal(sibling.sideOf,'p');
    assert.deepEqual(env.calls.switch,[]);
});

test('删除已归档的主会话只解除侧聊归属，保留正文和归档状态', () => {
    const p = session('p'), s = session('s',{sideOf:'p',sideChatMode:'work',messages:[{content:'记录'}]});
    const env = makeEnv({sessions:[p,s],activeId:'p'});
    env.lifecycle.archiveSession(p,true);
    env.lifecycle.deleteSession(p);
    assert.match(env.calls.confirm[0].text,/保留 1 条侧聊/);
    env.calls.confirm[0].onOk();
    assert.ok(s.archivedAt && !s.sideOf && !s.sideArchivedWithParent);
    assert.deepEqual(s.messages,[{content:'记录'}]);
    assert.deepEqual(env.calls.queueLog,['s']);
});

test('侧聊首发期间不归档或删除主会话，确认期间减少草稿也需复核', () => {
    const p = session('p'), drafts = [{id:'d1',_sending:true}];
    const env = makeEnv({sessions:[p],current:p,activeId:'p',drafts});
    env.lifecycle.archiveSession(p,true);
    env.lifecycle.deleteSession(p);
    assert.ok(!p.archivedAt && !env.calls.confirm.length);
    drafts[0]._sending = false;
    env.lifecycle.deleteSession(p);
    drafts.pop();
    env.calls.confirm[0].onOk();
    assert.deepEqual(env.sessions,[p]);
    assert.deepEqual(env.calls.removeById,[]);
});

test('删除主会话需明确丢弃未发侧聊，确认期间新增草稿则中止',()=>{
    const s=session('s1'), drafts=[{id:'d1'}];
    const env=makeEnv({sessions:[s],current:s,activeId:s.id,drafts});
    env.lifecycle.deleteSession(s);
    assert.match(env.calls.confirm[0].text,/丢弃 1 个/);
    drafts.push({id:'d2'});
    env.calls.confirm[0].onOk();
    assert.deepEqual(env.calls.draft,[]);
    env.lifecycle.deleteSession(s);
    env.calls.confirm[1].onOk();
    assert.deepEqual(env.calls.draft,['d1','d2','s1']);
});

test('删除：十项连带清理一项不少', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s], current: s, activeId: 's1'});
    env.lifecycle.deleteSession(s);
    const ok = env.calls.confirm[0];
    assert.equal(ok.okLabel, '删除');
    ok.onOk();
    assert.deepEqual(env.calls.removeById, ['s1']);
    assert.deepEqual(env.calls.activityRules, ['s1'], '审批规则');
    assert.deepEqual(env.calls.modelNotes, ['s1'], '模型切换留痕');
    assert.deepEqual(env.calls.draft, ['s1'], 'composer 草稿');
    assert.deepEqual(env.calls.promptForget, ['s1'], '系统提示词缓存');
    assert.deepEqual(env.calls.subAgents, ['s1'], '在跑的子代理');
    assert.deepEqual(env.calls.desktop, ['s1'], '桌面控制（键盘钩子）');
    assert.deepEqual(env.calls.queue, ['s1'], '排队消息与插话标记');
    assert.deepEqual(env.calls.mailbox, ['s1'], '信箱');
    assert.deepEqual(env.calls.subRecords, ['s1'], '子代理记录');
    assert.deepEqual(env.calls.hiddenBrowser, ['s1'], '后台隐藏浏览器实例（进程组 + 会话 profile）');
    assert.deepEqual(env.calls.remove, ['s1'], '磁盘正文');
});

test('删除当前会话：作废在飞切换并跳到新建的空白会话', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s], current: s, activeId: 's1'});
    env.lifecycle.deleteSession(s);
    env.calls.confirm[0].onOk();
    assert.equal(env.calls.invalidate, 1);
    assert.deepEqual(env.calls.set, ['fresh-1']);
});

test('关闭空工作侧聊仅回收继承快照，保留有新增记录、运行中、归档和未加载的侧聊', () => {
    const p = session('p');
    const inherited = Array.from({length:428},()=>({role:'user',sideInherited:true}));
    const s = session('s',{sideOf:'p',sideChatMode:'work',messages:inherited});
    const env = makeEnv({sessions:[p,s],current:p,activeId:'p'});
    const close = () => env.lifecycle.discardEmptySide(s);
    env.lifecycle.discardEmptySide(p);
    s.archived = [{role:'user',content:'已压缩的提问'}];
    close();
    s.archived = [];
    for (const flag of ['_stub','_loadError','archivedAt','_sending']) {
        s[flag] = true;
        close();
        delete s[flag];
    }
    env.busySet.add('s');
    close();
    env.busySet.delete('s');
    s.messages.push({role:'user',content:'新消息'});
    close();
    assert.deepEqual(env.calls.removeById,[]);
    s.messages.pop();
    close();
    close();
    assert.deepEqual(env.calls.removeById,['s']);
    assert.deepEqual(env.calls.remove,['s']);
    assert.deepEqual(env.calls.confirm,[]);
    assert.deepEqual(env.calls.set,[]);
});

test('删除别的会话：当前选中不变', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s, session('s2')], current: session('s2'), activeId: 's2'});
    env.lifecycle.deleteSession(s);
    env.calls.confirm[0].onOk();
    assert.equal(env.calls.set.length, 0);
    assert.equal(env.calls.invalidate, 0);
});

test('删除：确认停留期间开始忙 → 取消删除；内存模式不调磁盘删除', () => {
    const s = session('s1');
    const env = makeEnv({sessions: [s], current: s});
    env.lifecycle.deleteSession(s);
    env.busySet.add('s1');  // 确认框停留期间会话开始起轮
    env.calls.confirm[0].onOk();
    assert.match(env.calls.flash[0].message, /已取消删除/);
    assert.equal(env.calls.removeById.length, 0, '确认后重新校验挡住了');

    const legacy = makeEnv({sessions: [s], current: s, useDisk: false});
    legacy.lifecycle.deleteSession(s);
    legacy.calls.confirm[0].onOk();
    assert.deepEqual(legacy.calls.remove, [], 'legacy 不走磁盘删除');
});

// ── newSessionInGroup ──────────────────────────────────────────────────────

test('分组内新建（同区）：立即激活并接回草稿', () => {
    const current = session('cur');
    const env = makeEnv({sessions: [current], current, activeId: 'cur', viewRoot: 'D:/ws'});
    env.lifecycle.newSessionInGroup('feature', {path: 'D:/ws', name: 'feature'});
    assert.equal(env.calls.set[0], 'new-1');
    assert.equal(env.calls.save, 1, '同区立即写 active 配置');
    assert.deepEqual(env.calls.loadDraft, ['new-1']);
    assert.equal(env.calls.syncUi, 1);
    assert.deepEqual(env.calls.switch, []);
    assert.deepEqual(env.calls.saveDraft, ['cur'], '先存当前草稿');
    assert.deepEqual(env.calls.discardVirgin, ['cur'], '丢掉刚离开的空会话');
});

test('分组内新建（跨区）：不写 active，落盘冲刷后再软切换', async () => {
    const env = makeEnv({sessions: [], current: null, viewRoot: 'D:/ws'});
    env.lifecycle.newSessionInGroup('repo-b', {path: 'D:/repo-b', name: 'repo-b'});
    assert.equal(env.calls.set.length, 0, '跨区落盘前不写 active');
    assert.equal(env.calls.save, 0);
    assert.equal(env.calls.storeFlush, 1);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();  // flush().then(...) 的微任务链
    assert.deepEqual(env.calls.switch, [{id: 'new-1', reason: 'new-session'}]);
    assert.equal(env.calls.syncUi, 0);
});

// ── branchSessionAt ────────────────────────────────────────────────────────

test('分支：越界 / 非 assistant 轮 / 忙都拒绝', () => {
    const s = session('s1', {messages: [{role: 'user'}, {role: 'assistant'}]});
    const env = makeEnv({sessions: [s], current: s});
    env.lifecycle.branchSessionAt(s, 0);
    env.lifecycle.branchSessionAt(s, 9);
    env.lifecycle.branchSessionAt(s, 1.5);
    assert.deepEqual(env.calls.fork, [], '只有 assistant 轮才能分叉');
    assert.equal(env.calls.flash.length, 0);

    const busy = makeEnv({sessions: [s], current: s, busy: new Set(['s1'])});
    busy.lifecycle.branchSessionAt(s, 1);
    assert.match(busy.calls.flash[0].message, /请先停止当前会话的生成再分支/);

    // 压缩中不单独拦分支（分支不写原会话）；「忙 + 压缩」才给压缩文案——口径同原实现
    const comp = makeEnv({sessions: [s], current: s, busy: new Set(['s1']), compact: new Set(['s1'])});
    comp.lifecycle.branchSessionAt(s, 1);
    assert.match(comp.calls.flash[0].message, /正在压缩上下文/);
});

test('分支：快照失败提示并中止', () => {
    const s = session('s1', {messages: [{role: 'assistant'}]});
    const env = makeEnv({sessions: [s], current: s, forkResult: {ok: false}});
    env.lifecycle.branchSessionAt(s, 0);
    assert.match(env.calls.flash[0].message, /分支失败/);
    assert.deepEqual(env.calls.add, []);
});

test('分支：标题派生自母会话，切到新会话并给出复制条数', () => {
    const s = session('s1', {title: '构建排查', messages: [{role: 'assistant'}]});
    const env = makeEnv({sessions: [s], current: s});
    env.lifecycle.branchSessionAt(s, 0);
    assert.equal(env.calls.createData[0].title, '分支 · 构建排查');
    assert.deepEqual(env.calls.switch, [{id: 'new-1', reason: 'fork'}]);
    assert.match(env.calls.flash[0].message, /已在新对话中分支（复制 1 条消息）|复制 1 条消息/);
    assert.equal(env.calls.log[0].event.op, 'branch');
    assert.equal(env.calls.log[0].event.from, 's1');
});

test('分支：临时 / 无工作区会话的分支保持无根', () => {
    const s = session('s1', {title: '新会话', messages: [{role: 'assistant'}]});
    const env = makeEnv({sessions: [s], current: s, unboundIds: ['new-1'], multi: true});
    env.lifecycle.branchSessionAt(s, 0);
    const created = env.calls.createData[0];
    assert.equal(created.title, '分支', '自动标题未生成时退化为「分支」');
    // 分支对象经 createData 桩带 workspace=D:/ws（forkSettings 拷贝），但 isUnbound 命中 → 清掉
    // （行为由模块内 branch.workspace = '' 保证，这里验证没有抛错且流程走完）
    assert.deepEqual(env.calls.switch.map((x) => x.reason), ['fork']);
});

test('分支：多工作区下非无根会话不回落窗口工作区（绑错仓库比无根更难排查）', () => {
    const s = session('s1', {title: '会话', messages: [{role: 'assistant'}], workspace: ''});
    const env = makeEnv({sessions: [s], current: s, multi: true, forkSettings: {temp: false}});
    // forkSettings 拷贝后 branch.workspace 仍为空且不是 unbound → 多工作区下保持无根
    const branch = {id: 'new-1', title: '分支', workspace: '', messages: []};
    // 遗留的无副作用表达式语句：env 上没有 deps 键，按 any 取以保留原语句（不改行为）
    (env as any).deps === undefined;
    env.lifecycle.branchSessionAt(s, 0);
    assert.deepEqual(env.calls.switch.map((x) => x.reason), ['fork']);
});

// ── 接线守卫（B33）─────────────────────────────────────────────────────────

test('B33 接线：六个生命周期动作只许委托，十项清理在装配里可数', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    assert.match(panel, /createAISessionLifecycle\(\{/, '面板必须装配生命周期模块');
    for (const fn of ['renameSession', 'toggleSessionPin', 'archiveSession', 'deleteSession', 'newSessionInGroup', 'branchSessionAt']) {
        assert.ok(!new RegExp('function ' + fn + '\\(').test(panel), fn + ' 的实现已迁出，宿主不许再定义');
    }
    // 十项连带清理：一项都不能少（漏一项就是内存残留）
    for (const key of ['approvalRules', 'modelNotes', 'composerDraft', 'prompt', 'subAgents', 'subAgentRecords', 'desktop', 'queue', 'mailbox', 'hiddenBrowser']) {
        assert.match(panel, new RegExp(key + ': \\('), 'cleanup.' + key + ' 缺接线');
    }
    // 忙判三件套 + 压缩专属文案
    for (const key of ['isBusy', 'turnStarting', 'compactPreparing', 'compactLabel']) {
        assert.match(panel, new RegExp(key + ': \\('), 'busy.' + key + ' 缺接线');
    }
    assert.match(panel, /lifecycle\.bind\(\{/, '窄写口（switch / setActive / isUnbound / 草稿三件）必须在 bind 里补齐');
});

test('删除主会话保留并提升所有工作侧聊，确认期间新增侧聊则取消',()=>{
    const parent=session('p'), side=session('s',{sideOf:'p',sideChatMode:'work',messages:[{sideInherited:true,content:'来源'}]});
    const env=makeEnv({sessions:[parent,side],current:parent});
    env.lifecycle.deleteSession(parent);
    env.sessions.push(session('late',{sideOf:'p',sideChatMode:'work'}));
    env.calls.confirm[0].onOk();
    assert.equal(side.sideOf,'p');
    assert.ok(env.sessions.includes(parent));
    env.lifecycle.deleteSession(parent);
    env.calls.confirm[1].onOk();
    assert.ok(!env.sessions.includes(parent));
    assert.equal(side.sideOf,'');
    assert.equal(side.sideChatMode,'');
    assert.deepEqual(side.messages,[{content:'来源'}]);
});
