// ai-inline-edit 接线护栏：原地编辑的入口 / 保存语义 / 键盘 / 退出 / 快照落盘。
// 这些行为依赖真实 DOM 与 Wails 后端，只能在源码层面锁住接线点（同 ai-tool-wiring 惯例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = read('../../src/ai/ai-panel.js');
// N1 起 normalizeMessage 在 chat/ai-message-normalize.ts
const normSrc = read('../../src/ai/chat/ai-message-normalize.ts');
const composer = read('../../src/ai/chat/ai-composer.ts');
const store = read('../../src/ai/session/ai-session-store.ts');
// AP-17c：用户气泡的附件卡渲染已下沉到 chat/ai-message-attachments.ts，断言照旧、只换切片对象
const attachRender = read('../../src/ai/chat/ai-message-attachments.ts');
// AP-17d：消息分发渲染与纯附件占位常量已下沉 chat/ai-message-render.ts
const messageRender = read('../../src/ai/chat/ai-message-render.ts');

function sliceBetween(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, '找不到起点：' + startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, '找不到终点：' + endMarker);
    return source.slice(start, end);
}

// 从函数签名切到下一个同级函数声明（面板里的函数都是 4 空格缩进）
function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {4}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

test('入口：任意一条用户消息都能原地编辑（不再只认最后一条）', () => {
    const actions = sliceFunction(panel, 'function appendActions(wrap, message, index, session, target) {');
    assert.match(actions, /if \(!sessionBusy && canInlineEdit\(message, sessionNow\)\) add\('edit', '编辑'\);/);
    assert.doesNotMatch(actions, /index === lastUser && !sessionBusy\) add\('edit'/, '不允许退回「仅最后一条」');
    const can = sliceFunction(panel, 'function canInlineEdit(message, session) {');
    // 注入类消息不可编辑：截断重发会把它们的语义一起砍掉
    assert.match(can, /message\.systemNote \|\| message\.notice \|\| message\.steer \|\| message\.silent/);
    assert.match(can, /return !message\.app;/);
    // 归档会话只读：同样不可编辑（与 ai-archived-readonly.test.mjs 双保险）
    assert.match(can, /if \(owner && owner\.archivedAt\) return false;/);
});

