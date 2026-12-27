#!/usr/bin/env node
// model-catalog-v2-convert.mjs：把 v1 内置模型目录离线转换成 v2 正式真源与差异清单。
//
// 用法：
//   node scripts/model-catalog-v2-convert.mjs          # 写入真源 JSON 与差异清单
//   node scripts/model-catalog-v2-convert.mjs --check  # 只比对，不一致退出 1
//
// 转换规则（docs/unfinished-plans/model-catalog-v2.md §6.1）：
//   - 原样复制 id / vendor / label / preview / 限额 / 模态 / 已确认别名（仅大小写重复的同条别名去重）；
//   - reasoningLevels 去掉 none 并按键枚举升序；含 none 且协议已核实的映射为 off=effort.none；
//   - 无数组时取 reasoningEffort 三态（true / false）；
//   - thinkingOffParam 按白名单翻译（thinking → thinking.disabled，enable_thinking → enable_thinking.false）；
//   - thinkingToggle=false 对已确认强制思考的协议映射 off=forbidden；
//   - DeepSeek 混合模型逐协议核实：openai=thinking.disabled / responses=effort.none / anthropic=thinking.disabled；
//   - qwen3.7 系（reasoningEffort=false + thinkingToggle=true 且无 thinkingOffParam）映射 enable_thinking.false；
//   - 其余无证据的关闭方式保留未知（不写 off），并在差异清单的 unknownCapabilities 中逐条列出；
//   - 相互矛盾的旧标记或只剩 none 的档位表会中止发布（exit 1）。

import {readFileSync, writeFileSync, existsSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BUILTIN_CATALOG} from '../frontend/src/ai/core/model-catalog-v1.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_PATH = resolve(ROOT, 'frontend/src/ai/core/model-catalog.v2.json');
const DIFF_PATH = resolve(ROOT, 'testdata/model-catalog-v2/v1-v2-diff.json');
const BASELINE_PATH = resolve(ROOT, 'testdata/model-catalog-v2/v1-baseline.json');

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const RANK = new Map(EFFORT_ORDER.map((level, index) => [level, index]));
const OFF_PARAMS = new Set(['thinking', 'enable_thinking']);
const LEGACY_VENDOR_FALLBACK = {
    glm: 'thinking.disabled',
    doubao: 'thinking.disabled',
    kimi: 'thinking.disabled',
    xiaomi: 'thinking.disabled',
    qwen: 'enable_thinking.false',
};
const HISTORIC_SPELLINGS = [
    'deepseek-v4.1-flash-1017',
    'deepseek-v41-flash',
    'deepseek-v4.1-flash-1214',
    'deepseek-v4.1-flash-free-1214',
    'deepseek-v41-flash-free',
    'gpt-5.2-2025-12-11',
    'anthropic/claude-opus-5-5',
    'Doubao-Seed-2.1-Lite',
    'MiniMax-M3.1-Flash',
    'glm-latest',
    'deepseek-v4.1-flash:free',
    'openai/gpt-4o-2024-08-06',
];

function sortedEffort(levels) {
    return [...new Set(levels.filter((level) => level !== 'none'))].sort((a, b) => (RANK.get(a) ?? 99) - (RANK.get(b) ?? 99));
}

function contradiction(m) {
    if (m.reasoningEffort === false && Array.isArray(m.reasoningLevels) && m.reasoningLevels.length) {
        return 'reasoningEffort=false 但声明了 reasoningLevels';
    }
    if (m.thinkingOffParam && !OFF_PARAMS.has(String(m.thinkingOffParam).trim())) {
        return 'thinkingOffParam 不在白名单：' + m.thinkingOffParam;
    }
    if (Array.isArray(m.reasoningLevels)) {
        const real = m.reasoningLevels.filter((level) => level !== 'none');
        if (!real.length) return 'reasoningLevels 去掉 none 后为空';
    }
    if (m.thinking === false && m.thinkingBudget === true) return 'thinking=false 与 thinkingBudget=true 矛盾';
    return null;
}

