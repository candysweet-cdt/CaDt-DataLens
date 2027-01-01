// ai-model-actions.test.ts：模型切换动作与对话内留痕（B29）。
//
// 留痕的语义比行数重要：**切换只在下一条消息发出时生效，记录也在那一刻落一次**。
// 所以每条用例都同时看「配置写没写对」与「pending 表的合并 / 撤销 / 冲刷」。
//
// chip 渲染需要 document：这里给一个极简桩（只实现 createElement / append / dataset），
// 断言的是「元素内容与 tooltip」，不测 CSS。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createAIModelActions, createAIModelSwitchNotes} from '../../../src/ai/settings/ai-model-actions.ts';
import {configForModel, reasoningLevelInfo} from '../../../src/ai/core/ai-config-model.ts';
import {scopedReasoning} from '../../../src/ai/core/ai-session-reasoning.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

// document 桩只实现 createElement / append / dataset：被测代码只用这几处，
// 补全 Document 的 300+ 成员对断言毫无意义，故返回值按 any 处理。
function makeDoc(): any {
    return {
        createElement: (tag) => ({
            tagName: tag, className: '', textContent: '', innerHTML: '',
            dataset: {}, attrs: {}, children: [],
            append(...nodes) { this.children.push(...nodes); },
            setAttribute(key, value) { this.attrs[key] = value; },
        }),
    };
}

function makeSession(id, extra = {}): any {
    return {id, title: id, messages: [{role: 'user'}], profileId: 'a1', modelId: 'm1', ...extra};
}

// over 是逐用例覆盖桩，键集合按需增减；声明成 any 才不会把默认推断的 {} 当形状约束。
function makeConfig(): any {
    return {
        activeProfileId: 'a1',
        activeModelId: 'm1',
        profiles: [
            {
                id: 'a1', name: '账号一', provider: 'deepseek', lastModelId: 'm1',
                models: [
                    {id: 'm1', model: 'deepseek-chat', contextWindow: 128000},
                    {id: 'm2', model: 'deepseek-reasoner', contextWindow: 64000},
                ],
            },
            {
                id: 'a2', name: '账号二', provider: 'anthropic', lastModelId: 'x2',
                models: [
                    {id: 'x1', model: 'claude-sonnet', contextWindow: 200000},
                    {id: 'x2', model: 'claude-opus', contextWindow: 200000},
                ],
            },
        ],
    };
}

// over：逐用例覆盖桩（可只给 session），默认 {} 会让 over.xxx 全部报「不存在」。
function makeNotes(over: any = {}) {
    const flushed = [];
    const notes = createAIModelSwitchNotes({
        current: () => over.session || null,
        catalogMatch: () => null,
        appendNote: (session, note) => flushed.push({sessionId: session.id, note}),
    });
    return {notes, flushed};
}

// over：逐用例覆盖桩（config / session / el / isOpen），同上按 any 处理。
function makeActions(over: any = {}) {
    const calls = {window: [], windowGroup: '', remember: [], save: 0, persist: 0, profileSelect: 0, settingsPane: 0, composer: 0, modelList: 0, messages: [], stats: 0, ctxBanner: 0, closePicker: 0, flash: [], compact: [], record: []};
    const config = over.config || makeConfig();
    const session = over.session === undefined ? makeSession('s1') : over.session;
    const doc = makeDoc();
    const el = over.el === undefined ? {modelChip: doc.createElement('div')} : over.el;
    const deps = {
        el,
        config: () => config,
        catalogMatch: over.catalogMatch || (() => null),
        session: {
            current: () => session,
            persist: () => { calls.persist += 1; },
            isOpen: () => over.isOpen !== false,
        },
        applyWindowModel: (profileId, modelId) => {
            calls.window.push({profileId, modelId});
            config.activeProfileId = profileId;
            config.activeModelId = modelId;
        },
        applyWindowGroup: (groupId) => {
            calls.windowGroup = groupId;
            config.activeGroupId = groupId;
        },
        setGroupMember: (groupId, memberId) => {
            const group = (config.profileGroups || []).find((g) => g.id === groupId);
            if (group) group.currentMemberId = memberId;
        },
        rememberModel: (accountId, entryId) => {
            calls.remember.push({accountId, entryId});
            const account = config.profiles.find((p) => p.id === accountId);
            if (!account) return;
            // 模型归分组：组内成员记住的条目写分组的 lastModelId，散账号写自己的
            const gid = String(account.groupId || '');
            const group = gid ? (config.profileGroups || []).find((g) => g.id === gid) : null;
            if (group) group.lastModelId = entryId;
            else account.lastModelId = entryId;
        },
        saveConfig: () => { calls.save += 1; },
        notes: over.notes || {record: (...args) => calls.record.push(args), recordEffort: () => {}},
        maybeAutoCompact: (s) => calls.compact.push(s),
        ui: {
            profileSelect: () => { calls.profileSelect += 1; },
            settingsPane: () => { calls.settingsPane += 1; },
            composer: () => { calls.composer += 1; },
            modelList: () => { calls.modelList += 1; },
            messages: (keep) => calls.messages.push(keep),
            stats: () => { calls.stats += 1; },
            ctxBanner: () => { calls.ctxBanner += 1; },
            closePicker: () => { calls.closePicker += 1; },
            flash: (message, isError) => calls.flash.push({message, isError: !!isError}),
        },
    };
    return {mod: createAIModelActions(deps), deps, calls, config, session, el, doc};
}

