// virtual-doc-wiring.test.ts —— 内容区「虚拟文档」标签页的接线守卫。
//
// 「一切皆标签页」：内容区里任何东西都是一个 doc、占一个标签页。doc 分两类：
//   · 文件标签页 path ≠ null
//   · 虚拟标签页 path === null，又分两族：
//       视图型（本文件重点）——doc 上有标记位，createDocEditor 建自定义面板，没有 doc.editor
//       文本型——openVirtualDoc 产出（untitled + viewKind），复用通用编辑器
//
// 视图型类型的单一来源是 `core/tab-kinds.js` 的 TAB_KINDS。本守卫以它为准逐处对账
// 「接线点是否都认得这一类」。历史上这里是从 createDocEditor 的 if 链正则反推类型集合，
// 那种写法有两个洞：漏了图标链（浏览器标签页长期显示成普通文本图标）、
// 完全看不到文本型虚拟文档（复用通用编辑器，没有分支可推）。
//
// 漏接线的代价是**静默降级**——图标退化成文件图标、视图下拉里出现「文本 / 树」、
// 关标签后订阅与 DOM 泄漏。都不会报错，所以必须有守卫。

import test from 'node:test';
import {conversationScrollPosition} from '../../src/core/conversation/conversation-scroll.ts';
import {conversationScrollState} from '../../src/core/conversation/conversation-scroll-state.ts';
import {createSideTabState} from '../../src/editor/engine/side-tab-state.ts';
import {stripTypeScriptTypes} from 'node:module';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createBridgeAgentView} from '../../src/bridge/views/bridge-agent-view.ts';
import {TAB_KINDS, tabIconName} from '../../src/core/tab-kinds.ts';
import {ICONS} from '../../src/core/icons.ts';

const srcRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const read = (rel) => readFileSync(join(srcRoot, rel), 'utf8');

const groupsSrc = read('editor/editor-groups.ts');
const writingSrc = read('editor/writing/writing-ui.ts');
const mainSrc = read('main.ts');
// appTabViewOf / APP_TAB_KIND_LABELS 已拆到 shell/app-action-context.ts（超线治理第 3 批）
const appActionSrc = read('shell/actions/app-action-context.ts');
// bridge/ 已分层（v2 批 2）：memo/ 与 views/ 各一簇，读整棵树而不是只看根。
// bridgeFiles 按「相对 bridge/ 的路径（posix）」索引，下面的按文件名断言仍能命中。
const bridgeFiles = {};
for (const file of allSourceFiles(join(srcRoot, 'bridge'))) {
    if (file.endsWith('.d.ts')) continue;
    bridgeFiles[file.replace(/\\/g, '/').split('bridge/').pop()] = readFileSync(file, 'utf8');
}
const bridgeSrc = Object.values(bridgeFiles).join('\n');

// 整棵 src 树的源码（文本型虚拟文档的 viewKind 产生点散在 ai / bridge / git-graph 多处）
function allSourceFiles(dir) {
    const out = [];
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...allSourceFiles(full));
        else if (entry.name.endsWith('.js') || entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
}
const srcAll = allSourceFiles(srcRoot).map((file) => readFileSync(file, 'utf8')).join('\n');

// 切出顶层函数体（这些文件的域函数都在 0 缩进的 `function` 层）。
function sliceTopFunction(text, signature) {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到函数：' + signature);
    const rest = text.slice(start + signature.length);
    const next = /\nfunction [A-Za-z_]/.exec(rest);
    return signature + (next ? rest.slice(0, next.index) : rest);
}

// 切出一个 `const NAME = { … };` 对象字面量的正文（不含外层括号）。
function sliceObjectLiteral(text, signature) {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到对象字面量：' + signature);
    const rest = text.slice(start + signature.length);
    // 兼容顶格 `};` 与缩进 `    };`（模块内常量在 factory 里，闭合带缩进）。
    // 缩进只吃空格/制表符，不能吃换行——否则会跨过最近的闭合匹配到更后面的。
    const end = rest.search(/\n[ \t]*\};/);
    assert.ok(end >= 0, signature + ' 的闭合括号没找到（结构变了就更新本守卫）');
    return rest.slice(0, end);
}

