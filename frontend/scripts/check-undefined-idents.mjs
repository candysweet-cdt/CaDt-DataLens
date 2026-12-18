// check-undefined-idents.mjs —— ai-panel.ts 的「未定义标识符」门（2026-12-03）。
//
// 为什么需要它（不是理论风险，是三次实测事故）：
//   1. renderChipsPopExtra 收进 aiUiPort 后引用了不存在的变量 —— typecheck 不查 .js、
//      build 只查语法、测试没覆盖那条 UI 路径，三道门全漏。
//   2. ai-panel.ts:5883 `skillsCacheByRoot.clear()` —— 缓存表已随 TE-SKILLS 迁进
//      ai-skill-scan.ts 且是模块私有，宿主那句是 ReferenceError（技能新建/启停时触发）。
//   3. ai-panel.ts:9656 / 10366 `notify(...)` —— 这个标识符从文件第一版起就不存在，
//      一处抛 ReferenceError，一处被空 catch 吞掉（错误静默丢失）。
// 已有的 import-symbol-guard 判据是「裸用名 = 某个被 import 模块的导出名却没导入」，
// 对「谁都不拥有这个名字」天然不覆盖 —— 所以需要这一道。
//
// 做法：用 tsc 的宽松模式（strict / noImplicitAny 全关）只看 ai-panel.ts，只认五类错误：
//   TS2304 Cannot find name          —— 裸用未声明标识符（上面三例都是它）
//   TS2459 模块声明了但没导出         —— import {x} 但对方是同文件内的私有（运行时 undefined）
//   TS2551 属性名疑似拼错             —— 「是否要写成 xxx?」
//   TS2305 模块没有这个导出           —— import {x} 但对方根本没有 x（2026-12-03 补，见下）
//   TS2724 同上的「名字相近」变体      —— 「Did you mean 'y'?」，与 2305 同类一并收
// 这五类当前恒为 0，所以**不需要基线、不需要豁免表**：新增一个就是红。
// 其余错误（TS2339 / TS2556 等 300+ 条）是宽对象与 (...args) 透传的噪音，本门一概不管。
//
// TS2305 为什么是 2026-12-03 才补的（一次真实漏网）：
//   写 `import {dirTreeLines as renderDirTreeText} from './ai-file-tools.ts'` 时把两边写反了
//   （对方导出的是 renderDirTreeText）。当时四道门里只有 build 抓到它：
//   typecheck 不查 .js、check:idents 只认 2304/2459/2551、npm test 没覆盖那条路径。
//   而门自身的夹具 undeclared-probe.js 里同时含 TS2304，所以测试一直绿——**盲区被自己的夹具掩盖了**。
//   现在补 fixtures/missing-export-probe.js（只含 TS2305），单独证明这一类能抓到。
//
// 用法：node scripts/check-undefined-idents.mjs   （完整 npm test 在自测中执行默认目标，不重复编译）
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// 默认为 ai-panel.ts；传参用于测试 fixtures（test/core/check-undefined-idents.test.ts）。
const TARGET = (process.argv[2] || 'src/ai/ai-panel.ts').replace(/\\/g, '/');
// TS2305 / TS2724：模块没有这个导出（运行时拿到 undefined，调它就是 TypeError）。
// 2026-12-03 补：一次 `import {dirTreeLines as renderDirTreeText}` 写反了（对方导出的是
// renderDirTreeText），四道门里只有 build 抓到——typecheck 不查 .js、测试没覆盖那条路径。
// 这类错误的特征是「名字拼错 / 改名没同步 / 模块搬过家」，正是本门该管的。
const CODES = new Set(['TS2304', 'TS2305', 'TS2459', 'TS2551', 'TS2724']);

const args = [
    'node_modules/typescript/bin/tsc',
    '--noEmit', '--pretty', 'false',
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

const run = spawnSync(process.execPath, args, {cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
if (run.error) {
    console.error('check-undefined-idents: 无法启动 tsc：', run.error.message);
    process.exit(1);
}
const output = String(run.stdout || '') + String(run.stderr || '');
const hits = [];
let expectedCompilerDiagnostics = 0;
for (const line of output.split('\n')) {
    const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line.trim());
    if (!m) continue;
    expectedCompilerDiagnostics++;
    if (!CODES.has(m[4])) continue;
    // 只认完整目标路径；同名依赖和其他 .ts 由 typecheck 管。
    if (resolve(ROOT, m[1]) !== resolve(ROOT, TARGET)) continue;
    hits.push('  ' + m[1] + ':' + m[2] + ':' + m[3] + '  ' + m[4] + '  ' + m[5]);
}
// tsc 的退出码 2 可表示已识别到的文件诊断（当中有本门明确过滤的类型噪音）。
// 缺目标、配置/进程错误、信号或其他非诊断失败不得变成“0 处”。
if (run.status !== 0 && (run.status !== 2 || !expectedCompilerDiagnostics ||
    /^error TS\d+:/m.test(output) || run.signal)) {
    console.error('check-undefined-idents: tsc 未正常完成：', output.trim() || run.signal || run.status);
    process.exit(1);
}

if (hits.length) {
    console.error('✖ ' + TARGET + ' 存在未定义的标识符 / 未导出的导入（' + hits.length + ' 处）：');
    for (const line of hits) console.error(line);
    console.error('');
    console.error('这类错误 typecheck 看不见（checkJs:false）、build 只查语法、测试多半没覆盖到那条路径。');
    console.error('修法：确认名字是不是拼错、对应的实现是否已迁到 ai/<域>/ 模块（那就改成 import 或走 deps 端口）。');
    console.error('若是「模块没有这个导出」（TS2305/2724）：多半是改名没同步或 import 两侧写反了，');
    console.error('用 grep 确认对方真实导出名。');
    process.exit(1);
}
console.log('✔ ' + TARGET + ' 未定义标识符门：0 处（TS2304 / TS2305 / TS2459 / TS2551 / TS2724）');
