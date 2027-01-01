// ai-inline-edit 接线护栏：原地编辑的**接线点**与不在这条搬动线上的部分。
//
// **架构评估提交 5 改造**：交互与保存流程搬进
// `chat/ai-inline-edit-controller.ts`，于是这个文件按两层重新分工：
//   · **行为**（可编辑判定 / 保存截断 / _mid 定位 / 键盘 / 跳过确认 / 成功收口）由
//     `test/ai/chat/ai-inline-edit-controller.test.ts` 的 20 例真跑断言；
//   · **接线**（面板侧入口与重绘钩子 / 数据层快照与落盘 / composer 单一来源 /
//     CSS / 气泡附件卡 / openAttachmentDoc）继续留在这里做源码断言。
// 判据与前几批一致：问「这条断言在实现搬走后还红不红」——不红却重要的留下，红的搬去行为测试。
import test from 'node:test';
import {stripTypes} from '../_helpers/source-normalize.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.ts';
import {panelSource} from './_helpers/panel-source.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = panelSource();
const resubmit = read('../../src/ai/chat/ai-message-resubmit.ts');
const normSrc = read('../../src/ai/chat/ai-message-normalize.ts');
const composer = read('../../src/ai/chat/ai-composer.ts');
const store = read('../../src/ai/session/ai-session-store.ts');
// AP-17c：用户气泡的附件卡渲染已下沉到 chat/ai-message-attachments.ts，断言照旧、只换切片对象
const attachRender = read('../../src/ai/chat/ai-message-attachments.ts');
// AP-17d：消息分发渲染与纯附件占位常量已下沉 chat/ai-message-render.ts
const messageRender = read('../../src/ai/chat/ai-message-render.ts');
// 提交 5：交互与保存流程的实现
const controller = read('../../src/ai/chat/ai-inline-edit-controller.ts');

function sliceBetween(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, '找不到起点：' + startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, '找不到终点：' + endMarker);
    return source.slice(start, end);
}

// 从函数签名切到下一个同级函数声明
function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {4}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

// ---------- 面板侧接线（不在这条搬动线上） ----------

