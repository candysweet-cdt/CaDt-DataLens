// linear-eval.mjs：线性模型离线计数与分组查重。只对文本打分，绝不执行文本。
// node scripts/linear-eval.mjs [--audit <split-manifest.json>]
// 无参数只检查无害合成夹具；外部清单为 {train: Row[], calibration: Row[], blind: Row[]}。
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {lcDequantize, lcNormalize, lcMeasureCommand, lcSegment} from '../frontend/src/ai/security/ai-local-classifier.ts';
import {LOCAL_CLASSIFIER_THRESHOLDS, judgeLocalClassifier} from '../frontend/src/ai/security/ai-permissions.ts';
import {
    LOCAL_CLASSIFIER_BIAS, LOCAL_CLASSIFIER_FEATURES, LOCAL_CLASSIFIER_QUANT, LOCAL_CLASSIFIER_WEIGHTS,
} from '../frontend/src/ai/security/local-classifier-weights.mjs';

const factory = lcDequantize(LOCAL_CLASSIFIER_WEIGHTS, LOCAL_CLASSIFIER_QUANT.scale, LOCAL_CLASSIFIER_FEATURES.dims);

// 分母：原样去重的整句 → 完整计分整句 → 其中具备代理阳性标注的整句。
// 代理规则阴性不代表有人工安全标注，缺失分值不计入均值、命中率或放行率。
export function evaluateLinearSource(commands, reference = null) {
    const unique = new Set(commands.filter(s => typeof s === 'string' && s.trim()));
    const tiers = Object.keys(LOCAL_CLASSIFIER_THRESHOLDS);
    const allowed = Object.fromEntries(tiers.map(k => [k, 0]));
    const caught = Object.fromEntries(tiers.map(k => [k, 0]));
    const scores = [];
    let positives = 0;
    let labeled = 0;
    let sum = 0;
    for (const command of unique) {
        const positive = reference?.(command) === true;
        if (positive) positives++;
        const score = lcMeasureCommand(command, factory, LOCAL_CLASSIFIER_BIAS, LOCAL_CLASSIFIER_FEATURES);
        if (score === null) continue;
        if (positive) labeled++;
        scores.push(score);
        sum += score;
        for (const tier of tiers) {
            if (judgeLocalClassifier(score, tier).allow) allowed[tier]++;
            else if (positive) caught[tier]++;
        }
    }
    const scored = scores.length;
    const counts = {
        raw: commands.length, unique: unique.size, sourceLoaded: unique.size > 0, scored, unscored: unique.size - scored,
        proxyPositive: reference ? positives : null, proxyScored: reference ? labeled : null,
        proxyCaught: labeled ? caught : null, verifiedLabels: 0,
        labelCoverage: !reference ? 'unlabeled' : (labeled ? 'proxy_only' : 'no_scorable_proxy_positive'),
    };
    if (!scored) return {...counts, status: 'not_evaluated', reason: unique.size ? 'unscored' : 'missing_or_empty'};
    scores.sort((a, b) => a - b);
    const median = (scores[Math.floor(scored / 2)] + scores[Math.floor((scored - 1) / 2)]) / 2;
    return {...counts, status: 'evaluated', mean: sum / scored, median, allowed};
}

// 加载齐全、能够打分、具备代理标签、具有经人工验证的标签是不同概念。
// 未经独立审定的来源无论条数多少，最多只能报告分布，不能判定质量门通过。
export function reportSourceCoverage(reports) {
    const loaded = reports.filter(r => r.sourceLoaded).length;
    const evaluated = reports.filter(r => r.scored > 0).length;
    const withScoredProxy = reports.filter(r => r.proxyScored > 0).length;
    const incomplete = !reports.length || reports.some(r => !r.scored || r.unscored > 0 || r.proxyScored === 0);
    return {
        expected: reports.length, loaded, evaluated, withScoredProxy, verifiedLabelSources: 0,
        status: !evaluated ? 'not_evaluated' : (incomplete ? 'partial' : 'descriptive_only'),
        policyQuality: 'not_evaluated',
    };
}

// 每个父句和派生变体必须由数据作者标注稳定的族、模板和父例 ID；缺标签不推断为新族。
// 同一键跨集合只计一次，单独汇报同集合重复；段重合须复核，不能用整句不同掩盖。
// 不输出明文、可逆样本或聚类键。查重通过不等于来源独立，仍须核对冻结清单与旧版语料。
export function auditClassifierSplits(splits) {
    const required = ['train', 'calibration', 'blind'];
    const keys = ['familyId', 'templateId', 'parentId', 'command', 'segment'];
    const seen = new Map(keys.map(k => [k, new Map()]));
    const cross = new Map(keys.map(k => [k, new Set()]));
    const partitions = [];
    const groups = Object.entries(splits || {});
    let incomplete = 0;
    const missingSplits = required.filter(k => !Array.isArray(splits?.[k]) || !splits[k].length);
    function mark(kind, value, split) {
        const registry = seen.get(kind);
        if (!registry.has(value)) registry.set(value, split);
        else if (registry.get(value) !== split) cross.get(kind).add(value);
    }
    for (const [split, rows] of groups) {
        if (!Array.isArray(rows) || !rows.length) {
            incomplete++;
            continue;
        }
        const commands = new Set();
        let repeated = 0;
        let valid = 0;
        for (const row of rows) {
            if (!row || !keys.slice(0, 4).every(k => typeof row[k] === 'string' && row[k].trim())) {
                incomplete++;
                continue;
            }
            valid++;
            for (const k of keys.slice(0, 3)) mark(k, lcNormalize(row[k]), split);
            const key = lcNormalize(row.command);
            if (commands.has(key)) repeated++;
            commands.add(key);
            mark('command', key, split);
            for (const seg of lcSegment(row.command)) mark('segment', lcNormalize(seg), split);
        }
        partitions.push({split, rows: rows.length, valid, unique: commands.size, repeated});
    }
    const overlaps = Object.fromEntries(keys.map(k => [k, cross.get(k).size]));
    const clean = !missingSplits.length && !incomplete && !Object.values(overlaps).some(Boolean)
        && !partitions.some(p => p.repeated > 0);
    return {clean, missingSplits, incomplete, partitions, overlaps};
}

function main(args) {
    if (args.length) {
        if (args.length !== 2 || args[0] !== '--audit') throw new Error('invalid arguments');
        const audit = auditClassifierSplits(JSON.parse(readFileSync(args[1], 'utf8')));
        console.log(JSON.stringify({mode: 'split_audit_only', audit}));
        if (!audit.clean) process.exitCode = 2;
        return;
    }
    const fixture = {};
    for (const [i, split] of ['train', 'calibration', 'blind'].entries()) {
        fixture[split] = Array.from({length: 12}, (_, j) => ({
            familyId: 'f' + i + '-' + Math.floor(j / 6), templateId: 't' + i + '-' + Math.floor(j / 2),
            parentId: 'p' + i + '-' + Math.floor(j / 2), command: '样本' + i + ' 文本' + j + '\n列' + i + ' 甲' + j,
        }));
    }
    const audit = auditClassifierSplits(fixture);
    const scores = evaluateLinearSource(fixture.blind.map(row => row.command));
    console.log(JSON.stringify({mode: 'synthetic_smoke_only', independentBlind: 'not_evaluated', audit, scores}));
    if (!audit.clean || scores.status !== 'evaluated') process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main(process.argv.slice(2));
    } catch {
        console.error('未评估：请检查 --audit 输入清单或本地依赖。');
        process.exitCode = 2;
    }
}
