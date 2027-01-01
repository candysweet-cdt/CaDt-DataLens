// ai-session-persistence-wiring.test.ts —— 持久化控制器在生产装配里的接线守卫（B35）。
//
// 行为在 ai-session-persistence.test.ts 里按真实控制器跑；这里守的是**装配**：
// 面板大闭包 node 里实例化不了（Wails 后端 + DOM），所以按项目 wiring 惯例做源码断言。
// 它必须能在两种退化下失败：
//   ① 面板不再构造控制器、或某个窗口入口（boot / open / pagehide）绕过控制器直接读写了；
//   ② 旧写口被恢复（工厂重新长出 storageMode / persistLegacySessions，或宿主再自持
//      storageFallback / pendingPersist / lastDiskLoadAt 这类策略位）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../../src/ai/ai-panel.ts'));
const factory = read('../../../src/ai/compose/session-factory.ts');
const persistenceSrc = read('../../../src/ai/session/ai-session-persistence.ts');

function sliceFunction(source, marker, nextMarker = '\n    function ') {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const end = source.indexOf(nextMarker, start + marker.length);
    return source.slice(start, end < 0 ? undefined : end);
}

test('面板构造并持有唯一持久化控制器（策略不再散在宿主）', () => {
    assert.match(panel, /const persistence = createAISessionPersistence\(\{/,
        '面板必须构造持久化控制器');
    // 五组核心依赖都在调用点（键名与 deps 契约一致，deps-contract 另有逐键对账）
    const call = panel.slice(panel.indexOf('createAISessionPersistence({'));
    const body = call.slice(0, call.indexOf('\n    });'));
    for (const key of ['store', 'registry', 'kv', 'sessions', 'guard', 'host', 'ui', 'config']) {
        assert.match(body, new RegExp('\\n\\s{8}' + key + ':'), '控制器调用点缺少 ' + key + ' 端口');
    }
});

test('五个持久化策略位不再由宿主自持', () => {
    for (const name of ['storageFallback', 'pendingPersist', 'lastDiskLoadAt', 'sessionStoreErrorAt', 'storageFailAt']) {
        const decl = new RegExp('(?:^|\\n)\\s{4}(?:let|var|const)\\s+' + name + '\\b');
        assert.doesNotMatch(panel, decl, '宿主又自持了 ' + name + '（应归控制器）');
    }
});

test('窗口入口全部经控制器：boot / ready / open / pagehide', () => {
    const boot = sliceFunction(panel, 'function boot() {');
    assert.match(boot, /initSessionList\(persistence\.loadInitialSessions\(\)\)/,
        'boot 的启动列表必须由控制器同步准备');
    assert.ok(boot.indexOf('initSessionList(') < boot.indexOf('init();'),
        '启动列表必须先于 init() 灌入（加载态与首帧依赖它）');

    const ready = sliceFunction(panel, 'function whenSessionsReady() {');
    assert.match(ready, /return persistence\.whenReady\(\)/, 'ready 必须共用控制器的首次加载 Promise');

    const bootstrap = sliceFunction(panel, 'function bootstrapSessionStorage() {');
    assert.match(bootstrap, /persistence\.whenReady\(\)/, 'bootstrapSessionStorage 应保留为同名薄转发');
    assert.doesNotMatch(bootstrap, /sessionStore\.loadMetas|rewriteSession|cleanupLegacySessions/,
        '读盘与迁移不许回到宿主');

    const reload = sliceFunction(panel, 'function reloadStoredAIState() {');
    assert.match(reload, /persistence\.reloadOnOpen\(\)/, '打开面板的会话重读必须走控制器');
    assert.doesNotMatch(reload, /sessionStore\.loadMetas|overlayHydrated|metasDiffer/,
        '读盘链不许留在宿主里');

    const pagehide = panel.slice(panel.indexOf("window.addEventListener('pagehide'"));
    assert.match(pagehide.slice(0, 400), /persistence\.flushOnPageHide\(\)/,
        'pagehide 冲刷必须走控制器（模式判定与 flush 在同一处）');
    assert.doesNotMatch(pagehide.slice(0, 400), /sessionStore\.flush\(\)/,
        '宿主不许自己再判一次模式并 flush');
});

test('写入口只剩三个提升转发（按就绪写入 / 审批先失效 / 模式判定）', () => {
    const persist = sliceFunction(panel, 'function persistSessions() {');
    assert.match(persist, /persistence\.persist\(\)/);

    const approval = sliceFunction(panel, 'function persistApprovalMutation(session, toolMessage) {');
    assert.match(approval, /persistence\.persistApproval\(session, toolMessage\)/);
    assert.doesNotMatch(approval, /invalidateMessage/, '先 invalidate 再持久化的次序应在控制器里');

    const useDisk = sliceFunction(panel, 'function sessionUseDisk() {');
    assert.match(useDisk, /persistence\.useDisk\(\)/);

    // 写盘失败提示同样只有一个出口（节流位在控制器）
    const notify = sliceFunction(panel, 'function notifySessionStoreError(');
    assert.match(notify, /persistence\.notifyStoreError\(error,\s*id\)/, '写盘错误必须保留所属会话');
    assert.match(panel, /note:\s*\(id,\s*text\)\s*=>\s*setSaveWarning\(id,\s*text\)/);
    assert.match(panel, /clearNote:\s*id\s*=>\s*setSaveWarning\(id\)/);
});

test('重读结果的宿主收尾仍由 applyLoadedSessions 负责视图与未读', () => {
    const projection = read('../../../src/ai/session/ai-session-presentation.ts');
    const apply = sliceFunction(projection, 'function applyLoadedSessions(');
    assert.match(panel, /onReloadApplied: result => sessionDomain\.presentation\.applyLoadedSessions\(result\)/);
    assert.doesNotMatch(sliceFunction(panel, 'function reloadStoredAIState() {'), /applyLoadedSessions\(/,
        '一次替换不能再从 Promise 链触发第二次投影');
    assert.match(apply, /result\.status !== 'replaced'/, '只有提交过才需要收尾');
    assert.match(apply, /renderSessionList\(\)/);
    assert.match(apply, /syncActiveSessionUI\(true\)/);
    assert.match(apply, /sessions\.evict\(\)/);
    assert.match(factory, /evict: ports\.lifecycle\.evict/);
    assert.match(panel, /evict: \(\) => scheduleEvict\(\)/);
    assert.doesNotMatch(apply, /sessionRegistry\.replaceAll|mergeLoadedSessions/,
        '合并与提交归控制器；宿主负责的只是视图收尾');
});

test('组合工厂不再长出旧存储策略（否则等于两条写口）', () => {
    for (const name of ['storageMode', 'legacySessionsRaw', 'loadLegacySessions', 'migratedSessionIDs',
        'markMigratedSessionIDs', 'cleanupLegacySessions', 'pickSessionToDrop', 'persistLegacySessions',
        'effectiveStorageMode']) {
        assert.doesNotMatch(factory, new RegExp('function ' + name + '\\b'),
            '会话工厂又长出了 ' + name + '（B35 已迁控制器）');
        assert.doesNotMatch(factory, new RegExp('\\n\\s+' + name + ':\\s'),
            'SessionDomain 又导出了 ' + name);
    }
    assert.doesNotMatch(factory, /fallback:\s*\{get:/, '工厂不该再收 fallback 端口');
    assert.doesNotMatch(factory, /failedAt:\s*\{get:/, '工厂不该再收 failedAt 端口');
    assert.doesNotMatch(factory, /storageFailed:/, '工厂不该再收旧缓存写失败端口');
    assert.doesNotMatch(factory, /kvGet|kvSetJson/, '旧存储读写不该留在工厂里');
});

test('控制器自身仍保留三条启动分支与五个策略位（防止被改成空壳）', () => {
    for (const branch of ["source: 'legacy'", "source: 'disk'", "source: 'fallback'"]) {
        assert.ok(persistenceSrc.includes(branch), '缺少启动分支：' + branch);
    }
    assert.match(persistenceSrc, /const sessionStoreErrorAt = new Map<string,\s*number>/, '会话写盘失败分别节流');
    for (const name of ['storageFallback', 'pendingPersist', 'lastDiskLoadAt', 'storageFailAt']) {
        assert.match(persistenceSrc, new RegExp('let ' + name), '控制器应持有 ' + name);
    }
    // 迁移确认必须看 whenIdle 的结果，而不是 rewriteSession 的返回值
    assert.match(persistenceSrc, /await deps\.store\.whenIdle\(session\.id\)/,
        '迁移确认要用显式写入结果（rewrite/flush 可能正常返回而写入已失败）');
});
