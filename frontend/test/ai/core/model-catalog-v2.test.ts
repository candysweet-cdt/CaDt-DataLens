// 模型目录 v2：校验器 / 解析器 / 导出 / 每个旧 ID 的去向 / 16 组预测控制投影。
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

import {
    BUILTIN_CATALOG,
    BUILTIN_CATALOG_V2,
    isModelCatalogV2ReadEnabled,
    resolveBuiltinModelCatalogV2,
} from '../../../src/ai/core/model-catalog.ts';
import {
    assertValidModelCatalogV2,
    findDuplicateJsonKeys,
    parseModelCatalogV2Text,
    validateModelCatalogV2,
} from '../../../src/core/ai-settings/model-catalog-validator.ts';
import {createModelCatalogResolver} from '../../../src/ai/core/model-catalog-resolver.ts';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const TESTDATA = fileURLToPath(new URL('../../../../testdata/model-catalog-v2/', import.meta.url));
const SOURCE_V2 = fileURLToPath(new URL('../../../src/ai/core/model-catalog.v2.json', import.meta.url));

const readText = (name) => readFileSync(TESTDATA + name, 'utf8');
const readJson = (name) => JSON.parse(readText(name));

const minimalCatalog = () => ({
    schemaVersion: 2,
    revision: 1,
    source: 'test catalog',
    profiles: {
        p: {openai: {effort: ['low', 'high'], off: 'forbidden'}},
    },
    models: [{id: 'm1', profile: 'p', limits: {context: 8192, output: 1024}, input: {text: true}}],
});

test('v2 内置目录通过校验器，条目与 v1 数量一致（193）且快照只读', () => {
    const source = JSON.parse(readFileSync(SOURCE_V2, 'utf8'));
    const result = parseModelCatalogV2Text(readFileSync(SOURCE_V2, 'utf8'));
    assert.equal(result.ok, true, JSON.stringify(result.errors?.slice(0, 3)));
    assert.equal(result.catalog.models.length, 193);
    assert.equal(result.catalog.schemaVersion, 2);
    assert.equal(result.catalog.revision, 1);
    assert.equal(BUILTIN_CATALOG_V2.models.length, BUILTIN_CATALOG.models.length);
    assert.deepEqual(source.models.length, 193);
    assert.equal(Object.isFrozen(BUILTIN_CATALOG_V2), true);
    assert.equal(Object.isFrozen(BUILTIN_CATALOG_V2.models[0]), true);
    assert.equal(Object.isFrozen(BUILTIN_CATALOG_V2.profiles), true);
    // 发布形态不带本地 $schema 引用
    assert.equal('$schema' in source, false);
    // v2 读取开关已启用（v2-switch 批次 F 打开；v1 兼容读取器保留作回退）
    assert.equal(isModelCatalogV2ReadEnabled(), true);
});

test('设计样例通过校验器（$schema 不做网络加载）', () => {
    const example = readJson('example.json');
    assert.equal(typeof example.$schema, 'string');
    const result = validateModelCatalogV2(example);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.catalog.models.length, 7);
});

