// 侧栏「会话 | 聊天」分段与聊天 / 群聊两个模块的接线守卫（源码级）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const html = read('../../index.html');
const sidebar = read('../../src/ai/group/ai-group-sidebar.ts');
const runtime = read('../../src/ai/group/ai-group-runtime.ts');
const list = read('../../src/ai/session/ai-session-list.ts');
const create = read('../../src/ai/compose/session-create-factory.ts');
const overlayCss = read('../../src/styles/overlay.css');
const appCss = read('../../src/styles/app.css');

test('侧栏分段：会话 | 聊天（群聊并进聊天段，不再独立成段）', () => {
    const start = html.indexOf('id="ai-list-segment"');
    assert.notEqual(start, -1);
    const seg = html.slice(start, html.indexOf('</div>', start));
    assert.doesNotMatch(seg, /<button/, '分段按钮由公共 Button 工厂动态创建（UI 守卫：index.html 不放原生 button）');
    assert.match(sidebar, /\{list: 'sessions', label: '会话'\}, \{list: 'chats', label: '聊天'\}/);
    assert.match(sidebar, /dataset\.list = spec\.list/);
    assert.doesNotMatch(html, /data-list="groups"/);
    const chatListsAt = html.indexOf('id="ai-chat-lists"');
    assert.notEqual(chatListsAt, -1);
    assert.ok(html.indexOf('id="ai-chat-actions"') > html.indexOf('id="ai-session-list"'), '聊天段快捷入口紧跟会话列表');
    assert.ok(html.indexOf('id="ai-chat-actions"') < chatListsAt, '聊天段快捷入口在列表容器上方（滚动时固定）');
    assert.ok(html.indexOf('id="ai-chat-section-host"') > chatListsAt, '聊天分区容器在 #ai-chat-lists 内');
    assert.ok(html.indexOf('id="ai-group-section-host"') > chatListsAt, '群聊分区容器在 #ai-chat-lists 内');
    assert.ok(html.indexOf('id="ai-group-list"') > chatListsAt, '群聊列表移进聊天段');
    assert.ok(html.indexOf('id="ai-group-action-new"') > chatListsAt, '新建群聊移进聊天段');
});

test('listMode 合法值改为 sessions | chats', () => {
    assert.match(runtime, /if \(mode !== 'sessions' && mode !== 'chats'\) return;/);
    assert.doesNotMatch(runtime, /mode !== 'sessions' && mode !== 'groups'/);
});

test('分段切换与群聊分区：applyListMode 认 chats，renderGroupSection 建分区头', () => {
    assert.match(sidebar, /const chats = mode === 'chats';/);
    assert.match(sidebar, /els\.panel\.dataset\.listMode = chats \? 'chats' : 'sessions';/);
    assert.match(sidebar, /els\.chatLists\.classList\.toggle\('hidden', !chats\)/);
    assert.match(sidebar, /els\.chatActions\.classList\.toggle\('hidden', !chats\)/);
    assert.match(sidebar, /function renderGroupSection\(\)/);
    assert.match(sidebar, /renderGroupSection\(\);/);
    assert.match(sidebar, /label: '群聊'/);
    assert.match(sidebar, /dataset\.list === 'chats'/);
});

test('聊天分区：会话段排除聊天；聊天段独立渲染并复用会话条目委托', () => {
    assert.match(list, /if \(isChatSession\(session\)\) return false;/);
    assert.match(list, /renderChatSection\(listWidth\);\s*\n\s*if \(!sessionListEl\) return;/);
    assert.match(list, /function renderChatSection\(listWidth = /);
    assert.match(list, /dataset\.aiSessionSection = 'chats'/);
    assert.match(list, /accessibleName: '新建聊天'/);
    assert.match(list, /function bindChatActions\(\)/);
    assert.match(list, /create\.addEventListener\('click', \(\) => \{ ensureOpen\(\); newChatSession\(\); \}\)/);
    assert.match(list, /if \(chatSectionHost\) bindListEvents\(chatSectionHost\)/);
    assert.match(list, /dataset\.aiListSection = 'chat'/);
});

test('列表重建期间逐行生成条目和计算标签布局都不再读取容器宽度', () => {
    const work = list.slice(list.indexOf('const snapshot = incremental.computeStructure('), list.indexOf('function renderChatSection('));
    const chat = list.slice(list.indexOf('function renderChatItem('), list.indexOf('function showSessionMenu('));
    assert.match(work, /incremental\.computeStructure\(listWidth, hits\)/);
    assert.match(work, /tagBadgePlan\(session.tags, listWidth,/);
    assert.match(chat, /tagBadgePlan\(session.tags, width,/);
    assert.doesNotMatch(work + chat, /\.clientWidth\b/);
});

test('会话和聊天独立监听宽度，切换到聊天后拖动侧栏仍可重排标签', () => {
    assert.match(list, /observeTagWidth\(sessionListEl, renderSessionList\)/);
    assert.match(list, /observeTagWidth\(chatSectionHost, \(\) => renderChatSection\(\)\)/);
});

test('新建聊天入口：mode chat + 会话沙盒 + 与旧沙盒互不复用', () => {
    assert.match(create, /function newChatSession\(\): void/);
    assert.match(create, /createSessionData\('', \{noWorkspace: true, mode: 'chat'\}\)/);
    assert.match(create, /if \(isNoWorkspaceSession\(current\) && !isChatSession\(current\)/);
    assert.match(create, /if \(isChatSession\(current\) && !current\._stub/);
});

test('样式：分段位移与显隐规则改认 chats', () => {
    assert.match(overlayCss, /\.ai-list-segment\[data-mode="chats"\]/);
    assert.doesNotMatch(overlayCss, /\[data-mode="groups"\]/);
    assert.match(appCss, /#ai-sessions-panel\[data-list-mode="chats"\] #ai-session-filter-btn/);
    assert.match(appCss, /#ai-sessions-panel\[data-list-mode="sessions"\] #ai-chat-lists/);
    assert.match(appCss, /\.ai-chat-lists \{/);
});
