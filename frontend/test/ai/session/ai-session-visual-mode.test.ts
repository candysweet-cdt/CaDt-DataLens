// ai-session-visual-mode：聊天会话配图档位的取值、归一化与判定；以及它在会话各环节的落盘 / 读回 / 继承 / 默认值。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CHAT_VISUAL_MODES, CHAT_VISUAL_MODE_LABELS, chatVisualModeOf, normalizeChatVisualMode, visualDisabled,
} from '../../../src/ai/session/ai-session-visual-mode.ts';
import {createAISessionNewData} from '../../../src/ai/session/ai-session-new-data.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {forkSettings} from '../../../src/ai/session/ai-session-fork.ts';

test('四个档位与中文名一一对应，顺序即菜单展示顺序', () => {
    assert.deepEqual(CHAT_VISUAL_MODES, ['rich', 'normal', 'sparse', 'off']);
    assert.deepEqual(CHAT_VISUAL_MODES.map((mode) => CHAT_VISUAL_MODE_LABELS[mode]), ['较多', '适中', '较少', '禁用']);
});

test('归一化：合法值原样保留，非法 / 缺失一律落到「较多」', () => {
    for (const mode of CHAT_VISUAL_MODES) assert.equal(normalizeChatVisualMode(mode), mode);
    for (const bad of [undefined, null, '', 'many', 'RICH', 0, {}, true]) {
        assert.equal(normalizeChatVisualMode(bad), 'rich', '脏值 ' + String(bad) + ' 应落到较多');
    }
});

test('会话档位读取与禁用判定：只对聊天会话生效', () => {
    assert.equal(chatVisualModeOf({mode: 'chat', visualMode: 'sparse'}), 'sparse');
    assert.equal(chatVisualModeOf({mode: 'chat'}), 'rich', '旧聊天会话没有该字段 → 较多');
    assert.equal(chatVisualModeOf({mode: 'chat', visualMode: 'nope'}), 'rich');
    assert.equal(chatVisualModeOf(null), 'rich');
    // 非聊天会话即使带着 off 也不算：这个字段对它没有意义
    assert.equal(chatVisualModeOf({mode: 'work', visualMode: 'off'}), 'rich');
    assert.equal(visualDisabled({mode: 'chat', visualMode: 'off'}), true);
    assert.equal(visualDisabled({mode: 'chat', visualMode: 'rich'}), false);
    assert.equal(visualDisabled({mode: 'work', visualMode: 'off'}), false);
    assert.equal(visualDisabled(null), false);
});

function newData(visualModeDefault) {
    return createAISessionNewData({
        config: () => ({profiles: [], prompts: []}),
        sessionModelRef: () => null, workspace: () => 'D:/ws', multiWorkspace: () => false,
        desktopInstalled: () => 0, visualModeDefault,
    });
}

test('新会话：聊天会话取设置里的默认档，缺省回落较多；工作会话不带这个字段', () => {
    assert.equal(newData(() => 'sparse').build('t', {mode: 'chat', noWorkspace: true}).visualMode, 'sparse');
    assert.equal(newData(() => 'bogus').build('t', {mode: 'chat', noWorkspace: true}).visualMode, 'rich', '设置里的脏值不进会话');
    assert.equal(newData(undefined).build('t', {mode: 'chat', noWorkspace: true}).visualMode, 'rich', '宿主没注入默认值 → 较多');
    assert.equal(newData(() => 'off').build('t', {}).visualMode, '', '工作会话不适用，落空串');
    // 调用方显式指定（如命令 / 桥接新建）时优先于设置默认
    assert.equal(newData(() => 'off').build('t', {mode: 'chat', visualMode: 'normal'}).visualMode, 'normal');
});

test('持久化闭环：写盘 → 读回保真；写坏读回较多；派生会话继承', () => {
    for (const mode of CHAT_VISUAL_MODES) {
        const session = {id: 'c1', mode: 'chat', noWorkspace: true, scope: 'edit', visualMode: mode, messages: [], todos: []};
        const meta = buildSessionMeta(session);
        assert.equal(meta.visualMode, mode, 'meta 里要带上档位');
        assert.equal(normalizeSession(meta, 0).visualMode, mode, mode + ' 写盘再读回应保真');
        assert.equal(forkSettings(session).visualMode, mode, '派生会话继承档位');
    }
    // 磁盘上的脏值：读回较多，不抛错、不静默禁用
    const corrupted = normalizeSession({id: 'c2', mode: 'chat', visualMode: 'everything', messages: []}, 0);
    assert.equal(corrupted.visualMode, 'rich');
    // 非聊天会话：即使磁盘上残留档位也清成空串
    assert.equal(normalizeSession({id: 'w1', mode: 'work', visualMode: 'off', messages: []}, 0).visualMode, '');
    assert.equal(buildSessionMeta({id: 'w1', mode: 'work', visualMode: 'off'}).visualMode, '');
});
