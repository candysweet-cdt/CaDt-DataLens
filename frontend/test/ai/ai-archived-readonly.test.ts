// ai-archived-readonly.test.ts —— 归档会话只读态接线护栏。
// 归档会话不允许编辑消息、不允许发送消息：视觉（横幅 + 置灰）、入口（改写动作收起）、
// 兜底（失败文案不露裸 reason 码）三层都依赖真实 DOM / 后端，只能在源码层面锁住接线点。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.ts';
import {panelSource} from './_helpers/panel-source.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = panelSource();
// B17：syncArchivedBanner 函数体迁进 compose/turn-factory.ts，切片改指实现体
const turn = read('../../src/ai/compose/turn-factory.ts');
// appendActions 搬进 chat/ai-message-actions.ts（实现唯一），切片改指那里
const actionsSrc = read('../../src/ai/chat/ai-message-actions.ts');
const html = read('../../index.html');
const style = readAllStyles();

function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {4}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

test('视觉：composer 里有归档横幅与「取消归档」出口，非隐藏时可见', () => {
    assert.match(html, /id="ai-archived-banner" class="ai-archived-banner hidden"/);
    assert.match(html, /id="ai-unarchive-btn" class="ai-archived-banner-btn">取消归档</);
    assert.match(style, /\.ai-archived-banner\.hidden \{ display: none; \}/);
    assert.match(style, /\.ai-composer\.is-archived \.ai-input \{[^}]*cursor: not-allowed/);
    assert.match(style, /\.ai-composer\.is-archived \.ai-composer-bottom > \.ai-pill \{[^}]*pointer-events: none/);
});

