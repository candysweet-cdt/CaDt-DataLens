#!/usr/bin/env node
// model-catalog-v2-predictions.mjs：从设计样例 + 16 组预测向量生成 prediction-controls.json。
//
// 用法：node scripts/model-catalog-v2-predictions.mjs [--check]
//
// 说明（docs/unfinished-plans/model-catalog-v2.md §4.3）：
//   - 本脚本刻意**不 import** 待测的 validator / resolver 实现：样例到 control 的投影按方案口径
//     手工重写一遍，expect 直接复制预测向量里人工写定的值，避免「用待测函数生成 expect」。
//   - 输出既给前端测试核对解析结果，也给 Go 侧表驱动测试读取同一批投影与 expect。

import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = resolve(ROOT, 'testdata/model-catalog-v2');
const TEXT_OUT = resolve(DIR, 'prediction-controls.json');

function readJson(name) {
    return JSON.parse(readFileSync(resolve(DIR, name), 'utf8'));
}

function lookup(example, modelId) {
    const key = String(modelId || '').trim().toLowerCase();
    if (!key) return null;
    for (const model of example.models || []) {
        if (String(model.id).trim().toLowerCase() === key) return model;
        for (const alias of model.aliases || []) {
            if (String(alias).trim().toLowerCase() === key) return model;
        }
    }
    return null;
}

function controlFor(example, item) {
    if (item.control && typeof item.control === 'object') return item.control;
    const model = lookup(example, item.model);
    if (!model || !model.profile) return null;
    const profile = example.profiles && example.profiles[model.profile];
    if (!profile) return null;
    return profile[item.protocol] || null;
}

function project(example, item, control) {
    const projected = {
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
}

function main() {
    const example = readJson('example.json');
    const cases = readJson('prediction-cases.json');
    const output = {
        version: 2,
        revision: example.revision,
        source: example.source,
        cases: cases.map((item) => {
            const control = controlFor(example, item);
            const record = {
                case: item.case,
                model: item.model,
                protocol: item.protocol,
                control,
                catalogControl: project(example, item, control),
                noThinkingParam: item.noThinkingParam === true,
                expect: item.expect || {},
            };
            return record;
        }),
    };
    const text = JSON.stringify(output, null, 2) + '\n';
    if (process.argv.includes('--check')) {
        if (!existsSync(TEXT_OUT) || readFileSync(TEXT_OUT, 'utf8') !== text) {
            process.stderr.write('[catalog-v2-predictions] prediction-controls.json 与输入不一致，请重跑脚本\n');
            process.exit(1);
        }
        return;
    }
    writeFileSync(TEXT_OUT, text);
    process.stderr.write('[catalog-v2-predictions] 已生成 ' + output.cases.length + ' 组预测控制投影\n');
}

main();