const createEditorBody = sliceTopFunction(groupsSrc, 'function createDocEditor(doc: any) {');
const closeDocBody = sliceTopFunction(groupsSrc, 'function closeDocNow(doc: any, remember: any = true, opts: any = undefined) {');
const buildTabBody = sliceTopFunction(groupsSrc, 'function buildGroupTab(g: any, doc: any, strip: any) {');
const viewDispatchBody = sliceObjectLiteral(groupsSrc, 'const VIRTUAL_TAB_VIEWS = {');
const viewOptionsBody = sliceTopFunction(read('core/view-options.ts'), 'export function viewOptionsFor(fmt');
const appTabViewBody = sliceTopFunction(appActionSrc, 'function appTabViewOf(doc: any) {');
// opts 可省：调用方常见的是只给 name/content（类型上第二个参数已是可选）
const viewDocBody = sliceTopFunction(bridgeSrc, 'function openVirtualDoc(name: any, content: any, opts: any = undefined) {');

const markers = TAB_KINDS.map((s) => s.marker).sort();
const kinds = TAB_KINDS.map((s) => s.kind).sort();

test('注册表标记位 ↔ 视图工厂分派表一致', () => {
    // 分派表的键是 kind（可能带引号，如 'agent'）
    const dispatched = [...viewDispatchBody.matchAll(/^\s{4}'?([A-Za-z]+)'?\s*:/gm)].map((m) => m[1]).sort();
    assert.deepEqual(dispatched, kinds,
        '两边不一致：漏分派 → 标签打开是空白；多分派 → 死代码');
});

test('createDocEditor 经 tabKindOf 走注册表，不再手写标记位 if 链', () => {
    assert.match(createEditorBody, /tabKindOf\(doc\)/, 'createDocEditor 应经 tabKindOf 判定类型');
    assert.match(createEditorBody, /if \(doc\.pane\) return;/, '虚拟标签页必须用 doc.pane 兜住重复建面板');
    const hardcoded = markers.filter((m) => new RegExp('if \\(doc\\.' + m + '\\)').test(createEditorBody));
    assert.deepEqual(hardcoded, [], '这些标记位还在 createDocEditor 里手写 if 链（应改为注册表分派）');
});

test('viewOptionsFor 用 suppressesViewOptions 判定，不手写标记位清单', () => {
    assert.match(viewOptionsBody, /suppressesViewOptions\(doc\)/, 'viewOptionsFor 应经 suppressesViewOptions 判定');
    const hardcoded = markers.filter((m) => new RegExp('doc\\.' + m + '\\b').test(viewOptionsBody));
    assert.deepEqual(hardcoded, [],
        '这些标记位还在 viewOptionsFor 里手写：漏一个 → 虚拟标签页出现文件视图下拉');
});

test('虚拟标签页卸载走统一契约 doc.tabUnmount', () => {
    assert.match(closeDocBody, /if \(doc\.tabUnmount\)/, 'closeDocNow 应调用统一的 doc.tabUnmount');
    // 各域建视图时必须挂上清理函数（浏览器例外：走 BrowserClose 释放 WebView2 实例）
    const owners = [
        'bridge-terminal-view.ts', 'bridge-agent-view.ts', 'bridge-team-view.ts',
        'bridge-sidechat-view.ts', 'bridge-group-member-view.ts', 'bridge-memo-view.ts',
        'bridge-database-view.ts', 'bridge-desktop-ops-view.ts', 'bridge-capture-image-view.ts',
    ];
    const missing = owners.filter((file) => { const name = Object.keys(bridgeFiles).find((k) => k.endsWith('/' + file) || k === file); return !name || !/doc\.tabUnmount\s*=/.test(bridgeFiles[name]); });
    assert.deepEqual(missing, [], '这些域没挂 doc.tabUnmount：关标签后订阅 / 监听 / DOM 会泄漏');
    // 浏览器单独走 Go 侧释放
    assert.match(closeDocBody, /BrowserClose/, '浏览器标签页要靠 BrowserClose 释放 WebView2 实例');
});

test('每个虚拟文档都有创建点，且经 doc 工厂成对传 marker + key', () => {
    // 只传 marker 不传 key → doc.<marker> === undefined → 去重判断恒假，每次点开都新建一个标签。
    // 同时这条也覆盖「创建点存在」：marker 只出现在工厂参数里，不再散落成对象键。
    for (const marker of markers) {
        const use = new RegExp('marker:\\s*[\'"]' + marker + '[\'"]\\s*,\\s*key\\b', 'm');
        assert.match(bridgeSrc, use,
            marker + ' 的创建点缺失，或没有成对传 marker + key（见 core/virtual-tab-doc.js 注释）');
    }
});

test('每个虚拟文档的图标名都在 core/icons.js 注册过', () => {
    const missing = TAB_KINDS.filter((spec) => !ICONS[spec.icon]).map((spec) => spec.marker + ' → ' + spec.icon);
    assert.deepEqual(missing, [], '图标名没注册：iconSvg 会静默返回空串，标签上什么都不显示');
});

