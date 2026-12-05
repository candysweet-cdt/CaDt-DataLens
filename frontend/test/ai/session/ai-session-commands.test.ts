// ai-session-commands.test.ts —— 会话命令（改名 / 改分组）的行为测试。
//
// 架构评估提交 1：这两个方法原来是 ai-panel 闭包里的 46 行，没有任何测试。
// 它们承载的「目标会话选择规则」（显式 id > 调用者自己 > 面板当前查看）是后续所有
// 会话命令（新建 / 切换 / 编排挂接）都要复用的东西，所以先钉住。
//
// 四条最要紧的语义：
// ① 后台会话 A 省略 id 时改 A，不改用户正在看的 B；
// ② 显式传了不存在的 id 必须报错，**不许**静默回落到当前会话；
// ③ 失效 caller 回退到当前查看的会话（这是「兜底」，不是首选）；
// ④ 改名异步（先补正文）、分组同步；改名失败时一次副作用都不许发生。
import test from 'node:test';
import assert from 'node:assert/strict';

import {AI_SESSION_TITLE_MAX, createAISessionCommands} from '../../../src/ai/session/ai-session-commands.ts';

/** 记录每一次副作用及其顺序。 */
function makeRecorder() {
    const calls = [];
    return {calls, push: (name, detail?) => calls.push(detail === undefined ? name : name + ':' + detail)};
}

function makeEnv({sessions = [], activeId = '', loadResult = true}: any = {}) {
    const rec = makeRecorder();
    const byId = new Map<any, any>(sessions.map((s) => [s.id, s]));
    // 桩只实现本模块用到的端口方法（ui 只用 renderSessionList），不必是完整 AIUiPort
    const deps: any = {
        ui: {renderSessionList: () => rec.push('renderList')},
        sessionList: () => sessions,
        currentSession: () => byId.get(activeId) || null,
        existingGroupsOf: (target) => {
            // 与宿主实现同口径：同工作区内、非目标自身、去重
            const key = (target.workspace || '').toLowerCase();
            const out = [];
            for (const s of sessions) {
                if (s === target || !s.group) continue;
                if ((s.workspace || '').toLowerCase() !== key) continue;
                if (!out.includes(s.group)) out.push(s.group);
            }
            return out;
        },
        loadSession: async (target) => {
            rec.push('load', target.id);
            if (loadResult) target._stub = false;
            return loadResult;
        },
        writeTitle: (target, title) => { rec.push('title', title); target.title = title; },
        persist: () => rec.push('persist'),
        logSave: (target) => rec.push('logSave', target.id),
        resolveGroupName: (value, existing) => {
            const raw = String(value == null ? '' : value).trim();
            if (!raw) return '';
            const hit = existing.find((name) => name.toLowerCase() === raw.toLowerCase());
            return hit || raw;
        },
        applyGroup: (target, value) => { rec.push('applyGroup', value); target.group = value; },
    };
    return {deps, rec, sessions, byId};
}

const session = (id, over = {}) => ({id, title: '标题 ' + id, workspace: 'D:/ws', ...over});

// ---------- ① 目标解析 ----------

test('后台会话 A 省略 id：改 A，不改用户正在看的 B', async () => {
    const env = makeEnv({sessions: [session('A'), session('B')], activeId: 'B'});
    const mod = createAISessionCommands(env.deps);
    const out = await mod.rename(undefined, 'A 的新标题', 'A');
    assert.deepEqual(out, {id: 'A', title: 'A 的新标题'});
    assert.equal(env.byId.get('A').title, 'A 的新标题');
    assert.equal(env.byId.get('B').title, '标题 B', 'B 不受影响');
});