// ── 账号分组的跟随语义 ─────────────────────────────────────────────────────

test('模型记录：账号缺条目时目录收到空模型名，仍可记留痕', () => {
    const session = makeSession('s1');
    const lookups: string[] = [];
    const notes = createAIModelSwitchNotes({current: () => session, appendNote: () => {},
        catalogMatch: id => { lookups.push(id); return null; }});
    const {config} = makeActions({session});
    notes.record(config.profiles[0], config.profiles[0].models[0], config.profiles[1], null);
    assert.deepEqual(lookups, ['']);
});

test('选中组内成员 = 用这个组：任何组都跟随组，散账号不跟随', () => {
    globalThis.document = makeDoc();
    // 轮换池（rotation 缺省 true）：会话跟随组，组内当前成员同步成该成员
    const pool = makeConfig();
    pool.profiles[0].groupId = 'g1';
    pool.profileGroups = [{id: 'g1', name: '池'}];
    const a = makeActions({config: pool});
    a.session.accountGroupId = 'stale';
    a.mod.switchProfile('a1');
    assert.equal(a.session.accountGroupId, 'g1', '轮换池：选组内成员即跟随整组');
    assert.equal(pool.activeGroupId, 'g1', '窗口默认外部选中的就是这个组');
    assert.equal(pool.profileGroups[0].currentMemberId, 'a1', '组内当前成员同步成该成员');

    // 纯分类组（rotation=false）：同样跟随组，只是不自动轮换（组内当前成员由用户手动选）
    const flat = makeConfig();
    flat.profiles[0].groupId = 'g1';
    flat.profileGroups = [{id: 'g1', name: '分类', rotation: false}];
    const b = makeActions({config: flat});
    b.session.accountGroupId = 'g1';
    b.mod.switchProfile('a1');
    assert.equal(b.session.accountGroupId, 'g1', '分类组：同样跟随组（不自动轮换）');

    // 散账号：清掉可能残留的跟随标记
    const solo = makeActions();
    solo.session.accountGroupId = 'g1';
    solo.mod.switchProfile('a1');
    assert.equal(solo.session.accountGroupId, '');
    assert.equal(solo.config.activeGroupId, '', '散账号：清外部组选中');
});

test('解耦：外部选中另一组不改本组组内当前成员', () => {
    globalThis.document = makeDoc();
    const cfg = makeConfig();
    cfg.profiles[0].groupId = 'g1';
    cfg.profiles[1].groupId = 'g2';
    cfg.profileGroups = [
        {id: 'g1', name: 'A 组', currentMemberId: 'a1'},
        {id: 'g2', name: 'B 组', currentMemberId: 'a2'},
    ];
    const env = makeActions({config: cfg});
    env.mod.switchProfile('a2'); // 外部选中 B 组
    assert.equal(cfg.activeGroupId, 'g2', '外部选中的组切到 B');
    assert.equal(cfg.profileGroups[0].currentMemberId, 'a1', 'A 组的组内当前成员不受外部选中影响');
    assert.equal(cfg.profileGroups[1].currentMemberId, 'a2', 'B 组当前成员保持不变');
});

test('模型归分组：切组内成员的条目走分组清单，分组记住条目写分组 lastModelId', () => {
    globalThis.document = makeDoc();
    const cfg = makeConfig();
    // 组内成员的 models[] 已清空（分组为真源），条目在分组清单里
    cfg.profiles[0].groupId = 'g1';
    cfg.profiles[0].models = [];
    cfg.profiles[0].lastModelId = '';
    cfg.profileGroups = [{
        id: 'g1', name: '池', currentMemberId: 'a1', lastModelId: 'gm2',
        models: [
            {id: 'gm1', model: 'group-model-1', contextWindow: 128000},
            {id: 'gm2', model: 'group-model-2', contextWindow: 128000},
        ],
    }];
    const env = makeActions({config: cfg});
    env.mod.switchProfile('a1');
    assert.equal(env.session.modelId, 'gm2', '切账号恢复分组记住的条目');
    assert.equal(env.config.activeModelId, 'gm2');
    env.mod.switchModel('a1', 'gm1');
    assert.equal(cfg.profileGroups[0].lastModelId, 'gm1', '记住的条目写分组，不写成员');
    assert.equal(cfg.profiles[0].lastModelId, '', '成员侧 lastModelId 不再写');
});

