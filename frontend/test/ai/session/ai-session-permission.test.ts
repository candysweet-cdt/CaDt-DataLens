// ai-session-permission.test.ts —— 权限档 / 计划模式唯一写口的行为与接线（B37）。
//
// 来历：`session.scope` 有 5 个写入口、`updateScopeUI` 有 15 个调用点，二者靠调用方记忆
// 对齐；桌面控制有跨窗频道，scope / planMode 没有——定时任务把当前会话从 read 抬到 full
// 时没有任何东西通知面板。这里锁两件事：
//   ① 写口只在值真变化时落盘并通知，非法档位拒绝；
//   ② 三个跨模块写点（面板 / 定时任务 / 后台新建）都走同一个写口，不再直接赋值。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createAISessionPermission} from '../../../src/ai/session/ai-session-permission.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../../src/ai/ai-panel.ts'));
const schedule = read('../../../src/ai/settings/ai-schedule.ts');
const createCommand = read('../../../src/ai/session/ai-session-create-command.ts');

function makeEnv() {
    const calls = {persist: 0, changes: []};
    const permission = createAISessionPermission({persist: () => { calls.persist += 1; }});
    permission.onChange((change) => calls.changes.push(change));
    return {permission, calls};
}

test('写权限档：值变了才落盘并通知，通知带 origin', () => {
    const {permission, calls} = makeEnv();
    const session = {id: 's1', scope: 'read'};
    assert.equal(permission.setScope(session, 'edit'), true);
    assert.equal(session.scope, 'edit');
    assert.equal(calls.persist, 1);
    assert.deepEqual(calls.changes, [{sessionId: 's1', kind: 'scope', origin: 'external'}]);

    assert.equal(permission.setScope(session, 'edit'), false, '同值不写');
    assert.equal(calls.persist, 1, '同值不该再落盘');
    assert.equal(calls.changes.length, 1);
});

test('写权限档：面板来源带 origin=panel（它自己同步刷 UI，不靠订阅）', () => {
    const {permission, calls} = makeEnv();
    const session = {id: 's1', scope: 'read'};
    permission.setScope(session, 'full', 'panel');
    assert.equal(calls.changes[0].origin, 'panel');
});

test('非法档位拒绝：宁可保持原值，也不静默升/降档', () => {
    const {permission, calls} = makeEnv();
    const session = {id: 's1', scope: 'read'};
    assert.equal(permission.setScope(session, 'god'), false);
    assert.equal(session.scope, 'read');
    assert.equal(calls.persist, 0);
    assert.equal(calls.changes.length, 0);
});

test('空会话 / 无 id 一律不写', () => {
    const {permission, calls} = makeEnv();
    assert.equal(permission.setScope(null, 'full'), false);
    assert.equal(permission.setScope({}, 'full'), false);
    assert.equal(permission.setPlanMode(null, true), false);
    assert.equal(calls.persist, 0);
});

test('写计划模式：布尔归一 + 同值不写', () => {
    const {permission, calls} = makeEnv();
    const session = {id: 's1', planMode: false};
    assert.equal(permission.setPlanMode(session, 1), true);
    assert.equal(session.planMode, true);
    assert.deepEqual(calls.changes, [{sessionId: 's1', kind: 'plan', origin: 'external'}]);
    assert.equal(permission.setPlanMode(session, true), false);
    assert.equal(calls.persist, 1);
});

test('订阅者异常不影响写本身，其他订阅者照常收到', () => {
    const {permission} = makeEnv();
    const seen = [];
    permission.onChange(() => { throw new Error('ui-boom'); });
    permission.onChange((change) => seen.push(change.kind));
    const session = {id: 's1', scope: 'read'};
    assert.equal(permission.setScope(session, 'auto'), true);
    assert.equal(session.scope, 'auto', '写不能被订阅者异常回滚');
    assert.deepEqual(seen, ['scope']);
});

test('取消订阅后不再收到；取消是幂等的', () => {
    const {permission, calls} = makeEnv();
    const extra = [];
    const off = permission.onChange((change) => extra.push(change));
    const before = permission.listenerCount();
    off();
    off();
    assert.equal(permission.listenerCount(), before - 1);
    permission.setScope({id: 's1', scope: 'read'}, 'full');
    assert.deepEqual(extra, []);
    assert.equal(calls.changes.length, 1, '内置订阅者仍在');
});