function isQwenSwitch(m) {
    return String(m.vendor || '').trim().toLowerCase() === 'qwen'
        && m.reasoningEffort === false
        && m.thinkingToggle === true
        && !m.thinkingOffParam;
}

function effortOf(m) {
    if (Array.isArray(m.reasoningLevels)) {
        return {effort: sortedEffort(m.reasoningLevels), hadNone: m.reasoningLevels.includes('none')};
    }
    if (m.reasoningEffort === true) return {effort: true, hadNone: false};
    if (m.reasoningEffort === false) return {effort: false, hadNone: false};
    return {effort: undefined, hadNone: false};
}

/** 生成单个模型的协议控制内容（未命名）。无任何已知控制返回 null（不挂 profile）。 */
function buildProfile(m) {
    const vendor = String(m.vendor || '').trim().toLowerCase();
    if (isQwenSwitch(m)) {
        return {openai: {effort: false, off: 'enable_thinking.false'}};
    }
    const {effort, hadNone} = effortOf(m);
    const openai = {};
    const responses = {};
    if (effort !== undefined) {
        openai.effort = effort;
        responses.effort = effort;
    }
    const deepseekThinking = m.thinkingOffParam === 'thinking' && vendor === 'deepseek';
    let openaiOff = null;
    let responsesOff = null;
    if (hadNone) {
        openaiOff = 'effort.none';
        responsesOff = 'effort.none';
    } else if (m.thinkingOffParam === 'thinking') {
        openaiOff = 'thinking.disabled';
        if (deepseekThinking) responsesOff = 'effort.none';
    } else if (m.thinkingOffParam === 'enable_thinking') {
        openaiOff = 'enable_thinking.false';
    } else if (m.thinkingToggle === false) {
        openaiOff = 'forbidden';
        responsesOff = 'forbidden';
    }
    if (openaiOff) openai.off = openaiOff;
    if (responsesOff) responses.off = responsesOff;

    const anthropic = {};
    if (typeof m.thinking === 'boolean') anthropic.thinking = m.thinking;
    if (typeof m.thinkingBudget === 'boolean') anthropic.budget = m.thinkingBudget;
    if (deepseekThinking) anthropic.off = 'thinking.disabled';

    const profile = {};
    if (Object.keys(openai).length) profile.openai = openai;
    if (Object.keys(responses).length) profile.responses = responses;
    if (Object.keys(anthropic).length) profile.anthropic = anthropic;
    return Object.keys(profile).length ? profile : null;
}

function profileSlug(profile) {
    const parts = [];
    for (const protocol of ['openai', 'responses', 'anthropic']) {
        const block = profile[protocol];
        if (!block) continue;
        const frags = [];
        if (block.effort !== undefined) {
            frags.push(Array.isArray(block.effort) ? 'effort=' + block.effort.join('+') : 'effort=' + block.effort);
        }
        if (block.thinking !== undefined) frags.push('thinking=' + block.thinking);
        if (block.budget !== undefined) frags.push('budget=' + block.budget);
        if (block.off !== undefined) frags.push('off=' + block.off);
        parts.push(protocol + '(' + frags.join(',') + ')');
    }
    return parts.join('__');
}

function dedupeAliases(m) {
    if (!Array.isArray(m.aliases)) return undefined;
    const seen = new Set([m.id.toLowerCase()]);
    const aliases = [];
    for (const raw of m.aliases) {
        const alias = String(raw || '').trim();
        if (!alias) continue;
        const lower = alias.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        aliases.push(alias);
    }
    return aliases.length ? aliases : undefined;
}

