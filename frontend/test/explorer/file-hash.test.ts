// file-hash.test.ts：文件哈希（候选功能路线图 §4.5）接线对账。
// 纯源码断言（照 devtools-wiring 先例）：Go 引擎测试向量在 internal/filehash/*_test.go，
// 这里锁「绑定税三处一致 + explorer 入口 + 弹层硬规范」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {readAllStyles} from '../_helpers/css.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

test('绑定税三处一致：基线 + 类型生成器产物 + mock 同名', () => {
    assert.match(read('../testdata/app_bindings_baseline.txt'), /^ComputeFileHash$/m);
    const types = read('src/types/backend.d.ts');
    assert.match(types, /ComputeFileHash\(path: string, algorithms: string\[\]\)/);
    const mock = read('src/dev/mock-backend.ts');
    assert.match(mock, /async ComputeFileHash\(path: any, algorithms: any\)/);
    // mock 标记 mock:true，页面在 dev 模式下明确标注来源
    assert.match(mock, /mock: true/);
});

test('explorer 右键入口：单文件 + backend 能力守卫 + shield 图标（已注册）', () => {
    const ops = read('src/explorer/explorer-ops.ts');
    assert.match(ops, /label: '计算哈希…', icon: 'shield'/);
    assert.match(ops, /!isDir && targets\.length === 1 && deps\.backend && typeof deps\.backend\.ComputeFileHash === .function./);
    // 图标必须已在注册表（icon-guard 口径）
    const icons = read('src/core/icons.ts');
    assert.match(icons, /'shield':/, 'shield 图标未在 icons.js 注册');
});

test('哈希弹层走 modal-shell（内部注册 overlay-stack），迟到 resolve 不碰 DOM', () => {
    const ops = read('src/explorer/explorer-ops.ts');
    assert.match(ops, /createModal\(\{\s*id: 'explorer-hash-dialog',\s*mask: 'none',/);
    assert.match(ops, /disposed = true;/);
    assert.match(ops, /if \(disposed \|\| !result\) return;/);
    assert.match(ops, /if \(disposed\) return;\s*meta\.textContent = '计算失败/);
    // 不自挂全局 Esc / 外点监听（Esc 由栈按层序退）
    assert.doesNotMatch(ops, /document\.addEventListener\('?(keydown|pointerdown|mousedown)/);
    // 四算法一次读盘：菜单动作只发一次 ComputeFileHash
    const calls = ops.match(/ComputeFileHash\(path, FILE_HASH_ALGOS\)/g) || [];
    assert.equal(calls.length, 1);
});

test('展示口径：SHA-256 标推荐、MD5/SHA-1 标仅校验用、含大小与耗时', () => {
    const ops = read('src/explorer/explorer-ops.ts');
    assert.match(ops, /SHA-256（推荐）/);
    assert.match(ops, /MD5（仅校验用）/);
    assert.match(ops, /SHA-1（仅校验用）/);
    assert.match(ops, /formatBytes\(Number\(result\.size\) \|\| 0\)/);
    assert.match(ops, /elapsedMs/);
});

test('样式已落 style.css（不写死颜色，走主题变量）', () => {
    const css = readAllStyles();
    assert.match(css, /\.explorer-hash-dlg \{/);
    assert.match(css, /\.explorer-hash-value \{[\s\S]*?font-family: Consolas, monospace/);
});

test('Go 引擎测试已登记：internal/filehash 表驱动（已知向量 + 错误口径）', () => {
    const goTest = read('../internal/filehash/filehash_test.go');
    for (const vector of [
        '900150983cd24fb0d6963f7d28e17f72', // md5("abc")
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', // sha256("abc")
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', // sha256("")
    ]) {
        assert.ok(goTest.includes(vector), `缺已知向量 ${vector.slice(0, 16)}…`);
    }
    assert.match(goTest, /是目录/);
    assert.match(goTest, /不支持的算法/);
    assert.match(goTest, /默认 SHA-256/);
});