test('校验器拒绝未知字段 / 非法枚举 / 空 ID / 悬空 profile / 范围越界', () => {
    const base = minimalCatalog();
    const mutate = (fn) => {
        const copy = JSON.parse(JSON.stringify(base));
        fn(copy);
        return validateModelCatalogV2(copy);
    };
    const pathsOf = (result) => result.errors.map((e) => e.path);

    let result = mutate((c) => { c.extra = true; });
    assert.equal(result.ok, false);
    assert.ok(pathsOf(result).includes('extra'));
    assert.ok(result.errors[0].reason.includes('未知'));

    result = mutate((c) => { c.schemaVersion = 1; });
    assert.ok(pathsOf(result).includes('schemaVersion'));

    result = mutate((c) => { c.revision = 0; });
    assert.ok(pathsOf(result).includes('revision'));
    result = mutate((c) => { c.revision = 1.5; });
    assert.ok(pathsOf(result).includes('revision'));

    result = mutate((c) => { c.source = ' padded '; });
    assert.ok(pathsOf(result).includes('source'));

    result = mutate((c) => { c.profiles.p.openai.effort = ['none']; });
    assert.ok(pathsOf(result).some((p) => p === 'profiles.p.openai.effort[0]'));

    result = mutate((c) => { c.profiles.p.openai.effort = ['high', 'low']; });
    assert.ok(pathsOf(result).includes('profiles.p.openai.effort'));
    assert.ok(result.errors.some((e) => e.reason.includes('升序')));

    result = mutate((c) => { c.profiles.p.openai.effort = ['low', 'low']; });
    assert.ok(result.errors.some((e) => e.path === 'profiles.p.openai.effort[1]' && e.reason.includes('重复')));

    result = mutate((c) => { c.profiles.p.openai.effort = []; });
    assert.ok(result.errors.some((e) => e.path === 'profiles.p.openai.effort' && e.reason.includes('不能为空')));

    result = mutate((c) => { c.profiles.p.openai = {effort: false, off: 'effort.none'}; });
    assert.ok(result.errors.some((e) => e.path === 'profiles.p.openai.off' && e.reason.includes('effort.none')));

    result = mutate((c) => { c.profiles.p.responses = {effort: true, off: 'thinking.disabled'}; });
    assert.equal(result.ok, false);
    assert.ok(pathsOf(result).includes('profiles.p.responses.off'));

    result = mutate((c) => { c.profiles.p.anthropic = {thinking: false, budget: true}; });
    assert.ok(result.errors.some((e) => e.path === 'profiles.p.anthropic' && e.reason.includes('thinking=false')));

    result = mutate((c) => { c.profiles.p = {}; });
    assert.ok(pathsOf(result).includes('profiles.p'));

    result = mutate((c) => { c.models[0].profile = 'missing'; });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.path === 'models[0].profile' && e.id === 'm1' && e.reason.includes('不存在')));

    result = mutate((c) => { c.models[0].id = '   '; });
    assert.ok(result.errors.some((e) => e.path === 'models[0].id'));

    result = mutate((c) => { c.models[0].unknownField = 1; });
    assert.ok(pathsOf(result).includes('models[0].unknownField'));

    result = mutate((c) => { c.models[0].limits.context = 100; });
    assert.ok(pathsOf(result).includes('models[0].limits.context'));
    result = mutate((c) => { c.models[0].limits.output = 0; });
    assert.ok(pathsOf(result).includes('models[0].limits.output'));
    result = mutate((c) => { c.models[0].limits = {}; });
    assert.ok(pathsOf(result).includes('models[0].limits'));

    result = mutate((c) => { c.models[0].input = {smell: true}; });
    assert.ok(pathsOf(result).includes('models[0].input.smell'));
    result = mutate((c) => { c.models[0].input = {text: 'yes'}; });
    assert.ok(pathsOf(result).includes('models[0].input.text'));

    result = mutate((c) => { c.models[0].preview = 'true'; });
    assert.ok(pathsOf(result).includes('models[0].preview'));

    result = mutate((c) => { c.models = []; });
    assert.equal(result.ok, false);
});

test('校验器拒绝同作用域键冲突与同条重复别名（含大小写）', () => {
    const base = minimalCatalog();
    // 跨记录：别名撞另一条 ID
    const cross = JSON.parse(JSON.stringify(base));
    cross.models.push({id: 'm2', aliases: ['M1']});
    let result = validateModelCatalogV2(cross);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.path === 'models[1].aliases[0]' && e.reason.includes('冲突')));

    // 同条：别名与自己 ID 仅大小写不同
    const self = JSON.parse(JSON.stringify(base));
    self.models[0].aliases = ['M1'];
    result = validateModelCatalogV2(self);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.path === 'models[0].aliases[0]' && e.reason.includes('冲突')));

    // 同条：两个别名仅大小写不同
    const dupAlias = JSON.parse(JSON.stringify(base));
    dupAlias.models[0].aliases = ['alias-a', 'Alias-A'];
    result = validateModelCatalogV2(dupAlias);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.path === 'models[0].aliases[1]'));

    // 不同平台作用域可以有同名 ID（共享唯一键只在同作用域内）
    const scoped = JSON.parse(JSON.stringify(base));
    scoped.models.push({id: 'm1', platform: 'foo', profile: 'p'});
    assert.equal(validateModelCatalogV2(scoped).ok, true);
});

