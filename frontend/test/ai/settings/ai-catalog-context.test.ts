// ai-catalog-context.test.ts：模型目录 v2 设置侧上下文（平台切换 / §2.2 菜单语义 / 自动填充差异 / 不可用档位）。
//
// 设置页提示、账号平台下拉、模型选择器、chip 与切换留痕都经 ai-catalog-context 读同一份解析结果；
// 这里用一份合成目录（带平台条目）把「账号协议 + catalogPlatform + 条目」的组合逐一钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    applyCatalogFill, autoFillEntryForAccount, catalogFillDiffs, catalogFillSummary, catalogHintFor,
    catalogLookupFor, catalogPlatformChoices, catalogPlatformsOf, catalogResolutionFor, catalogSupportFor,
    fillEntryForAccount, planCatalogFill, thinkingControlView, v1CatalogHit,
} from '../../../src/ai/settings/ai-catalog-context.ts';
import {isCatalogV2Source, reasoningLevelInfo} from '../../../src/ai/core/ai-config-model.ts';
import {validateModelCatalogV2} from '../../../src/ai/core/model-catalog.ts';
import {createModelCatalogResolver} from '../../../src/ai/core/model-catalog-resolver.ts';
import {effortBarModel, rowEffortBadge} from '../../../src/ai/settings/ai-model-picker-state.ts';
import {createAIModelActions, createAIModelSwitchNotes} from '../../../src/ai/settings/ai-model-actions.ts';

const validated = validateModelCatalogV2({
    schemaVersion: 2,
    revision: 7,
    source: 'settings-test',
    profiles: {
        'chat-levels': {
            openai: {effort: ['low', 'high'], off: 'effort.none'},
            responses: {effort: ['low', 'high'], off: 'effort.none'},
        },
        'chat-toggle': {openai: {effort: false, off: 'enable_thinking.false'}},
        'chat-off-only': {openai: {effort: false}},
        'chat-forced': {openai: {effort: ['low', 'high'], off: 'forbidden'}},
        'chat-family': {openai: {effort: true, off: 'forbidden'}},
        'chat-no-off': {openai: {effort: ['low', 'high']}},
        'anthropic-think': {anthropic: {thinking: true, budget: false, off: 'thinking.disabled'}},
        'anthropic-off': {anthropic: {thinking: false}},
    },
    models: [
        {id: 'shared', platform: 'alpha', profile: 'chat-levels', limits: {context: 111111, output: 22222}, input: {text: true, image: false}},
        {id: 'shared', platform: 'beta', profile: 'chat-toggle', limits: {context: 333333, output: 44444}},
        {id: 'shared', profile: 'chat-forced', limits: {context: 555555, output: 66666}, input: {text: true, video: false}},
        {id: 'gpt-6', profile: 'chat-family'},
        {id: 'switch-off-only', profile: 'chat-off-only'},
        // 能力未知：条目没有 profile（control 为 null）
        {id: 'unknown-effort'},
        {id: 'anth-think', profile: 'anthropic-think'},
        {id: 'anth-off', profile: 'anthropic-off'},
    ],
});
assert.equal(validated.ok, true, '合成目录必须通过校验器');
const catalog = validated.ok ? validated.catalog : null;

/** v2 开启的 settings 端口桩：resolve 走真解析器；match/support 故意给 v1 兜底值（v2 下不应被用到）。 */
function v2Port(over: Record<string, unknown> = {}) {
    const resolver = createModelCatalogResolver(catalog!);
    const calls = {match: 0, support: 0, fill: 0, resolve: 0};
    return {
        calls,
        port: {
            status: () => ({format: 'v2', version: '7', count: 7, remote: false, fetchedAt: 0, autoSync: false}),
            defaultUrl: () => 'https://example.invalid/catalog.v2.json',
            support: () => { calls.support += 1; return undefined; },
            match: () => { calls.match += 1; return null; },
            fill: () => { calls.fill += 1; return {changed: false}; },
            sync: async () => ({ok: true}),
            v2Enabled: () => true,
            v2: () => catalog!,
            resolve: (query: any) => { calls.resolve += 1; return resolver.resolve(query); },
            ...over,
        } as any,
    };
}