// ── 留痕 ───────────────────────────────────────────────────────────────────

test('留痕：一次切换记成「起点 → 终点」，带账号名与档位', () => {
    const session = makeSession('s1');
    const {notes, flushed} = makeNotes({session});
    const a1 = makeConfig().profiles[0];
    const a2 = makeConfig().profiles[1];
    notes.record(a1, a1.models[0], a2, a2.models[1]);
    assert.deepEqual(notes.pendingOf('s1'), {
        // Anthropic 默认没开 thinking，档位是「关」
        from: 'deepseek-chat', to: 'claude-opus', account: '账号二', effort: '关',
    });
    assert.equal(flushed.length, 0, '切换当下不落记录');
});

test('留痕：连续切换合并成「起点 → 最终」，切回起点则撤销', () => {
    const session = makeSession('s1');
    const {notes} = makeNotes({session});
    const cfg = makeConfig();
    const a1 = cfg.profiles[0];
    const a2 = cfg.profiles[1];
    notes.record(a1, a1.models[0], a2, a2.models[0]); // deepseek-chat → claude-sonnet
    notes.record(a2, a2.models[0], a2, a2.models[1]); // claude-sonnet → claude-opus
    assert.equal(notes.pendingOf('s1').from, 'deepseek-chat');
    assert.equal(notes.pendingOf('s1').to, 'claude-opus');

    // 切回起点：起点 → 起点没有信息量
    notes.record(a2, a2.models[1], a1, a1.models[0]);
    assert.equal(notes.pendingOf('s1'), null);
});

test('留痕：归档 / 读取失败 / 还没有消息的会话不记', () => {
    const a1 = makeConfig().profiles[0];
    const a2 = makeConfig().profiles[1];
    for (const extra of [{archivedAt: 1}, {_loadError: 'boom'}, {messages: []}]) {
        const session = makeSession('s1', extra);
        const {notes} = makeNotes({session});
        notes.record(a1, a1.models[0], a2, a2.models[0]);
        assert.equal(notes.pendingOf('s1'), null, JSON.stringify(extra));
    }
});

test('留痕：同名模型不记（换了账号但模型名一样，对话里没有可读变化）', () => {
    const session = makeSession('s1');
    const {notes} = makeNotes({session});
    // 只填被测字段的账号桩，不是完整 AISettingsProfile → 放宽
    const profile: any = {id: 'p', name: '账号', provider: 'x'};
    // 模型快照桩只给被测字段 model，不是完整 AISettingsModelEntry → 放宽实参
    notes.record(profile, {model: 'same'} as any, profile, {model: 'same'} as any);
    assert.equal(notes.pendingOf('s1'), null);
});

test('留痕：flush 恰好落一次，第二次返回 false（下一轮不重复）', () => {
    const session = makeSession('s1');
    const {notes, flushed} = makeNotes({session});
    const cfg = makeConfig();
    notes.record(cfg.profiles[0], cfg.profiles[0].models[0], cfg.profiles[1], cfg.profiles[1].models[0]);
    assert.equal(notes.flush(session), true);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].note.from, 'deepseek-chat');
    assert.equal(notes.flush(session), false, '同一轮不重复写');
    assert.equal(flushed.length, 1);
});

test('留痕：自主唤醒轮按上一轮实际模型补记（pending 漏挂时）', () => {
    const session = makeSession('s1', {messages: [
        {role: 'user', content: '你好'},
        {role: 'assistant', model: 'deepseek-chat'},
    ]});
    const {notes, flushed} = makeNotes({session});
    const cfg = makeConfig();
    const wake = {profile: cfg.profiles[0], entry: cfg.profiles[0].models[1], autonomous: true};
    assert.equal(notes.flush(session, wake), true, '计时器 / 后台终端唤醒也要落一条');
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].note.from, 'deepseek-chat', '起点取上一轮 assistant 实际用的模型');
    assert.equal(flushed[0].note.to, 'deepseek-reasoner');
    assert.equal(notes.flush(session, wake), false, '不重复写');
    assert.equal(flushed.length, 1);
});