test('重复 JSON 键在原文分词阶段检出（带路径）', () => {
    const text = '{"schemaVersion":2,"revision":1,"source":"s","profiles":{},"models":[{"id":"a","id":"b"}]}';
    const errors = findDuplicateJsonKeys(text);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].path, 'models[0].id');
    assert.ok(errors[0].reason.includes('重复'));
    const parsed = parseModelCatalogV2Text(text);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.errors.some((e) => e.path === 'models[0].id'));

    // 嵌套对象重复键
    const nested = '{"a":{"b":1,"b":2}}';
    assert.equal(findDuplicateJsonKeys(nested)[0].path, 'a.b');

    // 字符串里出现同名文本不算重复键
    assert.deepEqual(findDuplicateJsonKeys('{"a":"\\"a\\":1","b":"a"}'), []);
    // 非法 JSON
    const bad = parseModelCatalogV2Text('{"a":');
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.reason.includes('JSON')));
    assert.throws(() => assertValidModelCatalogV2({schemaVersion: 1}), /校验失败/);
});

test('解析器：内置 v2 的 DeepSeek / GPT / Qwen / GLM / Claude / 无 profile 控制项', () => {
    const resolve = (modelId: any, protocol: any, platform: any = undefined) =>
        resolveBuiltinModelCatalogV2({modelId, protocol, platform});

    const ds = resolve('deepseek-v4.1-flash', 'openai');
    assert.equal(ds.hit, 'id');
    assert.equal(ds.canonicalId, 'deepseek-v4.1-flash');
    assert.equal(ds.requestedId, 'deepseek-v4.1-flash');
    assert.equal(ds.matchedId, 'deepseek-v4.1-flash');
    assert.deepEqual(ds.limits, {context: 1000000, output: 384000});
    assert.deepEqual(ds.input, {text: true, image: true});
    assert.deepEqual(ds.control, {effort: ['low', 'high', 'max'], off: 'thinking.disabled'});
    assert.equal(ds.revision, 1);

    assert.deepEqual(resolve('deepseek-v4.1-flash', 'responses').control,
        {effort: ['low', 'high', 'max'], off: 'effort.none'});
    assert.deepEqual(resolve('deepseek-v4.1-flash', 'anthropic').control, {off: 'thinking.disabled'});
    assert.deepEqual(resolve('deepseek-v4.1-flash-free', 'openai').control,
        {effort: ['low', 'high', 'max'], off: 'thinking.disabled'});
    assert.equal(resolve('deepseek-v4.1-flash-free', 'openai').limits.context, 200000);

    assert.deepEqual(resolve('gpt-5.5', 'openai').control,
        {effort: ['low', 'medium', 'high', 'xhigh'], off: 'effort.none'});
    assert.deepEqual(resolve('qwen3.7-plus', 'openai').control, {effort: false, off: 'enable_thinking.false'});
    assert.equal(resolve('qwen3.7-plus', 'responses').control, null, '没有声明的协议返回空 control');
    assert.deepEqual(resolve('glm-latest', 'openai').control,
        {effort: ['low', 'high', 'max'], off: 'forbidden'});
    assert.equal(resolve('glm-latest', 'openai').hit, 'alias');
    assert.equal(resolve('glm-latest', 'openai').canonicalId, 'glm-5.3');
    assert.deepEqual(resolve('claude-opus-4-6', 'anthropic').control, {thinking: true});
    assert.equal(resolve('claude-opus-4-6', 'openai').control, null);
    assert.equal(resolve('kimi-k2.5', 'openai').hit, 'id');
    assert.equal(resolve('kimi-k2.5', 'openai').control, null);
});

test('解析器：未登记免费路由不命中且不沿用付费条目窗口', () => {
    const miss = resolveBuiltinModelCatalogV2({modelId: 'deepseek-v4.1-flash:free', protocol: 'openai'});
    assert.equal(miss.hit, 'none');
    assert.equal(miss.canonicalId, null);
    assert.equal(miss.matchedId, null);
    assert.equal(miss.limits, null);
    assert.equal(miss.control, null);
    assert.equal(miss.revision, 1, '未命中也保留目录版本');
    assert.equal(miss.protocol, 'openai');
});

