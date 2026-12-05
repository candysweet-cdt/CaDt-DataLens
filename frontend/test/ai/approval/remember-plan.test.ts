// remember-plan.test.ts —— 审批「记住」策略的行为测试。
//
// 这些断言对应的是安全策略，不是实现细节。每一条背后都有实际后果：
//   · 危险命令被「记住」= 下次同样的破坏性操作不再问人；
//   · 删除被「记住」= 授权写变成了授权删；
//   · 动作审批的记住写到全局 = 换会话后仍然免问。
// 所以每条都测**反例**：不该落规则的时候必须一条都不落。

import test from 'node:test';
import assert from 'node:assert/strict';
import {planRemember} from '../../../src/ai/approval/remember-plan.ts';

/** 命令类审批的常用基线。 */
// over 与返回值按 any：各用例往基线里塞的键（remember / singleUse / dangerous …）以及
// planRemember 返回的 actions 联合成员远超「必填子集」，逐键收窄只换来噪音，断言一字不改。
function cmd(over: any = {}): any {
    return {
        kind: 'command', approved: true, command: 'git status', cwd: '/w', hasSession: true, ...over,
    };
}

// ---------- 命令类 ----------

test('命令：点「仅这次」时一条规则都不落', () => {
    const plan = planRemember(cmd({remember: ''}));
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.remember, '');
});

test('命令：危险命令勾了「本项目」也不落长期规则（单次确认压过一切）', () => {
    const plan = planRemember(cmd({
        singleUse: true,
        remember: {family: true, exact: true, projectFamily: true},
    }));
    assert.deepEqual(plan.actions, [], '危险命令只执行这一次，不许留下任何免问通道');
    assert.equal(plan.remember, '');
});

test('命令：dangerous 与 singleUse 各自都能独立拦住', () => {
    assert.deepEqual(planRemember(cmd({dangerous: true, remember: {exact: true}})).actions, []);
    assert.deepEqual(planRemember(cmd({singleUse: true, remember: {exact: true}})).actions, []);
});

test('命令：未批准时无动作（拒绝不该产生任何授权）', () => {
    const plan = planRemember(cmd({approved: false, remember: {family: true, exact: true}}));
    assert.deepEqual(plan.actions, []);
});

test('命令：勾「同类」落 family 规则，remember 回填 family', () => {
    const plan = planRemember(cmd({command: 'git status', remember: {family: true}}));
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0].scope, 'session');
    assert.equal(plan.actions[0].target, 'command');
    assert.equal(plan.actions[0].mode, 'family');
    assert.equal(plan.actions[0].cwd, '/w');
    assert.equal(plan.remember, 'family');
});

test('命令：family 与 exact 同时勾时 family 优先（else-if 语义，不得两条都落）', () => {
    const plan: any = planRemember(cmd({remember: {family: true, exact: true}}));
    assert.equal(plan.actions.length, 1, '只能落一条会话规则');
    assert.equal(plan.actions[0].mode, 'family');
});

test('命令：只勾「完全相同」落 exact 规则，remember 回填 session', () => {
    const plan: any = planRemember(cmd({command: 'npm run build', remember: {exact: true}}));
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0].mode, 'exact');
    assert.equal(plan.actions[0].command, 'npm run build');
    assert.equal(plan.remember, 'session');
});

test('命令：项目级记住是**独立判断**，可与会话级同时落', () => {
    const plan: any = planRemember(cmd({remember: {family: true, projectFamily: true}}));
    assert.equal(plan.actions.length, 2);
    assert.equal(plan.actions[0].scope, 'session');
    assert.equal(plan.actions[1].scope, 'project');
    assert.match(plan.actions[1].signature, /:\*$/, '项目规则主题口径是「签名:*」');
});

test('命令：项目级记住需要会话（没有会话时不落项目规则）', () => {
    const plan = planRemember(cmd({hasSession: false, remember: {family: true, projectFamily: true}}));
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0].scope, 'session');
});

test('命令：单值 remember=session 落 exact；remember=always 对命令无效', () => {
    const session: any = planRemember(cmd({remember: 'session'}));
    assert.equal(session.actions.length, 1);
    assert.equal(session.actions[0].mode, 'exact');

    const always = planRemember(cmd({remember: 'always'}));
    assert.deepEqual(always.actions, [], '命令没有全局 always 语义，只有会话与项目');
});

test('命令：remember 字段一律被清空或回填成字符串（不许把复选对象写进去）', () => {
    const plan = planRemember(cmd({remember: {exact: true}}));
    assert.equal(typeof plan.remember, 'string');
    assert.notEqual(plan.remember, '[object Object]');
});

// ---------- 读授权 ----------