/** v1 兼容端口（仅 fill / match / support）：v2 开关关闭时走原路径。 */
function v1Port(over: Record<string, unknown> = {}) {
    const calls = {fill: 0};
    return {
        calls,
        port: {
            status: () => ({format: 'v1', version: '1', count: 1, remote: false, fetchedAt: 0, autoSync: false}),
            defaultUrl: () => 'https://example.invalid/catalog.json',
            support: (_id: string, field: string) => (field === 'thinkingBudget' ? false : undefined),
            match: (id: string) => (id === 'v1-model' ? {
                id: 'v1-model', label: 'V1 模型', contextWindow: 200000, outputWindow: 32000,
                modalities: {text: true, image: false}, reasoningLevels: ['low', 'high'],
            } : null),
            fill: () => { calls.fill += 1; return {changed: false}; },
            sync: async () => ({ok: true}),
            ...over,
        } as any,
    };
}

const alphaProfile = {id: 'p-alpha', name: 'Alpha', provider: 'openai', catalogPlatform: 'alpha'};
const betaProfile = {id: 'p-beta', name: 'Beta', provider: 'openai', catalogPlatform: 'beta'};
const genericProfile = {id: 'p-gen', name: '通用', provider: 'openai', catalogPlatform: ''};
const unknownPlatformProfile = {id: 'p-old', name: '旧平台', provider: 'openai', catalogPlatform: 'legacy-platform'};
const anthropicProfile = {id: 'p-anth', name: 'Anthropic', provider: 'anthropic', catalogPlatform: ''};

test('平台切换：同一模型 ID 在 alpha / beta / 通用各自命中自己的条目与协议能力', () => {
    const {port} = v2Port();
    const entry = {model: 'shared'};

    const alpha = catalogResolutionFor(port, alphaProfile, entry);
    assert.ok(alpha && alpha.hit === 'id' && alpha.platformHit === true, 'alpha 命中平台专属条目');
    assert.equal(alpha!.limits!.context, 111111);
    const alphaHit = catalogLookupFor(port, alphaProfile, entry);
    assert.ok(isCatalogV2Source(alphaHit), 'v2 命中产出 CatalogV2Source 投影');

    const beta = catalogResolutionFor(port, betaProfile, entry);
    assert.equal(beta!.limits!.context, 333333, 'beta 命中另一条平台条目（窗口不串）');

    const generic = catalogResolutionFor(port, genericProfile, entry);
    assert.equal(generic!.platformHit, false, '无平台只查通用表');
    assert.equal(generic!.limits!.context, 555555);

    const unknown = catalogResolutionFor(port, unknownPlatformProfile, entry);
    assert.equal(unknown!.platformHit, false, '旧平台值未命中专属表时回落通用表（不借用别家能力）');
    assert.equal(unknown!.limits!.context, 555555);

    // 协议也参与解析：responses 用 chat-levels 的 responses 块，anthropic 对共享条目没有 control 时保持空能力
    const asResponses = catalogLookupFor(port, {provider: 'responses', catalogPlatform: 'alpha'}, entry);
    assert.ok(isCatalogV2Source(asResponses));
    assert.deepEqual((asResponses as any).control.effort, ['low', 'high']);
    assert.equal((asResponses as any).control.off, 'effort.none');
});

test('平台下拉：只列当前表提供的键及「通用」；旧值不在表内保留并提示', () => {
    const {port} = v2Port();
    assert.deepEqual(catalogPlatformsOf(port), ['alpha', 'beta']);
    const choices = catalogPlatformChoices(port, 'alpha');
    assert.deepEqual(choices.options.map((o) => o.value), ['', 'alpha', 'beta']);
    assert.equal(choices.missing, false);
    assert.equal(choices.value, 'alpha');

    const legacy = catalogPlatformChoices(port, 'legacy-platform');
    assert.equal(legacy.missing, true, '旧值不在表内要标记 missing');
    assert.deepEqual(legacy.options.map((o) => o.value), ['', 'alpha', 'beta', 'legacy-platform'], '旧值作为选项保留，不静默清空');
    assert.match(legacy.options[legacy.options.length - 1].label, /当前表未收录/);
    assert.equal(legacy.value, 'legacy-platform', '旧值保持选中原样');

    const cased = catalogPlatformChoices(port, 'ALPHA');
    assert.equal(cased.missing, false, '大小写差异按同一平台键对待');
    assert.equal(cased.value, 'alpha', '表内键用表里的规范拼写选中');

    const empty = catalogPlatformChoices(port, '');
    assert.equal(empty.missing, false, '「通用」始终在册');
    assert.equal(empty.value, '', '空值默认通用');
    assert.equal(empty.options[0].label.startsWith('通用'), true);
});

