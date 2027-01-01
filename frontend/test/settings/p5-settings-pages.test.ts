// p5-settings-pages.test.ts：P5 Batch 4 独立设置 AI 各页 + 存储防护 / 计划清理接入。
// 纯函数（core 白名单字段 / 个性化 / 提示词 / 权限策略）＋源码守卫＋真 DOM 夹具：
// 读改存重开、CAS 冲突合并、失败保留与不改值重试、密钥不泄露、危险动作必须确认且不可重放。
import {forwardSettingsOwnerReceipt} from '../../src/settings/runtime/settings-owner-action.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';
import {createAIPageConfigStore} from '../../src/core/ai-settings/page-config-store.ts';
import {AI_PAGE_CONFIG_KEYS, extractModelSurfaces, resolvePageToolFailureMax, clampPageParallelLimit} from '../../src/core/ai-settings/page-fields.ts';
import {normalizePersona} from '../../src/core/ai-settings/persona.ts';
import {normalizePromptCatalog, AI_BUILTIN_PROMPTS} from '../../src/core/ai-settings/prompts.ts';
import {normalizeDefaultScope, resolveStoredDefaultScope, normalizeTurnReviewPolicy} from '../../src/core/ai-settings/permissions.ts';
import {catalogSummaryFromText} from '../../src/core/ai-settings/model-catalog-summary.ts';
import {AI_ACCOUNT_PROVIDERS, applyAccountSave} from '../../src/core/ai-settings/page-fields.ts';
import {createSettingsOwnerPageOpener, settingsOwnerView} from '../../src/settings/runtime/settings-owner-destination.ts';
import {APP_PAGES} from '../../src/core/app-pages.ts';

const MODULES = ['./test/_helpers/p5-settings-pages-fixture.ts'];
const STRICT = {strict: true};
const read = (rel: string) => readFileSync(new URL('../../src/' + rel, import.meta.url), 'utf8');

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

function memoryStore() {
    let mirror = '';
    return {
        readKey: () => null,
        readMirror: () => mirror,
        writeMirror: (text: string) => { mirror = text; },
        redactMirror: (text: string) => text.replace(/"apiKey":"[^"]*"/g, '"apiKey":""'),
        mirror: () => mirror,
    };
}

test('core 纯逻辑：白名单字段归一、模型摘要脱敏、个性化 / 提示词 / 权限策略共用口径', () => {
    assert.equal(AI_PAGE_CONFIG_KEYS.includes('preferences'), true);
    assert.equal((AI_PAGE_CONFIG_KEYS as readonly string[]).includes('profiles'), false);
    assert.equal((AI_PAGE_CONFIG_KEYS as readonly string[]).includes('apiKey'), false);

    const raw = {
        profiles: [{
            id: 'acct', name: '合成账号', provider: 'openai', apiKey: 'sk-synthetic-secret-4001',
            baseURL: 'https://secret.example/v1', extraHeaders: {Authorization: 'Bearer synthetic'},
            models: [{id: 'm1', model: '模型甲'}],
        }],
        profileGroups: [{id: 'g1', name: '分组甲', models: [{id: 'gm1', model: '模型乙'}]}],
    };
    const surfaces = extractModelSurfaces(raw);
    const text = JSON.stringify(surfaces);
    assert.ok(!text.includes('sk-synthetic-secret-4001') && !text.includes('secret.example') && !text.includes('Bearer'), '模型摘要不得带出密钥/地址/请求头');
    assert.equal(surfaces.accountSummaries[0].hasApiKey, true);
    assert.equal(surfaces.accountSummaries[0].modelCount, 1);
    assert.deepEqual(surfaces.modelOptions.map(o => o.ref), ['acct|m1']);

    assert.equal(resolvePageToolFailureMax(undefined), 5);
    assert.equal(resolvePageToolFailureMax(0), 0);
    assert.equal(resolvePageToolFailureMax(1), 3);
    assert.equal(resolvePageToolFailureMax(99), 20);
    assert.equal(clampPageParallelLimit('99', 'scan'), 32);
    assert.equal(clampPageParallelLimit('', 'lite-read'), 12);

    const persona = normalizePersona({assistantName: {custom: ' 合成名 '}, userLabel: '称呼', replyStyle: 'snarky'});
    assert.equal(persona.assistantName.custom, '合成名');
    assert.equal(persona.replyStyle, 'snarky');
    assert.equal(normalizePersona(null).replyStyle, 'default');

    const catalog = normalizePromptCatalog([{id: 'c1', name: '自定义', content: '正文'}], 'missing');
    assert.ok(catalog.prompts.length >= AI_BUILTIN_PROMPTS.length);
    assert.ok(catalog.prompts.some(p => p.id === 'c1'));
    assert.equal(catalog.activePromptId, catalog.prompts[0].id, '失效的 activePromptId 应回落首项');

    assert.equal(normalizeDefaultScope('bogus'), 'auto');
    assert.equal(resolveStoredDefaultScope('read', false), 'auto', '旧配置隐式 read 应迁移为 auto');
    assert.equal(resolveStoredDefaultScope('read', true), 'read', '显式选择的 read 应保留');
    const policy = normalizeTurnReviewPolicy({capture: true, history: true, maxTurns: 9999, days: 0});
    assert.deepEqual(policy, {capture: true, history: true, maxTurns: 500, days: 1});
});

