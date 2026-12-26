// ai-no-workspace-session.test.ts —— 「新建无工作区会话」的接线守卫。
//
// 无工作区会话横跨：会话作用域判定（ai-session-scope.js）、面板大闭包（创建 / 归一 /
// 吸附守卫 / 入口 / 去重）、meta 落盘（ai-session-store.js）、派生（fork / sidechat）、
// 上下文注入（ai-system-context.js）。ai-panel 的大闭包 node 里实例化不了，按项目 wiring
// 测试惯例做源码级断言：锁住每条接线，删掉任何一处都会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const scope = read('../../src/ai/session/ai-session-scope.ts');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
const activation = read('../../src/ai/session/ai-session-activation.ts');
// B35：loadLegacySessions 已随旧存储策略迁进 session/ai-session-persistence.ts，按新落点断言。
const persistence = read('../../src/ai/session/ai-session-persistence.ts');
// N2 起 normalizeSession 在 session/ai-session-normalize.ts（TS，参数带类型标注）
const normSessionSrc = readFileSync(new URL('../../src/ai/session/ai-session-normalize.ts', import.meta.url), 'utf8');
const store = read('../../src/ai/session/ai-session-store.ts');
const fork = read('../../src/ai/session/ai-session-fork.ts');
const sidechat = read('../../src/ai/chat/ai-sidechat.ts');
const systemCtx = read('../../src/ai/core/ai-system-context.ts');
// B15 起「新建会话」入口族（含会话沙盒一支）的函数体搬进组合工厂：
// 断言读工厂，宿主侧只留提升转发壳与端口接线（只认面板文件会假红）。
const sessionCreate = read('../../src/ai/compose/session-create-factory.ts');

function sliceFunction(source, marker, nextMarker = '\n    function ') {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const end = source.indexOf(nextMarker, start + marker.length);
    return source.slice(start, end < 0 ? undefined : end);
}

// ---- 纯函数：判定（用真实导出验证严格 true 语义） ----

test('isNoWorkspaceSession：只认严格 true', async () => {
    const mod = await import('../../src/ai/session/ai-session-scope.ts');
    assert.equal(mod.isNoWorkspaceSession({noWorkspace: true}), true);
    assert.equal(mod.isNoWorkspaceSession({noWorkspace: false}), false);
    assert.equal(mod.isNoWorkspaceSession({}), false);
    assert.equal(mod.isNoWorkspaceSession(null), false);
    assert.equal(mod.isNoWorkspaceSession({temp: true}), false, '历史 temp 档案不是无工作区会话');
});

// ---- 数据层：产生 / 归一 / 落盘 ----