test('入口：任意一条用户消息都能原地编辑（不再只认最后一条）', () => {
    // appendActions 搬进 chat/ai-message-actions.ts（实现唯一）
    const actionsMod = read('../../src/ai/chat/ai-message-actions.ts');
    const actions = sliceFunction(actionsMod, 'function appendActions(wrap: any, message: MessageLike, index: number, session: SessionLike | null, target?: any): void {');
    assert.match(actions, /if \(!sessionBusy && deps\.canInlineEdit\(message, sessionNow\)\) add\('edit', '编辑'\);/);
    assert.doesNotMatch(actions, /index === lastUser && !sessionBusy\) add\('edit'/, '不允许退回「仅最后一条」');
    // 规则本身在模块里（行为测试覆盖），这里只钉「面板确实调模块的判定」
    assert.match(panel, /const \{regenerateLast, canInlineEdit, beginInlineEdit, snapshotInlineEdit, restoreInlineEdit, preserveEdit,suspendEdit,resumeEdit\} = createAIMessageResubmit\(\{/);
    assert.match(resubmit, /const makeEditor = .*createAIInlineEditController\(\{/);
    const can = sliceFunction(controller, 'function canInlineEdit(');
    assert.match(can, /message\.systemNote \|\| message\.notice \|\| message\.steer \|\| message\.silent/);
    assert.match(can, /return !message\.app;/);
    assert.match(can, /if \(owner && owner\.archivedAt\) return false;/);
});

test('退出：整面重画与切会话都会释放编辑态', () => {
    // 提交 7：renderMessages 外壳搬进 chat/ai-transcript-view.ts。
    // B4：恢复统一由 renderMessages 收口（增量路径不设置 pending，天然跳过），
    // 快照则在全量路径清空宿主之前做。
    const transcript = read('../../src/ai/chat/ai-transcript-view.ts');
    const render = sliceFunction(transcript, 'function renderMessages(');
    assert.match(render, /if \(pendingInlineRestore\)/);
    assert.match(render, /deps\.restoreInlineEdit\(snap\)/);
    const inner = sliceFunction(transcript, 'function renderMessagesInner(');
    assert.match(inner, /deps\.snapshotInlineEdit\(deps\.inlineEditOf\(\)\)/);
    assert.match(inner, /deps\.setInlineEdit\(null\)/);
    assert.ok(inner.indexOf('deps.snapshotInlineEdit') < inner.indexOf("host.innerHTML = ''"),
        '编辑态快照必须先于清空宿主');
    // 切会话流程搬进 session/ai-session-navigation.ts（唯一实现）；
    // 实现体是 runSwitch（switchTo 只取世代），切片跟着指过去。
    const nav = read('../../src/ai/session/ai-session-navigation.ts');
    const pick = sliceFunction(nav, 'async function runSwitch(');
    assert.match(pick, /deps\.ui\.inlineEditOf\(\).sessionId !== id/);
});

test('宿主只转发，实现不许回填主文件', () => {
    assert.match(resubmit, /return \{regenerateLast, \.\.\.panel, beginInlineEdit:routeInlineEdit, preserveEdit,suspendEdit,resumeEdit\};/);
    assert.doesNotMatch(panel + resubmit, /function (?:beginInlineEdit|canInlineEdit|doSaveInlineEdit|renderInlineEditor|renderInlineAttachments)\(/);
    assert.doesNotMatch(panel, /async function doSaveInlineEdit/, '保存流程不许回填');
    assert.doesNotMatch(panel, /function renderInlineEditor/, '编辑器渲染不许回填');
    assert.doesNotMatch(panel, /function renderInlineAttachments/, '附件区渲染不许回填');
});

// ---------- 数据层（未搬迁） ----------

test('数据：发送时写快照、重放时回填、序列化自动透传', () => {
    // TE4：起轮落消息段在 ai/turn/ai-turn-start.ts（deps. 前缀先抹掉）
    const turnSrc = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8').replace(/deps\./g, '');
    const turn = sliceBetween(turnSrc, 'const userMessage: any = {', 'messageKit.foldNotices(session)');
    assert.match(turn, /messageKit\.snapshotAttachments\(textAttachments\)/);
    assert.match(turn, /if \(inlineAttachments\.length\) userMessage\.attachments = inlineAttachments;/);

    const normalize = sliceBetween(normSrc, 'function normalizeMessage(', "if (role === 'tool') {");
    assert.match(normalize, /normalizeMessageAttachments\(raw\.attachments\)/);

    // 落盘是通用白名单（`_` 前缀之外全透传），新字段不需要改序列化
    assert.match(store, /for \(const key of Object\.keys\(message\)\)/);
});

// ---------- composer 单一来源（编辑区复用输入区的附件链） ----------

test('附件：chip 渲染单一来源，编辑区复用输入区的附件链', () => {
    assert.match(composer, /export function renderAttachmentChips\(container: any, items: any, handlers: any\)/);
    assert.match(composer, /const pickFiles = ctx\.pickFiles;/);
    assert.match(composer, /async function pickAttachmentFiles\(opts: any\)/);
    assert.match(composer, /pickAttachmentFiles,/);
    // 粘贴解析抽成单一来源：输入区 Ctrl+V 与编辑区 paste 走同一份（图片/视频/源准入）
    assert.match(composer, /async function attachmentsFromDataTransfer\(data: any, opts\?: any\)/);
    assert.match(composer, /attachmentsFromDataTransfer,/);
    const inputPaste = sliceFunction(composer, 'async function handleInputPaste(e: any) {');
    assert.match(inputPaste, /await attachmentsFromFiles\(pasted\)/);
    // 回归（DataTransfer 只在 paste 事件同步阶段有效）：必须**先**抓 File 快照，再去 await
    // 回读剪贴板文件列表；顺序反了，复制图片（CF_DIB，剪贴板里没有文件列表）再 Ctrl+V 就什么都粘不上。
    assert.ok(inputPaste.indexOf('snapshotPasteFiles(data)') >= 0, '输入区粘贴要抓 File 快照');
    assert.ok(
        inputPaste.indexOf('snapshotPasteFiles(data)') < inputPaste.indexOf('await attachClipboardFiles(slots)'),
        '快照必须早于 await（await 之后 items 已被清空）',
    );

    // 模块侧：附件条复用 .ai-attach、粘贴走同一份解析、chip 走单一来源
    const editor = sliceFunction(controller, 'function renderInlineEditor(state: any) {');
    assert.match(editor, /attach\.className = 'ai-edit-attach ai-attach hidden'/);
    assert.match(editor, /addEventListener\('paste'/);
    // 编辑区同理：先快照再 await 剪贴板文件列表，快照对象交给 fromDataTransfer
    assert.match(editor, /const pasted = snapshotPasteFiles\(data\);/);
    assert.match(editor, /deps\.composer\.fromDataTransfer\(pasted, \{currentImages\}\)/);
    assert.ok(
        editor.indexOf('snapshotPasteFiles(data)') < editor.indexOf('await deps.composer.fromClipboardFiles('),
        '编辑区也必须先快照再 await',
    );
    const chips = sliceFunction(controller, 'function renderInlineAttachments(state: any) {');
    assert.match(chips, /deps\.composer\.renderChips\(state\.attachEl/, 'chip 渲染走单一来源');
    assert.match(chips, /onFileClick: \(item: any\) => deps\.openAttachmentDoc\(item\)/, '文本 chip 也走统一只读预览');
    const add = sliceFunction(controller, 'async function addInlineAttachments(state: any) {');
    assert.match(add, /deps\.composer\.pickFiles\(\{currentImages\}\)/);
    assert.match(add, /if \(inlineEditOf\(\) !== state\) return;/);
});

test('编辑区：占满整行并随内容自动增高', () => {
    const style = readAllStyles();
    assert.match(style, /\.ai-msg\.user\.editing \{[^}]*max-width: none/, '编辑态要解除气泡的收缩宽度');
    assert.match(style, /\.ai-msg\.user\.editing \{[^}]*align-self: stretch/);
    assert.match(style, /\.ai-edit-input \{[^}]*min-height: 88px/);
    // autoGrowInline 在 panel/pure-misc.ts（未搬迁）
    const grow = sliceFunction(panel, 'function autoGrowInline(');
    assert.match(grow, /input\.style\.height = 'auto'/);
    assert.match(grow, /input\.scrollHeight/);
    assert.match(grow, /Math\.min\(520/, '上限与 CSS 的 max-height 同口径');
});

// ---------- 用户气泡 / 只读预览（未搬迁） ----------

test('用户气泡：文本类附件渲染成卡片，且隐藏纯附件占位文本', () => {
    const cards = sliceFunction(attachRender, 'function appendUserAttachmentCards(');
    assert.match(cards, /normalizeMessageAttachments\(message && message\.attachments\)/, '读快照结构');
    assert.match(cards, /ai-user-attach-card/, '渲染卡片节点');
    assert.match(cards, /createFileIcon\(name/, '用文件图标');
    assert.match(cards, /文本 ' \+ chars \+ ' 字符/, '按字符数显示，不冒充文件大小');
    assert.match(cards, /item\.kind === 'reference'/, '引用类只显示类型，不显示 0 B');
    // 已发送附件卡片点击开只读预览：file / selection / skill / element / previewKind=text 才绑定，走统一 openAttachmentDoc
    assert.match(cards, /item\.kind === 'file' \|\| item\.kind === 'selection' \|\| item\.kind === 'skill'/);
    assert.match(cards, /item\.kind === 'element' \|\| item\.previewKind === 'text'/);
    // 路径引用走跳行列出口（openTargets），元素卡带截图时显示缩略图
    assert.match(cards, /deps\.openTargets/);
    assert.match(cards, /ai-user-attach-thumb/);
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
    const open = sliceBetween(stripTypes(read('../../src/ai/chat/ai-input-attachments.ts')), 'const openAttachmentDoc = async (item) => {', '};');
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
    assert.match(chip, /item\.kind === 'file' \|\| item\.kind === 'selection' \|\| item\.kind === 'skill'/);
    // 路径引用走独立的跳行列出口，不开内容预览（content 只是路径说明）
    assert.match(chip, /opts\.onRefClick/);
    // 元素卡：截图缩略图内嵌 + 整卡可点开拾取详情
    assert.match(chip, /ai-chip-element/);
    // 缩略图单独可点开大图（与图片 chip 同一条灯箱链路），且不冒泡到整卡点击
    assert.match(chip, /thumb\.classList\.add\('zoomable'\)/);
    assert.match(chip, /opts\.onImageClick\(shot\)/);
    assert.match(chip, /event\.stopPropagation\(\);\s*\n\s*opts\.onImageClick\(shot\)/);
});

test('编辑区还原：媒体来自 images/videos、引用来自 content 前缀、文本类来自快照', () => {
    const load = sliceFunction(controller, 'function inlineAttachmentsOf(message: MessageLike) {');
    assert.match(load, /deps\.composer\.fromImages\(message\.images\)/);
    assert.match(load, /deps\.composer\.fromVideos\(message\.videos\)/);
    // 元素截图按认领名从独立图片条摘回元素项（与输入区「截图并入元素卡」同口径）
    assert.match(load, /item\.kind === 'element' && shotName/);
    assert.match(load, /splitTurnReminderPrefix\(message\.content \|\| ''\)/);
    assert.match(load, /splitQuotePrefix\(parsedReminder\.body\)/);
    assert.match(load, /normalizeMessageAttachments\(message\.attachments\)/);
    // 旧消息的文本类附件已固化进环境块：识别出来并给说明
    assert.match(load, /legacyPacked/);
    const renderer = sliceFunction(controller, 'function renderInlineAttachments(state: any) {');
    assert.match(renderer, /这条消息的文件附件已固化进上下文/);
});