test('子代理标签只显示名称，状态使用注册图标，缺快照回退到团队图标', () => {
    const bridge = createBridgeAgentView({
        docs: [], els: {tabsHost: null}, activateDoc() {}, addDocToFocusedGroup() {}, closeDocNow() {},
    });
    const doc = bridge.openAgentTab({subId: 'a', name: '  调研  子代理 '});
    assert.equal(doc.name, '调研 子代理');
    assert.equal(bridge.openAgentTab({subId: 'b', name: ' '}).name, '子代理');
    assert.equal(tabIconName(doc), 'agents');
    for (const [state, icon] of Object.entries({
        running: 'refresh', done: 'circle-check', error: 'circle-x', stopped: 'stop', interrupted: 'warn', unknown: 'agents',
    })) {
        doc.agentViewSpec.state = state;
        assert.equal(tabIconName(doc), icon);
        assert.ok(ICONS[icon]);
    }
});

test('标签图标走注册表查询，不再手写标记位三元链', () => {
    assert.match(buildTabBody, /tabIconName\(doc\)/, 'buildGroupTab 应经 tabIconName 取图标名');
    // 只看图标赋值那一行，图标的状态着色由标签栏处理。
    const iconLine = /const icon = [^\n]*/.exec(buildTabBody);
    assert.ok(iconLine, 'buildGroupTab 里找不到 `const icon = …`（结构变了就更新本守卫）');
    const hardcoded = markers.filter((m) => new RegExp('doc\\.' + m + '\\b').test(iconLine[0]));
    assert.deepEqual(hardcoded, [],
        '这些标记位还在图标链里手写：漏一个 → 该标签显示成普通文本图标');
    assert.match(iconLine[0], /createFileIcon\(/, '缺文件图标回落：文件标签页会没有图标');
});

test('appTabViewOf 经 tabKindOf 描述视图型虚拟标签页', () => {
    assert.match(appTabViewBody, /tabKindOf\(doc\)/, 'appTabViewOf 应经 tabKindOf 取 kind / label');
    const hardcoded = markers.filter((m) => new RegExp('doc\\.' + m + '\\b').test(appTabViewBody));
    assert.deepEqual(hardcoded, [], '这些标记位还在 appTabViewOf 里手写 if 链');
});

test('appTabViewOf 的数据库 desc：Redis 键带连接/库，控制台不重复连接名', () => {
    assert.match(appTabViewBody, /doc\.dbRedisKeySpec/,
        'Redis 键标签页缺 desc 分支：AI 只看到键名，不知道它连的是哪个连接哪个库');
    const from = appTabViewBody.indexOf('if (doc.dbConsoleSpec)');
    const to = appTabViewBody.indexOf('if (doc.dbRedisKeySpec)');
    assert.ok(from >= 0 && to > from, 'appTabViewOf 的 dbConsoleSpec 分支结构变了就更新本守卫');
    // 控制台的 name 已是连接名：desc 再写「连接「…」」会注入成 查询控制台「x」（连接「x」…）
    assert.doesNotMatch(appTabViewBody.slice(from, to), /连接「/,
        '控制台 desc 不得重复连接名（name 里已经有了）');
});

// ---- 文本型虚拟文档（openVirtualDoc）：复用通用编辑器，没有 createDocEditor 分支 ----

test('openVirtualDoc 产出的文档仍是「无路径」文档', () => {
    assert.match(viewDocBody, /path:\s*null/, 'openVirtualDoc 必须保持 path: null（有 path 会被当成磁盘文件参与保存 / 重载）');
    assert.match(viewDocBody, /doc\.viewKind\s*=/, '缺少 viewKind：AI 的 workspace_context 会把这类视图当成「未保存的新文档」');
});

test('每个 viewKind 都能在 APP_TAB_KIND_LABELS 里找到标签', () => {
    const labels = sliceObjectLiteral(appActionSrc, 'const APP_TAB_KIND_LABELS = {');
    // 键的缩进不必固定：main.js 里是 4 空格，模块里（factory 内）是 8 空格
    const known = new Set([...labels.matchAll(/^[ \t]+([A-Za-z]+)\s*:/gm)].map((m) => m[1]));
    // viewKind 的取值来源：显式传 `viewKind: '...'` 与 openVirtualDoc 的兜底值。
    // 左边界必须排除 previewKind 等以 viewKind 结尾的字段名——否则附件预览的
    // `previewKind: 'text'` 会被误读成 viewKind='text'，凭空要求一个不存在的标签。
    const used = new Set([...srcAll.matchAll(/(?<![A-Za-z])viewKind:\s*'([A-Za-z]+)'/g)].map((m) => m[1]));
    const fallback = /viewKind = options\.viewKind \|\| '([A-Za-z]+)'/.exec(bridgeSrc);
    if (fallback) used.add(fallback[1]);
    const missing = [...used].filter((k) => !known.has(k)).sort();
    assert.deepEqual(missing, [],
        '这些 viewKind 没有对应标签：AI 的 workspace_context 会退化成「标签页」，用户看到没头没尾的描述');
});

test('文本型虚拟文档不屏蔽文件视图下拉（计划 / 差异该有预览选项）', () => {
    // viewOptionsFor 经 suppressesViewOptions，只屏蔽视图型；这条钉住语义边界本身
    assert.doesNotMatch(viewOptionsBody, /viewKind/,
        'viewKind 不该进 viewOptionsFor 的屏蔽条件：.md 计划文档需要预览视图');
});

test('命名会话 codec 覆盖所有 TAB_KINDS，且快照不含运行时对象字段', () => {
    // 命名标签会话的 codec 以 TAB_KINDS 为单一来源逐类编码；新增一类虚拟标签时，
    // 这里与 codec 测试一起逼着实现方同步补 case，否则旧快照恢复时会静默丢标签。
    const codecSrc = read('shell/sessions/tab-session-codec.ts');
    for (const spec of TAB_KINDS) {
        assert.ok(codecSrc.includes("case '" + spec.kind + "':"),
            '命名会话 codec 缺 ' + spec.kind + ' 的序列化分支');
    }
    for (const banned of ['tabUnmount', 'onChange', 'pane:', 'editor:']) {
        assert.ok(!new RegExp('spec\\.' + banned.replace(':', '')).test(codecSrc),
            'VirtualSpec 不应写运行时字段 ' + banned);
    }
});

test('状态栏：视图型虚拟标签只报类型名，不拼文件视图后缀', () => {
    // 曾经的错信息：切到「操作记录」这类虚拟标签后，状态栏仍显示「操作记录 · 树视图」，
    // 尺寸 / 编码 / 行尾 / 字数也停在上一个文件上——currentMode 与文件字段都还是旧文件的。
    const start = groupsSrc.indexOf('function updateStatus()');
    assert.ok(start >= 0, 'editor-groups 里找不到 updateStatus');
    const body = groupsSrc.slice(start, groupsSrc.indexOf('\nfunction ', start + 1));
    assert.match(body, /tabMetaOf\(deps\.file\)/, 'updateStatus 必须用 core/tab-kinds 的 tabMetaOf 判族');
    assert.match(body, /clearFileStatusFields\(\)/, '视图型虚拟标签要清空尺寸 / 编码 / 行尾 / 字数等文件字段');
    const metaAt = body.indexOf('tabMetaOf(deps.file)');
    const composeAt = body.indexOf('deps.viewLabel(');
    assert.ok(composeAt > metaAt,
        '判族必须早于按文件形态拼「格式名 · 视图名」，否则后缀照旧会漏给虚拟标签');
});

test('空内容区下的后台标签不会让 activateDoc 的快速路径吞掉「点开查看」', () => {
    // 曾经的故障（用户实测）：编辑区为空（欢迎页）时 AI 以 activate=false 建了浏览器标签，
    // renderEditorLayout 的 file 对齐把它记成活动文档（但没有 pane、内容区仍在欢迎页）；
    // 之后点「终端」胶囊里的后台浏览器行 → showBrowserTab → activateDoc 命中
    // `doc === deps.file` 快速路径直接 return → 标签页打不开，直到手动打开别的标签才渲染出来。
    const activateBody = sliceTopFunction(groupsSrc, 'async function activateDoc(doc: any) {');
    assert.match(activateBody, /if \(doc === deps\.file && doc\.pane\)/,
        'activateDoc 的同文档快速路径必须以 doc.pane（视图已建出）为前提');
    const layoutBody = sliceTopFunction(groupsSrc, 'function renderEditorLayout() {');
    assert.match(layoutBody, /if \(fd && fd\.pane\)/,
        'renderEditorLayout 的 file 对齐不能采纳没有 pane 的后台标签（会造出「有活动文件却停在欢迎页」的幽灵态）');
});

test('工作侧聊跨父隐藏，连续标签原序恢复，迟到的自动保存不能切走脏文件', async () => {
    const file={id:'file',path:'a.txt',dirty:true,pane:{}}, other={id:'other',path:'b.txt'};
    const unmounted:string[]=[];
    const side=(id:string)=>({id,sideChat:id,sideChatMeta:{ownerId:'A',initialQuestion:'待发'},
        tabUnmount:()=>unmounted.push(id),pane:{remove(){}},sideChatBody:{scrollTop:87}});
    const a=side('a'), b=side('b');
    conversationScrollState(a.sideChatBody as HTMLElement).setStickBottom(false);
    const docs=[file,a,b,other];
    const group={id:'g',docIds:docs.map(d=>d.id),activeId:'file'};
    const noop=()=>{};
    let unblock!:()=>void;
    const saving=new Promise<void>(r=>{unblock=r;});
    const deps={docs,file,dirty:true,settings:{autoSave:true},cancelAutoSave:noop,save:()=>saving};
    const sideTabs=createSideTabState(noop);
    const env={deps,conversationScrollPosition,splitRoot:null,sideTabs,hiddenSides:sideTabs.hidden,editorGroups:[group],groupById:()=>group,focusedGroup:()=>group,groupOfDoc:()=>group,
        focusedGroupId:'g',scheduleRevealActiveTabs:noop,externalDocs:{refresh:noop},
        pauseVideoInDoc:noop,pauseAudioInDoc:noop,pauseModelInDoc:noop,renderTabs:noop};
    const src=groupsSrc.slice(groupsSrc.indexOf('let activateToken ='),groupsSrc.indexOf('function visibleExternalDoc'));
    const api=Function(...Object.keys(env),stripTypeScriptTypes(src)+'\nreturn {syncSideTabs,activateDoc}')( ...Object.values(env));
    const pending=api.activateDoc(a);
    api.syncSideTabs('B');
    assert.deepEqual(docs,[file,other]);
    assert.deepEqual(group.docIds,['file','other']);
    assert.deepEqual(unmounted,['a','b']);
    assert.equal(a.sideChatMeta.initialQuestion,undefined);
    assert.equal((a.sideChatMeta as any).scroll,87);
    api.syncSideTabs('A');
    api.syncSideTabs('A');
    // 切回 A 会请求激活侧聊。用户在自动保存完成前重新点文件，后一次操作优先。
    await api.activateDoc(file);
    unblock();
    await pending;
    assert.deepEqual(group.docIds,['file','a','b','other']);
    assert.equal(docs.length,4);
    assert.equal(deps.file,file);
    assert.equal(deps.dirty,true);
    assert.equal(group.activeId,'file');
});

test('切换主会话只激活最近使用的有效侧聊，回到无侧聊会话恢复原文件', () => {
    const noop=()=>{};
    const sideTabs=createSideTabState(noop);
    const left={id:'left',docIds:['code'],activeId:'code'};
    const right={id:'right',docIds:['first','prior'],activeId:'prior'};
    const docs:any[]=[{id:'code'},{id:'first'},{id:'prior'}];
    const deps={docs,file:docs[2],aiPanel:{bridgeSideChatState:(id:string)=>({ok:id!=='gone',work:true,ownerId:'A'})}};
    const side=(id:string)=>({id,sideChat:id,sideChatMeta:{ownerId:'A',fileId:'prior'}});
    const a=side('a'), b=side('b'), gone=side('gone');
    sideTabs.park(a,'right',2,false);
    sideTabs.park(b,'right',3,true);
    sideTabs.park(gone,'right',4,false);
    assert.equal(sideTabs.preferred(sideTabs.rows()),b);
    for (const doc of [b,a,gone]) sideTabs.visited(doc);
    const activated:string[]=[];
    const env={deps,sideTabs,hiddenSides:sideTabs.hidden,conversationScrollPosition,splitRoot:null,
        editorGroups:[left,right],groupById:(id:string)=>id==='left'?left:right,focusedGroup:()=>right,
        groupOfDoc:()=>right,renderTabs:noop,activateDoc:(doc:any)=>{
            activated.push(doc.id);deps.file=doc;right.activeId=doc.id;
        }};
    const body=groupsSrc.slice(groupsSrc.indexOf('function syncSideTabs('),groupsSrc.indexOf('let lastTabSwitchLog'));
    const sync=Function(...Object.keys(env),stripTypeScriptTypes(body)+'\nreturn syncSideTabs')(...Object.values(env));
    sync('A');
    sync('A');
    assert.deepEqual(activated,['a']);
    assert.deepEqual(right.docIds,['first','prior','a','b']);
    sync('B');
    assert.deepEqual(activated,['a','prior']);
    assert.deepEqual(left,{id:'left',docIds:['code'],activeId:'code'});
});