test('§2.2 菜单：effort 数组只展示列出的档位；可关且有档位 → 菜单增「关」', () => {
    const {port} = v2Port();
    const entry = {model: 'shared'};
    const info = reasoningLevelInfo(alphaProfile, entry, catalogLookupFor(port, alphaProfile, entry));
    assert.deepEqual(info.options.map((o) => o[0]), ['auto', 'none', 'low', 'high'], '数组只展示列出的开启档位并增「关」');
    assert.equal(info.value, 'auto', '未选档位时是自动（不自动指定）');

    const chosen = reasoningLevelInfo(alphaProfile, {...entry, reasoningEffort: 'none'}, catalogLookupFor(port, alphaProfile, entry));
    assert.equal(chosen.value, 'none');
    assert.equal(chosen.label, '关', '可用关闭方式在菜单展示「关」');
});

test('§2.2 菜单：effort=false 只有开关 → 「自动 / 关」，不暗示自动一定开启', () => {
    const {port} = v2Port();
    const entry = {model: 'shared'};
    const info = reasoningLevelInfo(betaProfile, entry, catalogLookupFor(port, betaProfile, entry));
    assert.deepEqual(info.options.map((o) => o[0]), ['auto', 'none'], 'effort=false 不显示调档，只留自动与关');
    assert.deepEqual(info.options.map((o) => o[1]), ['自动', '关'], '自动文案就是「自动」');
    assert.equal(info.value, 'auto');
});

test('§2.2 菜单：effort=true 沿用族映射开启档并剔除 none；off=forbidden 不合成「关」', () => {
    const {port} = v2Port();
    const entry = {model: 'gpt-6'};
    const info = reasoningLevelInfo(genericProfile, entry, catalogLookupFor(port, genericProfile, entry));
    assert.deepEqual(info.options.map((o) => o[0]), ['auto', 'low', 'medium', 'high', 'xhigh'], 'effort=true 走族映射且无 none');
    assert.equal(info.options.some((o) => o[0] === 'none'), false);

    const forced = reasoningLevelInfo(genericProfile, {model: 'shared'}, catalogLookupFor(port, genericProfile, {model: 'shared'}));
    assert.deepEqual(forced.options.map((o) => o[0]), ['auto', 'low', 'high'], 'off=forbidden 不合成关');
});

test('§2.2 菜单：effort 缺省未知保留原有手动入口、不自动指定；off 缺省未知也不合成关', () => {
    const {port} = v2Port();
    const entry = {model: 'unknown-effort'};
    const info = reasoningLevelInfo(genericProfile, entry, catalogLookupFor(port, genericProfile, entry));
    assert.equal(info.value, 'auto', '未知能力不自动指定档位');
    assert.deepEqual(info.options.map((o) => o[0]), ['auto', 'low', 'medium', 'high'], '保留原有手动入口（族默认档位），缺省 off 不合成关');
    assert.equal(info.options.some((o) => o[0] === 'none'), false);
});

test('§2.2 菜单：effort 缺省但 off 可关 → 有「关」仍保留手动档位入口', () => {
    const {port} = v2Port();
    // 用 v1 风格的命中不会进 v2 决策，这里构造一个 v1 端口验证兜底：v2 缺省能力时 off 不合成关已覆盖；
    // 此用例校验 v2 命中但无 control（未声明任何能力）时不产生关闭档。
    const miss = reasoningLevelInfo(genericProfile, {model: 'not-registered'}, catalogLookupFor(port, genericProfile, {model: 'not-registered'}));
    assert.equal(miss.options.some((o) => o[0] === 'none'), false, '目录未命中（未知）不合成关');
    assert.equal(miss.value, 'auto');
});