test('解析器只做 trim + 小写：不再剥离 vendor/日期/点号/路由后缀', () => {
    const resolve = (modelId) => resolveBuiltinModelCatalogV2({modelId, protocol: 'openai'});
    assert.equal(resolve('  GPT-5.5  ').canonicalId, 'gpt-5.5');
    assert.equal(resolve('  gpt-5.5  ').requestedId, 'gpt-5.5');
    assert.equal(resolve('deepseek-v4.1-flash-1214').canonicalId, 'deepseek-v4.1-flash', '已确认别名可命中');
    assert.equal(resolve('Doubao-Seed-2.1-Lite').canonicalId, 'doubao-seed-2-1-lite-260915');
    // v1 历史宽松拼法在 v2 一律不命中
    for (const spelling of [
        'deepseek-v4.1-flash-1017',
        'deepseek-v41-flash',
        'deepseek-v41-flash-free',
        'gpt-5.2-2025-12-11',
        'anthropic/claude-opus-5-5',
        'openai/gpt-4o-2024-08-06',
    ]) {
        assert.equal(resolve(spelling).hit, 'none', spelling + ' 不应命中');
    }
});

test('解析器：平台命中优先，缺协议不借通用能力，无平台只查通用', () => {
    const catalog = assertValidModelCatalogV2({
        schemaVersion: 2,
        revision: 7,
        source: 'platform fixture',
        profiles: {
            generic: {openai: {effort: ['low'], off: 'forbidden'}, responses: {effort: ['high']}},
            fooOnly: {openai: {effort: true, off: 'thinking.disabled'}},
        },
        models: [
            {id: 'shared', profile: 'generic'},
            {id: 'shared', platform: 'foo', profile: 'fooOnly'},
            {id: 'plat-only', platform: 'foo', profile: 'fooOnly'},
            {id: 'only-generic', profile: 'generic'},
            {id: 'only-generic', platform: 'foo', profile: 'fooOnly'},
        ],
    });
    const resolver = createModelCatalogResolver(catalog);
    assert.equal(resolver.revision, 7);
    assert.deepEqual(resolver.listPlatforms(), ['foo']);
    assert.equal(resolver.hasPlatform('FOO'), true);
    assert.equal(resolver.hasPlatform('bar'), false);

    const foo = resolver.resolve({modelId: 'shared', platform: 'foo', protocol: 'openai'});
    assert.equal(foo.platformHit, true);
    assert.deepEqual(foo.control, {effort: true, off: 'thinking.disabled'});

    const bar = resolver.resolve({modelId: 'shared', platform: 'bar', protocol: 'openai'});
    assert.equal(bar.platformHit, false);
    assert.deepEqual(bar.control, {effort: ['low'], off: 'forbidden'}, '指定平台未命中时回落通用表');

    const noPlatform = resolver.resolve({modelId: 'shared', protocol: 'openai'});
    assert.equal(noPlatform.platformHit, false);
    assert.deepEqual(noPlatform.control, {effort: ['low'], off: 'forbidden'});

    const platOnly = resolver.resolve({modelId: 'plat-only', platform: 'foo', protocol: 'openai'});
    assert.equal(platOnly.canonicalId, 'plat-only');
    assert.equal(platOnly.platform, 'foo');
    assert.equal(platOnly.platformHit, true);
    assert.equal(resolver.resolve({modelId: 'plat-only', protocol: 'openai'}).hit, 'none', '无平台时只查通用');

    // 平台已命中但缺协议：不借用通用条目的 responses 能力
    const noBorrow = resolver.resolve({modelId: 'only-generic', platform: 'foo', protocol: 'responses'});
    assert.equal(noBorrow.platformHit, true);
    assert.equal(noBorrow.canonicalId, 'only-generic');
    assert.equal(noBorrow.control, null);
    const genericResp = resolver.resolve({modelId: 'only-generic', platform: 'bar', protocol: 'responses'});
    assert.deepEqual(genericResp.control, {effort: ['high']});
});

test('解析器：非法输入不抛错，未命中保留版本与空 control', () => {
    const cases = [
        {},
        {modelId: ''},
        {modelId: 123},
        {modelId: null, protocol: 42},
        {modelId: 'gpt-5.5', protocol: 'bogus'},
        {modelId: 'gpt-5.5', platform: 42},
    ];
    for (const query of cases) {
        const result = resolveBuiltinModelCatalogV2(query);
        assert.equal(result.revision, 1);
        if (query.modelId !== 'gpt-5.5') {
            assert.equal(result.hit, 'none');
            assert.equal(result.control, null);
        } else {
            assert.equal(result.hit, 'id');
            assert.equal(result.control, null, '未知协议不返回控制项');
        }
    }
});

