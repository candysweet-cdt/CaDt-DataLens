import test from 'node:test';
import assert from 'node:assert/strict';
import {createBridgeCliConvert} from '../../src/bridge/views/bridge-cli-convert.ts';

async function convert(source: string, to: string, content: string) {
    let result: {error?: string; content?: string} = {};
    const bridge = createBridgeCliConvert({
        hasWails: true,
        backend: {
            GetConvertRequest: async () => JSON.stringify({jobs: [{input: '样 本.' + source, output: ''}], to, stdout: true}),
            OpenFile: async () => ({content}),
            FinishConvert: async (data: string) => {result = JSON.parse(data).results[0];},
        } as any,
    });
    assert.equal(await bridge.maybeRunConvertJob(), true);
    return result;
}

test('JSON 与 JSONL 往返保留嵌套的原始数值字面量、转义和字符串', async () => {
    const row = '{"q":"含 \\"[,] 9007199254740993","ids":[-9223372036854775808,9223372036854775807,18446744073709551615,9007199254740993,-0,1.0200e+4,1e400,1e-550]}';
    const lines = row + '\n[1,2]\n[]\nnull';
    assert.equal((await convert('json','jsonl','[\n' + row + ', [1, 2], [], null]')).content, lines);
    const text = await convert('ndjson','json','\r\n' + lines + '\r\n');
    assert.ok(text.content);
    assert.equal((await convert('json','jsonl',text.content!)).content, lines);
    assert.equal((await convert('jsonl','jsonl',lines)).content, lines);
    assert.equal((await convert('json','jsonl','[ ]')).content, '');
    assert.equal((await convert('json','jsonl','-9223372036854775808')).content, '-9223372036854775808');
    assert.equal((await convert('json','json','{"id":9007199254740993}')).content,'{\n  "id": 9007199254740993\n}');
    assert.match((await convert('jsonl','json',row + '\n{broken')).error ?? '', /第 2 行/);
});

test('非 JSON 目标无法无损转换时明确失败，不改成字符串或写舍入值', async () => {
    for (const to of ['yaml','csv','xml','ini','toml']) {
        for (const token of ['9007199254740993','1.00000000000000001','1e+999','1e-999']) {
            const result = await convert('jsonl',to,'{}\n{"a":' + token + '}');
            assert.match(result.error ?? '',/第 2 行第 6 列.*无损/);
            assert.equal(result.content,undefined);
        }
    }
    assert.match((await convert('yaml','json','id: 9007199254740993')).error ?? '',/无损/);
    const ok = await convert('json','yaml','{"id":"9007199254740993","v":0.10,"n":1.23e-6}');
    assert.match(ok.content ?? '',/9007199254740993/);
    assert.equal((await convert('csv','json','id,city\n001,海城')).content, '[\n  {\n    "id": "001",\n    "city": "海城"\n  }\n]');
});