test('保存：截断到被编辑那条并重新起轮，不读底部输入区', () => {
    const save = sliceFunction(panel, 'async function doSaveInlineEdit(state, session, payload) {');
    assert.match(save, /truncateAt: state\.index/);
    assert.match(save, /allowPendingEdit: false/);
    assert.match(save, /startSessionTurn\(session, payload\.value, \{/);
    assert.match(save, /preserveScroll: true/);
    assert.equal(save.includes('submitText'), false, '保存不得回调 submitText（会去读输入区）');
    assert.equal(save.includes('setAttachments'), false, '保存不得改动输入区附件');
});

test('非末条：先二次确认，取消时编辑态保留', () => {
    const save = sliceFunction(panel, 'function saveInlineEdit(skipConfirm) {');
    assert.match(save, /const tail = Math\.max\(0, session\.messages\.length - state\.index - 1\);/);
    assert.match(save, /askConfirm\('重新发送这条消息？将丢弃它之后的 ' \+ tail \+ ' 条对话。'/);
});

test('编辑态按消息 _mid 定位（重读换掉消息序列时不挂到别的消息上）', () => {
    // 快照带 mid
    const snap = sliceFunction(panel, 'function snapshotInlineEdit(state) {');
    assert.match(snap, /mid: aiTextOf\(state\.mid \|\| \(message && message\._mid\)\)/);
    // 恢复：按 _mid 现算下标，找不到就放弃（不能退回 snap.index 硬挂）
    const restore = sliceFunction(panel, 'function restoreInlineEdit(snap) {');
    assert.match(restore, /const index = snap\.mid \? mids\.indexOf\(snap\.mid\) : snap\.index;/);
    assert.match(restore, /if \(!\(index >= 0\) \|\| index >= session\.messages\.length\) return;/);
    assert.match(restore, /host\.querySelector\('\.ai-msg\[data-ai-idx="' \+ index \+ '"\]'\)/);
    // 保存：按 _mid 现算截断点，找不到就让用户重选（宁可不动历史也不能截错位置）
    const save = sliceFunction(panel, 'function saveInlineEdit(skipConfirm) {');
    assert.match(save, /const targetIndex = state\.mid \? mids\.indexOf\(state\.mid\) : state\.index;/);
    assert.match(save, /if \(!\(targetIndex >= 0\) \|\| targetIndex >= session\.messages\.length\) \{/);
    assert.match(save, /endInlineEdit\(\);/);
    // 进入编辑态时记下 mid
    const begin = sliceFunction(panel, 'function beginInlineEdit(wrap, session, index) {');
    assert.match(begin, /mid: aiTextOf\(message && message\._mid\),/);
});

test('保存成功：编辑态作废不能只按对象身份清（重画快照恢复会换掉对象）', () => {
    // startSessionTurn 成功起轮会在当前会话重画消息区，renderMessages 的快照恢复
    // 机制把编辑态原样搬到新消息节点上（防异步重读丢内容），inlineEdit 已换成
    // 恢复出的新对象——只按身份清恒失配，编辑框就会挂在流式回复上不退
    // （2026-11-22 用户实测）。成功路径必须按会话+位置匹配并走 endInlineEdit
    // 统一收口（摘 .editing 类 + 整面重画还原正文）。
    const ok = sliceBetween(panel, 'if (result && result.ok) {', '// 失败：编辑态与内容原样保留');
    assert.match(ok, /inlineEditOf\(\)\.sessionId === state\.sessionId \&\& inlineEditOf\(\)\.index === state\.index/);
    assert.match(ok, /endInlineEdit\(\)/);
    assert.doesNotMatch(ok, /if \(inlineEdit === state\) inlineEdit = null;/, '不允许退回只按对象身份清');
});

test('键盘：Esc 取消 / Enter 发送 / Shift+Enter 换行；均不冒泡', () => {
    const editor = sliceFunction(panel, 'function renderInlineEditor(state) {');
    assert.match(editor, /if \(e\.key === 'Escape'\)/);
    // Enter 直接发送；Shift / Alt + Enter 放行走默认换行
    assert.match(editor, /if \(e\.key !== 'Enter'\) return;/);
    assert.match(editor, /if \(e\.shiftKey \|\| e\.altKey\) return;/);
    assert.match(editor, /saveInlineEdit\(e\.ctrlKey \|\| e\.metaKey\);/);
    // 输入法组词中的回车不能当发送
    assert.match(editor, /if \(e\.isComposing \|\| e\.keyCode === 229\) return;/);
    assert.match(editor, /e\.stopPropagation\(\)/);
});

test('跳过确认：Ctrl/Cmd+Enter 与 Ctrl/Cmd+点击直接保存，普通发送仍弹确认', () => {
    const editor = sliceFunction(panel, 'function renderInlineEditor(state) {');
    // 键盘与点击两条入口都传 skipConfirm
    assert.match(editor, /saveInlineEdit\(e\.ctrlKey \|\| e\.metaKey\);/);
    assert.match(editor, /saveBtn\.addEventListener\('click', \(e\) => saveInlineEdit\(e\.ctrlKey \|\| e\.metaKey\)\);/);
    const save = sliceFunction(panel, 'function saveInlineEdit(skipConfirm) {');
    assert.match(save, /if \(tail > 0 && !skipConfirm\) \{/, 'Ctrl/Cmd 捷径跳过确认');
    assert.match(save, /askConfirm\('重新发送这条消息？将丢弃它之后的 ' \+ tail \+ ' 条对话。'/);
});

test('退出：整面重画与切会话都会释放编辑态', () => {
    const render = sliceFunction(panel, 'function renderMessages(keepScroll) {');
    assert.match(render, /if \(inlineEditOf\(\)\) setInlineEdit\(null\);/);
    const pick = sliceFunction(panel, 'function switchSession(id, origin) {');
    assert.match(pick, /inlineEditOf\(\)\.sessionId !== id/);
});

test('数据：发送时写快照、重放时回填、序列化自动透传', () => {
    // TE4：起轮落消息段在 ai/turn/ai-turn-start.ts（deps. 前缀先抹掉）
    const turnSrc = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8').replace(/deps\./g, '');
    const turn = sliceBetween(turnSrc, 'const userMessage: any = {', 'messageKit.foldNotices(session)');
    assert.match(turn, /messageKit\.snapshotAttachments\(textAttachments\)/);
    assert.match(turn, /if \(inlineAttachments\.length\) userMessage\.attachments = inlineAttachments;/);

    const normalize = sliceBetween(normSrc, 'function normalizeMessage(raw: any) {', "if (role === 'tool') {");
    assert.match(normalize, /normalizeMessageAttachments\(raw\.attachments\)/);

    // 落盘是通用白名单（`_` 前缀之外全透传），新字段不需要改序列化
    assert.match(store, /for \(const key of Object\.keys\(message\)\)/);
});

test('附件：chip 渲染单一来源，编辑区复用输入区的附件链', () => {
    assert.match(composer, /export function renderAttachmentChips\(container: any, items: any, handlers: any\)/);
    assert.match(composer, /const pickFiles = ctx\.pickFiles;/);
    assert.match(composer, /async function pickAttachmentFiles\(opts: any\)/);
    assert.match(composer, /pickAttachmentFiles,/);
    // 粘贴解析抽成单一来源：输入区 Ctrl+V 与编辑区 paste 走同一份（图片/视频/源准入）
    assert.match(composer, /async function attachmentsFromDataTransfer\(data: any, opts\?: any\)/);
    assert.match(composer, /attachmentsFromDataTransfer,/);
    const inputPaste = sliceFunction(composer, 'async function handleInputPaste(e: any) {');
    assert.match(inputPaste, /await attachmentsFromDataTransfer\(data\)/);

    const editor = sliceFunction(panel, 'function renderInlineEditor(state) {');
    assert.match(editor, /const attach = document\.createElement\('div'\);/);
    assert.match(editor, /ai-edit-attach ai-attach hidden/, '附件条复用输入区的 .ai-attach 布局');
    // 编辑区支持 Ctrl+V 贴图：纯文本粘贴放行走默认行为
    assert.match(editor, /addEventListener\('paste'/);
    assert.match(editor, /attachmentsFromDataTransfer\(data, \{currentImages\}\)/);
    const chips = sliceFunction(panel, 'function renderInlineAttachments(state) {');
    assert.match(chips, /renderAttachmentChips\(state\.attachEl/, 'chip 渲染走单一来源');
    assert.match(chips, /onFileClick: \(item\) => openAttachmentDoc\(item\)/, '编辑区文本 chip 也走统一只读预览');
    const add = sliceFunction(panel, 'async function addInlineAttachments(state) {');
    assert.match(add, /pickAttachmentFiles\(\{currentImages\}\)/);
    assert.match(add, /if \(inlineEditOf\(\) !== state\) return;/);
});

test('编辑区：占满整行并随内容自动增高', () => {
    const style = readAllStyles();
    assert.match(style, /\.ai-msg\.user\.editing \{[^}]*max-width: none/, '编辑态要解除气泡的收缩宽度');
    assert.match(style, /\.ai-msg\.user\.editing \{[^}]*align-self: stretch/);
    assert.match(style, /\.ai-edit-input \{[^}]*min-height: 88px/);
    const grow = sliceFunction(panel, 'function autoGrowInline(input) {');
    assert.match(grow, /input\.style\.height = 'auto'/);
    assert.match(grow, /input\.scrollHeight/);
    assert.match(grow, /Math\.min\(520/, '上限与 CSS 的 max-height 同口径');
});

test('用户气泡：文本类附件渲染成卡片，且隐藏纯附件占位文本', () => {
    const cards = sliceFunction(attachRender, 'function appendUserAttachmentCards(');
    assert.match(cards, /normalizeMessageAttachments\(message && message\.attachments\)/, '读快照结构');
    assert.match(cards, /ai-user-attach-card/, '渲染卡片节点');
    assert.match(cards, /createFileIcon\(name/, '用文件图标');
    assert.match(cards, /文本 ' \+ chars \+ ' 字符/, '按字符数显示，不冒充文件大小');
    assert.match(cards, /item\.kind === 'reference'/, '引用类只显示类型，不显示 0 B');
    // 已发送附件卡片点击开只读预览：file / previewKind=text 才绑定，走统一 openAttachmentDoc
    assert.match(cards, /item\.kind === 'file' \|\| item\.previewKind === 'text'/);
    assert.match(cards, /card\.classList\.add\('clickable'\)/);
    assert.match(cards, /openAttachmentDoc\(item\)/);
    // 用户渲染分支必须调用卡片 helper
    const render = sliceFunction(messageRender, 'function renderMessage(');
    assert.match(render, /appendUserAttachmentCards\(bubble, message\)/);
    // 占位文本只在有附件卡片时隐藏（无附件时照常显示）
    assert.match(render, /isAttachPlaceholder/);
    assert.match(render, /AI_ATTACH_PLACEHOLDER/);
    assert.match(messageRender, /export const AI_ATTACH_PLACEHOLDER = '（已附加引用\/文件，见 <attachments>）'/, '常量与发送端一致');
    // CSS 有卡片样式
    const style = readAllStyles();
    assert.match(style, /\.ai-user-attach-card \{/);
});

test('附件预览：openAttachmentDoc 统一处理 content / path，读取失败明确提示', () => {
    const open = sliceBetween(panel, 'const openAttachmentDoc = async (item) => {', '};');
    // 落盘粘贴附件必须按 path 读全文，不能拿说明文本当正文
    assert.match(open, /item\.source === 'paste'/);
    // 旧消息没有 source 字段，靠 .cadt/tmp/paste/ 路径特征识别（用户抱怨的「已发送附件」）
    assert.match(open, /\.cadt\/tmp\/paste\//);
    assert.match(open, /readTextFile\(item\.path, null\)/);
    // 读取失败给明确提示，提到临时目录被清理，不静默失败
    assert.match(open, /附件文件已不存在或无法读取/);
    assert.match(open, /\.cadt\/tmp\/paste/);
    // 预览一律只读虚拟文档：内容经 openVirtualDoc 传入（DOM 渲染走 textContent，不用 innerHTML）
    assert.match(open, /openVirtualDoc\(name, content, \{readOnlyFixed: true, viewKind: 'document'\}\)/);
    assert.match(open, /openVirtualDoc\(name, aiTextOf\(read && read\.text\), \{readOnlyFixed: true, viewKind: 'document'\}\)/);
    assert.doesNotMatch(open, /innerHTML/, '预览绝不 innerHTML 注入附件内容');
    // composer 输入区 chip 与已发送卡片共用同一实现
    assert.match(composer, /onFileClick: \(item: any\) => openAttachmentDoc && openAttachmentDoc\(item\)/);
    const chip = sliceFunction(composer, 'export function renderAttachmentChips(container: any, items: any, handlers: any) {');
    assert.match(chip, /opts\.onFileClick/, 'file chip 可点开预览');
    assert.match(chip, /item\.kind === 'file' \|\| \(item\.previewKind === 'text' && item\.content\)/);
});

test('编辑区还原：媒体来自 images/videos、引用来自 content 前缀、文本类来自快照', () => {
    const load = sliceFunction(panel, 'function inlineAttachmentsOf(message) {');
    assert.match(load, /attachmentsFromImages\(message\.images\)\.concat\(attachmentsFromVideos\(message\.videos\)\)/);
    assert.match(load, /splitTurnReminderPrefix\(message\.content \|\| ''\)/);
    assert.match(load, /splitQuotePrefix\(parsedReminder\.body\)/);
    assert.match(load, /normalizeMessageAttachments\(message\.attachments\)/);
    // 旧消息的文本类附件已固化进环境块：识别出来并给说明
    assert.match(load, /legacyPacked/);
    const renderer = sliceFunction(panel, 'function renderInlineAttachments(state) {');
    assert.match(renderer, /这条消息的文件附件已固化进上下文/);
});