test('每个旧 v1 ID 都有去向：规范 ID / 窗口 / 模态 / 已确认别名在 v2 命中同一条', () => {
    const v2ById = new Map(BUILTIN_CATALOG_V2.models.map((m) => [m.id, m]));
    for (const old of BUILTIN_CATALOG.models) {
        const resolved = resolveBuiltinModelCatalogV2({modelId: old.id, protocol: 'openai'});
        assert.equal(resolved.hit, 'id', old.id + ' 应在 v2 精确命中');
        assert.equal(resolved.canonicalId, old.id);
        const next = v2ById.get(old.id);
        assert.ok(next, old.id + ' 应存在于 v2 模型数组');
        assert.equal(resolved.limits?.context ?? null, old.contextWindow ?? null, old.id + ' context 保持一致');
        assert.equal(resolved.limits?.output ?? null, old.outputWindow ?? null, old.id + ' output 保持一致');
        for (const key of ['text', 'image', 'video', 'audio']) {
            assert.equal(resolved.input?.[key] ?? undefined, old.modalities?.[key] ?? undefined, old.id + ' input.' + key);
        }
        // 仅大小写重复的同条别名已在发布前清理；保留的别名必须仍指向同一条
        for (const alias of next.aliases || []) {
            const aliasHit = resolveBuiltinModelCatalogV2({modelId: alias, protocol: 'openai'});
            assert.equal(aliasHit.canonicalId, old.id, old.id + ' 的别名 ' + alias + ' 应命中原条');
            assert.equal(aliasHit.hit, 'alias');
        }
        // 旧别名里那些不是仅大小写重复 id 的写法，要么保留为别名、要么按规则（大小写重复）清理
        for (const alias of old.aliases || []) {
            const sameAsId = alias.toLowerCase() === old.id.toLowerCase();
            const kept = (next.aliases || []).some((a) => a.toLowerCase() === alias.toLowerCase());
            if (!sameAsId) {
                assert.equal(kept, true, old.id + ' 的非大小写别名 ' + alias + ' 不应丢失');
            }
        }
    }
});

test('预测向量：16 组 control 投影与人工写定的 expect 对齐解析结果', () => {
    const example = readJson('example.json');
    const controls = readJson('prediction-controls.json');
    assert.equal(controls.cases.length, 16);
    assert.equal(controls.revision, example.revision);
    const exampleResolver = createModelCatalogResolver(validateModelCatalogV2(example).catalog);

    // 与 scripts/model-catalog-v2-predictions.mjs 独立的手工投影口径（期望文件本身是手写生成）
    const project = (item: any, control: any) => {
        const projected: any = {
            version: 2,
            revision: example.revision,
            protocol: item.protocol,
            model: item.model,
            effort: 'unknown',
        };
        if (control) {
            if (control.effort === true) projected.effort = 'supported';
            else if (Array.isArray(control.effort)) {
                projected.effort = 'supported';
                projected.levels = [...control.effort];
            } else if (control.effort === false) projected.effort = 'unsupported';
            if (typeof control.off === 'string' && control.off) projected.off = control.off;
            if (typeof control.thinking === 'boolean') projected.thinking = control.thinking;
            if (typeof control.budget === 'boolean') projected.budget = control.budget;
        }
        return projected;
    };

    const allowedExpectKeys = new Set(['thinking', 'enable_thinking', 'reasoning_effort', 'reasoning']);
    for (const item of controls.cases) {
        assert.equal(typeof item.case, 'string');
        assert.equal(typeof item.noThinkingParam, 'boolean');
        assert.equal(typeof item.expect, 'object');
        for (const key of Object.keys(item.expect)) {
            assert.equal(allowedExpectKeys.has(key), true, item.case + ' 的 expect 出现非四键字段：' + key);
        }
        if (item.control && item.model === 'fixture') {
            assert.deepEqual(item.catalogControl, project(item, item.control), item.case);
            continue;
        }
        const resolved = exampleResolver.resolve({modelId: item.model, protocol: item.protocol});
        assert.deepEqual(resolved.control, item.control, item.case + ' 的 control 应与样例解析一致');
        assert.deepEqual(project(item, resolved.control), item.catalogControl, item.case + ' 的投影不一致');
        assert.deepEqual(item.catalogControl, project(item, item.control), item.case + ' 的投影应为样例 control 的投影');
    }

    // 关键向量抽查（人工写定的 expect 不被实现改写）
    const byCase = (needle) => controls.cases.find((it) => it.case.includes(needle));
    assert.deepEqual(byCase('主轮即使选 max').expect, {thinking: {type: 'disabled'}});
    assert.deepEqual(byCase('同一模型切 Responses').expect, {reasoning: {effort: 'none'}});
    assert.deepEqual(byCase('只支持开关').expect, {enable_thinking: false});
    assert.deepEqual(byCase('别名命中且强制思考').expect, {reasoning_effort: 'low'});
    assert.deepEqual(byCase('未登记免费路由').expect, {});
    assert.deepEqual(byCase('已被网关拒绝').expect, {});
});

