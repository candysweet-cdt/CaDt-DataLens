// scripts/typecheck-test.mjs —— 测试侧类型门（2026-12 测试 .ts 迁移配套）。
//
// 为什么需要这层包装，而不是直接 `tsc -p tsconfig.test.json`：
//
// 测试 program 会把被 import 的 `src/**/*.ts` 一并纳入检查（TypeScript 行为，
// 无法只检查「我 include 的文件」）。而测试 program 的编译口径与 src 门**刻意不同**：
//   · `types: ["node"]` 让 `setTimeout` 返回 `NodeJS.Timeout`；
//   · `strictNullChecks: false` 让 `const s = state || {}` 推断成 `{}`、判别式联合不收窄。
// 这两条是测试门的既定选择（否则 560 个 duck-typed 桩会产出数千条噪音），代价是
// **同一份 src 在测试门下会报出 src 门不报的错**——实测 41 条，全部是上述两条的投影。
//
// src 的正确性由 `tsconfig.check.json`（strict，零容忍）单独把关，它是唯一权威。
// 本脚本因此只对 **`test/` 下的诊断**判失败：test 归零 = 通过；src 的诊断仅打印
// 计数提示，不参与退出码。这样既保住「测试门抓得住 test 的真错」，又不会为了
// 迁就测试门的松弛口径去改生产代码。
//
// 用法：node scripts/typecheck-test.mjs   （已挂在 npm test 的 typecheck:test）
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = join(HERE, '..');

// tsc 的诊断形如 `test/ai/x.test.ts(12,3): error TS2339: ...`（可能跨行续写说明）。
// 只认以 `test/` 开头的首行；续行（以空格开头）归属上一条。
const result = spawnSync(
    process.execPath,
    [join(FRONTEND, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.test.json', '--noEmit'],
    {cwd: FRONTEND, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024},
);

const out = String(result.stdout || '') + String(result.stderr || '');
const lines = out.split(/\r?\n/);
// 增量缓存写入、配置或编译器异常不能被 src 诊断过滤逻辑吞掉。
if (result.error || result.signal || result.status == null ||
    lines.some(line => /error TS\d+:/.test(line) && !/^(?:test|src)\/\S+?\(\d+,\d+\): error TS\d+:/.test(line))) {
    console.error(result.error || result.signal || out);
    process.exit(1);
}
const testDiags = [];
const srcDiags = [];
let current = null;
for (const line of lines) {
    const head = /^(\S+?)\((\d+),(\d+)\): (error TS\d+: .*)$/.exec(line);
    if (head) {
        const target = head[1].startsWith('test/') ? testDiags : (head[1].startsWith('src/') ? srcDiags : null);
        if (target) {
            current = {file: head[1], text: line};
            target.push(current);
        } else {
            current = null;
        }
        continue;
    }
    // 续行（缩进的说明文字）并回上一条，便于打印完整信息
    if (current && /^\s+\S/.test(line)) current.text += '\n' + line;
}

if (testDiags.length) {
    console.error(`✖ 测试类型门：test/ 下有 ${testDiags.length} 条诊断（src/ 另有 ${srcDiags.length} 条，由 tsconfig.check.json 把关）\n`);
    for (const d of testDiags.slice(0, 50)) console.error(d.text);
    if (testDiags.length > 50) console.error(`\n…（共 ${testDiags.length} 条，只显示前 50）`);
    process.exit(1);
}

if (result.status !== 0 && !srcDiags.length) {
    console.error(out || '测试类型检查异常退出');
    process.exit(1);
}
if (srcDiags.length) {
    // 不是失败，只是提示：测试门的松弛口径让这些 src 诊断出现，src 门才是权威。
    console.error(`ℹ test/ 零诊断。src/ 在测试门下另有 ${srcDiags.length} 条（测试门 types/strictNullChecks 口径所致，` +
        'src 的正确性以 `npm run typecheck` 为准）——不影响本门通过。');
}
console.log(`✔ 测试类型门通过：test/ 下 0 条诊断`);
process.exit(0);
