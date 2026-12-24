// browser-idle-reaper.test.ts：AI 会话浏览器自动回收（会话停了且无计时器/定时任务/排队/后台作业）。
// 规则：非 persist 的会话浏览器在会话 idle 且无上述活动时回收；persist=true 永不回收；
// 用户正在看的那张标签页本轮跳过；没有 doc 的后台实例走 BrowserClose。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    BROWSER_IDLE_REAP_INTERVAL_MS,
    shouldReapSessionBrowser,
    startBrowserIdleReaper,
} from '../../src/shell/sessions/browser-idle-reaper.ts';
import type {BrowserReapCandidate} from '../../src/shell/sessions/browser-idle-reaper.ts';

const candidate = (over: Partial<BrowserReapCandidate> = {}): BrowserReapCandidate => ({
    id: 's1',
    state: 'idle',
    browserTabId: 'browser-1',
    persist: false,
    hasTimer: false,
    hasSchedule: false,
    hasQueue: false,
    hasBgJob: false,
    ...over,
});

test('shouldReapSessionBrowser：只有 idle + 无活动 + 非持久才回收', () => {
    assert.equal(shouldReapSessionBrowser(candidate()), true);
    assert.equal(shouldReapSessionBrowser(candidate({browserTabId: ''})), false, '没有浏览器绑定');
    assert.equal(shouldReapSessionBrowser(candidate({persist: true})), false, 'persist=true 不回收');
    assert.equal(shouldReapSessionBrowser(candidate({adopted: true})), false, '接管用户的标签不回收');
    assert.equal(shouldReapSessionBrowser(candidate({state: 'streaming'})), false, '会话正在跑');
    assert.equal(shouldReapSessionBrowser(candidate({state: 'compacting'})), false, '会话正在压缩');
    assert.equal(shouldReapSessionBrowser(candidate({hasTimer: true})), false, '有计时器（到点还会唤醒会话）');
    assert.equal(shouldReapSessionBrowser(candidate({hasSchedule: true})), false, '有启用的定时任务');
    assert.equal(shouldReapSessionBrowser(candidate({hasQueue: true})), false, '有排队消息');
    assert.equal(shouldReapSessionBrowser(candidate({hasBgJob: true})), false, '有活跃后台作业');
    assert.equal(shouldReapSessionBrowser(null), false);
});

test('reapOnce：回收可回收的，跳过 persist / 忙碌 / 正在看的', async () => {
    const closedDocs: string[] = [];
    const closedByHost: string[] = [];
    const forgotten: string[] = [];
    const bgForgotten: string[] = [];
    const docs: Record<string, any> = {
        'browser-1': {id: 'browser-1', browser: true},
        'browser-2': {id: 'browser-2', browser: true},
        'browser-3': {id: 'browser-3', browser: true},
    };
    const sessions: BrowserReapCandidate[] = [
        candidate({id: 's1', browserTabId: 'browser-1'}),                       // 可回收（doc 存在）
        candidate({id: 's2', browserTabId: 'browser-2', persist: true}),        // persist → 跳过
        candidate({id: 's3', browserTabId: 'browser-3'}),                       // 用户正在看 → 跳过
        candidate({id: 's4', browserTabId: 'browser-bg-1'}),                    // 无 doc 后台实例 → BrowserClose
        candidate({id: 's5', browserTabId: 'browser-5', hasTimer: true}),       // 有计时器 → 跳过
        candidate({id: 's6', browserTabId: 'browser-6'}),                       // 别的窗口的实例 → 跳过
        candidate({id: 's7', browserTabId: 'browser-7', adopted: true}),        // 接管标签 → 跳过
    ];
    const raf = startBrowserIdleReaper({
        BrowserClose: (id) => { closedByHost.push(id); return Promise.resolve(); },
        listSessions: () => sessions,
        findDoc: (id) => docs[id],
        isDocActive: (doc) => doc.id === 'browser-3',
        ownsBrowser: (tabId) => tabId !== 'browser-6',
        closeBrowserDoc: (doc) => { closedDocs.push(doc.id); },
        forgetSessionBrowser: (sessionId, tabId) => { forgotten.push(sessionId + ':' + tabId); return true; },
        forgetBackgroundBrowser: (tabId) => { bgForgotten.push(tabId); return true; },
        setInterval: () => 1,
        clearInterval: () => {},
    });
    await raf.reapOnce();
    assert.deepEqual(closedDocs, ['browser-1'], '只真关可回收的 doc');
    assert.deepEqual(closedByHost, ['browser-bg-1'], '无 doc 的后台实例走 BrowserClose');
    assert.deepEqual(forgotten, ['s1:browser-1', 's4:browser-bg-1'], '每个回收的会话都清绑定');
    assert.deepEqual(bgForgotten, ['browser-1', 'browser-bg-1'], '顺带清后台归属登记');
    raf.stop();
});

test('startBrowserIdleReaper：按 30 秒定时，stop 清定时器', () => {
    let intervalMs = 0;
    let cleared: any = null;
    const raf = startBrowserIdleReaper({
        listSessions: () => [],
        findDoc: () => null,
        isDocActive: () => false,
        closeBrowserDoc: () => {},
        forgetSessionBrowser: () => true,
        setInterval: (_fn, ms) => { intervalMs = ms; return 'timer-1'; },
        clearInterval: (id) => { cleared = id; },
    });
    assert.equal(intervalMs, BROWSER_IDLE_REAP_INTERVAL_MS);
    raf.stop();
    assert.equal(cleared, 'timer-1');
});

test('接线：main 启动 reaper，ai-panel 提供快照与清理桥，persist 贯穿到 BrowserOpen', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');
    const main = read('main.ts');
    assert.match(main, /startBrowserIdleReaper\(\{/);
    assert.match(main, /bridgeBrowserReapSessions/);
    assert.match(main, /bridgeForgetSessionBrowser/);
    assert.match(main, /closeBrowserInstance:\s*true/);
    const panel = read('ai/ai-panel.ts');
    assert.match(panel, /bridgeBrowserReapSessions:/);
    assert.match(panel, /bridgeForgetSessionBrowser:/);
    assert.match(panel, /hasSessionTimer/);
    const bridge = read('bridge/bridge-ui.ts');
    assert.match(bridge, /BrowserOpen\(doc\.id, target, profileForOpen, browserKeep\)/);
    const ctl = read('shell/sessions/session-browser-controller.ts');
    assert.match(ctl, /BrowserOpen\(id, target, profile, !!persist\)/);
});
