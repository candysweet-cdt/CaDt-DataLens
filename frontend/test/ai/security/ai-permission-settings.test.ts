// ai-permission-settings.test.ts —— 项目级权限规则（.cadt/permissions.json）写通道的守卫。
// 覆盖：写侧走 AIProjectRulesWrite（锁 + 原子写，root 用会话根）/ 旧宿主回落 SaveFile /
// 没有工作区时明确报错 / 读-改-写链（addProjectRule）能把新规则带进同一次落盘。
// 纯工厂测试：opt 传空对象即可——各 renderXxx 都有「元素不存在就早退」的守卫，不需要 DOM。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIPermissionSettings} from '../../../src/ai/security/ai-permission-settings.ts';
import {emptyPermissionRules, PERMISSION_VERSION} from '../../../src/ai/security/ai-permissions.ts';

// 工厂构造时会给 window 挂 cadt-plugins-loaded 监听（插件注册表变化时原位刷新下拉）。
// 纯逻辑测试没有 DOM：这里只给最小的 addEventListener 桩，故整句放宽到 any。
(globalThis as any).window = globalThis.window || {addEventListener() {}};

// options 是逐例覆写的松散开关集合（默认 {} 会被推断成 {}，读键即报错）→ any。
function makeMod(options: any = {}) {
    const writes = [];
    const legacySaves = [];
    // 假磁盘：写通道落盘后 readTextFile 读得回来（读-改-写链的行为才可测）
    const disk = new Map();
    const backend = {
        async AIProjectRulesWrite(root, text) {
            writes.push({root, text});
            disk.set(root + '/.cadt/permissions.json', text);
        },
        async SaveFile(path, content, eol, hasBom, enc) {
            legacySaves.push({path, content, eol, hasBom, enc});
            disk.set(path, content);
        },
        async AIEnsureDir(dir) {
            legacySaves.push({dir});
        },
    };
    if (options.noAtomicWrite) delete backend.AIProjectRulesWrite;
    const rootOf = options.rootOf || ((session) => (session && session.workspace) || '');
    // aiPathDir 是历史接线的遗留桩字段（已不在 AIPermissionSettingsDeps 里）→ 放宽调用点
    const mod = (createAIPermissionSettings as any)({
        opt: options.opt || {},
        flash: () => {},
        backend,
        readTextFile: async (path) => {
            if (disk.has(path)) return {text: disk.get(path)};
            throw new Error('no file');
        },
        currentSession: (view?: 'command-grants') => {
            const read = options.currentSession || (() => options.session || null);
            if (view === 'command-grants') return options.grantOwner === false ? null : {session: read()};
            return read();
        },
        saveAIConfig: () => {},
        aiNormalizePath: (p) => String(p == null ? '' : p).replace(/\\/g, '/'),
        aiPathDir: (p) => String(p).replace(/\/[^/]*$/, ''),
        aiPathKey: (p) => String(p == null ? '' : p).toLowerCase(),
        aiProjectRoot: rootOf,
        aiWorkspaceKey: (p) => String(p == null ? '' : p).toLowerCase(),
        getConfig: () => options.config || {profiles: [], approvedPaths: []},
        localClassifier: () => options.classifier || null,
        openSettings: () => {},
        getPluginCommandClassifiers: () => options.plugins || [],
        getPermissionAudit: () => [],
    }, {});
    return {mod, writes, legacySaves};
}

test('saveProjectRules 走 AIProjectRulesWrite：root 是会话根，原文不带路径拼接', async () => {
    const {mod, writes, legacySaves} = makeMod();
    const path = await mod.saveProjectRules(emptyPermissionRules(), {workspace: 'D:/ws'});
    assert.equal(path, 'D:/ws/.cadt/permissions.json');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].root, 'D:/ws', '首参是工作区根（后端自己拼 .cadt/permissions.json）');
    const parsed = JSON.parse(writes[0].text);
    assert.equal(parsed.version, PERMISSION_VERSION);
    assert.deepEqual(Object.keys(parsed).sort(), ['command', 'version', 'web', 'write']);
    assert.equal(legacySaves.length, 0, '有锁通道时不该再直写 SaveFile');
});

test('saveProjectRules：没有工作区直接报错，不调用任何写通道', async () => {
    const {mod, writes, legacySaves} = makeMod({rootOf: () => ''});
    await assert.rejects(() => mod.saveProjectRules(emptyPermissionRules()), /当前没有工作区/);
    assert.equal(writes.length, 0);
    assert.equal(legacySaves.length, 0);
});