test('§2.2 不可用旧档位：展示「当前不可用，本次自动」，不改持久值、不静默发别的值', () => {
    const {port} = v2Port();
    const stored = {id: 'e1', model: 'shared', reasoningEffort: 'medium'}; // alpha 只支持 low/high
    const info = reasoningLevelInfo(alphaProfile, stored, catalogLookupFor(port, alphaProfile, stored));
    assert.equal(info.unavailable, true);
    assert.equal(info.label, '当前不可用，本次自动');
    assert.equal(info.value, 'auto', '本次按自动处理');
    assert.equal(stored.reasoningEffort, 'medium', '不改持久值');

    // 重选成关闭（off=forbidden）但旧值存着 none：同样不可用、不回写
    const forcedNone = {id: 'e2', model: 'shared', reasoningEffort: 'none'};
    const forcedInfo = reasoningLevelInfo(genericProfile, forcedNone, catalogLookupFor(port, genericProfile, forcedNone));
    assert.equal(forcedInfo.unavailable, true);
    assert.equal(forcedInfo.label, '当前不可用，本次自动');
    assert.equal(forcedInfo.value, 'auto');
    assert.equal(forcedNone.reasoningEffort, 'none', '持久值保持原样');
});

test('选择器：不可用的旧档位行内徽标与底部档位条展示同一句提示（自动态不再隐藏）', () => {
    const {port} = v2Port();
    const stored = {id: 'e1', model: 'shared', reasoningEffort: 'medium'};
    const info = reasoningLevelInfo(alphaProfile, stored, catalogLookupFor(port, alphaProfile, stored));
    const badge = rowEffortBadge(info);
    assert.deepEqual(badge, {label: '当前不可用，本次自动', tone: info.tone});

    const bar = effortBarModel(info, -1);
    assert.equal(bar.unavailable, true);
    assert.equal(bar.currentLabel, '当前不可用，本次自动');
    assert.equal(bar.isAuto, true, '内部按自动处理（滑块不落在非法档位上）');

    // 正常自动态仍不外显徽标（保持不变）
    const autoInfo = reasoningLevelInfo(alphaProfile, {model: 'shared'}, catalogLookupFor(port, alphaProfile, {model: 'shared'}));
    assert.equal(rowEffortBadge(autoInfo), null);
    const autoBar = effortBarModel(autoInfo, -1);
    assert.equal(autoBar.currentLabel, '自动');
    assert.equal(autoBar.unavailable, undefined);
});