test('留痕：唤醒轮模型没变、非唤醒轮都不补记', () => {
    const cfg = makeConfig();
    const same = makeSession('s1', {messages: [{role: 'assistant', model: 'deepseek-chat'}]});
    const sameEnv = makeNotes({session: same});
    assert.equal(sameEnv.notes.flush(same, {
        profile: cfg.profiles[0], entry: cfg.profiles[0].models[0], autonomous: true,
    }), false, '模型一致不制造噪音');
    assert.equal(sameEnv.flushed.length, 0);

    const manual = makeSession('s2', {messages: [{role: 'assistant', model: 'deepseek-chat'}]});
    const manualEnv = makeNotes({session: manual});
    assert.equal(manualEnv.notes.flush(manual, {
        profile: cfg.profiles[0], entry: cfg.profiles[0].models[1], autonomous: false,
    }), false, '用户手动发送仍走 pending，不在这里对账');
    assert.equal(manualEnv.flushed.length, 0);
});

test('留痕：pending 优先于唤醒对账，同轮只落一条', () => {
    const session = makeSession('s1', {messages: [{role: 'assistant', model: 'deepseek-chat'}]});
    const {notes, flushed} = makeNotes({session});
    const cfg = makeConfig();
    notes.record(cfg.profiles[0], cfg.profiles[0].models[0], cfg.profiles[1], cfg.profiles[1].models[0]);
    assert.equal(notes.flush(session, {
        profile: cfg.profiles[1], entry: cfg.profiles[1].models[1], autonomous: true,
    }), true);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].note.to, 'claude-sonnet', '显式的「起点 → 终点」不被自动对账覆盖');
});

test('留痕：discard 丢掉挂起记录（丢空会话 / 删除 / 清空）', () => {
    const session = makeSession('s1');
    const {notes} = makeNotes({session});
    const cfg = makeConfig();
    notes.record(cfg.profiles[0], cfg.profiles[0].models[0], cfg.profiles[1], cfg.profiles[1].models[0]);
    notes.discard('s1');
    assert.equal(notes.pendingOf('s1'), null);
    assert.equal(notes.flush(session), false);
});

test('留痕：按会话 id 隔离，A 的切换不会被 B 冲掉', () => {
    const a = makeSession('s1');
    const b = makeSession('s2', {profileId: 'a2', modelId: 'x1'});
    const {notes} = makeNotes({session: a});
    const cfg = makeConfig();
    notes.record(cfg.profiles[0], cfg.profiles[0].models[0], cfg.profiles[1], cfg.profiles[1].models[0]);
    assert.ok(notes.pendingOf('s1'));
    assert.equal(notes.pendingOf('s2'), null);
});

// ── 切换动作 ───────────────────────────────────────────────────────────────

test('切账号：窗口默认与当前会话一起写，其他会话保持自己的选择', () => {
    globalThis.document = makeDoc();
    const current = makeSession('s1');
    const other = makeSession('s2', {profileId: 'a1', modelId: 'm2'});
    const {mod, calls, config} = makeActions({session: current});
    mod.switchProfile('a2');
    assert.deepEqual(calls.window, [{profileId: 'a2', modelId: 'x2'}], '窗口默认跟到新账号记住的条目');
    assert.equal(config.activeProfileId, 'a2');
    assert.equal(current.profileId, 'a2', '当前会话被 pin');
    assert.equal(current.modelId, 'x2');
    assert.equal(other.profileId, 'a1', '其他会话不动');
    assert.equal(other.modelId, 'm2');
    assert.equal(calls.save, 1);
    assert.deepEqual(calls.messages, []);
    assert.equal(calls.record.length, 1, '留痕一次');
    assert.equal(calls.closePicker, 1);
});

test('切账号：账号不存在时静默返回，不写配置', () => {
    const {mod, calls} = makeActions();
    mod.switchProfile('missing');
    assert.equal(calls.window.length, 0);
    assert.equal(calls.save, 0);
});