test('导出脚本：默认 v1 输出与冻结基线一致，显式 v2 输出与正式真源一致', () => {
    const v1Run = spawnSync(process.execPath, ['scripts/export-model-catalog.mjs'], {cwd: ROOT, encoding: 'utf8'});
    assert.equal(v1Run.status, 0, v1Run.stderr);
    const baseline = readJson('v1-baseline.json');
    assert.deepEqual(JSON.parse(v1Run.stdout), baseline);
    assert.equal(baseline.models.length, 193);

    for (const args of [['--v2'], ['--format', '2']]) {
        const v2Run = spawnSync(process.execPath, ['scripts/export-model-catalog.mjs', ...args], {cwd: ROOT, encoding: 'utf8'});
        assert.equal(v2Run.status, 0, v2Run.stderr);
        const exported = JSON.parse(v2Run.stdout);
        assert.equal(exported.schemaVersion, 2);
        assert.equal('$schema' in exported, false);
        assert.deepEqual(exported, JSON.parse(readFileSync(SOURCE_V2, 'utf8')));
    }
});

test('转换 / 投影脚本的 --check 可复现，差异清单结构完整', () => {
    for (const script of ['scripts/model-catalog-v2-convert.mjs', 'scripts/model-catalog-v2-predictions.mjs']) {
        const run = spawnSync(process.execPath, [script, '--check'], {cwd: ROOT, encoding: 'utf8'});
        assert.equal(run.status, 0, script + ' --check 失败：' + run.stderr);
    }
    const diff = readJson('v1-v2-diff.json');
    assert.equal(diff.v1Count, 193);
    assert.equal(diff.v2Count, 193);
    assert.deepEqual(diff.added, []);
    assert.deepEqual(diff.removed, []);
    assert.deepEqual(diff.windowChanges, []);
    assert.ok(diff.unknownCapabilities.length > 0, '无证据的关闭方式应列在未知能力清单');
    assert.ok(diff.requestFieldChanges.length > 0);
    const freeRoute = diff.legacySpellings.find((it) => it.spelling === 'deepseek-v4.1-flash:free');
    assert.equal(freeRoute.v1Hit, 'deepseek-v4.1-flash');
    assert.equal(freeRoute.v2Hit, null, 'v2 不再把未登记路由归到付费条目');
    const profileGroups = diff.profileGroups as Record<string, string[]>;
    const profileTotal = Object.values(profileGroups).reduce((n, ids) => n + ids.length, 0);
    const modelsWithProfile = BUILTIN_CATALOG_V2.models.filter((m) => m.profile).length;
    assert.equal(profileTotal, modelsWithProfile);
});

test('校验器与解析器不依赖 v1 宽松匹配：v2 文件不含旧匹配函数引用', () => {
    const validatorSrc = readFileSync(fileURLToPath(new URL('../../../src/core/ai-settings/model-catalog-validator.ts', import.meta.url)), 'utf8');
    const resolverSrc = readFileSync(fileURLToPath(new URL('../../../src/ai/core/model-catalog-resolver.ts', import.meta.url)), 'utf8');
    for (const src of [validatorSrc, resolverSrc]) {
        assert.equal(/looseModelId|mergeCatalogs/.test(src.replace(/\/\/.*$/gm, '')), false);
    }
});