function convert() {
    const failures = [];
    for (const m of BUILTIN_CATALOG.models) {
        const reason = contradiction(m);
        if (reason) failures.push(m.id + ': ' + reason);
    }
    if (failures.length) {
        process.stderr.write('[catalog-v2] 旧标记矛盾，阻止自动发布：\n' + failures.map((f) => '  ' + f).join('\n') + '\n');
        process.exit(1);
    }
    const profileByKey = new Map();
    const rawModels = [];
    for (const m of BUILTIN_CATALOG.models) {
        const profile = buildProfile(m);
        let profileName;
        if (profile) {
            const key = JSON.stringify(profile);
            if (!profileByKey.has(key)) profileByKey.set(key, {name: profileSlug(profile), profile});
            profileName = profileByKey.get(key).name;
        }
        const out = {id: m.id};
        if (m.vendor) out.vendor = m.vendor;
        if (m.label) out.label = m.label;
        if (m.preview === true) out.preview = true;
        if (m.platform) out.platform = m.platform;
        const aliases = dedupeAliases(m);
        if (aliases) out.aliases = aliases;
        const limits = {};
        if (m.contextWindow != null) limits.context = m.contextWindow;
        if (m.outputWindow != null) limits.output = m.outputWindow;
        if (Object.keys(limits).length) out.limits = limits;
        if (m.modalities && typeof m.modalities === 'object') {
            const input = {};
            for (const key of ['text', 'image', 'video', 'audio']) {
                if (typeof m.modalities[key] === 'boolean') input[key] = m.modalities[key];
            }
            if (Object.keys(input).length) out.input = input;
        }
        if (profileName) out.profile = profileName;
        rawModels.push(out);
    }
    // profile 名按字典序写入，保证导出产物稳定。
    const entries = [...profileByKey.values()].sort((a, b) => a.name.localeCompare(b.name));
    const profiles = {};
    for (const entry of entries) profiles[entry.name] = entry.profile;
    const catalog = {
        schemaVersion: 2,
        revision: 1,
        source: 'CaDt-DataLens BUILTIN_CATALOG ' + BUILTIN_CATALOG.version,
        profiles,
        models: rawModels,
    };
    return catalog;
}

// ---------- 差异清单（相对 v1 基线） ----------

function legacyNormalizeId(raw) {
    let id = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!id) return '';
    const slash = id.lastIndexOf('/');
    if (slash >= 0) id = id.slice(slash + 1);
    id = id.replace(/:[a-z0-9.+-]+$/, '');
    id = id.replace(/-latest$/, '');
    id = id.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, '');
    return id;
}

function legacyLooseId(raw) {
    return legacyNormalizeId(raw)
        .replace(/-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, '')
        .replace(/\./g, '');
}

function legacyMatcher(models) {
    const byId = new Map();
    for (const m of models) {
        byId.set(m.id.toLowerCase(), m);
        for (const alias of m.aliases || []) byId.set(String(alias).toLowerCase(), m);
    }
    const byNormalized = new Map();
    const byLoose = new Map();
    const looseConflicts = new Set();
    for (const [key, m] of byId) {
        const normalized = legacyNormalizeId(key);
        if (normalized && !byNormalized.has(normalized)) byNormalized.set(normalized, m);
        const loose = legacyLooseId(key);
        if (!loose) continue;
        const seen = byLoose.get(loose);
        if (seen && seen !== m) looseConflicts.add(loose);
        else byLoose.set(loose, m);
    }
    for (const key of looseConflicts) byLoose.delete(key);
    return (raw) => {
        const trimmed = String(raw == null ? '' : raw).trim();
        if (!trimmed) return null;
        const lower = trimmed.toLowerCase();
        if (byId.has(lower)) return byId.get(lower);
        const normalized = legacyNormalizeId(trimmed);
        if (normalized && byNormalized.has(normalized)) return byNormalized.get(normalized);
        const loose = legacyLooseId(trimmed);
        if (loose && byLoose.has(loose)) return byLoose.get(loose);
        return null;
    };
}

function v2Matcher(models) {
    const byKey = new Map();
    for (const m of models) {
        const scope = String(m.platform || '').trim().toLowerCase();
        const put = (key, target) => {
            const full = (scope ? scope + '\u0000' : '') + String(key).trim().toLowerCase();
            if (!byKey.has(full)) byKey.set(full, m);
        };
        put(m.id, m);
        for (const alias of m.aliases || []) put(alias, m);
    }
    return (raw) => byKey.get(String(raw == null ? '' : raw).trim().toLowerCase()) || null;
}

