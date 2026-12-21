// p5-settings-pages.test.ts：P5 Batch 4 独立设置 AI 各页 + 存储防护 / 计划清理接入。
// 纯函数（core 白名单字段 / 个性化 / 提示词 / 权限策略）＋源码守卫＋真 DOM 夹具：
// 读改存重开、CAS 冲突合并、失败保留与不改值重试、密钥不泄露、危险动作必须确认且不可重放。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';
import {createAIPageConfigStore} from '../../src/core/ai-settings/page-config-store.ts';
import {AI_PAGE_CONFIG_KEYS, extractModelSurfaces, resolvePageToolFailureMax, clampPageParallelLimit} from '../../src/core/ai-settings/page-fields.ts';
import {normalizePersona} from '../../src/core/ai-settings/persona.ts';
import {normalizePromptCatalog, AI_BUILTIN_PROMPTS} from '../../src/core/ai-settings/prompts.ts';
import {normalizeDefaultScope, resolveStoredDefaultScope, normalizeTurnReviewPolicy} from '../../src/core/ai-settings/permissions.ts';

const MODULES = ['./test/_helpers/p5-settings-pages-fixture.ts'];
const STRICT = {strict: true};
const read = (rel: string) => readFileSync(new URL('../../src/' + rel, import.meta.url), 'utf8');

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
    view.turnReview = {capture: true, history: true, maxTurns: 30, days: 9};
    assert.equal(await store.save(), true);
    const saved = JSON.parse(disk);
    assert.equal(saved.persona.assistantName.custom, '名字');
    assert.equal(saved.helperModel, 'acct|m1');
    assert.equal(saved.defaultScope, 'full');
    assert.equal(saved.defaultScopeExplicit, true);
    assert.equal(saved.toolFailureMax, 20);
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
    assert.match(host, /sessionClear\.disabled = true/, '清除本会话授权必须禁用');
    assert.match(host, /ai-opt-clear-sessions/, '候选显式处理清空全部会话按钮');
    assert.match(host, /ai-opt-perm-session-clear/, '候选显式处理清除本会话授权按钮');
    assert.match(host, /turn-review-clear[^\n]*\n?[\s\S]{0,200}btn\.disabled = true/, '清理当前会话差异正文必须禁用');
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

test('AI 各页（真 DOM）：个性化/上下文读改存重开、失败重试、冲突合并、模型脱敏、权限策略与禁用守卫', t => {
    inBrowser(t, MODULES, async ({verifyAIPagesPersonaAndContext, verifyAIPagesModelsPermissionsAndGuards}, check) => {
        await verifyAIPagesPersonaAndContext(check);
        await verifyAIPagesModelsPermissionsAndGuards(check);
    }, '', '', STRICT);
});

test('存储页追加区块（真 DOM）：工作区防护与计划清理复用既有实现、确认前不执行危险动作、不可重放', t => {
    inBrowser(t, MODULES, async ({verifyStorageGuardAndPlanCleanupWiring}, check) => {
        await verifyStorageGuardAndPlanCleanupWiring(check);
    }, '', '', STRICT);
});
