// ai-temp-session.test.ts —— 「新建临时会话」的接线守卫。
//
// 临时会话横跨四处：侧栏分体按钮（index.html）、面板大闭包（ai-panel.ts：创建 / 归一 /
// 不绑工作区的三处守卫 / 磁盘重读不丢）、会话列表徽标（ai-session-list.js）、读盘过滤
// （ai-session-disk.js 的 keepMeta，已由 ai-session-disk.test.ts 覆盖行为）。
// ai-panel 的大闭包 node 里实例化不了（依赖 Wails 后端与 DOM），所以这里按项目 wiring
// 测试的惯例做源码级断言：锁住每条接线，删掉任何一处都会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
const activation = read('../../src/ai/session/ai-session-activation.ts');
// B35：旧存储（legacy 加载 / 写盘）与磁盘结果合并已迁进 session/ai-session-persistence.ts，按新落点断言。
const persistence = read('../../src/ai/session/ai-session-persistence.ts');
// N2 起 normalizeSession 在 session/ai-session-normalize.ts（TS，参数带类型标注）
const normSessionSrc = readFileSync(new URL('../../src/ai/session/ai-session-normalize.ts', import.meta.url), 'utf8');
const list = read('../../src/ai/session/ai-session-list.ts');
const html = read('../../index.html');
// B15 起「新建会话」入口族（临时 / 沙盒 / 选择器）的函数体搬进组合工厂：
// 本文件读工厂做源码断言，宿主侧只留提升转发壳与端口接线。
const sessionCreate = read('../../src/ai/compose/session-create-factory.ts');

function sliceFunction(source, marker, nextMarker = '\n    function ') {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const end = source.indexOf(nextMarker, start + marker.length);
    return source.slice(start, end < 0 ? undefined : end);
}

test('侧栏「新建会话」按钮最右边有「⋯」分体按钮，且排在「自动化」之前', () => {
    const split = html.indexOf('class="ai-session-action-split"');
    const main = html.indexOf('id="ai-session-action-new"');
    const more = html.indexOf('id="ai-session-action-more"');
    const auto = html.indexOf('id="ai-session-action-auto"');
    assert.ok(split > 0 && main > split && more > main && auto > more,
        '结构应为 split > 新建会话 > ⋯ > 自动化');
    assert.ok(more - main < 900, '「⋯」必须紧跟在新建会话按钮里（同一个分体容器）');
    // 主体按钮只负责「新建会话」：⋯ 是 split 容器里的兄弟按钮，不是嵌套 button（非法 HTML）
    const between = html.slice(main, more);
    assert.ok(between.includes('新建会话'));
    assert.ok(html.indexOf('</button>', main) < more, '⋯ 必须位于主体按钮之外（不能嵌套 button）');
});

test('「新建会话」按钮内部右侧有 ⌄（选工作区），且是 span 不是嵌套 button', () => {
    const main = html.indexOf('id="ai-session-action-new"');
    const chev = html.indexOf('id="ai-session-action-chev"');
    const closeMain = html.indexOf('</button>', main);
    assert.ok(chev > main, '⌄ 必须在主体按钮内');
    assert.ok(chev < closeMain, '⌄ 必须嵌在主体按钮内部（不是独立胶囊）');
    // button 里不能再嵌 button：⌄ 用 span[role=button]
    const chevTag = html.slice(chev - 60, chev);
    assert.ok(!/<button[^>]*$/.test(chevTag.replace(/<span[^>]*$/, '')), '⌄ 不能是 button（非法嵌套）');
    assert.ok(/<span id="ai-session-action-chev"/.test(html), '⌄ 必须是 span');
});