function legacyOffFor(m, protocol) {
    const levels = Array.isArray(m.reasoningLevels) ? m.reasoningLevels : [];
    if (protocol === 'openai') {
        if (levels.includes('none')) return 'effort.none';
        if (m.thinkingOffParam === 'thinking') return 'thinking.disabled';
        if (m.thinkingOffParam === 'enable_thinking') return 'enable_thinking.false';
        if (m.thinkingToggle === true) {
            const vendor = String(m.vendor || '').trim().toLowerCase();
            return LEGACY_VENDOR_FALLBACK[vendor] || null;
        }
        return null;
    }
    if (protocol === 'responses') {
        if (levels.includes('none')) return 'effort.none';
        if (m.reasoningEffort === true && m.thinkingToggle === true && m.thinkingOffParam) return 'effort.none';
        return null;
    }
    if (protocol === 'anthropic') {
        if (m.thinkingOffParam === 'thinking') return 'thinking.disabled';
        if (m.thinkingOffParam === 'enable_thinking') return 'enable_thinking.false';
        return null;
    }
    return null;
}

function buildDiff(v1Models, v2Models) {
    const v1Ids = new Set(v1Models.map((m) => m.id));
    const v2Ids = new Set(v2Models.map((m) => m.id));
    const added = [...v2Ids].filter((id) => !v1Ids.has(id));
    const removed = [...v1Ids].filter((id) => !v2Ids.has(id));
    const windowChanges = [];
    const effortChanges = [];
    const requestFieldChanges = [];
    const unknownCapabilities = [];
    const profileGroups = {};
    const v1ById = new Map(v1Models.map((m) => [m.id, m]));
    for (const m2 of v2Models) {
        const m1 = v1ById.get(m2.id);
        if (!m1) continue;
        const oldCtx = m1.contextWindow ?? null;
        const oldOut = m1.outputWindow ?? null;
        const newCtx = m2.limits?.context ?? null;
        const newOut = m2.limits?.output ?? null;
        if (oldCtx !== newCtx || oldOut !== newOut) {
            windowChanges.push({id: m2.id, old: {context: oldCtx, output: oldOut}, next: {context: newCtx, output: newOut}});
        }
        if (m2.profile) {
            (profileGroups[m2.profile] ||= []).push(m2.id);
        }
        if (Array.isArray(m1.reasoningLevels) && m1.reasoningLevels.includes('none')) {
            effortChanges.push({
                id: m2.id,
                oldLevels: m1.reasoningLevels,
                newLevels: sortedEffort(m1.reasoningLevels),
                off: 'effort.none',
            });
        }
        for (const protocol of ['openai', 'responses', 'anthropic']) {
            const from = legacyOffFor(m1, protocol);
            const next = m2.profile ? (profileBlockOf(m2, m1, protocol)?.off ?? null) : null;
            const legacyHasNone = Array.isArray(m1.reasoningLevels) && m1.reasoningLevels.includes('none');
            if (from !== next) {
                requestFieldChanges.push({
                    id: m2.id,
                    protocol,
                    v1Off: from,
                    v2Off: next,
                    reason: next === null
                        ? 'v1 按 vendor 回退猜测关闭字段，v2 缺证据保留未知'
                        : (from === null ? 'v1 无显式关闭声明，v2 按已核实协议声明 ' + next : '协议关闭方式变更'),
                });
            } else if (legacyHasNone && protocol !== 'anthropic') {
                // effort=none 从档位表迁到 off，字段等价性单独记录供双读核对。
                requestFieldChanges.push({
                    id: m2.id,
                    protocol,
                    v1Off: from,
                    v2Off: next,
                    reason: 'effort=none 从档位数组迁到 off=effort.none（请求字段等价）',
                });
            }
        }
        const vendor = String(m1.vendor || '').trim().toLowerCase();
        if (m1.thinkingToggle === true && !m1.thinkingOffParam && !isQwenSwitch(m1)
            && !(Array.isArray(m1.reasoningLevels) && m1.reasoningLevels.includes('none'))) {
            unknownCapabilities.push({
                id: m2.id,
                capability: 'off',
                reason: 'thinkingToggle=true 但无 thinkingOffParam，' + (LEGACY_VENDOR_FALLBACK[vendor]
                    ? 'v1 按 vendor 回退为 ' + LEGACY_VENDOR_FALLBACK[vendor] + '，v2 缺证据保留未知'
                    : 'v1 也没有关闭字段，v2 保留未知'),
            });
        }
    }
    const legacyMatch = legacyMatcher(v1Models);
    const nextMatch = v2Matcher(v2Models);
    const legacySpellings = HISTORIC_SPELLINGS.map((spelling) => {
        const oldHit = legacyMatch(spelling);
        const newHit = nextMatch(spelling);
        const oldWindow = oldHit ? {context: oldHit.contextWindow ?? null, output: oldHit.outputWindow ?? null} : null;
        const newWindow = newHit ? {context: newHit.limits?.context ?? null, output: newHit.limits?.output ?? null} : null;
        return {
            spelling,
            v1Hit: oldHit ? oldHit.id : null,
            v2Hit: newHit ? newHit.id : null,
            windowSame: JSON.stringify(oldWindow) === JSON.stringify(newWindow),
            reason: oldHit && !newHit ? 'v2 仅 trim+小写精确匹配（不再剥离 vendor/日期/点号/路由后缀）'
                : (!oldHit && newHit ? 'v2 精确/别名命中' : ''),
        };
    });
    return {
        v1Count: v1Models.length,
        v2Count: v2Models.length,
        added,
        removed,
        windowChanges,
        profileGroups,
        effortChanges,
        requestFieldChanges,
        unknownCapabilities,
        legacySpellings,
    };
}