test('切子账户：会话 pin 真正切到该成员 + 组默认同步 + 重画 chip + 不关弹层', () => {
    globalThis.document = makeDoc();
    // 组内两成员，模型归分组（成员 models[] 空，条目在分组清单里）
    const cfg = makeConfig();
    cfg.profiles[0].groupId = 'g1';
    cfg.profiles[0].models = [];
    cfg.profiles[1].id = 'a2';
    cfg.profiles[1].groupId = 'g1';
    cfg.profiles[1].models = [];
    cfg.profileGroups = [{
        id: 'g1', name: '池', currentMemberId: 'a1',
        models: [{id: 'gm1', model: 'group-model-1', contextWindow: 128000}],
    }];
    // 会话已 pin 在 a1，modelId = gm1（分组条目）
    const session = makeSession('s1', {profileId: 'a1', modelId: 'gm1'});
    session.accountGroupId = 'g1';
    const {mod, calls, el} = makeActions({config: cfg, session});

    mod.switchGroupMember('g1', 'a2');

    assert.equal(session.profileId, 'a2', '会话 pin 切到成员 a2（这才真正生效）');
    assert.equal(session.accountGroupId, 'g1', '仍跟随组');
    assert.equal(session.modelId, 'gm1', '模型条目按原 modelId 在分组清单里对齐');
    assert.equal(cfg.profileGroups[0].currentMemberId, 'a2', '组默认成员同步成 a2');
    assert.equal(calls.save, 1, '配置落盘一次');
    assert.equal(calls.closePicker, 0, '弹层不关（原地重画圆环）');
    // chip 重画：模型名来自分组条目
    assert.ok(el.modelChip.children.some((n) => n.textContent === 'group-model-1'), 'chip 已重画到新成员');
});

test('切子账户：成员不存在时静默忽略，不写会话 pin', () => {
    globalThis.document = makeDoc();
    const cfg = makeConfig();
    cfg.profiles[0].groupId = 'g1';
    cfg.profileGroups = [{id: 'g1', name: '池', currentMemberId: 'a1'}];
    const session = makeSession('s1', {profileId: 'a1', modelId: 'm1'});
    session.accountGroupId = 'g1';
    const {mod, calls} = makeActions({config: cfg, session});
    mod.switchGroupMember('g1', 'missing');
    assert.equal(session.profileId, 'a1', '会话 pin 不动');
    assert.equal(calls.save, 0, '不落盘');
});

test('切模型：写窗口默认 + 账号记忆，并给用户一句确认', () => {
    globalThis.document = makeDoc();
    const {mod, calls, config, session} = makeActions();
    mod.switchModel('a1', 'm2');
    assert.deepEqual(calls.window, [{profileId: 'a1', modelId: 'm2'}]);
    assert.deepEqual(calls.remember, [{accountId: 'a1', entryId: 'm2'}]);
    assert.equal(config.profiles[0].lastModelId, 'm2', '账号记住这个条目');
    assert.equal(session.modelId, 'm2');
    assert.deepEqual(calls.messages, []);
    assert.equal(calls.composer, 1);
    assert.equal(calls.modelList, 1, '选择器列表同步刷新');
    assert.match(calls.flash[0].message, /已切换模型：deepseek-reasoner/);
});

test('切模型：条目不存在时不写任何状态', () => {
    const {mod, calls, config} = makeActions();
    mod.switchModel('a1', 'missing');
    assert.equal(calls.window.length, 0);
    assert.equal(calls.save, 0);
    assert.equal(config.activeModelId, 'm1');
});

// ── 推理档与上下文上限 ─────────────────────────────────────────────────────

test('推理档：写会话级覆盖，不变更共享模型条目', () => {
    globalThis.document = makeDoc();
    const {mod, calls, session, config} = makeActions();
    const profile = config.profiles[0];
    const entry = profile.models[0];
    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.deepEqual(session.reasoningOverride, {profileId: 'a1', modelId: 'm1', level: 'high'});
    assert.equal(entry.reasoningEffort, undefined, '共享模型条目不动（其他会话不受影响）');
    assert.equal(calls.save, 0, '不写 ai-config.json（不会跨窗口广播）');
    assert.equal(calls.persist, 1, '只随当前会话持久化');
    assert.equal(calls.flash.length, 0);
    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.equal(calls.flash.length, 0, '重复选择不提示');
    mod.setReasoningLevelFor(profile, entry, 'medium');
    assert.equal(session.reasoningOverride.level, 'medium');
    mod.setReasoningLevelFor(profile, entry, 'bogus');
    assert.equal(session.reasoningOverride.level, 'medium', '非法档位保留原覆盖，不悄悄清成全默认');
    assert.equal(calls.persist, 2);
    assert.equal(calls.flash.length, 1);
    assert.equal(calls.flash[0].isError, true);
    assert.match(calls.flash[0].message, /不支持该思考强度/);
    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.equal(session.reasoningOverride.level, 'high');
    assert.equal(calls.persist, 3);
    mod.setReasoningLevelFor(profile, entry, '');
    assert.equal(session.reasoningOverride, undefined, '空串 = 跟随模型设置');
    assert.equal(calls.flash.length, 1);
    assert.equal(calls.persist, 4);
    mod.setReasoningLevelFor(profile, entry, '');
    assert.equal(calls.persist, 4, '本来就没有覆盖时不再多写一次');
    assert.equal(calls.flash.length, 1);
});