test('createSessionData：noWorkspace = 只读 + 空 workspace + 标记 + 默认标题「新会话」', () => {
    // B40：数据构造搬进 session/ai-session-new-data.ts（主文件只剩一行转发）
    const newData = read('../../src/ai/session/ai-session-new-data.ts');
    const fn = sliceFunction(newData, 'function build(');
    assert.match(fn, /const noWorkspace = chat \|\| !!\(sessionOpts && sessionOpts\.noWorkspace === true\);/);
    assert.match(fn, /scope: chat\s*\? \(AI_SCOPES\.includes\(scopeOverride\)[\s\S]*?: noWorkspace \? 'read'/);
    // 多工作区下默认 workspace 也留空：windowWorkspacePath 那时为空、或退化成「活动文件
    // 所在目录」（可能属于别的仓库），猜出来的根比空更难排查。真正的根由调用方补 viewRoot。
    assert.match(fn, /workspace: \(noWorkspace \|\| deps\.multiWorkspace\(\)\) \? '' : deps\.workspace\(\)/);
    assert.match(fn, /noWorkspace,/);
    assert.match(fn, /desktopEnabled: !noWorkspace && /);
    // 默认标题回落「新会话」：标题正常生成的前提
    assert.match(fn, /title: title \|\| '新会话'/);
});

test('normalizeSession 读回 noWorkspace（只认 === true）', () => {
    const fn = sliceFunction(normSessionSrc, 'function normalizeSession(');
    assert.match(fn, /noWorkspace: raw\.noWorkspace === true,/);
});

test('buildSessionMeta 落盘 noWorkspace；读盘只隐藏历史 temp 档案、不滤 noWorkspace', () => {
    assert.match(store, /noWorkspace: \(session && session\.noWorkspace\) === true,/);
    assert.doesNotMatch(store, /temp: \(session && session\.temp\) === true/, '不再写 temp 字段');
    // 读盘过滤只认历史临时会话档案（meta.temp），不能把 noWorkspace 也滤掉（否则就不是持久会话了）
    const disk = read('../../src/ai/session/ai-session-disk.ts');
    assert.match(disk, /!includeTemp && meta\.temp === true/);
    assert.doesNotMatch(disk, /isNoWorkspaceSession\(\{noWorkspace: meta\.noWorkspace\}\)/);
});

// ---- 吸附守卫：不被工作区收养（核心） ----

test('adopt / sync / 起轮三处守卫都含 noWorkspace', () => {
    const adopt = sliceFunction(activation, 'function adoptWorkspaceSession()', '\n    async function ');
    assert.match(adopt, /isNoWorkspaceSession\(current\)/, '否则启动会被 bind 收养');

    const sync = sliceFunction(activation, 'async function syncWorkspaceToSession(');
    assert.match(sync, /isNoWorkspaceSession\(session\)/, '否则切过去会绑工作区');

    // TE4：起轮编排在 ai/turn/ai-turn-start.ts
    const turnSrc = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8').replace(/deps\./g, '');
    const turn = sliceFunction(turnSrc, 'async function startSessionTurnInner(', '\n    async function ');
    assert.match(turn, /!session\.workspace[\s\S]{0,140}?!isNoWorkspaceSession\(session\)/, '否则发第一条消息会被回填工作区');
    // 多工作区下连「回填」这一步都不走：那时 windowWorkspacePath 会退化成活动文件所在目录，
    // 无关会话会被悄悄绑到别的仓库（工具根、记忆、AGENTS.md 全跟着错）。
    assert.match(turn, /!session\.workspace && !workspace\.multi\(\)/,
        'startSessionTurnInner 的工作区回填必须有多工作区短路');
});

test('newSession 空会话复用排除 noWorkspace（当前 + 列表两处）', () => {
    const create = sliceFunction(activation, 'function newSession()');
    assert.match(create, /!isNoWorkspaceSession\(current\)/);
    assert.match(create, /\.filter\(item => !isNoWorkspaceSession\(item\)\)/);
});

test('legacy 回退不回填 noWorkspace 的工作区；认知预取跳过', () => {
    const legacy = sliceFunction(persistence, 'function loadLegacySessions(rawList');
    assert.match(legacy, /!session\.workspace && !isNoWorkspaceSession\(session\)/, 'legacy 回填不能收养无工作区会话');
    // TE4：认知预取在起轮内核
    const turnSrc2 = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8').replace(/deps\./g, '');
    assert.match(turnSrc2, /const shouldPrefetch = \(\) => !isNoWorkspaceSession\(session\) && !isDiscussionSideChat\(session\)/);
    assert.match(turnSrc2, /if \(experiment && shouldPrefetch\(\)\) \{\s*try \{ await prompt\.prefetch\(session\)/);
    assert.match(turnSrc2, /else \{\s*if \(shouldPrefetch\(\)\) await prompt\.prefetch\(session\)/);
    assert.equal([...turnSrc2.matchAll(/await prompt\.prefetch\(session\)/g)].length, 2, '默认和冻结路径的两处预取都受保护');
});

test('派生：分支 / 支线继承 noWorkspace 且清空 workspace', () => {
    // B33：branchSessionAt 迁 session/ai-session-lifecycle.ts
    const branchFn = readFileSync(new URL('../../src/ai/session/ai-session-lifecycle.ts', import.meta.url), 'utf8');
    assert.match(branchFn, /isUnbound\(branch\)\) branch\.workspace = ''/);
    assert.match(fork, /noWorkspace: src\.noWorkspace === true,/);
    assert.doesNotMatch(fork, /temp: src\.temp === true/, 'forkSettings 不再继承 temp');
    assert.match(sidechat, /isNoWorkspaceSession\(child\)\) child\.workspace = ''/);
});

// ---- 上下文：不注入工作区知识 + 独立定性块 ----

test('系统上下文：noWorkspace 独立定性块（不含已移除的 transient_session 块）', () => {
    assert.match(systemCtx, /import \{[^{}]*\bisNoWorkspaceSession\b[^{}]*\} from ['"][^'"]*ai-session-scope\.ts['"]/);
    assert.match(systemCtx, /const unbound = isNoWorkspaceSession\(session\);/);
    assert.match(systemCtx, /<no_workspace_session>/);
    assert.match(systemCtx, /这是一条不绑定工作区的持久会话/);
    assert.match(systemCtx, /重启应用后仍可继续/);
    assert.doesNotMatch(systemCtx, /<transient_session>/);
    assert.doesNotMatch(systemCtx, /transientOnly/);
    const block = sliceFunction(systemCtx, 'if (unbound) {', '\n        // 支线定性块');
    assert.doesNotMatch(block, /关闭应用后不再显示/);
});

// ---- 入口与去重 ----

test('newNoWorkspaceSession：用 noWorkspace 造会话、空标题、不接草稿、展开分组', () => {
    const fn = sliceFunction(sessionCreate, 'function newNoWorkspaceSession()');
    assert.match(fn, /createSessionData\('', \{noWorkspace: true\}\)/);
    assert.match(fn, /loadComposerDraft\(session\.id, null\)/, '不接工作区草稿');
    // 展开分组 + 滚到可见（revealSession 内含 expandWorkspaceGroup 与渲染）。
    // 工厂里的 revealSession 是端口别名，所以「真的是会话列表那个 revealSession」由下面这条钉住。
    assert.match(fn, /revealSession\(session\.id, session\)/, '展开「未关联工作区」分组并定位到新会话');
    assert.match(panel, /reveal: \(id, session\) => sessionListMod\.revealSession\(id, session\)/,
        '端口必须接到会话列表的 revealSession（不能换成别的渲染口）');
    assert.match(fn, /discardVirginOnLeave\(current\)/);
    assert.match(fn, /persistSessions\(\)/, '持久会话必须落盘');
    assert.match(fn, /isNoWorkspaceSession\(current\)/, '空会话复用判定');
    assert.match(fn, /logActivity\([^)]*noWorkspace: true/);
});

test('两个新建菜单都给出「新建会话沙盒」入口', () => {
    const newMenu = sliceFunction(sessionCreate, 'function showNewSessionMenu(): void {', '\n    // ');
    assert.match(newMenu, /label: '新建会话沙盒'/);
    assert.match(newMenu, /newNoWorkspaceSession\(\)/);
    const listMenu = sliceFunction(panel, 'function showSessionListMenu()');
    assert.match(listMenu, /label: '新建会话沙盒'/);
    assert.match(listMenu, /newNoWorkspaceSession\(\)/);
});

test('dedupe：无工作区空会话用独立 key，避免跨窗口误删', () => {
    // B42：去重搬进 session/ai-session-virgin.ts
    const virgin = read('../../src/ai/session/ai-session-virgin.ts');
    const fn = sliceFunction(virgin, 'function dedupe(');
    assert.match(fn, /isNoWorkspaceSession\(session\)/);
    assert.match(fn, /'\\u0000no-workspace'/, '哨兵含不可能字符，避免与真实工作区 key 撞名');
});

test('会话列表不再有「临时」徽标', () => {
    const list = read('../../src/ai/session/ai-session-list.ts');
    assert.doesNotMatch(list, /ai-session-badge temp/);
    assert.doesNotMatch(list, /badge\.textContent = '临时';/);
    assert.doesNotMatch(list, /isTransientSession/);
    assert.doesNotMatch(list, /isNoWorkspaceSession/, '列表不该为无工作区会话加任何徽标判定');
});