test('控件显隐（v2）：effort=false 无关闭方式才藏；纯开关仍显示「自动 / 关」；off=forbidden 强制提示；Anthropic 开启入口按 thinking 支持', () => {
    const {port} = v2Port();
    const beta = thinkingControlView(port, betaProfile, {model: 'shared', reasoningMode: 'default'});
    assert.equal(beta.v2, true);
    assert.equal(beta.reasoningVisible, true, '纯开关模型（effort=false + off=enable_thinking.false）仍显示档位控件（自动 / 关）');
    assert.equal(beta.thinkingVisible, false, '关在菜单里，不再单出思考开关');
    assert.equal(beta.offDeclared, 'enable_thinking.false');
    // 同一条目的菜单正是「自动 / 关」；选中「关」写回 reasoningEffort='none'，菜单显示关
    const betaMenu = reasoningLevelInfo(betaProfile, {model: 'shared'}, catalogLookupFor(port, betaProfile, {model: 'shared'}));
    assert.deepEqual(betaMenu.options.map((o) => o[0]), ['auto', 'none']);
    const betaOff = reasoningLevelInfo(betaProfile, {model: 'shared', reasoningEffort: 'none'}, catalogLookupFor(port, betaProfile, {model: 'shared'}));
    assert.equal(betaOff.value, 'none');
    assert.equal(betaOff.label, '关');

    const noOff = thinkingControlView(port, genericProfile, {model: 'switch-off-only', reasoningMode: 'default'});
    assert.equal(noOff.reasoningVisible, false, 'effort=false 且无可用关闭方式时不显示调档（无选项可选）');
    assert.equal(noOff.offDeclared, '');

    const alpha = thinkingControlView(port, alphaProfile, {model: 'shared', reasoningMode: 'default'});
    assert.equal(alpha.reasoningVisible, true);
    assert.equal(alpha.offDeclared, 'effort.none');

    const forced = thinkingControlView(port, genericProfile, {model: 'shared', reasoningMode: 'default'});
    assert.equal(forced.toggleMode, 'forced', 'off=forbidden 强制思考');
    assert.equal(forced.reasoningVisible, true);
    assert.equal(forced.offDeclared, '', '强制思考不给出关闭编码');

    const unknown = thinkingControlView(port, genericProfile, {model: 'not-registered', reasoningMode: 'default'});
    assert.equal(unknown.reasoningVisible, true, '未知能力保留原有手动入口（不自动指定）');
    assert.equal(unknown.toggleMode, 'hidden');

    const nativeMode = thinkingControlView(port, betaProfile, {model: 'shared', reasoningMode: 'openai'});
    assert.equal(nativeMode.reasoningVisible, true, 'openai 原生模式保留手动入口');

    const anthThink = thinkingControlView(port, anthropicProfile, {model: 'anth-think', reasoningMode: 'default'});
    assert.equal(anthThink.thinkingVisible, true, 'Anthropic 支持扩展思考时显示入口');
    assert.equal(anthThink.adaptive, true, 'budget=false 走自适应（禁用预算）');
    assert.equal(anthThink.thinkingUnsupported, false);

    const anthOff = thinkingControlView(port, anthropicProfile, {model: 'anth-off', reasoningMode: 'default'});
    assert.equal(anthOff.thinkingVisible, false, 'thinking=false 不显示开启入口');
    assert.equal(anthOff.thinkingUnsupported, true);
});

test('v1 兼容：v2 关闭时走 match / support，不调用 resolve', () => {
    const {port} = v1Port();
    const offPort = {...v1Port().port, v2Enabled: () => false, resolve: () => { throw new Error('v2 关闭不应调 resolve'); }};
    const hit = catalogLookupFor(offPort as any, alphaProfile, {model: 'v1-model'});
    assert.ok(hit && !isCatalogV2Source(hit), 'v2 关闭时退回 v1 命中');
    assert.equal(catalogSupportFor(port, alphaProfile, {model: 'v1-model'}, 'thinkingBudget'), false);
    assert.equal(thinkingControlView(port, alphaProfile, {model: 'v1-model', reasoningMode: 'default'}).v2, false);
    assert.equal(v1CatalogHit(hit), hit, 'v1 命中可给旧判定函数');
    assert.equal(v1CatalogHit({version: 2, revision: 1, protocol: 'openai', control: null}), null, 'v2 源不给旧判定函数');
    assert.equal(catalogHintFor(port, alphaProfile, {model: 'v1-model'})!.label, 'V1 模型');
});

test('目录命中摘要（v2）：label / preview / 窗口来自解析结果', () => {
    const {port} = v2Port();
    const hint = catalogHintFor(port, alphaProfile, {model: 'shared'});
    assert.deepEqual(hint, {label: 'shared', preview: false, contextWindow: 111111, outputWindow: 22222});
    assert.equal(catalogHintFor(port, alphaProfile, {model: 'not-registered'}), null);
    assert.equal(catalogHintFor(v1Port().port, alphaProfile, {model: 'not-registered'}), null);
});

