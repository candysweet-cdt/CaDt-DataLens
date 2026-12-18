// check-undefined-idents.test.ts —— 「未定义标识符门」自身的测试。
//
// 为什么要测门本身：方案 §9.4 的教训是「守卫的解析器不可靠时，它守的东西就是假的」。
// 这里用三份夹具证明它既**会红**（每类真错误单独可见）也**不会误红**（属性噪音不算）。
//
// 补第 4 条：TS2305「模块没有这个导出」原来不在门的判定范围内，
// 而夹具 undeclared-probe.js 同时含 TS2304，所以「导入一个对方根本没有的名字」这一类
// 从来没被单独证明能抓到——盲区被自己的夹具掩盖了。missing-export-probe.js 只含 2305。
//
// 完整 npm test 在这里执行 ai-panel.ts 的实仓门，独立 check:idents 仍可运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = 'scripts/check-undefined-idents.mjs';

// Only memoize one fixture inside this test process. No working-tree/post-run cache.
let mixedResult;
const mixedFixture = () => mixedResult ??= runOn('test/fixtures/undeclared-probe.js');

function runOn(target) {
    const r = spawnSync(process.execPath, [SCRIPT, target], {cwd: ROOT, encoding: 'utf8'});
    return {code: r.status, out: String(r.stdout || '') + String(r.stderr || '')};
}

test('门会红：裸用未声明标识符 + 导入未导出名字', () => {
    const {code, out} = mixedFixture();
    assert.equal(code, 1, '应当判红，实际输出：' + out);
    assert.match(out, /TS2304/, '要报出「找不到名字」：' + out);
});

test('门单独抓 TS2305：模块根本没有这个导出（2026-12-03 补的盲区）', () => {
    const {code, out} = runOn('test/fixtures/missing-export-probe.js');
    assert.equal(code, 1, '应当判红，实际输出：' + out);
    assert.match(out, /TS2305/, '要报出「模块没有这个导出」：' + out);
    // 该夹具只含 2305（不掺 2304），所以这一条才真正证明该类能单独抓到
    assert.equal(/TS2304/.test(out), false, '夹具不该掺进 TS2304，否则证明不了 2305 单独可见：' + out);
});

test('门不误红：属性访问噪音不在判定范围内', () => {
    const {code, out} = mixedFixture();
    // 夹具里 {}.missingProp 会产出 TS2339，但本门只认 2304 / 2305 / 2459 / 2551 / 2724
    assert.equal(/TS2339/.test(out), false, 'TS2339 这类宽对象噪音不该出现在门的输出里：' + out);
    assert.equal(code, 1, '该夹具本身应当红（有 TS2304/TS2305）');
});

test('干净文件通过：ai-panel.ts 当前为 0 处', () => {
    const {code, out} = runOn('src/ai/ai-panel.ts');
    assert.equal(code, 0, 'ai-panel.ts 应当无未定义标识符，实际：' + out);
    assert.match(out, /0 处/);
});

test('目标不存在不能打印 0 处假绿', () => {
    const {code, out} = runOn('test/fixtures/no-such-ident-check-target.ts');
    assert.equal(code, 1);
    assert.match(out, /TS6053/);
    assert.doesNotMatch(out, /0 处/);
});
