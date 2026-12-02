// check-undefined-idents.test.mjs —— 「未定义标识符门」自身的测试。
//
// 为什么要测门本身：方案 §9.4 的教训是「守卫的解析器不可靠时，它守的东西就是假的」。
// 这里用两份夹具证明它既**会红**（三类真错误）也**不会误红**（属性噪音不算）。
//
// 门在日常运行的位置：npm test 的前置（与 typecheck 并列），见 package.json 的 check:idents。
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = 'scripts/check-undefined-idents.mjs';

function runOn(target) {
    const r = spawnSync(process.execPath, [SCRIPT, target], {cwd: ROOT, encoding: 'utf8'});
    return {code: r.status, out: String(r.stdout || '') + String(r.stderr || '')};
}

test('门会红：裸用未声明标识符 + 导入未导出名字', () => {
    const {code, out} = runOn('test/fixtures/undeclared-probe.js');
    assert.equal(code, 1, '应当判红，实际输出：' + out);
    assert.match(out, /TS2304|TS2459/, '要报出「找不到名字 / 对方没导出」：' + out);
});

test('门不误红：属性访问噪音不在判定范围内', () => {
    const {code, out} = runOn('test/fixtures/undeclared-probe.js');
    // 夹具里 {}.missingProp 会产出 TS2339，但本门只认 2304 / 2459 / 2551
    assert.equal(/TS2339/.test(out), false, 'TS2339 这类宽对象噪音不该出现在门的输出里：' + out);
    assert.equal(code, 1, '该夹具本身应当红（有 TS2304/TS2459）');
});

test('干净文件通过：ai-panel.js 当前为 0 处', () => {
    const {code, out} = runOn('src/ai/ai-panel.js');
    assert.equal(code, 0, 'ai-panel.js 应当无未定义标识符，实际：' + out);
    assert.match(out, /0 处/);
});