test('显式 id 优先于调用者与当前会话', async () => {
    const env = makeEnv({sessions: [session('A'), session('B'), session('C')], activeId: 'B'});
    const mod = createAISessionCommands(env.deps);
    const out = await mod.rename('C', 'C 改名', 'A');
    assert.equal(out.id, 'C');
    assert.equal(env.byId.get('C').title, 'C 改名');
    assert.equal(env.byId.get('A').title, '标题 A', '调用者的会话不动');
});

test('显式 id 不存在：报错，不许静默回落到当前会话', async () => {
    const env = makeEnv({sessions: [session('A'), session('B')], activeId: 'B'});
    const mod = createAISessionCommands(env.deps);
    await assert.rejects(() => mod.rename('ghost', 'x', 'A'), /找不到会话：ghost/);
    assert.equal(env.byId.get('B').title, '标题 B', '当前会话没被误改');
    assert.deepEqual(env.rec.calls, [], '一次副作用都不许发生');
});

test('失效 caller 回退到当前查看的会话', async () => {
    const env = makeEnv({sessions: [session('A'), session('B')], activeId: 'B'});
    const mod = createAISessionCommands(env.deps);
    const out = await mod.rename(undefined, '兜底改名', '已经删掉的会话');
    assert.equal(out.id, 'B', 'caller 查不到时用 currentSession 兜底');
});

test('既无 caller 也无当前会话：报「没有可改的」，两种原因文案不同', async () => {
    const env = makeEnv({sessions: [session('A')], activeId: ''});
    const mod = createAISessionCommands(env.deps);
    await assert.rejects(() => mod.rename(undefined, 'x', undefined), /当前没有可重命名的会话/);
    // 分组是同步的：同步抛错，不是 rejected promise
    assert.throws(() => mod.setGroup(undefined, 'g', undefined), /当前没有可改分组的会话/);
});

test('不传 caller 但传了 activeId：改当前查看的会话（无 caller 时的正常路径）', async () => {
    const env = makeEnv({sessions: [session('A'), session('B')], activeId: 'B'});
    const mod = createAISessionCommands(env.deps);
    const out = await mod.rename('', '无 caller', '');
    assert.equal(out.id, 'B');
});

// ---------- ② 改名的顺序与失败 ----------

test('改名成功：副作用顺序是 写标题 → 落盘 → 刷列表 → 排日志', async () => {
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    await mod.rename('A', '顺序测试', '');
    assert.deepEqual(env.rec.calls, [
        'title:顺序测试', 'persist', 'renderList', 'logSave:A',
    ]);
});

test('正文加载失败：一次写入副作用都不发生，且报清原因', async () => {
    const env = makeEnv({sessions: [session('A', {_stub: true, _loadError: '磁盘坏了'})], activeId: 'A', loadResult: false});
    const mod = createAISessionCommands(env.deps);
    await assert.rejects(() => mod.rename('A', '新标题', ''), /会话正文读取失败：磁盘坏了/);
    assert.deepEqual(env.rec.calls, ['load:A'], '只试过加载，没有改名 / 落盘 / 刷列表 / 写日志');
});

