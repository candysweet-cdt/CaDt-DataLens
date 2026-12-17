// ai-config-shape.test.ts：`AIAppConfig` 与 `normalizeAIConfig` 的键集合一致性守卫。
//
// 背景（，AI 域 deps 契约 S0）：`AIAppConfig`（core/ai-contract-types.ts）是
// `normalizeAIConfig` 返回形状的**手写投影**。手写必然漂移——加了一个配置字段却忘了进
// 接口，切片读它就会报「属性不存在」，而现场看起来像「类型写错了」，实际是漏登记。
//
// 这条守卫双向核对：
// · normalizeAIConfig 的返回字面量里有的键，接口必须有（漏登记 → 红）
// · 接口里有的键，字面量里必须有（字段被删/改名后接口没跟 → 红）
// 只比**键集合**，不比类型——类型由 tsc 管，键集合是 tsc 看不见的那一半。
//
// 注意字面量里有**简写属性**（`defaultScopeExplicit,`），所以提取不能只认 `key:`。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readSrc} from '../../_helpers/src-read.ts';

/** 从 normalizeAIConfig 的 `const out: AIAppConfig = { … }` 里提取顶层键（缩进 8 空格）。 */
function configLiteralKeys() {
    const src = readSrc('ai/config/ai-config-normalize.ts');
    const start = src.indexOf('const out: AIAppConfig = {');
    assert.notEqual(start, -1, '找不到 normalizeAIConfig 里的 `const out: AIAppConfig = {`——字面量被改名/挪走了，先修守卫');
    const end = src.indexOf('\n    };', start);
    assert.notEqual(end, -1, '找不到返回字面量的结束行 `\\n    };`——缩进变了，先修守卫');
    const body = src.slice(start, end);

    const keys = [];
    for (const line of body.split('\n')) {
        // 顶层键 = 恰好 8 空格缩进；`key:` 或简写 `key,`
        const m = /^ {8}([A-Za-z][A-Za-z0-9]*)(?::|,)/.exec(line);
        if (m) keys.push(m[1]);
    }
    return keys;
}

/** 从 `export interface AIAppConfig { … }` 里提取键（缩进 4 空格，跳过注释行）。 */
function interfaceKeys() {
    const src = readSrc('ai/core/ai-contract-types.ts');
    const start = src.indexOf('export interface AIAppConfig {');
    assert.notEqual(start, -1, '找不到 `export interface AIAppConfig {`');
    const end = src.indexOf('\n}', start);
    assert.notEqual(end, -1, '找不到 AIAppConfig 的结束行 `\\n}`——接口里出现了嵌套块，先修守卫');
    const body = src.slice(start, end);

    const keys = [];
    for (const line of body.split('\n')) {
        if (/^\s*\/\//.test(line)) continue;
        const m = /^ {4}([A-Za-z][A-Za-z0-9]*)\??:/.exec(line);
        if (m) keys.push(m[1]);
    }
    return keys;
}

test('AIAppConfig 的键集合 == normalizeAIConfig 返回字面量的键集合', () => {
    const fromConfig = configLiteralKeys();
    const fromInterface = interfaceKeys();

    assert.ok(fromConfig.length > 40, `字面量只解析出 ${fromConfig.length} 个键，提取规则大概失效了`);
    assert.ok(fromInterface.length > 40, `接口只解析出 ${fromInterface.length} 个键，提取规则大概失效了`);

    const missing = fromConfig.filter((k) => !fromInterface.includes(k));
    const extra = fromInterface.filter((k) => !fromConfig.includes(k));

    assert.deepEqual(missing, [],
        `normalizeAIConfig 有、AIAppConfig 缺的键（漏登记，切片读它会报「属性不存在」）：\n${missing.join('\n')}`);
    assert.deepEqual(extra, [],
        `AIAppConfig 有、normalizeAIConfig 已不再产出的键（字段被删/改名，接口没跟）：\n${extra.join('\n')}`);
});

test('AIAppConfig 不开放索引签名（否则拼写错误会被吞掉）', () => {
    const src = readSrc('ai/core/ai-contract-types.ts');
    const start = src.indexOf('export interface AIAppConfig {');
    const end = src.indexOf('\n}', start);
    const body = src.slice(start, end);
    assert.ok(!/\[key:\s*string\]/.test(body),
        'AIAppConfig 出现索引签名：全量形状的意义就是「写错键名当场报错」，索引签名会让它退化成 any');
});