// ---- 接线：三个写点都必须走唯一写口 ----

test('接线：面板构造并订阅写口，自己的两处写入带 panel 来源', () => {
    assert.match(panel, /createAISessionPermission\(\{persist: \(\) => persistSessions\(\)\}\)/);
    assert.match(panel, /permissionState\.onChange\(/, '面板必须订阅跨模块改档');
    assert.match(panel, /change\.origin === 'panel'/, '面板自己的写入已同步刷新，订阅里要跳过');
    // B39：面板自己的两处写入改由端口透传（动作体搬进模块），字面量 'panel' 落到模块里——
    // 两处都要钉住，否则「来源」会悄悄退成 external。
    assert.match(panel, /setScope: \(session, scope, origin\) => permissionState\.setScope\(session, scope, origin\)/);
    assert.match(panel, /setPlanMode: \(session, on, origin\) => permissionState\.setPlanMode\(session, on, origin\)/);
    const actions = read('../../../src/ai/session/ai-session-permission-actions.ts');
    assert.match(actions, /deps\.permission\.setScope\(session, scope, 'panel'\)/);
    assert.match(actions, /deps\.permission\.setPlanMode\(session, on, 'panel'\)/);
});

test('接线：面板不直接写 desktopEnabled，三条通道都走同一个写口', () => {
    // B46：这块和 scope 是孪生标志——B37 收了 scope，却漏了工具通道里的桌面开关直写。
    assert.doesNotMatch(panel, /\.desktopEnabled\s*=(?!=)/, '面板不许直写：绕过落盘 / 跨窗广播 / 胶囊刷新');
    const actions = read('../../../src/ai/session/ai-session-permission-actions.ts');
    assert.equal((actions.match(/\.desktopEnabled\s*=(?!=)/g) || []).length, 2, '写口模块里只该有开 / 关两处');
    // 工具通道（request_desktop_control）必须走唯一写口，且不重复弹提示
    assert.match(panel, /permissionActions\.setDesktopControlEnabled\(session, true, \{skipConfirm: true, announce: false\}\)/);
});

test('接线：定时任务与后台新建不再直接写 session.scope', () => {
    assert.doesNotMatch(schedule, /session\.scope\s*=(?!=)/, '定时任务改档必须经 setSessionScope');
    assert.match(schedule, /ctx\.writeScope\(session, effectiveScope\)/);
    assert.doesNotMatch(createCommand, /session\.scope\s*=(?!=)/, '后台新建改档必须经 writeScope');
    assert.match(createCommand, /deps\.writeScope\(session, appliedScope\)/);
});

test('写配图档位：只对聊天会话、非法档位拒绝、值变了才落盘并通知（kind=visual）', () => {
    const {permission, calls} = makeEnv();
    const chat: any = {id: 'c1', mode: 'chat', visualMode: 'rich'};
    assert.equal(permission.setVisualMode(chat, 'normal'), true);
    assert.equal(chat.visualMode, 'normal');
    assert.equal(calls.persist, 1);
    assert.deepEqual(calls.changes, [{sessionId: 'c1', kind: 'visual', origin: 'external'}]);
    assert.equal(permission.setVisualMode(chat, 'normal'), false, '同值不写');
    assert.equal(calls.persist, 1, '同值不该再落盘');
    // 非法档位：拒绝且不改动原值（不静默回落到别的档）
    assert.equal(permission.setVisualMode(chat, 'many'), false);
    assert.equal(chat.visualMode, 'normal');
    // 非聊天会话：拒绝，且不给它挂上这个字段
    const work: any = {id: 'w1', mode: 'work'};
    assert.equal(permission.setVisualMode(work, 'off'), false);
    assert.equal('visualMode' in work, false);
    assert.equal(calls.changes.length, 1, '被拒的写入不通知');
    // 面板来源带 origin=panel（它自己同步刷 UI，不靠订阅）
    assert.equal(permission.setVisualMode(chat, 'off', 'panel'), true);
    assert.deepEqual(calls.changes[1], {sessionId: 'c1', kind: 'visual', origin: 'panel'});
});