test('页级窄端口：白名单字段可读写、只读字段不可改、无密钥外泄', async () => {
    const storeDeps = memoryStore();
    let disk = JSON.stringify({
        profiles: [{id: 'acct', name: '合成账号', apiKey: 'sk-synthetic-secret-4002', models: [{id: 'm1', model: '模型甲'}]}],
        preferences: [],
        approvedPaths: ['D:/approved'],
        untouched: 'keep',
    });
    let writes = 0;
    const backend = {
        AIConfigRead: async () => disk,
        AIConfigWrite: async () => { throw Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            writes++;
            if (disk !== String(base || '')) return {written: false, current: disk};
            disk = data;
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'bak',
    };
    const store = createAIPageConfigStore({backend, store: storeDeps, flash: () => {}, now: () => 1000});
    assert.equal(await store.load(), true);
    const view = store.getPageConfig();
    const keys = Object.keys(view);
    assert.deepEqual(keys, [...AI_PAGE_CONFIG_KEYS]);
    assert.ok(!JSON.stringify(view).includes('sk-synthetic-secret-4002'), '视图不得包含密钥');
    view.persona = {userLabel: '称呼', assistantName: {custom: '名字'}, replyStyle: 'tangerine', personaText: '人设', customInstructions: ''} as any;
    view.helperModel = 'acct|m1';
    view.defaultScope = 'full';
    const approvedDesc = Object.getOwnPropertyDescriptor(view, 'approvedPaths');
    assert.ok(approvedDesc && typeof approvedDesc.get === 'function' && approvedDesc.set === undefined, 'approvedPaths 只读视图应只有 getter');
    try { (view as any).approvedPaths = []; } catch { /* 严格模式对只读属性赋值应抛错 */ }
    view.toolFailureMax = 100 as any;
    view.toolExecEnabled = false;
    view.turnReview = {capture: true, history: true, maxTurns: 30, days: 9};
    assert.equal(await store.save(), true);
    const saved = JSON.parse(disk);
    assert.equal(saved.persona.assistantName.custom, '名字');
    assert.equal(saved.helperModel, 'acct|m1');
    assert.equal(saved.defaultScope, 'full');
    assert.equal(saved.defaultScopeExplicit, true);
    assert.equal(saved.toolFailureMax, 20);
    assert.equal(saved.toolExecEnabled, false, '工具执行总开关应随页面视图写回');
    assert.deepEqual(saved.turnReview, {capture: true, history: true, maxTurns: 30, days: 9});
    assert.deepEqual(saved.approvedPaths, ['D:/approved'], '只读字段赋空不得改写');
    assert.equal(saved.untouched, 'keep');
    assert.equal(saved.profiles[0].apiKey, 'sk-synthetic-secret-4002', '写回应保留原密钥');
    assert.ok(storeDeps.mirror().includes('"apiKey":""') && !storeDeps.mirror().includes('sk-synthetic-secret-4002'), '镜像去密钥');
    view.helperModel = 'acct|missing';
    assert.equal(await store.save(), true);
    assert.equal(JSON.parse(disk).helperModel, '', '无效模型引用应被清空');
    const idle = writes;
    await store.retry();
    assert.equal(writes, idle, '成功后的空闲重试不重复写盘');
});

test('源码守卫：core 共享纯逻辑、候选禁用危险项、危险动作复用既有安全实现', () => {
    for (const file of ['core/ai-settings/persona.ts', 'core/ai-settings/prompts.ts', 'core/ai-settings/permissions.ts', 'core/ai-settings/page-fields.ts', 'core/settings/plan-cleanup.ts']) {
        const src = read(file);
        assert.ok(!/from '[^']*\/(ai|settings|shell)\//.test(src), file + ' 只依赖 core，不得 import 业务域');
    }
    const host = read('settings/runtime/ai-settings-pages.ts');
    assert.ok(!/from '[^']*\/ai\//.test(host), '设置宿主不得直接 import ai/');
    assert.ok(!/document\.createElement\('(input|select|button|textarea)'/.test(host), '控件必须走 core/ui 工厂');
    assert.ok(!host.includes('window.prompt'), '禁止回退 window.prompt');
    assert.match(host, /clearSessions\.disabled = true/, '清空全部 AI 会话必须禁用');
    assert.match(host, /sessionClear\.disabled = !ownerActionAvailable\(\)/, '清除本会话授权仅在来源代次与委托能力就绪时启用');
    assert.match(host, /ai-opt-clear-sessions/, '候选显式处理清空全部会话按钮');
    assert.match(host, /ai-opt-perm-session-clear/, '候选显式处理清除本会话授权按钮');
    assert.match(host, /runOwnerSessionAction\('session-clear-grants'\)/, '清除本会话授权必须委托来源窗口');
    assert.match(host, /runOwnerSessionAction\('turn-review-clear'\)/, '清理当前会话差异正文必须委托来源窗口');
    assert.match(host, /SettingsOwnerAction/, '会话动作只经受限委托绑定');
    const store = read('core/ai-settings/page-config-store.ts');
    for (const banned of ['readTextFile', 'WriteFile', 'run_command', 'ensureAiPanel', 'ai-panel', 'apiKey']) {
        assert.ok(!store.includes(banned), '窄端口不得出现 ' + banned);
    }
    const entry = read('shell/windows/entries/settings-window.ts');
    assert.ok(!/from '[^']*\/ai\//.test(entry), '独立设置入口不得 import ai/');
    assert.ok(!entry.includes('createSettingsPaneExternalTools'), '候选不得装配外部工具面板');
    assert.match(entry, /createSettingsPaneWipeguard[\s\S]{0,800}trackDestructiveOperation|createSettingsPaneWipeguard/, '候选复用既有防护实现');
    assert.match(entry, /createSettingsPanePlanCleanup/, '候选复用既有计划清理实现');
    assert.match(entry, /planCleanupCore/, '计划清理纯逻辑来自共享 core 域');
    assert.match(entry, /WipeGuardConfigure/, '防护配置经既有后端接口同步');
    const normalized = read('ai/config/ai-config-normalize.ts');
    assert.match(normalized, /from '\.\.\/core\/ai-persona\.ts'|from '\.\.\/\.\.\/core\/ai-settings\/persona\.ts'|ai-persona\.ts/, '主域仍使用共享个性化纯逻辑（兼容转发）');
    const legacyPersona = read('ai/core/ai-persona.ts');
    assert.match(legacyPersona, /export \* from '\.\.\/\.\.\/core\/ai-settings\/persona\.ts'/, 'ai 侧旧路径只做转发');
    const legacyPlan = read('ai/core/plan-cleanup.ts');
    assert.match(legacyPlan, /export \* from '\.\.\/\.\.\/core\/settings\/plan-cleanup\.ts'/, '计划清理旧路径只做转发');
});

// 两组各自创建并释放宿主，分开运行，避免累计等待耗尽同一页的虚拟时间预算。
test('AI 个性化与上下文（真 DOM）：读改存重开、失败重试、冲突合并', t => {
    inBrowser(t, MODULES, async ({verifyAIPagesPersonaAndContext}, check) => {
        await verifyAIPagesPersonaAndContext(check);
    }, '', '', STRICT);
});

test('AI 模型与权限（真 DOM）：模型脱敏、权限策略与禁用守卫', t => {
    inBrowser(t, MODULES, async ({verifyAIPagesModelsPermissionsAndGuards}, check) => {
        await verifyAIPagesModelsPermissionsAndGuards(check);
    }, '', '', STRICT);
});

test('存储页追加区块（真 DOM）：工作区防护与计划清理复用既有实现、确认前不执行危险动作、不可重放', t => {
    inBrowser(t, MODULES, async ({verifyStorageGuardAndPlanCleanupWiring}, check) => {
        await verifyStorageGuardAndPlanCleanupWiring(check);
    }, '', '', STRICT);
});

test('语音输入（真 DOM）：读取 / 写入 settings.voiceInput、MCP 工具清单与来源动作', t => {
    inBrowser(t, MODULES, async ({verifyVoiceInputWiring}, check) => {
        await verifyVoiceInputWiring(check);
    }, '', '', STRICT);
});

test('目录摘要、账号编辑视图与白名单写入：无密钥外泄、组内成员模型只读、CAS 冲突合并', async () => {
    assert.deepEqual(catalogSummaryFromText(''), {ok: false});
    assert.deepEqual(catalogSummaryFromText('{"models":[]}'), {ok: false});
    assert.deepEqual(catalogSummaryFromText('<html>403</html>'), {ok: false});
    assert.deepEqual(catalogSummaryFromText('{"version":"v1","models":[{"id":"a"},{"id":""},{"x":1}]}'), {ok: true, version: 'v1', count: 1});
    assert.deepEqual(AI_ACCOUNT_PROVIDERS, ['openai', 'anthropic', 'responses']);

    const raw: any = {
        profiles: [
            {id: 'a1', name: '账号甲', provider: 'openai', baseURL: 'https://a.example/v1', apiKey: 'sk-synthetic-view-1', extraHeaders: {Authorization: 'Bearer h'}, models: [{id: 'm1', model: '模型甲'}]},
            {id: 'a2', name: '组员', provider: 'openai', groupId: 'g1', apiKey: '', models: []},
        ],
        profileGroups: [{id: 'g1', name: '分组甲', models: [{id: 'gm1', model: '分组模型'}]}],
        activeProfileId: 'a1', unknownKeep: {x: 1},
    };
    const ids = (() => { let n = 0; return () => 'gen-' + (++n); })();
    const runtime = {id: (prefix: string) => prefix + ids(), now: () => 1};
    // 编辑视图不含密钥 / 请求头。
    const storeDeps = {
        readKey: () => null, readMirror: () => '', writeMirror: () => {},
        redactMirror: (text: string) => text.replace(/"apiKey":"[^"]*"/g, '"apiKey":""'),
    };
    let disk = JSON.stringify(raw);
    let writes = 0;
    const backend = {
        AIConfigRead: async () => disk,
        AIConfigWrite: async () => { throw Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            writes++;
            if (disk !== String(base || '')) return {written: false, current: disk};
            disk = data;
            return {written: true, current: ''};
        },
    };
    const store = createAIPageConfigStore({backend, store: storeDeps, flash: () => {}, now: () => 1, id: (p: string) => p + ids()});
    assert.equal(await store.load(), true);
    const a1 = store.accountForEdit('a1')!;
    assert.equal(a1.hasApiKey, true);
    assert.equal(a1.modelEditable, true);
    assert.ok(!JSON.stringify(a1).includes('sk-synthetic-view-1') && !JSON.stringify(a1).includes('Bearer'), '账号编辑视图不得带出密钥或请求头');
    const secretA1 = await store.accountSecretForEdit('a1');
    assert.equal(secretA1?.apiKey, 'sk-synthetic-view-1', '编辑器密钥回填通道读回明文密钥');
    assert.equal(secretA1?.headersText, 'Authorization=Bearer h', '编辑器请求头回填通道读回请求头');
    assert.equal(await store.accountSecretForEdit('missing'), null);
    const a2 = store.accountForEdit('a2')!;
    assert.equal(a2.grouped, true);
    assert.equal(a2.modelEditable, false);
    assert.equal(a2.models[0].model, '分组模型');

    // 新建账号：单向写入密钥；镜像去密钥；未知字段保留。
    assert.equal(await store.saveAccount({name: '新账号', provider: 'responses', baseURL: 'https://n.example', apiKey: 'sk-synthetic-write-2', modelIds: ['m-new-a', 'm-new-b']}), true);
    let saved = JSON.parse(disk);
    const created = saved.profiles.find((p: any) => p.name === '新账号');
    assert.ok(!!created && created.apiKey === 'sk-synthetic-write-2' && created.models.length === 2);
    assert.equal(saved.unknownKeep.x, 1);
    assert.ok(storeDeps.readMirror() === '' || !storeDeps.readMirror().includes('sk-synthetic-write-2'));
    assert.ok(!JSON.stringify(store.getPageConfig()).includes('sk-synthetic-write-2'), '页面视图仍不得包含密钥');
    assert.equal(store.accountForEdit(created.id)!.hasApiKey, true);

    // 更新留空密钥保留原值；组内成员忽略模型清单改动。
    assert.equal(await store.saveAccount({id: created.id, name: '新账号改', provider: 'responses', baseURL: '', apiKey: '  ', modelIds: ['m-new-a']}), true);
    saved = JSON.parse(disk);
    assert.equal(saved.profiles.find((p: any) => p.id === created.id).apiKey, 'sk-synthetic-write-2');
    assert.equal(saved.profiles.find((p: any) => p.id === created.id).models.length, 1);
    assert.equal(await store.saveAccount({id: 'a2', name: '组员改', provider: 'openai', baseURL: '', modelIds: ['ignored']}), true);
    saved = JSON.parse(disk);
    assert.equal(saved.profiles.find((p: any) => p.id === 'a2').name, '组员改');
    assert.deepEqual(saved.profileGroups[0].models, [{id: 'gm1', model: '分组模型'}]);

    // 清除密钥（含清空输入框 + clearKey 的编辑器口径）与清空请求头。
    assert.equal(await store.saveAccount({id: created.id, name: '新账号改', provider: 'responses', baseURL: '', apiKey: '', clearKey: true, headersText: 'X-Token=abc'}), true);
    assert.equal(JSON.parse(disk).profiles.find((p: any) => p.id === created.id).apiKey, '');
    assert.deepEqual(JSON.parse(disk).profiles.find((p: any) => p.id === created.id).extraHeaders, { 'X-Token': 'abc' });
    assert.equal(await store.saveAccount({id: created.id, name: '新账号改', provider: 'responses', baseURL: '', headersText: '', clearHeaders: true}), true);
    assert.deepEqual(JSON.parse(disk).profiles.find((p: any) => p.id === created.id).extraHeaders, {});

    // 拒绝非法输入 / 不存在账号，不写盘。
    const w0 = writes;
    assert.equal(await store.saveAccount({name: '', provider: 'openai', baseURL: '', modelIds: ['x']}), false);
    assert.equal(await store.saveAccount({name: 'x', provider: 'openai', baseURL: '', modelIds: []}), false);
    assert.equal(await store.saveAccount({id: 'missing', name: 'x', provider: 'openai', baseURL: '', modelIds: ['m']}), false);
    assert.equal(writes, w0, '校验失败不得写盘');

    // CAS 冲突：另一窗口新增字段后，本窗删除账号应合并保留该字段。
    const theirs = JSON.parse(disk);
    theirs.theirsField = {changed: true};
    disk = JSON.stringify(theirs);
    assert.equal(await store.deleteAccount(created.id), true);
    saved = JSON.parse(disk);
    assert.equal(saved.profiles.some((p: any) => p.id === created.id), false);
    assert.equal(saved.theirsField?.changed, true, 'CAS 冲突合并应保留另一窗口字段');
    assert.equal(saved.profiles.find((p: any) => p.id === 'a1').apiKey, 'sk-synthetic-view-1', '删除账号不得丢失其它账号密钥');

    // 纯函数边界：错误清空已有账号密钥时只改目标字段；未知字段保留。
    const raw2: any = {profiles: [{id: 'p', name: 'p', models: [{id: 'm1', model: 'old', contextWindow: 200000}]}], keep: 1};
    const res = applyAccountSave(raw2, {id: 'p', name: 'p改', provider: 'anthropic', baseURL: '', modelIds: ['old', 'new']}, runtime);
    assert.deepEqual(res, {ok: true});
    assert.equal(raw2.profiles[0].models[0].contextWindow, 200000, '同名模型条目应保留原设置');
    assert.equal(raw2.profiles[0].models[1].model, 'new');
    assert.equal(raw2.keep, 1);
    const raw3: any = {profiles: [{id: 'p', name: '原名', provider: 'openai', apiKey: 'sk-keep', models: [{id: 'm1', model: 'old'}]}]};
    const bad = applyAccountSave(raw3, {id: 'p', name: '不应写入', provider: 'anthropic', baseURL: '', modelIds: []}, runtime);
    assert.equal(bad.ok, false);
    assert.equal(raw3.profiles[0].name, '原名', '校验失败不得部分改写账号字段');
    assert.equal(raw3.profiles[0].provider, 'openai');
    assert.equal(raw3.profiles[0].apiKey, 'sk-keep');
    assert.equal(applyAccountSave(raw2, {id: 'p', name: 'p', provider: 'openai', baseURL: '', modelIds: ['bad\u0001id']}, runtime).ok, false);
});

test('owner 页面路由：外部工具 / 插件 / 智能体 / gen-models 走来源与代次校验', async () => {
    assert.ok(APP_PAGES.some(p => p.id === 'agents'), '智能体是应用页面');
    assert.ok(settingsOwnerView('external-tools') && settingsOwnerView('plugins') && settingsOwnerView('agents'), '固定目的地白名单包含外部工具 / 插件 / 智能体');
    assert.equal(settingsOwnerView('bogus'), null);
    const calls: string[] = [];
    const flashes: Array<[string, boolean]> = [];
    let generation: string | undefined = '3';
    let rejectNext = false;
    let hold: ReturnType<typeof deferred<void>> | null = null;
    const opener = createSettingsOwnerPageOpener({
        backend: {
            OpenSettingsOwnerPage: async (page: string) => {
                calls.push(page);
                if (hold) await hold.promise;
                if (rejectNext) throw Error('synthetic owner rejected');
                return true;
            },
        },
        flash: (message, error) => flashes.push([message, !!error]),
        getGeneration: () => generation,
    });
    assert.equal(await opener('external-tools'), true);
    assert.equal(calls[0], 'external-tools:3');
    assert.equal(await opener('plugins'), true);
    assert.equal(await opener('agents'), true);
    // 缺代次：拒绝且不调用后端。
    generation = undefined;
    const before = calls.length;
    assert.equal(await opener('external-tools'), false);
    assert.equal(calls.length, before);
    assert.ok(flashes.some(([m, e]) => e && m.includes('来源尚未就绪')));
    // 非法目的地：拒绝且不调用后端。
    generation = '3';
    assert.equal(await opener('bogus'), false);
    assert.equal(calls.length, before);
    // 等待期间代次变化（错代）：旧回执不得关闭新页面 → 返回 false。
    hold = deferred<void>();
    const pending = opener('external-tools');
    generation = '4';
    hold.resolve();
    hold = null;
    assert.equal(await pending, false, '错代旧回执不得返回成功');
    // 后端拒绝：返回 false 并提示、保留设置窗。
    rejectNext = true;
    generation = '4';
    flashes.length = 0;
    assert.equal(await opener('plugins'), false);
    assert.ok(flashes.some(([m, e]) => e && m.includes('synthetic owner rejected')));
});

test('设置受限只读（真 DOM）：项目规则与记忆目录列表/预览、错代与错误可见、管理入口委托', t => {
    assert.ok(settingsOwnerView('memory-manager'), '固定目的地白名单包含记忆管理委托');
    inBrowser(t, ['./test/_helpers/p5-settings-restricted-fixture.ts'], async ({verifyAIPagesRestrictedReads}, check) => {
        await verifyAIPagesRestrictedReads(check);
    }, '', '', STRICT);
});

test('来源窗直接打开本地设置，避免重新路由到独立窗，目标不可见时不确认', t => {
    assert.match(read('main.ts'), /presentSettingsOwnerInlinePage\(view\.page,\s*\{showLocalSettings:\s*settingsUI\.showLocalSettings,/);
    inBrowser(t, ['./src/settings/runtime/settings-owner-inline.ts'], async ({presentSettingsOwnerInlinePage}, check) => {
        const dlg = document.createElement('div');
        dlg.id = 'dlg-settings';
        document.body.append(dlg);
        for (const [page, pane, id] of [
            ['inject-preview', 'context', 'ai-opt-inject-preview'],
            ['project-rules-editor', 'permissions', 'ai-opt-perm-table'],
            ['classifier-manager', 'permissions', 'ai-opt-local-test'],
            ...['local-test', 'local-clear', 'local-export', 'local-reset'].map(x => ['control-ai-opt-' + x, 'permissions-classifier', 'ai-opt-' + x]),
        ]) {
            const seen: string[] = [];
            const port = {
                showLocalSettings: (name: string) => { seen.push(name); },
                flash: () => {},
                receipt: (status: string) => { seen.push(status); },
            };
            dlg.innerHTML = '<div class="settings-pane" data-pane="' + pane + '"><button id="' + id + '">目标</button></div>';
            let executions = 0;
            document.getElementById(id)!.addEventListener('click', () => { executions++; });
            presentSettingsOwnerInlinePage(page, port);
            await Promise.resolve();
            check(seen.join(',') === pane + ',opened', 'local destination acknowledged');
            dlg.hidden = true;
            presentSettingsOwnerInlinePage(page, port);
            await Promise.resolve();
            check(seen.at(-1) === 'failed', 'hidden destination rejected');
            dlg.hidden = false;
            if (page.startsWith('control-')) {
                (document.getElementById(id) as HTMLButtonElement).disabled = true;
                presentSettingsOwnerInlinePage(page, port);
                await Promise.resolve();
                check(seen.at(-1) === 'failed', 'disabled target must not receive opened');
                check(executions === 0, 'navigation must never invoke a destructive button');
            }
        }
        dlg.remove();
    }, '', '', STRICT);
});

test('会话动作委托（真 DOM）：来源窗确认、取消/错代/忙/超时/失败、双击与控件状态', t => {
    inBrowser(t, ['./test/_helpers/p5-settings-owner-action-fixture.ts'], async ({verifySettingsOwnerActionConfirm, verifySettingsOwnerActionControls}, check) => {
        await verifySettingsOwnerActionConfirm(check);
        await verifySettingsOwnerActionControls(check);
    }, '', '', STRICT);
});


test('来源工具或插件回执必须命中实际子面板与精确预设', t => {
    inBrowser(t, ['./src/settings/runtime/settings-owner-destination.ts'], async ({ownerPanelMounted, waitForOwnerPanel}, check) => {
        const root = document.createElement('div');
        document.body.append(root);
        check(!ownerPanelMounted({page: 'plugins'}, root) && !ownerPanelMounted({page: 'external-tools'}, root), 'empty tabs cannot acknowledge');
        root.innerHTML = '<div class="plc-body">插件中心</div><input id="plugin-market-search" value="onnx">'
            + '<div id="extcap-tabs">工具</div><section data-extcap-sec="mcp"><button id="ai-opt-mcp-add">配置</button></section>'
            + '<section data-extcap-sec="caps" hidden><button data-cap="asr">语音</button></section>';
        check(ownerPanelMounted({page: 'plugins', market: 'onnx'}, root), 'exact plugin preset visible');
        check(!ownerPanelMounted({page: 'plugins', market: 'dataset'}, root), 'different preset rejected');
        check(ownerPanelMounted({page: 'external-tools', voice: 'mcp'}, root), 'visible MCP controls');
        check(!ownerPanelMounted({page: 'external-tools', voice: 'caps'}, root), 'hidden section rejected');
        check(!ownerPanelMounted({page: 'external-tools', gen: true}, root), 'absent model card rejected');
        const ready = waitForOwnerPanel({page: 'external-tools', voice: 'caps'}, root, () => true);
        setTimeout(() => { root.querySelector<HTMLElement>('[data-extcap-sec="caps"]')!.hidden = false; }, 15);
        check(await ready, 'waits for an actual asynchronously populated visible card');
        let same = true;
        const pending = waitForOwnerPanel({page:'plugins',market:'dataset'}, root, () => same);
        same = false;
        const search = root.querySelector<HTMLInputElement>('#plugin-market-search')!;
        search.value = 'dataset'; search.dispatchEvent(new Event('input', {bubbles:true}));
        check(!await pending, 'a now-incorrect owner never acknowledges a late target');
        check(!await waitForOwnerPanel({page:'external-tools',gen:true}, root, () => true, 30), 'missing target times out rather than claiming success');
        root.remove();
    }, '', '', STRICT);
});

test('owner action receipts await literal host acceptance without dispatching twice', async () => {
    for (const value of [false, undefined, null, 'true', true]) {
        let n = 0;
        const received = await forwardSettingsOwnerReceipt((...args) => {
            n += 1;
            assert.deepEqual(args, ['123', 'ok', 'synthetic']);
            return Promise.resolve(value);
        }, '123', 'ok', 'synthetic');
        assert.equal(received, value === true);
        assert.equal(n, 1);
    }
    assert.equal(await forwardSettingsOwnerReceipt(undefined, '123', 'ok', ''), false);
    await assert.rejects(forwardSettingsOwnerReceipt(() => Promise.reject(new Error('transport')), '123', 'ok', ''), /transport/);
});