test('同模型调整思考强度合并留痕，切回原档或换模型则取消', () => {
    globalThis.document = makeDoc();
    const {notes, flushed} = makeNotes();
    const {mod, session, config} = makeActions({notes});
    const profile = config.profiles[0];
    const entry = profile.models[0];
    const set = level => mod.setReasoningLevelFor(profile, entry, level);
    set('medium');
    set('high');
    assert.equal(notes.flush(session, {profile, entry}), true);
    assert.deepEqual([flushed[0].note.from, flushed[0].note.to, flushed[0].note.effortOnly], ['自动', '高', true]);
    set('medium');
    set('high');
    assert.equal(notes.flush(session, {profile, entry}), false);
    set('');
    assert.equal(notes.flush(session, {profile, entry: profile.models[1]}), false);
});

test('推理档：没有当前会话时什么都不写', () => {
    globalThis.document = makeDoc();
    const {mod, calls, config} = makeActions({session: null});
    const profile = config.profiles[0];
    mod.setReasoningLevelFor(profile, profile.models[0], 'high');
    assert.equal(profile.models[0].reasoningEffort, undefined);
    assert.equal(calls.save, 0);
    assert.equal(calls.persist, 0);
});

test('推理档：会话绑定的模型已失效（选择器给回落值）时拒绝写覆盖并提示重新选择', () => {
    globalThis.document = makeDoc();
    for (const stale of [{profileId: 'gone', modelId: 'm1'}, {profileId: 'a1', modelId: 'nope'}]) {
        const session = makeSession('s1', stale);
        const {mod, calls, config} = makeActions({session});
        const profile = config.profiles[0];
        mod.setReasoningLevelFor(profile, profile.models[0], 'high');
        assert.equal(session.reasoningOverride, undefined, '回落值不得成为覆盖键：' + JSON.stringify(stale));
        assert.equal(calls.persist, 0);
        assert.equal(calls.flash.length, 1);
        assert.equal(calls.flash[0].isError, true);
        assert.match(calls.flash[0].message, /重新选择模型/);
    }
});

test('推理档：旧会话只有账号没有条目时先 pin 到本次选择再写覆盖', () => {
    globalThis.document = makeDoc();
    const session = makeSession('s1', {profileId: 'a1', modelId: ''});
    const {mod, config} = makeActions({session});
    const profile = config.profiles[0];
    mod.setReasoningLevelFor(profile, profile.models[0], 'medium');
    assert.equal(session.modelId, 'm1', '覆盖要键在会话真正绑定的条目上，否则首次发送会被 pin 清掉');
    assert.deepEqual(session.reasoningOverride, {profileId: 'a1', modelId: 'm1', level: 'medium'});
});

test('推理档：openai 预设与自定义 JSON 模式按各自档位校验（非法档位保留原覆盖并报错）', () => {
    globalThis.document = makeDoc();
    const {mod, calls, session} = makeActions();
    const profile = makeConfig().profiles[0];
    const entry = profile.models[0];
    entry.reasoningMode = 'openai';
    mod.setReasoningLevelFor(profile, entry, 'minimal');
    assert.equal(session.reasoningOverride.level, 'minimal');
    mod.setReasoningLevelFor(profile, entry, 'xhigh');
    assert.equal(session.reasoningOverride.level, 'xhigh');
    mod.setReasoningLevelFor(profile, entry, 'deep');
    assert.equal(session.reasoningOverride.level, 'xhigh', 'openai 模式不接受自定义档位，原覆盖保留');
    assert.match(calls.flash.at(-1).message, /不支持该思考强度/);
    entry.reasoningMode = 'custom';
    entry.reasoningCustom = JSON.stringify({levels: [{id: 'deep', label: '深'}, {id: 'fast', label: '快'}]});
    mod.setReasoningLevelFor(profile, entry, 'deep');
    assert.equal(session.reasoningOverride.level, 'deep');
    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.equal(session.reasoningOverride.level, 'deep', '自定义模式只接受 JSON 声明的档位，原覆盖保留');
});