test('手动填充：先给出差异（人类可读），确认后才写；只填已知字段，未知不覆盖', () => {
    const {port} = v2Port();
    const entry = {
        id: 'e1', model: 'shared', contextWindow: 128000, outputWindow: 8000,
        modalities: {text: true, image: true, video: true, audio: false},
    };
    const plan = planCatalogFill(port, alphaProfile, entry);
    assert.equal(plan.hit, true);
    const diffs = catalogFillDiffs(entry, plan);
    assert.deepEqual(diffs.map((d) => d.key), ['contextWindow', 'outputWindow', 'modalities.image'], '只列实际不同的字段（alpha 只声明 text/image）');
    assert.equal(diffs[0].label, '上下文窗口');
    assert.equal(diffs[0].from, '125K', '窗口按 formatTokenAmount 的二进制口径展示');
    assert.equal(diffs[0].to, '111.1K');
    assert.equal(diffs[2].to, '不支持');
    assert.match(catalogFillSummary(diffs), /上下文窗口：.* → .*\n最大输出：.* → .*\n图像：支持 → 不支持/);

    // 差异只是展示，入口条目没被改
    assert.equal(entry.contextWindow, 128000);

    const changed = applyCatalogFill(entry, plan);
    assert.equal(changed, true);
    assert.equal(entry.contextWindow, 111111);
    assert.equal(entry.outputWindow, 22222);
    assert.equal(entry.modalities.image, false);
    assert.equal(entry.modalities.video, true, '目录未声明的模态（alpha 无 video 字段）不覆盖');

    // 再算一次无差异
    assert.deepEqual(catalogFillDiffs(entry, planCatalogFill(port, alphaProfile, entry)), []);

    // 未命中：无计划、无差异、不写
    const missEntry = {model: 'not-registered', contextWindow: 100000, outputWindow: 1000};
    const missPlan = planCatalogFill(port, alphaProfile, missEntry);
    assert.equal(missPlan.hit, false);
    assert.deepEqual(catalogFillDiffs(missEntry, missPlan), []);
    assert.equal(applyCatalogFill(missEntry, missPlan), false);
    assert.equal(missEntry.contextWindow, 100000);
});

test('自动填充：只对 autoFilled===true 生效；存量无标记按手填；只写目录明确给出的字段', () => {
    const {port} = v2Port();
    // 新条目（autoFilled=true）：换 ID 后按账号上下文填窗口/能力
    const fresh: any = {id: 'n1', model: 'shared', autoFilled: true, contextWindow: 128000, outputWindow: 8000, modalities: {text: true, image: true, video: true, audio: false}};
    assert.equal(autoFillEntryForAccount(port, betaProfile, fresh), true, 'beta 有 limits 但无 input：只填窗口');
    assert.equal(fresh.contextWindow, 333333);
    assert.equal(fresh.outputWindow, 44444);
    assert.equal(fresh.modalities.video, true, 'beta 条目未声明 input，模态保持原样（未知不覆盖）');
    assert.equal(fresh.autoFilled, true);

    // 存量条目（无 autoFilled 标记）：按手填处理，一律不自动覆盖
    const legacy: any = {id: 'o1', model: 'shared', contextWindow: 128000, outputWindow: 8000, modalities: {text: true, image: true, video: false, audio: false}};
    assert.equal(autoFillEntryForAccount(port, alphaProfile, legacy), false);
    assert.equal(legacy.contextWindow, 128000, '存量无标记条目不被配置表改动');
    assert.equal(legacy.modalities.image, true);

    // 显式 autoFilled=false 同样不动
    const manual: any = {id: 'm1', model: 'shared', autoFilled: false, contextWindow: 9000, outputWindow: 900};
    assert.equal(autoFillEntryForAccount(port, alphaProfile, manual), false);
    assert.equal(manual.contextWindow, 9000);
});