test('视觉：横幅由 updateSendState 统一驱动，textarea 只读、按钮点击即取消归档', () => {
    const sync = sliceFunction(turn, 'function syncArchivedBanner(');
    assert.match(sync, /el\.archivedBanner\.classList\.toggle\('hidden', !on\)/);
    assert.match(sync, /el\.composer\.classList\.toggle\('is-archived', on\)/);
    assert.match(sync, /composerControl\(el\.input\)\.readOnly = on/);
    // 取消归档按钮的绑定搬进 panel/ai-panel-chip-bindings.ts（bindPanelInteractions 分批搬）
    const chip = read('../../src/ai/panel/ai-panel-chip-bindings.ts');
    assert.match(chip, /if \(el\.unarchiveBtn\) el\.unarchiveBtn\.addEventListener\('click'/);
    assert.match(chip, /archiveSession\(session, false\)/);
    assert.match(sliceFunction(turn,'function syncComposerGate('), /syncArchivedBanner\(archived,el,session\)/);
    assert.match(read('../../src/ai/chat/composer-surface.ts'),/archiveSession:services\.restore/);
    assert.match(panel, /restore:\s*s\s*=>\s*lifecycle\.archiveSession\(s,\s*false\)/, '宿主必须把取消归档接到真实实现');
});

test('入口：归档会话的编辑动作收起，改写动作（重试/重新生成/回退/分支）全部禁用', () => {
    const actions = sliceFunction(actionsSrc, 'function appendActions(wrap: any, message: MessageLike, index: number, session: SessionLike | null, target?: any): void {');
    assert.match(actions, /const archived = !!\((sessionNow && sessionNow\.archivedAt)\)|const archived = !!\((sessionNow && sessionNow\.archivedAt)\)/);
    assert.match(actions, /deps\.canInlineEdit\(message, sessionNow\)/);
    // 四条改写动作都带 !archived：重试 / 重新生成常驻，回退 / 支线 / 带回 / 投递收进「更多」菜单
    // （2026-12-08 起操作行只画在每轮收尾的 assistant 上；重新生成 / 重试 / 分支另带 isLast，
    //  复制 / 更多 / 时刻 / 徽标每轮收尾都有）
    assert.match(actions, /isLast && !sessionBusy && !archived\) add\('retry'/);
    assert.match(actions, /isLast && !sessionBusy && !archived\) \{\s*add\('regenerate'/);
    // 分支在聊天模式（isChatSession）下不提供，条件可多一段 `&& !isChatSession(sessionNow)`，但 !archived 必须在
    assert.match(actions, /if \(conversationPolicy\[conversationKind\(sessionNow\)\]\.branch && isLast && !sessionBusy && !archived && !isChatSession\(sessionNow\)\) add\('branch'/);
    // 主工作会话忙中可以引用已完成的消息新建侧聊，归档仍优先禁止所有更多菜单。
    assert.match(actions, /if \(!archived && \(!sessionBusy \|\| \(!sessionNow\?\.sideOf && !isChatSession\(sessionNow\)\)\)\) add\('more'/);
    // 只读动作保留：复制常驻；投递 / 支线 / 带回 / 用量收进「更多」菜单（openMoreMenu）
    assert.match(actions, /add\('copy', '复制'\)/);
});

test('入口：canInlineEdit 与保存路径都挡住归档会话', () => {
    // 提交 5：实现搬进 chat/ai-inline-edit-controller.ts
    const controller = readFileSync(new URL('../../src/ai/chat/ai-inline-edit-controller.ts', import.meta.url), 'utf8');
    const can = sliceFunction(controller, 'function canInlineEdit(');
    assert.match(can, /if \(owner && owner\.archivedAt\) return false;/);
    // 进编辑态与保存都走与起轮内核同源的门禁（canStartTurn），归档只是其中一维
    const gate = sliceFunction(controller, 'function gateOrFlash(');
    assert.match(gate, /deps\.canStartTurn\(session, \{busy: deps\.isSessionBusy\(session\.id\)\}\)/);
    assert.match(gate, /gate\.reason === 'archived'/);
    assert.match(controller, /if \(!gateOrFlash\(session, false\)\) return;/, '进编辑态过闸');
    assert.match(controller, /if \(!gateOrFlash\(session, true\)\) return;/, '保存过闸');
});

test('兜底：archived 失败原因统一成中文文案，不露裸 reason 码', () => {
    // 文案单一来源：turnStartFailureText（手动发送 / 原地编辑 / 排队冲刷共用）；薄壳只写状态栏
    const text = sliceFunction(panel, 'function turnStartFailureText(');
    assert.match(text, /case 'archived':/);
    assert.match(text, /'该会话已归档，取消归档后再发送'/);
    assert.match(text, /'发送失败：' \+ \(result\.reason \|\| 'unknown'\)/,
        '通用兜底仍在，archived 已在前面 return，不会走到「发送失败：archived」');
    // B13：flashTurnStartFailure 函数体已迁进 compose/session-factory.ts，按新落点断言。
    const sessionFactory = readFileSync(new URL('../../src/ai/compose/session-factory.ts', import.meta.url), 'utf8');
    const flash = sliceFunction(sessionFactory, 'function flashTurnStartFailure(');
    assert.match(flash, /turnStartFailureText\(result, opts\)/);
    assert.match(flash, /flash\(text, true\)/);
    // 编辑保存（收口）：不再自建 reason 表，整条失败链复用主表 + 编辑语境
    // 提交 5：保存流程搬进 chat/ai-inline-edit-controller.ts
    const controller = readFileSync(new URL('../../src/ai/chat/ai-inline-edit-controller.ts', import.meta.url), 'utf8');
    const save = sliceFunction(controller, 'async function doSaveInlineEdit(');
    assert.match(save, /deps\.flashTurnStartFailure\(result, \{context: 'inline-edit'\}\)/, '编辑保存必须复用统一文案');
    assert.doesNotMatch(save, /reason === 'archived'/, '编辑保存不再自建失败分支');
    // 编辑态专属文案只在主表里出现（busy / empty 两条），其余 reason 与手动发送同款
    assert.match(text, /case 'busy':\s*return editing \? '该会话刚开始新一轮，稍后再保存'/);
    assert.match(text, /case 'empty':\s*return editing \? '消息不能为空'/);
});
