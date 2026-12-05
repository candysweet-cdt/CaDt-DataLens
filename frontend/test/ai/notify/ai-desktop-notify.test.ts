// ai-desktop-notify.test.ts：桌面通知出口（B31a）。
//
// 投递目标的判定是 core/ai-notify-policy.ts 的纯函数（已有自己的测试），这里测的是**出口**：
// 开关怎么读、消息中心记不记、系统卡片与任务栏闪烁在什么前提下发、
// 回合收尾三条分支（失败 / 计划待批准 / 完成）各自的开关与前置判定。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIDesktopNotify} from '../../../src/ai/notify/ai-desktop-notify.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

async function tick(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function makeEnv(over: any = {}) {
    const calls = {messages: [], toasts: [], attention: [], warn: []};
    const config = {
        notifyInApp: true, notifySystem: true, notifySound: true,
        notifyError: true, notifyApprove: true, notifyFinish: true,
        ...(over.config || {}),
    };
    const backend = {
        NotifySystemToast: (...args) => {
            calls.toasts.push(args);
            return over.toastRejects ? Promise.reject(new Error('denied')) : Promise.resolve(true);
        },
        NotifyAttention: (quiet) => calls.attention.push(quiet),
        ...(over.backend || {}),
    };
    if (over.active !== undefined) backend.AppWindowActive = async () => over.active;
    if (over.activeThrows) backend.AppWindowActive = async () => { throw new Error('ipc-down'); };
    const mod = createAIDesktopNotify({
        backend,
        config: () => config,
        session: {current: () => over.current || null, isOpen: () => over.open !== false},
        appInForeground: () => over.pageForeground === true,
        addMessage: over.noCenter ? undefined : (entry, extra) => calls.messages.push({entry, extra}),
        // 计划是否在等回话：默认 true，个别用例关掉
        planAwaitingUserReply: () => over.awaiting !== false,
        preview: (text, max) => String(text).slice(0, max),
    });
    return {mod, calls, config, backend};
}

const session = (extra = {}) => ({id: 's1', title: '构建排查', ...extra});
const assistant = (extra = {}) => ({status: 'done', content: '已经修好了构建', ...extra});

// ── foreground ─────────────────────────────────────────────────────────────

test('前台判定：后端没有 AppWindowActive 时退回页面判断', async () => {
    const page = makeEnv({pageForeground: true});
    assert.equal(await page.mod.foreground(), true);
    const away = makeEnv({pageForeground: false});
    assert.equal(await away.mod.foreground(), false);
});

test('前台判定：后端抛错也退回页面判断（不让通知路径炸）', async () => {
    const env = makeEnv({activeThrows: true, pageForeground: true});
    assert.equal(await env.mod.foreground(), true);
});

test('前台判定：后端有结论时以它为准', async () => {
    const env = makeEnv({active: false, pageForeground: true});
    assert.equal(await env.mod.foreground(), false, '后端说没前台，页面判断不覆盖');
});

// ── 投递通道 ───────────────────────────────────────────────────────────────

test('两个弹层开关全关：仍写消息中心（需要处理的不能丢）', async () => {
    const env = makeEnv({config: {notifyInApp: false, notifySystem: false}, pageForeground: false});
    env.mod.notifyDesktop({kind: 'info', title: '需要你确认', body: 'b', sessionId: 's1'});
    await tick();
    assert.equal(env.calls.messages.length, 1);
    assert.equal(env.calls.messages[0].extra.toast, false);
    assert.equal(env.calls.toasts.length, 0, '系统开关关着');
    assert.equal(env.calls.attention.length, 0);
});

test('两个弹层开关全关 + 完成通知：消息中心也不记（避免刷屏）', async () => {
    const env = makeEnv({config: {notifyInApp: false, notifySystem: false}, pageForeground: false});
    env.mod.notifyDesktop({kind: 'success', title: 'AI 任务完成', completion: true, sessionId: 's1'});
    await tick();
    assert.equal(env.calls.messages.length, 0);
});

test('软件在后台：系统卡片与任务栏闪烁，提示音跟随配置', async () => {
    const env = makeEnv({active: false, current: session()});
    env.mod.notifyDesktop({kind: 'error', title: 'AI 任务失败', body: 'b', sessionId: 's1'});
    await tick();
    assert.equal(env.calls.toasts.length, 1);
    assert.equal(env.calls.toasts[0][2], 'ai-session=s1', '点击通知要能跳回会话');
    assert.equal(env.calls.toasts[0][3], false, '第 4 参是 quiet：notifySound=true → false（不静音）');
    assert.deepEqual(env.calls.attention, [true], '任务栏闪烁跟随应用内开关，参数是「是否响提示音」');
});

test('人在软件里但看的是别的会话：应用内 toast，不弹系统卡片', async () => {
    const env = makeEnv({active: true, current: session({id: 'other'})});
    env.mod.notifyDesktop({kind: 'info', title: '子代理回执', body: 'b', sessionId: 's1'});
    await tick();
    assert.equal(env.calls.toasts.length, 0);
    assert.equal(env.calls.messages[0].extra.toast, true);
    assert.equal(env.calls.attention.length, 0);
});

test('人在软件里且正看着这条会话：什么都不弹，只进消息中心', async () => {
    const env = makeEnv({active: true, current: session()});
    env.mod.notifyDesktop({kind: 'info', title: '提示', body: 'b', sessionId: 's1'});
    await tick();
    assert.equal(env.calls.toasts.length, 0);
    assert.equal(env.calls.messages[0].extra.toast, false);
});

test('系统卡片发送失败只留日志，不把异常抛给调用方', async () => {
    const env = makeEnv({active: false, toastRejects: true});
    const warns = [];
    const prev = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
        env.mod.notifyDesktop({kind: 'error', title: 'x', body: 'b', sessionId: 's1'});
        await tick(20);
    } finally {
        console.warn = prev;
    }
    assert.equal(env.calls.toasts.length, 1);
    assert.equal(warns.some((line) => /系统通知/.test(line)), true);
});

