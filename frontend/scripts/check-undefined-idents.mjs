// check-undefined-idents.mjs —— ai-panel.js 的「未定义标识符」门（2026-12-03）。
//
// 为什么需要它（不是理论风险，是三次实测事故）：
//   1. renderChipsPopExtra 收进 aiUiPort 后引用了不存在的变量 —— typecheck 不查 .js、
//      build 只查语法、测试没覆盖那条 UI 路径，三道门全漏。
//   2. ai-panel.js:5883 `skillsCacheByRoot.clear()` —— 缓存表已随 TE-SKILLS 迁进
//      ai-skill-scan.ts 且是模块私有，宿主那句是 ReferenceError（技能新建/启停时触发）。
//   3. ai-panel.js:9656 / 10366 `notify(...)` —— 这个标识符从文件第一版起就不存在，
//      一处抛 ReferenceError，一处被空 catch 吞掉（错误静默丢失）。
// 已有的 import-symbol-guard 判据是「裸用名 = 某个被 import 模块的导出名却没导入」，
// 对「谁都不拥有这个名字」天然不覆盖 —— 所以需要这一道。
//
// 做法：用 tsc 的宽松模式（strict / noImplicitAny 全关）只看 ai-panel.js，只认三类错误：
//   TS2304 Cannot find name          —— 裸用未声明标识符（上面三例都是它）
//   TS2459 模块声明了但没导出         —— import {x} 但对方没 export（运行时拿到 undefined）
//   TS2551 属性名疑似拼错             —— 「是否要写成 xxx?」
// 这三类当前恒为 0，所以**不需要基线、不需要豁免表**：新增一个就是红。
// 其余错误（TS2339 / TS2556 等 300+ 条）是宽对象与 (...args) 透传的噪音，本门一概不管。
//
// 用法：node scripts/check-undefined-idents.mjs   （已挂进 npm test 前置）
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// 默认为 ai-panel.js；传参可指向别的文件（自测用，见 scripts/check-undefined-idents.selftest.mjs）
const TARGET = process.argv[2] || 'src/ai/ai-panel.js';
const CODES = new Set(['TS2304', 'TS2459', 'TS2551']);

const args = [
    'node_modules/typescript/bin/tsc',
    '--noEmit',
    '--allowJs',
    '--checkJs',
    '--skipLibCheck',
    '--target', 'ES2022',
    '--module', 'ESNext',
    '--moduleResolution', 'bundler',
    '--allowImportingTsExtensions',
    // strict 全关：只要「名字能不能解析」这一层，不要隐式 any / 可空性噪音
    '--strict', 'false',
    '--noImplicitAny', 'false',
    '--strictNullChecks', 'false',
    '--lib', 'ES2022,DOM,DOM.Iterable',
    TARGET,
];

const run = spawnSync(process.execPath, args, {cwd: ROOT, encoding: 'utf8'});
if (run.error) {
    console.error('check-undefined-idents: 无法启动 tsc：', run.error.message);
    process.exit(1);
}
const output = String(run.stdout || '') + String(run.stderr || '');
const hits = [];
for (const line of output.split('\n')) {
    const m = /^(\S+)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line.trim());
    if (!m) continue;
    if (!CODES.has(m[4])) continue;
    // 只认目标文件的诊断：import 进来的 .ts 由 typecheck 管
    if (!m[1].endsWith(TARGET.split('/').pop())) continue;
    hits.push(`  ${m[1]}:${m[2]}:${m[3]}  ${m[4]}  ${m[5]}`);
}

if (hits.length) {
    console.error('✖ ai-panel.js 存在未定义的标识符 / 未导出的导入（' + hits.length + ' 处）：');
    for (const line of hits) console.error(line);
    console.error('');
    console.error('这类错误 typecheck 看不见（checkJs:false）、build 只查语法、测试多半没覆盖到那条路径。');
    console.error('修法：确认名字是不是拼错、对应的实现是否已迁到 ai/<域>/ 模块（那就改成 import 或走 deps 端口）。');
    process.exit(1);
}
console.log('✔ ai-panel.js 未定义标识符门：0 处（TS2304 / TS2459 / TS2551）');