test('推理档：v2 未知能力模型写入覆盖后 scoped 解析不抛错、菜单仍含所选档', () => {
    globalThis.document = makeDoc();
    const source = {version: 2 as const, revision: 1, protocol: 'openai' as const, control: {off: 'forbidden'}};
    const config = makeConfig();
    const profile = config.profiles[0];
    profile.provider = 'openai';
    const entry = profile.models[0];
    entry.model = 'some-private-model';
    const {mod, session} = makeActions({config, catalogMatch: () => source});
    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.equal(session.reasoningOverride.level, 'high');
    const effective = scopedReasoning(session, profile, entry, source, true);
    const info = reasoningLevelInfo(profile, effective, source);
    assert.equal(info.value, 'high');
    assert.ok(info.options.some(([key]) => key === 'high'), '菜单要含会话覆盖选中的档位');
    // 能力未知模型原本的手动档位（族默认之外）在写覆盖后也仍留在菜单里
    entry.reasoningEffort = 'minimal';
    const entryInfo = reasoningLevelInfo(profile, {model: entry.model, reasoningEffort: 'minimal', thinkingIntent: 'on'}, source);
    assert.equal(entryInfo.value, 'minimal');
    assert.ok(entryInfo.options.some(([key]) => key === 'minimal'));
});

test('推理档：会话覆盖在请求侧盖过条目残留的旧 thinkingIntent', () => {
    globalThis.document = makeDoc();
    const source = {version: 2 as const, revision: 1, protocol: 'openai', control: {effort: ['low', 'high'], off: 'thinking.disabled'}};
    const config = makeConfig();
    const profile = config.profiles[0];
    const entry = profile.models[0];
    // 复现：导入/手改配置留着 thinkingIntent:'off'，即使选了 high 也会被旧意图盖成关
    entry.reasoningEffort = 'high';
    entry.thinkingIntent = 'off';
    const {mod, session} = makeActions({config, catalogMatch: () => source});
    const account = {provider: 'openai', baseURL: '', apiKey: ''};
    assert.equal(configForModel(account, entry, undefined, source).catalogOffRequested, true, '旧意图优先（问题复现）');
    const effective = () => scopedReasoning(session, profile, entry, source, true);

    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.equal(effective().thinkingIntent, 'on', '具体档位 → on');
    const cfgHigh = configForModel(account, effective(), undefined, source);
    assert.equal(cfgHigh.reasoningEffort, 'high');
    assert.equal(cfgHigh.catalogOffRequested, false, '新档位不再被旧意图覆盖');

    mod.setReasoningLevelFor(profile, entry, 'none');
    assert.equal(effective().thinkingIntent, 'off', '关 → off');
    assert.equal(configForModel(account, effective(), undefined, source).catalogOffRequested, true);

    mod.setReasoningLevelFor(profile, entry, 'auto');
    assert.equal(effective().thinkingIntent, 'auto', '自动 → auto');
    const cfgAuto = configForModel(account, effective(), undefined, source);
    assert.equal(cfgAuto.catalogOffRequested, false);
    assert.equal(cfgAuto.reasoningEffort, '');
    assert.equal(entry.thinkingIntent, 'off', '共享条目自始至终没被改');
});

test('设置对话框写回同样同步 thinkingIntent（reasoning / thinking / mode 三处）', () => {
    const dialogSrc = readFileSync(new URL('../../../src/ai/settings/ai-settings-dialog.ts', import.meta.url), 'utf8');
    assert.match(dialogSrc, /entry\.thinkingIntent = selected === 'none' \|\| selected === 'off' \? 'off'/, '档位下拉写回 sync thinkingIntent');
    assert.match(dialogSrc, /entry\.thinkingIntent = entry\.thinking \? 'on' : 'off'/, '思考开关写回 sync thinkingIntent');
    assert.match(dialogSrc, /entry\.reasoningEffort = '';\s*\n\s*entry\.thinkingIntent = 'auto';/, '切模式回到自动时清旧意图');
});

test('推理档：Anthropic off 关思考，low / high 换算预算（会话覆盖就地生效，不改条目）', () => {
    globalThis.document = makeDoc();
    const session = makeSession('s1', {profileId: 'a2', modelId: 'x1'});
    const {mod, config} = makeActions({session});
    const profile = config.profiles[1];
    const entry = profile.models[0];
    mod.setReasoningLevelFor(profile, entry, 'off');
    assert.deepEqual(session.reasoningOverride, {profileId: 'a2', modelId: 'x1', level: 'none'}, 'off 规整成 none');
    assert.equal(scopedReasoning(session, profile, entry, null, true).thinking, false);
    mod.setReasoningLevelFor(profile, entry, 'low');
    const low = scopedReasoning(session, profile, entry, null, true);
    assert.equal(low.thinking, true);
    assert.equal(low.thinkingBudget, 1024);
    mod.setReasoningLevelFor(profile, entry, 'high');
    assert.equal(scopedReasoning(session, profile, entry, null, true).thinkingBudget, 16000);
    assert.equal(entry.thinkingBudget, undefined, '共享条目自始至终没被改');
});