test('懒加载会话：先补正文再改名（成功路径也有 load）', async () => {
    const env = makeEnv({sessions: [session('A', {_stub: true})], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    await mod.rename('A', '补完再改', '');
    assert.deepEqual(env.rec.calls, ['load:A', 'title:补完再改', 'persist', 'renderList', 'logSave:A']);
});

test('空标题 / 纯空白：报错，且不落盘', async () => {
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    await assert.rejects(() => mod.rename('A', '   ', ''), /会话名称不能为空/);
    assert.deepEqual(env.rec.calls, []);
});

test('标题超长按 60 截断，前后空白先去掉', async () => {
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    const out = await mod.rename('A', '   ' + 'x'.repeat(80) + '   ', '');
    assert.equal(AI_SESSION_TITLE_MAX, 60);
    assert.equal(out.title.length, 60, '按上限截断');
    assert.equal(out.title.startsWith('x'), true, '前后空白已去掉');
});

// ---------- ③ 分组的同步性 ----------

test('改分组：同步返回 {id,title,group}，不碰正文与落盘口', () => {
    const env = makeEnv({sessions: [session('A', {_stub: true})], activeId: 'A', loadResult: false});
    const mod = createAISessionCommands(env.deps);
    const out = mod.setGroup('A', '新分组', '');
    assert.deepEqual(out, {id: 'A', title: '标题 A', group: '新分组'});
    assert.deepEqual(env.rec.calls, ['applyGroup:新分组'], '分组不走加载 / 落盘 / 刷列表（applyGroup 内部负责）');
    assert.equal(out instanceof Promise, false, '必须同步返回');
});

test('跨工作区同名分组不归一（只复用同工作区的既有组名）', () => {
    const env = makeEnv({
        sessions: [
            session('A', {workspace: 'D:/ws1'}),
            session('B', {workspace: 'D:/ws1', group: '既有组'}),
            session('C', {workspace: 'D:/ws2', group: '别的组的名字'}),
        ],
        activeId: 'A',
    });
    const mod = createAISessionCommands(env.deps);
    // 同工作区、大小写不同 → 归一到既有写法
    assert.equal(mod.setGroup('A', '既有组', '').group, '既有组');
    assert.equal(mod.setGroup('A', '既有组', '').group, '既有组');
    const env2 = makeEnv({
        sessions: [session('A', {workspace: 'D:/ws1'}), session('C', {workspace: 'D:/ws2', group: '别的组的名字'})],
        activeId: 'A',
    });
    const mod2 = createAISessionCommands(env2.deps);
    assert.equal(mod2.setGroup('A', '别的组的名字', '').group, '别的组的名字', '另一工作区的同名组不合并');
});

test('空串 = 移出分组', () => {
    const env = makeEnv({sessions: [session('A', {group: '旧组'})], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    const out = mod.setGroup('A', '', '');
    assert.equal(out.group, '');
    assert.deepEqual(env.rec.calls, ['applyGroup:']);
});

test('分组同样遵守目标解析：后台会话省略 id 改自己', () => {
    const env = makeEnv({sessions: [session('A'), session('B')], activeId: 'B'});
    const mod = createAISessionCommands(env.deps);
    const out = mod.setGroup(undefined, 'g', 'A');
    assert.equal(out.id, 'A');
    assert.equal(env.byId.get('B').group, undefined, '当前会话不受影响');
});

test('分组遇到不存在的显式 id：同步抛错（不是 rejected promise）', () => {
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    assert.throws(() => mod.setGroup('ghost', 'g', ''), /找不到会话：ghost/);
});

// ---------- ④ 切会话（bridgeSwitchSession） ----------

test('切会话：桥不再预补水，补水由导航统一完成，仍返回**实际落到的**会话', async () => {
    const env = makeEnv({sessions: [session('A'), session('B', {_stub: true})], activeId: 'A'});
    const switched = [];
    env.deps.switchTo = async (id) => {
        switched.push(id);
        const landed = env.byId.get(id);
        landed._stub = false; // 导航内部完成补水
        env.deps.currentSession = () => landed;
        return {outcome: 'local', id: landed.id, session: landed};
    };
    const mod = createAISessionCommands(env.deps);
    const out = await mod.switchTo('B');
    assert.deepEqual(out, {id: 'B', title: '标题 B'});
    assert.deepEqual(env.rec.calls, [], '桥不许再自己 loadSession');
    assert.deepEqual(switched, ['B'], '委派给宿主的 switchSession');
});

test('切会话：导航报告补水失败 → 桥抛原有异常（文案由导航给出的理由）', async () => {
    const env = makeEnv({sessions: [session('A'), session('B', {_stub: true})], activeId: 'A'});
    env.deps.switchTo = async () => ({outcome: 'hydrate', id: 'B', reason: '磁盘坏了'});
    const mod = createAISessionCommands(env.deps);
    await assert.rejects(() => mod.switchTo('B'), /会话正文读取失败：磁盘坏了/);
});

test('切会话：外窗交接 / 被抢占时按本地实际落点回执', async () => {
    const env = makeEnv({sessions: [session('A'), session('B')], activeId: 'A'});
    env.deps.switchTo = async () => ({outcome: 'window', id: 'B', session: env.byId.get('A')});
    const mod = createAISessionCommands(env.deps);
    assert.deepEqual(await mod.switchTo('B'), {id: 'A', title: '标题 A'}, '交给外窗，本地选择不动');
});

test('switchToDetailed：把本次操作是否在本窗口落地交给搜索定位', async () => {
    const env = makeEnv({sessions: [session('A'), session('B'), session('owner')], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);
    env.deps.switchTo = async () => ({outcome: 'local', id: 'B', session: env.byId.get('B')});
    assert.deepEqual(await mod.switchToDetailed('B'), {outcome: 'local', id: 'B', title: '标题 B', reason: ''});
    env.deps.switchTo = async () => ({outcome: 'window', id: 'B', session: env.byId.get('A')});
    assert.equal((await mod.switchToDetailed('B')).outcome, 'window');
    env.deps.switchTo = async () => ({outcome: 'stale', id: 'B'});
    assert.equal((await mod.switchToDetailed('B')).outcome, 'stale');
    env.deps.switchTo = async () => ({outcome: 'missing', id: 'B'});
    assert.equal((await mod.switchToDetailed('B')).outcome, 'missing');
    env.deps.switchTo = async () => ({outcome: 'local', id: 'owner', session: env.byId.get('owner')});
    const side = await mod.switchToDetailed('side');
    assert.equal(side.id, 'owner', '支线重定向后实际落点是母会话');
});

test('切会话：软切换短路时返回原会话 —— 调用方靠 id 比对判 mismatch', async () => {
    // 典型场景：会话已被删除 / 支线被重定向到母会话。宿主不报错，但 currentSession 没变。
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    env.deps.switchTo = async () => { /* 软短路：什么都不做 */ };
    const mod = createAISessionCommands(env.deps);
    const out = await mod.switchTo('已被删的会话');
    assert.deepEqual(out, {id: 'A', title: '标题 A'}, '返回实际落到的会话，不是请求的那个');
    assert.notEqual(out.id, '已被删的会话', '绝不假装切成功');
});

test('切会话：会话桥不可用 → 抛错，且不补正文不委派', async () => {
    const env = makeEnv({sessions: [session('A', {_stub: true})], activeId: 'A'});
    const mod = createAISessionCommands(env.deps);   // 没给 switchTo
    await assert.rejects(() => mod.switchTo('A'), /会话桥不可用/);
    assert.deepEqual(env.rec.calls, [], '连加载都不该发生');
});

test('切会话：id 不在列表里也照样委派（既有行为，不在这里提前拒绝）', async () => {
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    const switched = [];
    env.deps.switchTo = async (id) => { switched.push(id); };
    const mod = createAISessionCommands(env.deps);
    const out = await mod.switchTo('不存在的 id');
    assert.deepEqual(switched, ['不存在的 id']);
    assert.deepEqual(out, {id: 'A', title: '标题 A'}, '由 switchSession 决定落到哪');
    assert.deepEqual(env.rec.calls, [], '没有目标可补正文');
});

test('切会话：不传 id 委派空串；当前会话为空时返回 null', async () => {
    const env = makeEnv({sessions: [session('A')], activeId: 'A'});
    const switched = [];
    env.deps.switchTo = async (id) => { switched.push(id); };
    const mod = createAISessionCommands(env.deps);
    await mod.switchTo();
    assert.deepEqual(switched, [''], '空串照委派（宿主决定软切换）');

    env.deps.currentSession = () => null;
    assert.equal(await mod.switchTo('A'), null);
});