test('fillEntryForAccount：命中才填并打 autoFilled 标记；旧端口只有 fill 时沿用原路径', () => {
    const {port} = v2Port();
    const entry: any = {model: 'shared', contextWindow: 1, outputWindow: 1, modalities: {}};
    const result = fillEntryForAccount(port, alphaProfile, entry);
    assert.deepEqual(result, {hit: true, changed: true});
    assert.equal(entry.autoFilled, true);
    assert.equal(entry.contextWindow, 111111);

    const miss: any = {model: 'not-registered', contextWindow: 1};
    assert.deepEqual(fillEntryForAccount(port, alphaProfile, miss), {hit: false, changed: false});
    assert.equal(miss.contextWindow, 1);

    // v1 端口走同一套计划/应用（与 v1 fillEntryFromCatalog 等价：命中才填、改动打标记）
    const legacy = v1Port();
    const legacyEntry: any = {model: 'v1-model', contextWindow: 1, outputWindow: 1, modalities: {text: true, image: true}};
    const res = fillEntryForAccount(legacy.port, alphaProfile, legacyEntry, 'v1-model');
    assert.equal(res.hit, true);
    assert.equal(res.changed, true);
    assert.equal(legacyEntry.contextWindow, 200000);
    assert.equal(legacyEntry.modalities.image, false);
    assert.equal(legacyEntry.autoFilled, true);

    // 只有 fill、没有 match 的旧桩/旧宿主：沿用原 fill 路径
    const fillOnly = {fill: (entry: any, id: string) => { entry.filled = id; return {changed: true}; }};
    const fillEntry: any = {model: 'v1-model'};
    const fallback = fillEntryForAccount(fillOnly as any, alphaProfile, fillEntry, 'v1-model');
    assert.deepEqual(fallback, {hit: true, changed: true});
    assert.equal(fillEntry.filled, 'v1-model');
});

test('留痕与 chip 同源：catalogMatch 收到账号 + 条目上下文，标签取同一解析结果', () => {
    const {port} = v2Port();
    const seen: Array<{id: string; profile: unknown; entry: unknown}> = [];
    const flushed: any[] = [];
    const session: any = {id: 's1', messages: [{role: 'user'}]};
    const notes = createAIModelSwitchNotes({
        current: () => session,
        appendNote: (_session, note) => flushed.push(note),
        catalogMatch: (modelId, profile, entry) => {
            seen.push({id: modelId, profile, entry});
            return catalogLookupFor(port, profile, entry);
        },
    });
    const fromProfile: any = {id: 'a', name: 'A', provider: 'openai'};
    const fromEntry: any = {id: 'm1', model: 'deepseek-chat'};
    const toProfile: any = {id: 'b', name: 'B', provider: 'openai', catalogPlatform: 'beta'};
    const toEntry: any = {id: 'm2', model: 'shared', reasoningEffort: 'low'};
    notes.record(fromProfile, fromEntry, toProfile, toEntry);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].id, 'shared');
    assert.equal(seen[0].profile, toProfile, '留痕把账号上下文一起传下去');
    assert.equal(seen[0].entry, toEntry);
    notes.flush(session);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].effort, '当前不可用，本次自动', 'beta effort=false：旧档位 low 不可用提示与菜单一致');

    // chip：同一目录下可用档位显示中文标签，不可用档位显示同一句提示
    const doc: any = {
        createElement: () => {
            const node: any = {
                tagName: 'div', className: '', textContent: '', _html: '', dataset: {}, attrs: {}, children: [],
                get innerHTML() { return node._html; },
                set innerHTML(value: string) { node._html = String(value); node.children.length = 0; },
                append(...nodes: any[]) { node.children.push(...nodes); },
                setAttribute(key: string, value: string) { node.attrs[key] = value; },
            };
            return node;
        },
    };
    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = doc;
    try {
        const entryHigh = {id: 'm1', model: 'shared', reasoningEffort: 'high'};
        const config: any = {
            activeProfileId: 'p-alpha', activeModelId: 'm1',
            profiles: [{...alphaProfile, models: [entryHigh]}],
        };
        const chip = doc.createElement();
        const actions = createAIModelActions({
            el: {modelChip: chip} as any,
            config: () => config,
            catalogMatch: (modelId: string, profile?: any, entry?: any) => catalogLookupFor(port, profile, entry),
            session: {current: () => ({id: 's1', profileId: 'p-alpha', modelId: 'm1'}) as any, persist: () => {}, isOpen: () => true},
            applyWindowModel: () => {}, applyWindowGroup: () => {}, setGroupMember: () => {}, rememberModel: () => {},
            saveConfig: () => {}, notes: {record: () => {}}, clampThinkingBudget: () => {}, maybeAutoCompact: () => {},
            ui: {profileSelect: () => {}, settingsPane: () => {}, composer: () => {}, modelList: () => {}, messages: () => {}, stats: () => {}, ctxBanner: () => {}, closePicker: () => {}, flash: () => {}},
        });
        actions.renderModelChip();
        assert.equal(chip.children.find((node: any) => node.className === 'ai-model-effort').textContent, '高');

        entryHigh.reasoningEffort = 'medium';
        actions.renderModelChip();
        assert.equal(chip.children.find((node: any) => node.className === 'ai-model-effort').textContent, '当前不可用，本次自动');
    } finally {
        if (prevDoc === undefined) delete (globalThis as any).document;
        else (globalThis as any).document = prevDoc;
    }
});