test('saveProjectRules：旧宿主没有 AIProjectRulesWrite 时回落 SaveFile（目录先建）', async () => {
    const {mod, legacySaves} = makeMod({noAtomicWrite: true});
    await mod.saveProjectRules(emptyPermissionRules(), {workspace: 'D:/ws'});
    assert.deepEqual(legacySaves[0], {dir: 'D:/ws/.cadt'}, '先建 .cadt 目录（旧 SaveFile 不建父目录）');
    const saved = legacySaves.find((item) => item.path);
    assert.equal(saved.path, 'D:/ws/.cadt/permissions.json');
    assert.equal(saved.eol, 'lf');
    assert.equal(JSON.parse(saved.content).version, PERMISSION_VERSION);
});

test('addProjectRule 读-改-写链：新规则进同一次 AIProjectRulesWrite 落盘', async () => {
    const session = {id: 's1', workspace: 'D:/ws'};
    const {mod, writes} = makeMod({session});
    const added = await mod.addProjectRule('command', 'allow', 'git status:*');
    assert.equal(added, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].root, 'D:/ws');
    assert.deepEqual(JSON.parse(writes[0].text).command.allow, ['git status:*']);
    // 重复添加同一规则：归一化后判定已存在，不再落盘
    const again = await mod.addProjectRule('command', 'allow', 'git status:*');
    assert.equal(again, false);
    assert.equal(writes.length, 1);
});

function previewFixture(previewAll: (...args: any[]) => any) {
    const opt = {localClassifierTest: {value: 'sample alpha'}, localClassifierTestResult: {textContent: ''}};
    const config = {localClassifierEnabled: true, localClassifierStrictness: 'standard'};
    const blocked = () => assert.fail('预览不能触发正式判定、旧的纯线性测试或学习');
    const {mod, writes, legacySaves} = makeMod({
        opt, config, classifier: {previewAll, classifyAll: blocked, scoreText: blocked, recordDecision: blocked},
    });
    return {mod, opt, config, writes, legacySaves};
}

test('设置预览展示线性、插件和聚合分数，不调用授权或写盘', async () => {
    const {mod, opt, writes, legacySaves} = previewFixture(async (text) => {
        assert.equal(text, 'sample alpha');
        return {allow: false, score: 0.25, threshold: 0.15, layers: [
            {id: 'builtin-linear', score: 0.02}, {id: 'plugin:sample', label: 'ONNX', score: 0.25},
        ]};
    });
    await mod.runLocalClassifierTest();
    assert.match(opt.localClassifierTestResult.textContent, /仅预览，不授权.*线性 0.020.*ONNX 0.250.*综合 0.250/);
    assert.equal(writes.length + legacySaves.length, 0);
});

test('设置预览：未配置、不可用和需要人工不能显示成零分或放行', async () => {
    for (const decision of [null, {score: null, manualRequired: true}, {score: 0.01, manualRequired: true}]) {
        const {mod, opt} = previewFixture(async () => decision);
        await mod.runLocalClassifierTest();
        assert.match(opt.localClassifierTestResult.textContent, decision ? /必须人工复核/ : /未评估/);
        assert.doesNotMatch(opt.localClassifierTestResult.textContent, /放行|综合|0\.000/);
    }
});

test('设置预览：过期的异步结果不能覆盖新输入', async () => {
    let finish: (value: any) => void;
    const {mod, opt} = previewFixture((text) => text === 'sample alpha' ?
        new Promise(resolve => { finish = resolve; }) : Promise.resolve({manualRequired: true, reason: '新结果'}));
    const old = mod.runLocalClassifierTest();
    opt.localClassifierTest.value = 'sample beta';
    await mod.runLocalClassifierTest();
    finish({allow: true, score: 0.01});
    await old;
    assert.match(opt.localClassifierTestResult.textContent, /新结果/);
});

test('状态首绘：只读预览，假时钟推进后没有正式初始化、重训或写盘', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let learned = 0, previews = 0;
    const opt = {localClassifierStatus: {textContent: ''}};
    const classifier = {
        ensureLoaded() { setTimeout(() => { learned++; }, 1); return Promise.resolve(); },
        getStatus() { return {}; },
        async previewStatus() { previews++; return {factoryVersion: 'fixture', sampleCount: 2, deltaDims: 3}; },
    };
    const {mod, writes, legacySaves} = makeMod({opt, classifier, plugins: [{id: 'mock'}],
        config: {localClassifierEnabled: true, localClassifierPersonalize: true}});
    mod.renderLocalClassifierSettings();
    await Promise.resolve();
    t.mock.timers.tick(5000);
    assert.equal(previews, 1);
    assert.match(opt.localClassifierStatus.textContent, /fixture.*样本 2/);
    assert.equal(learned + writes.length + legacySaves.length, 0);
});

