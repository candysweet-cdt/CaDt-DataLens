import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createDesktopEmergencyNotifier,
    desktopEmergencyNotice,
    desktopEmergencySummary,
} from '../../../src/ai/tools/ai-desktop-emergency.ts';
import {appMessageIcon, detectAppMessage} from '../../../src/ai/security/ai-app-message.ts';

function makeEnv(opts: any = {}) {
    const calls: any = {released: [], notices: [], desktop: [], flash: []};
    const deps: any = {
        liveSessionIds: () => opts.ids ?? ['s1'],
        sessionById: (id: string) => (id === 's1' ? {id: 's1', title: '控制会话'} : null),
        release: (s: any) => calls.released.push(s.id),
        notifySession: (s: any, n: any) => {
            calls.notices.push({id: s.id, notice: n});
            return {ok: true};
        },
        notifyDesktop: (o: any) => calls.desktop.push(o),
        flash: (text: any, err: any) => calls.flash.push({text, err}),
    };
    return {calls, notifier: createDesktopEmergencyNotifier(deps)};
}

const stoppedSnapshot = (lastError = '用户按 Ctrl+Alt+F10 紧急停止；请核对上次操作结果后显式重启') => ({
    enabled: true,
    servers: [{name: 'windows', state: 'failed', reason: 'desktop-worker-stopped', lastError, toolCount: 0, tools: []}],
});

test('桌面急停：退出控制模式、通知会话与用户，同一停止态去重', () => {
    const {calls, notifier} = makeEnv();
    const snap = stoppedSnapshot();
    assert.equal(notifier.handleSnapshot(snap), true);
    assert.deepEqual(calls.released, ['s1']);
    assert.equal(calls.notices.length, 1);
    const notice = calls.notices[0].notice;
    assert.equal(notice.kind, 'desktop-emergency');
    assert.match(notice.label, /Ctrl\+Alt\+F10 急停/);
    assert.match(notice.content, /立即停止一切桌面操作/);
    assert.match(notice.content, /desktop_worker \{action:"restart"\}/);
    assert.equal(notice.urgent, true);
    assert.equal(calls.desktop.length, 1);
    assert.match(calls.desktop[0].title, /Ctrl\+Alt\+F10/);
    assert.equal(calls.desktop[0].sessionId, 's1');
    assert.match(calls.flash[0].text, /紧急停止桌面控制/);
    // mcp-status-changed 与 mcp-tools-changed 各推一次同一停止态：不重复收尾/通知
    assert.equal(notifier.handleSnapshot(snap), false);
    assert.equal(calls.released.length, 1);
    assert.equal(calls.notices.length, 1);
    assert.equal(calls.desktop.length, 1);
    // 恢复正常后再进入停止态：重新触发
    assert.equal(notifier.handleSnapshot({servers: [{name: 'windows', state: 'standby', reason: ''}]}), false);
    assert.equal(notifier.handleSnapshot(snap), true);
    assert.equal(calls.notices.length, 2);
});

test('桌面执行器异常停止（非急停）：同样收尾，文案不带 F10', () => {
    const {calls, notifier} = makeEnv();
    notifier.handleSnapshot(stoppedSnapshot('桌面执行器已停止，请核对操作结果后显式重启'));
    assert.match(calls.notices[0].notice.label, /执行器已停止/);
    assert.doesNotMatch(calls.notices[0].notice.label, /F10/);
    assert.match(calls.desktop[0].title, /桌面控制已中断/);
});

test('非本窗口控制 / 无 live 会话：不重复释放与通知', () => {
    const {calls, notifier} = makeEnv({ids: []});
    assert.equal(notifier.handleSnapshot(stoppedSnapshot()), false);
    assert.equal(calls.released.length, 0);
    assert.equal(calls.notices.length, 0);
    assert.equal(calls.desktop.length, 0);
    assert.equal(calls.flash.length, 0);
});

test('急停通知文案与应用消息卡片识别对齐', () => {
    const notice = desktopEmergencyNotice(true);
    const detected = detectAppMessage(notice.content);
    assert.ok(detected);
    assert.equal(detected!.kind, 'desktop-emergency');
    assert.equal(appMessageIcon({kind: notice.kind}), 'warn');
    assert.match(desktopEmergencySummary(true).title, /Ctrl\+Alt\+F10/);
    assert.match(desktopEmergencySummary(false).title, /桌面控制已中断/);
});