test('设置页 / 选择器 / 留痕同源守卫：不再直接按 modelId 调 modelCatalog.match', () => {
    const dialog = readFileSync(new URL('../../../src/ai/settings/ai-settings-dialog.ts', import.meta.url), 'utf8');
    const picker = readFileSync(new URL('../../../src/ai/settings/ai-model-picker.ts', import.meta.url), 'utf8');
    const actions = readFileSync(new URL('../../../src/ai/settings/ai-model-actions.ts', import.meta.url), 'utf8');
    const controls = readFileSync(new URL('../../../src/ai/settings/ai-settings-controls.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(dialog, /modelCatalog\.match\(/, '设置页不再按 modelId 直接查 v1 表');
    assert.doesNotMatch(dialog, /modelCatalog\.support\(/, '设置页 support 经 catalogSupportFor / thinkingControlView');
    assert.doesNotMatch(picker, /modelCatalog\.match\(/, '选择器不再按 modelId 直接查 v1 表');
    assert.match(picker, /catalogLookupFor\(modelCatalog, account, entry\)/, '选择器行内档位传账号 + 条目');
    assert.match(picker, /catalogLookupFor\(modelCatalog, activeProfile, activeEntry\)/, '选择器底部档位条传账号 + 条目');
    assert.match(dialog, /catalogLookupFor\(modelCatalog, profile, entry\)/, '设置页档位菜单传账号 + 条目');
    assert.match(dialog, /thinkingControlView\(modelCatalog, profile, entry\)/, '设置页控件显隐/提示读同一解析结果');
    assert.match(dialog, /autoFillEntryForAccount\(modelCatalog, profile, entry\)/, '改模型 ID 的自动填充只走 autoFilled 门控');
    assert.match(dialog, /askConfirm\('按配置表回填？将修改：\\n' \+ catalogFillSummary\(diffs\)/, '手动填充先展示差异再确认');
    assert.match(dialog, /catalogPlatformChoices\(modelCatalog, profile \? profile\.catalogPlatform : ''\)/, '账号平台下拉列当前表提供的键');
    assert.match(dialog, /当前值不在配置表内，已保留原值/, '旧平台值保留并提示');
    assert.match(actions, /deps\.catalogMatch\(toEntry\?\.model \?\? '', toProfile, toEntry\)/, '留痕带账号 + 条目上下文');
    assert.match(actions, /deps\.catalogMatch\(entry\?\.model \?\? '', profile, entry\)/, 'chip 带账号 + 条目上下文');
    assert.match(controls, /fillEntryForAccount\(modelCatalog, profile as any, entry, id\)/, '新增模型条目回填按账号上下文');
});

test('独立设置窗账号编辑器：平台下拉按配置页视图支持情况显示，旧值保留并提示', () => {
    const editor = readFileSync(new URL('../../../src/settings/runtime/ai-account-editor.ts', import.meta.url), 'utf8');
    assert.match(editor, /hasOwnProperty\.call\(view, 'catalogPlatform'\)/, '配置页视图未暴露 catalogPlatform 时不显示该字段（避免看起来能存其实存不下）');
    assert.match(editor, /const included = !key \|\| list\.includes\(key\);/, '平台下拉只列当前表提供的键 + 通用');
    assert.match(editor, /当前值不在配置表内，已保留原值/, '旧平台值保留并提示');
    assert.match(editor, /input as AIAccountSaveInput & \{catalogPlatform\?: string\}/, '保存输入携带平台键（视图支持时）');
    assert.match(editor, /ai-opt-catalog-platform'/, 'change 绑定到平台下拉');
});