test('没有消息中心也不崩（浮窗等宿主可能没接）', async () => {
    const env = makeEnv({noCenter: true, active: false});
    env.mod.notifyDesktop({kind: 'error', title: 'x', body: 'b', sessionId: 's1'});
    await tick();
    assert.equal(env.calls.toasts.length, 1);
});

// ── 回合收尾三条分支 ───────────────────────────────────────────────────────

test('回合收尾：被用户停止 / 没有助手消息 / 非终态，一律不通知', async () => {
    const env = makeEnv({active: false});
    env.mod.notifyTurnFinished(session(), assistant(), true);
    env.mod.notifyTurnFinished(session(), null, false);
    env.mod.notifyTurnFinished(session(), assistant({status: 'streaming'}), false);
    await tick();
    assert.equal(env.calls.toasts.length, 0);
    assert.equal(env.calls.messages.length, 0);
});

test('回合收尾：失败走错误通知，notifyError=false 时不发', async () => {
    const env = makeEnv({active: false});
    env.mod.notifyTurnFinished(session(), assistant({status: 'error', error: '429'}), false);
    await tick();
    assert.equal(env.calls.messages[0].entry.title, 'AI 任务失败');
    assert.match(env.calls.messages[0].entry.body, /429/);

    const muted = makeEnv({active: false, config: {notifyError: false}});
    muted.mod.notifyTurnFinished(session(), assistant({status: 'error'}), false);
    await tick();
    assert.equal(muted.calls.messages.length, 0);
});

test('回合收尾：计划待批准优先于正文检查（submit_plan 可以没有正文）', async () => {
    const env = makeEnv({active: false});
    const planned = session({planMode: true, activePlan: {status: 'pending'}});
    env.mod.notifyTurnFinished(planned, assistant({content: ''}), false);
    await tick();
    assert.equal(env.calls.messages.length, 1, '正文为空也必须发');
    assert.equal(env.calls.messages[0].entry.title, 'AI 计划待批准');
});

test('回合收尾：计划在等回话才算待批准，notifyApprove=false 时不发', async () => {
    const notAwaiting = makeEnv({active: false, awaiting: false});
    notAwaiting.mod.notifyTurnFinished(
        session({planMode: true, activePlan: {status: 'pending'}}),
        assistant({content: '计划如下'}),
        false,
    );
    await tick();
    // 落回「完成」分支：completion=true → 不进消息中心，只有后台系统卡片。
    assert.equal(notAwaiting.calls.messages.length, 0, '完成通知不记消息中心');
    assert.equal(notAwaiting.calls.toasts.length, 1);
    assert.equal(notAwaiting.calls.toasts[0][0], 'AI 任务完成', '继续讨论轮落回完成通知');

    const muted = makeEnv({active: false, config: {notifyApprove: false}});
    muted.mod.notifyTurnFinished(
        session({planMode: true, activePlan: {status: 'pending'}}),
        assistant({content: ''}),
        false,
    );
    await tick();
    assert.equal(muted.calls.messages.length, 0);
});

test('回合收尾：普通完成正文为空不发；notifyFinish=false 不发', async () => {
    const empty = makeEnv({active: false});
    empty.mod.notifyTurnFinished(session(), assistant({content: '   '}), false);
    await tick();
    assert.equal(empty.calls.messages.length, 0);

    const muted = makeEnv({active: false, config: {notifyFinish: false}});
    muted.mod.notifyTurnFinished(session(), assistant(), false);
    await tick();
    assert.equal(muted.calls.messages.length, 0);
});

test('回合收尾：完成通知不进消息中心，后台时仍有系统卡片', async () => {
    const env = makeEnv({active: false});
    env.mod.notifyTurnFinished(session(), assistant(), false);
    await tick();
    assert.equal(env.calls.messages.length, 0, '一轮一条会把消息列表刷成流水账');
    assert.equal(env.calls.toasts.length, 1, '人不在电脑前要留一张卡片');
    assert.match(env.calls.toasts[0][1], /构建排查/);
    assert.match(env.calls.toasts[0][1], /已经修好了构建/);
});

// ── 接线守卫（B31a）─────────────────────────────────────────────────────────

test('B31a 接线：面板只留三个转发，判定与投递都在模块里', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    assert.ok(!/function notifyDesktop\(options\) \{\s*\n\s*const inApp = config\.notifyInApp/.test(panel),
        'notifyDesktop 的实现已迁出，宿主不该再读这些开关');
    assert.match(panel, /createAIDesktopNotify\(\{/, '面板必须装配通知出口');
    assert.match(panel, /function notifyDesktop\(options\) \{\s*\n\s*return desktopNotify\.notifyDesktop\(options\);/, '只许转发');
    assert.match(panel, /function notifyTurnFinished\(session, assistant, stopped\) \{\s*\n\s*return desktopNotify\.notifyTurnFinished/, '只许转发');
    assert.match(panel, /function appReallyForeground\(\) \{\s*\n\s*return desktopNotify\.foreground\(\);/, '前台判定也走同一出口');
});