test('注册代：状态未知、已知缺票、确证未装不得混为一谈', async () => {
    const opt = {localClassifierStatus: {textContent: ''}};
    let pending = true;
    const expectedIds: string[] = [];
    const {mod} = makeMod({opt, config: {localClassifierEnabled: true, localClassifierLinear: 'off'},
        classifier: {getSemanticReadiness: () => ({pending, expectedIds})}});
    await mod.renderLocalClassifierStatus();
    assert.match(opt.localClassifierStatus.textContent, /待确认/);
    pending = false;
    expectedIds.push('fixture:mock');
    await mod.renderLocalClassifierStatus();
    assert.match(opt.localClassifierStatus.textContent, /未就绪/);
    expectedIds.length = 0;
    await mod.renderLocalClassifierStatus();
    assert.match(opt.localClassifierStatus.textContent, /未安装/);
});

test('会话授权按实际宿主隔离：独立窗不呈现派生按钮或误清，主窗仅操作所显示的会话', async t => {
    class Elem {
        children: Elem[] = [];
        field = {disabled: true};
        closest(tag: string) { return tag === 'fieldset' ? this.field : null; }
        textContent = ''; disabled = false;
        onclick?: () => void;
        set innerHTML(_: string) { this.children = []; }
        appendChild(child: Elem) { this.children.push(child); }
        append(...els: Elem[]) { this.children.push(...els); }
        addEventListener(_name: string, fn: () => void) { this.onclick = fn; }
    }
    const oldDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {createElement: () => new Elem()}});
    t.after(() => { if (oldDocument) Object.defineProperty(globalThis, 'document', {configurable:true, value:oldDocument}); else Reflect.deleteProperty(globalThis, 'document'); });
    const s1 = {id:'s1', workspace:'/mock/one'}, s2 = {id:'s2', workspace:'/mock/two'};
    const a = {mode:'exact', command:'fixture one', cwd:'/mock/one'}, b = {mode:'exact', command:'fixture two', cwd:'/mock/two'};
    const make = (owns: boolean) => {
        const list = new Elem(), clear = new Elem();
        let current = s1, reads = 0;
        const ret = makeMod({opt: {permissionsSession:list, permissionsSessionClear:clear},
            grantOwner: owns, currentSession: () => { reads++; return current; }});
        const mod = ret.mod;
        let cleared = 0;
        mod.bindSessionGrantClear(() => { cleared++; });
        const forceClick = () => { assert.ok(clear.onclick); clear.onclick(); return cleared; };
        mod.commandApprovalRules.set(s1.id,[a]); mod.commandApprovalRules.set(s2.id,[b]);
        return {...ret, mod, list, clear, forceClick, reads: () => reads,
            select: (s: typeof s1) => { current = s; }};
    };
    const aux = make(false), main = make(true);
    for (let i=0;i<2;i++) {
        aux.mod.renderPermissionSettings();
        assert.equal(aux.clear.field.disabled, true); assert.equal(aux.clear.disabled, true); assert.equal(aux.list.children.length, 1);
        assert.match(aux.list.children[0].textContent, /设置窗口不持有会话/);
        assert.equal(aux.list.children[0].children.length, 0);
        assert.equal(aux.forceClick(), 0);
    }
    assert.equal(aux.reads(), 0); assert.equal(aux.writes.length, 0);
    main.mod.renderPermissionSettings();
    assert.equal(main.clear.field.disabled, false); assert.equal(main.clear.disabled, false);
    const [,,project,remove] = main.list.children[0].children;
    assert.equal(project.textContent, '存入项目'); assert.equal(remove.textContent, '×');
    main.select(s2); project.onclick?.(); remove.onclick?.();
    assert.equal(main.forceClick(), 0);
    await Promise.resolve();
    assert.equal(main.writes.length, 0); assert.equal(main.mod.commandRulesFor(s1).length, 1);
    assert.equal(main.mod.commandRulesFor(s2).length, 1);
    main.mod.renderPermissionSettings(); assert.equal(main.forceClick(), 1);
    assert.equal(main.forceClick(), 1); assert.equal(main.mod.commandRulesFor(s2).length, 0);
    main.select(s1); main.mod.renderPermissionSettings(); const [,,saveOne,removeOne] = main.list.children[0].children;
    saveOne.onclick?.(); main.select(s2);
    await new Promise(resolve => setImmediate(resolve)); assert.equal(main.writes.length, 0);
    main.select(s1); saveOne.onclick?.(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(main.writes.length, 1); assert.equal(main.writes[0].root, s1.workspace);
    removeOne.onclick?.(); assert.equal(main.mod.commandRulesFor(s1).length, 0);
    assert.equal(aux.mod.commandRulesFor(s1).length, 1);
    assert.equal(aux.mod.commandRulesFor(s2).length, 1);
});