test('读：记住粒度是目录（rootDir），且三档互斥', () => {
    const session = planRemember({kind: 'read', approved: true, remember: 'session', rootDir: '/r', hasSession: true});
    assert.equal(session.actions.length, 1);
    assert.equal(session.actions[0].scope, 'session');
    assert.equal(session.actions[0].target, 'readRoot');

    const config = planRemember({kind: 'read', approved: true, remember: 'always', rootDir: '/r'});
    assert.equal(config.actions[0].scope, 'config');

    // actions 是联合数组：rootDir 只在其一成员上，按 any 读字段（断言对象不改）
    const project: any = planRemember({kind: 'read', approved: true, remember: 'project', rootDir: '/r'});
    assert.equal(project.actions[0].scope, 'project');
    assert.match(project.actions[0].rootDir, /\/\*\*$/, '项目读规则要加 /** 覆盖子树');
});

test('读：没有 rootDir 时不落任何规则（不能拿空目录当授权）', () => {
    assert.deepEqual(planRemember({kind: 'read', approved: true, remember: 'always', rootDir: ''}).actions, []);
});

test('读：会话级记住需要会话', () => {
    assert.deepEqual(
        planRemember({kind: 'read', approved: true, remember: 'session', rootDir: '/r', hasSession: false}).actions,
        []);
});

// ---------- 动作审批 ----------

test('动作：本会话记住脚本指纹（相同脚本免重复确认）', () => {
    const plan = planRemember({kind: 'action', approved: true, remember: 'session', scriptHash: 'bs-12345678', hasSession: true});
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0].target, 'browserScript');
    assert.equal(plan.actions[0].scriptHash, 'bs-12345678');
    assert.equal(plan.remember, 'session');
});

test('动作：本会话记住「总是允许压缩」', () => {
    const plan = planRemember({kind: 'action', approved: true, remember: 'session', actionName: 'compact_session', hasSession: true});
    assert.equal(plan.actions[0].target, 'compactAlways');
});

test('动作：本会话记住站点 origin（browser_act）', () => {
    const plan = planRemember({
        kind: 'action', approved: true, remember: 'session',
        actionName: 'browser_act', rememberPayload: 'https://e.com', hasSession: true,
    });
    assert.equal(plan.actions[0].target, 'browserOrigin');
    assert.equal(plan.actions[0].origin, 'https://e.com');
});

test('动作：remember=always 对动作无效（动作记住只在本会话有效，不落全局）', () => {
    const plan = planRemember({kind: 'action', approved: true, remember: 'always', scriptHash: 'bs-1', hasSession: true});
    assert.deepEqual(plan.actions, [], '动作审批不许写全局授权');
});

test('动作：没有会话时不落记住', () => {
    assert.deepEqual(
        planRemember({kind: 'action', approved: true, remember: 'session', scriptHash: 'bs-1', hasSession: false}).actions,
        []);
});

// ---------- 删除 ----------

test('删除：不提供任何「记住」，remember 强制清空', () => {
    const plan = planRemember({kind: 'delete', approved: true, remember: 'session'});
    assert.deepEqual(plan.actions, [], '授权写 ≠ 授权删，删除每次必问');
    assert.equal(plan.remember, '');
});

test('删除：彻底删除标记由请求与卡上勾选合并，任一为真即真', () => {
    assert.equal(planRemember({kind: 'delete', approved: true, permanent: true}).permanent, true);
    assert.equal(planRemember({kind: 'delete', approved: true, extraPermanent: true}).permanent, true);
    assert.equal(planRemember({kind: 'delete', approved: true}).permanent, false);
});

// ---------- 写路径 ----------

test('写：三档各落一处（全局 / 会话 / 项目）', () => {
    const config = planRemember({kind: 'write', approved: true, remember: 'always', path: '/f.txt'});
    assert.equal(config.actions[0].scope, 'config');
    assert.equal(config.actions[0].target, 'writePath');

    const session = planRemember({kind: 'write', approved: true, remember: 'session', path: '/f.txt', hasSession: true});
    assert.equal(session.actions[0].scope, 'session');

    // actions 是联合数组：relPath 只在其一成员上，按 any 读字段（断言对象不改）
    const project: any = planRemember({kind: 'write', approved: true, remember: 'project', relPath: 'src/a.ts'});
    assert.equal(project.actions[0].scope, 'project');
    assert.equal(project.actions[0].relPath, 'src/a.ts');
});

test('写：项目记住需要 relPath（工作区外的路径没有相对形式，不能落项目规则）', () => {
    assert.deepEqual(
        planRemember({kind: 'write', approved: true, remember: 'project', relPath: ''}).actions,
        []);
});

test('写：未批准时无动作', () => {
    assert.deepEqual(planRemember({kind: 'write', approved: false, remember: 'always', path: '/f.txt'}).actions, []);
});

// ---------- 边界 ----------

test('边界：空输入不抛错，且不产生任何授权', () => {
    const plan = planRemember({});
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.permanent, false);
});

test('边界：remember 传对象垃圾值时不崩（UI 可能传来意外形态）', () => {
    assert.doesNotThrow(() => planRemember(cmd({remember: {}})));
    assert.deepEqual(planRemember(cmd({remember: {}})).actions, []);
});