test('上下文上限：写入会话并持久化，低于窗口时提示并尝试压缩', () => {
    globalThis.document = makeDoc();
    const {mod, calls, session} = makeActions();
    mod.applyCtxLimit(32000);
    assert.equal(session.ctxLimit, 32000);
    assert.equal(calls.stats, 1);
    assert.equal(calls.ctxBanner, 1);
    assert.match(calls.flash[0].message, /本次会话上下文上限/);
    assert.equal(calls.compact.length, 1, '调低上限当场尝试压缩');
});

test('上下文上限：0 恢复默认，不触发压缩', () => {
    globalThis.document = makeDoc();
    const {mod, calls, session} = makeActions();
    mod.applyCtxLimit(0);
    assert.equal(session.ctxLimit, 0);
    assert.match(calls.flash[0].message, /默认/);
    assert.equal(calls.compact.length, 0);
});

test('上下文上限：没有当前会话时什么都不做', () => {
    const {mod, calls} = makeActions({session: null});
    mod.applyCtxLimit(32000);
    assert.equal(calls.flash.length, 0);
});

// ── chip 渲染 ──────────────────────────────────────────────────────────────

test('chip：未选模型显示「选择模型」', () => {
    globalThis.document = makeDoc();
    const env = makeActions({config: {activeProfileId: '', activeModelId: '', profiles: []}, session: null});
    env.mod.renderModelChip();
    assert.equal(env.el.modelChip.textContent, '选择模型');
});

test('chip：显示模型名 / 档位 / 上下文上限徽标与 tooltip', () => {
    globalThis.document = makeDoc();
    const session = makeSession('s1', {ctxLimit: 32000});
    const {mod, el} = makeActions({session});
    mod.renderModelChip();
    const chip = el.modelChip;
    const texts = chip.children.map((n) => n.textContent);
    assert.ok(texts.includes('deepseek-chat'), '模型名');
    assert.ok(texts.includes('自动'), '推理档位（deepseek 未设 reasoningEffort → 默认自动）');
    assert.equal(chip.dataset.tip, '模型：deepseek-chat · 自动');
    assert.equal(chip.attrs['aria-label'], chip.dataset.tip, '窄档只显示图标时靠 aria-label 兜底');
});

// ── 接线守卫（B29）─────────────────────────────────────────────────────────

const PANEL = new URL('../../../src/ai/ai-panel.ts', import.meta.url);

test('B29 接线：面板不再持留痕表，五个入口全是薄转发', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(PANEL, 'utf8'));
    assert.ok(!/\bpendingModelSwitches\b/.test(panel), '留痕表必须只由 notes 工厂持有');
    assert.ok(!/function recordModelSwitch/.test(panel), 'record 实现已迁出');
    const selection = stripTypes(readFileSync(new URL('../../../src/ai/settings/ai-model-selection.ts', import.meta.url), 'utf8'));
    assert.match(panel, /createAIModelSelection\(\{/);
    assert.match(selection, /createAIModelSwitchNotes\(\{/, '面板必须装配留痕工厂');
    assert.match(selection, /createAIModelActions\(\{/, '面板必须装配动作工厂');
    assert.match(selection, /return modelNotes\.flush\(session, profile \?/, '起轮 flush 走 notes（唤醒轮带 profile/entry 对账）');
    assert.match(panel, /modelNotes\.discard\(session\.id\);/, '丢空会话 / 删除 / 清空走 discard');
    for (const fn of ['renderModelChip', 'switchProfile', 'switchModel', 'setReasoningLevelFor', 'applyCtxLimit']) {
        assert.match(panel, new RegExp('function ' + fn + '\\([^)]*\\) \\{\\s*\\n\\s*return modelActions\\.' + fn + '\\('),
            fn + ' 必须保留 hoisted 薄转发（更早的端口字面量按名取值）');
    }
    assert.match(panel, /modelSwitchNote: \(x, p, e, auto\) => flushModelSwitchNote\(x, p, e, auto\)/, '起轮侧端口仍在，并传唤醒标记');
});

test('模型能力窗口相同，切到较小默认档时也复核会话预算', () => {
    const session = makeSession('s1');
    const {mod, calls, config} = makeActions({session});
    Object.assign(config.profiles[0].models[1], {contextWindow: 128000, defaultCtxLimit: 64000});
    mod.switchModel('a1', 'm2');
    assert.deepEqual(calls.compact, [session]);
});

test('切换小窗口模型触发目标会话预算复核，切回大窗口不触发', () => {
    const session = makeSession('s1');
    const {mod, calls} = makeActions({session});
    mod.switchModel('a1', 'm2');
    assert.deepEqual(calls.compact, [session]);
    mod.switchModel('a1', 'm1');
    assert.equal(calls.compact.length, 1);
});