function profileBlockOf(m2, m1, protocol) {
    // m2 只挂了 profile 名；这里从 catalog 重建时由调用方传入已解析的 profile 表更直接。
    return m2.__profileBlocks?.[protocol] || null;
}

function main() {
    const catalog = convert();
    // 给差异计算用的 profile 块（不写进最终 JSON）。
    for (const m of catalog.models) {
        if (!m.profile) continue;
        m.__profileBlocks = catalog.profiles[m.profile];
    }
    const diff = buildDiff(BUILTIN_CATALOG.models, catalog.models);
    for (const m of catalog.models) delete m.__profileBlocks;

    const sourceText = JSON.stringify(catalog, null, 2) + '\n';
    const diffText = JSON.stringify(diff, null, 2) + '\n';
    if (process.argv.includes('--check')) {
        const sourceOk = existsSync(SOURCE_PATH) && readFileSync(SOURCE_PATH, 'utf8') === sourceText;
        const diffOk = existsSync(DIFF_PATH) && readFileSync(DIFF_PATH, 'utf8') === diffText;
        if (!sourceOk || !diffOk) {
            process.stderr.write('[catalog-v2] 产物与转换结果不一致（需重跑 node scripts/model-catalog-v2-convert.mjs）\n');
            process.exit(1);
        }
        return;
    }
    mkdirSync(dirname(SOURCE_PATH), {recursive: true});
    mkdirSync(dirname(DIFF_PATH), {recursive: true});
    writeFileSync(SOURCE_PATH, sourceText);
    writeFileSync(DIFF_PATH, diffText);
    if (!existsSync(BASELINE_PATH)) {
        process.stderr.write('[catalog-v2] 提示：缺少 ' + BASELINE_PATH + '，请先用 scripts/export-model-catalog.mjs 冻结 v1 基线\n');
    }
    process.stderr.write('[catalog-v2] 已生成 ' + catalog.models.length + ' 条模型 / ' + Object.keys(catalog.profiles).length + ' 个 profile\n');
}

main();