test('⋯ 按钮绑定 showNewSessionMenu，菜单里给出临时会话入口', () => {
    assert.match(panel, /const sessionActionNewMoreBtn = document\.getElementById\('ai-session-action-more'\);/);
    // ⋯ 的点击绑定搬进 panel/ai-panel-chrome-bindings.ts（bindPanelInteractions 分批搬）
    const chrome = read('../../src/ai/panel/ai-panel-chrome-bindings.ts');
    assert.match(chrome, /if \(nodes\.sessionActionNewMoreBtn\) \{\s*\n\s*nodes\.sessionActionNewMoreBtn\.addEventListener\('click', \(\) => \{\s*\n\s*deps\.ensureOpen\(\);\s*\n\s*deps\.sessionActions\.showMenu\(\);/);
    const menu = sliceFunction(sessionCreate, 'function showNewSessionMenu(): void {', '\n    // ');
    assert.match(menu, /label: '新建临时会话'/);
    assert.match(menu, /action: \(\) => \{ ensureOpen\(\); newTempSession\(\); \}/);
    assert.match(menu, /label: '新建会话'/, '菜单里常规新建仍在，临时会话是额外一项');
});

test('newTempSession 用 transient 造会话，且不接工作区草稿', () => {
    const fn = sliceFunction(sessionCreate, 'function newTempSession()');
    // 标题常量仍在宿主（AI_TEMP_SESSION_TITLE），工厂经 tempSessionTitle 端口拿：
    // 两处都钉住，否则「换了个标题」这种改动会静默通过。
    assert.match(fn, /createSessionData\(ports\.tempSessionTitle, \{transient: true\}\)/);
    assert.match(panel, /tempSessionTitle: AI_TEMP_SESSION_TITLE/);
    assert.match(fn, /loadComposerDraft\(session\.id, null\)/, '临时会话不接管工作区草稿');
    // 加进列表走会话注册表（P：sessions.push 收口到 createSessionRegistry.add）
    assert.match(fn, /sessionRegistry\.add\(session\)/);
    assert.match(panel, /registryAdd: \(session\) => sessionRegistry\.add\(session\)/);
    assert.match(fn, /persistSessions\(\)/, '仍要落盘（磁盘只作留档）');
    // 工厂侧经 setActive 提交口；宿主把它接到 commitSessionSelection（作废在飞意图 + 发布一次）
    assert.match(fn, /setActiveSessionId\(session\.id, 'new-session'\)/);
    // 它归「未关联工作区」分组，该分组默认收起：revealSession 展开分组并滚到新会话
    assert.match(fn, /revealSession\(session\.id, session\)/);
    assert.match(panel, /reveal: \(id, session\) => sessionListMod\.revealSession\(id, session\)/);
    // 离开的空会话一律清理（普通空会话也要删，否则留一条 0 消息残留）
    assert.match(fn, /discardVirginOnLeave\(current\);/);
    assert.doesNotMatch(fn, /if \(isTransientSession\(current\)\) discardVirginOnLeave/, '不能只清理临时空会话');
});

test('起轮路径不回绑工作区（临时会话发第一条消息也不能被收养）', () => {
    // 起轮内核现在是 startSessionTurnInner（外层 startSessionTurn 只做起轮中的登记/注销）
    // TE4：起轮编排在 ai/turn/ai-turn-start.ts
    const turnSrc = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8').replace(/deps\./g, '');
    const fn = sliceFunction(turnSrc, 'async function startSessionTurnInner(', '\n    async function ');
    assert.match(fn, /if \(!session\.workspace && !workspace\.multi\(\)[\s\S]{0,80}?!isUnboundSession\(session\)\)/,
        'startSessionTurn 会把空 workspace 回填成当前工作区——这条最常走的路径必须挡住');
});

test('legacy / 回退存储模式也不把临时会话带回来', () => {
    const fn = sliceFunction(persistence, 'function loadLegacySessions(rawList');
    assert.match(fn, /if \(isTransientSession\(session\)\) return;/,
        'legacy 读盘不过滤 = 临时会话跨重启存活（磁盘侧 keepMeta 挡不住 localStorage）');
});

test('「没动过的临时会话」判定：默认标题就能算 virgin，切走才会被删', () => {
    // B42：判定搬进 session/ai-session-virgin.ts；标题常量收进 scope 模块（原先前后面各写一份）
    const virgin = read('../../src/ai/session/ai-session-virgin.ts');
    const fn = sliceFunction(virgin, 'function isVirgin(');
    assert.match(fn, /if \(title === AI_TEMP_SESSION_TITLE\) return isTransientSession\(session\);/,
        '临时会话标题是「临时会话」而不是「新会话」，不放行则 discardVirginOnLeave 恒 false（死代码）');
    const scope = read('../../src/ai/session/ai-session-scope.ts');
    assert.match(scope, /export const AI_TEMP_SESSION_TITLE = '临时会话';/, '标题单一来源');
    assert.match(panel, /AI_TEMP_SESSION_TITLE/, '宿主必须用同一份常量创建会话');
    assert.doesNotMatch(panel, /const AI_TEMP_SESSION_TITLE = '临时会话';/, '不许再在面板里复制一份字面量');
});

test('临时会话的派生（分支 / 支线）继承 temp 且不绑工作区', () => {
    // B33：branchSessionAt 迁 session/ai-session-lifecycle.ts
    const branchFn = readFileSync(new URL('../../src/ai/session/ai-session-lifecycle.ts', import.meta.url), 'utf8');
    assert.match(branchFn, /Object\.assign\(branch, deps\.create\.forkSettings\(source\)\)/);
    assert.match(branchFn, /isUnbound\(branch\)/,
        '分支兜底绑定会把临时/无工作区会话变成工作区会话');

    const sidechat = read('../../src/ai/chat/ai-sidechat.ts');
    assert.match(sidechat, /Object\.assign\(child, inherited\)/);
    assert.match(sidechat, /isUnboundSession\(child\)/);
    assert.match(sidechat, /forkSettings\(owner\)/);
});

test('createSessionData：临时会话 = 只读 + 不绑工作区 + temp 标记 + 桌面控制默认关', () => {
    // B40：数据构造搬进 session/ai-session-new-data.ts（主文件只剩一行转发）
    const newData = read('../../src/ai/session/ai-session-new-data.ts');
    const fn = sliceFunction(newData, 'function build(');
    assert.match(fn, /const transient = !!\(sessionOpts && sessionOpts\.transient === true\);/);
    assert.match(fn, /scope: \(transient \|\| noWorkspace\) \? 'read' : \(AI_SCOPES\.includes\(scopeOverride\)/);
    // 多工作区下默认 workspace 也留空（不猜根），见 ai-no-workspace-session.test.ts 同款断言
    assert.match(fn, /workspace: \(transient \|\| noWorkspace \|\| deps\.multiWorkspace\(\)\) \? '' : deps\.workspace\(\)/);
    // 端口必须接宿主的真事实，别在模块里另造一份
    assert.match(panel, /workspace: \(\) => windowWorkspacePath\(\)/);
    assert.match(panel, /multiWorkspace: \(\) => isMultiWorkspace\(\)/);
    assert.match(fn, /temp: transient,/);
    assert.match(fn, /desktopEnabled: !transient && !noWorkspace && /);
});

test('normalizeSession 读回 temp 标记（只认 === true）', () => {
    const fn = sliceFunction(normSessionSrc, 'function normalizeSession(raw: any, index: any)');
    assert.match(fn, /temp: raw\.temp === true,/);
});

test('临时会话不被吸附到工作区：adopt / sync / 空会话复用三处守卫', () => {
    const adopt = sliceFunction(activation, 'function adoptWorkspaceSession()', '\n    async function ');
    assert.match(adopt, /isUnboundSession\(current\)/, '否则会被 bind 成工作区会话');

    const sync = sliceFunction(activation, 'async function syncWorkspaceToSession(');
    assert.match(sync, /isUnboundSession\(session\)/, '否则切过去会把会话绑到当前工作区');

    const create = sliceFunction(activation, 'function newSession()');
    assert.match(create, /!isUnboundSession\(current\)/, '当前空临时/无工作区会话不能被「新建会话」复用');
    assert.match(create, /\.filter\(item => !isUnboundSession\(item\)\)/, '列表里的空临时/无工作区会话不参与复用');
});

test('磁盘重读不把临时会话弄丢、也不把它当「别处删了」', () => {
    const apply = sliceFunction(persistence, 'function applyLoaded(');
    assert.match(apply, /const keptTransient = memory\.filter\(\(session\) => isTransientSession\(session\)/);
    // 整份替换走会话注册表（P：sessions = … 收口到 createSessionRegistry.replaceAll）
    assert.match(apply, /deps\.registry\.replaceAll\(keptTransient\.length \? next\.concat\(keptTransient\) : next\)/);

    // B32：metasDiffer 已是 merge 模块的纯函数（sessions 经参数传入），断言随实现走。
    const merge = readFileSync(new URL('../../src/ai/session/ai-session-merge.ts', import.meta.url), 'utf8');
    assert.match(merge, /if \(isTransientSession\(session\)\) continue;/);
});

test('临时会话不预取认知索引；会话列表给「临时」徽标', () => {
    // TE4：认知预取在起轮内核（ai/turn/ai-turn-start.ts）
    const turnSrc2 = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8').replace(/deps\./g, '');
    assert.match(turnSrc2, /if \(!isUnboundSession\(session\)\) await prompt\.prefetch\(session\);/);
    assert.match(list, /if \(isTransientSession\(session\)\) \{/);
    assert.match(list, /badge\.className = 'ai-session-badge temp';/);
    assert.match(list, /badge\.textContent = '临时';/);
});
