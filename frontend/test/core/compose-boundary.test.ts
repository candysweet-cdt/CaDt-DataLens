// compose-boundary.test.ts —— 组合工厂的边界守卫（组合工厂改造 B0）。
//
// 组合工厂的核心收益是「装配搬进工厂内部」，代价是**依赖方向容易悄悄变形**。三条不变量：
// ① `compose/*.ts` 之间零 import：跨域能力由主文件经 `cross` 传入，依赖图必须是星形。
// 一旦 A 工厂 import B 工厂，就会形成隐式环、单测要连带构造整条链，且想单独替换一个
// 域变难——这正是「搬代码但耦合没动」那类假拆分。
// ② `ai/` 下的域模块不许 import `compose/`：那是反向依赖（组合根 → 工厂 → 域模块是单向的）。
// 唯一例外是 `ai-panel.ts` 自己（它就是组合根）。
// ③ 工厂文件不许自持可变状态（顶层 `let` / 容器 `new Map()` 等）：宿主状态留在主文件，
// 工厂自持一份就是两份真相。允许 `const` 常量与函数声明。
//
// 判据与前几批一致：问「这条断言在结构退化时还红不红」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const AI_DIR = join(SRC, 'ai');
const COMPOSE_DIR = join(AI_DIR, 'compose');
const COMPOSE_ROOT_FILE = 'ai-panel.ts';

function composeFiles() {
    if (!existsSync(COMPOSE_DIR)) return [];
    return readdirSync(COMPOSE_DIR)
        .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.endsWith('.test.ts'))
        .map((name) => join(COMPOSE_DIR, name));
}

/** 递归列出 ai/ 下的源码（含 .js / .ts）。 */
function aiFiles(dir = AI_DIR, acc = []) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) aiFiles(path, acc);
        else if (/\.(js|ts)$/.test(name) && !name.endsWith('.d.ts') && !name.endsWith('.test.js')) acc.push(path);
    }
    return acc;
}

const relOf = (file) => file.slice(SRC.length).replace(/\\/g, '/');

/** 取文件里的 import 说明符（含 `export … from '…'` 再导出）。 */
function importSpecs(code) {
    const out = [];
    for (const m of code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) out.push(m[1]);
    for (const m of code.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)) out.push(m[1]);
    return out;
}

test('① 组合工厂之间零互相 import（跨域能力经 cross 传入，依赖图必须星形）', () => {
    const files = composeFiles();
    const offenders = [];
    for (const file of files) {
        for (const spec of importSpecs(readFileSync(file, 'utf8'))) {
            // 只关心指向同一目录的兄弟工厂（'./chat-factory.ts' 这类）
            if (!spec.startsWith('./')) continue;
            const target = spec.replace(/^\.\//, '');
            if (!/-factory\.ts$/.test(target)) continue; // 只拦工厂之间
            offenders.push(relOf(file) + ' → ' + spec);
        }
    }
    assert.deepEqual(offenders, [],
        '组合工厂之间不许互相 import——需要别的域的能力时，由 ai-panel.ts 把该域返回的能力经 cross 传进来：\n'
        + offenders.join('\n'));
});

test('② ai/ 下的域模块不许 import compose/（反向依赖）；唯一例外是组合根 ai-panel.ts', () => {
    const offenders = [];
    for (const file of aiFiles()) {
        if (file.startsWith(COMPOSE_DIR)) continue;   // 工厂内部引用自己目录是允许的
        const rel = relOf(file);
        if (rel.endsWith('/' + COMPOSE_ROOT_FILE)) continue; // 组合根本身就是要 import 工厂的
        for (const spec of importSpecs(readFileSync(file, 'utf8'))) {
            if (/(?:^|\/)compose\//.test(spec)) offenders.push(rel + ' → ' + spec);
        }
    }
    assert.deepEqual(offenders, [],
        '域模块不许 import compose/：依赖方向是「组合根 → 工厂 → 域模块」，反过来会形成环：\n'
        + offenders.join('\n'));
});

test('③ 工厂文件不自持可变状态（宿主状态留主文件，工厂只经端口读写）', () => {
    const offenders = [];
    for (const file of composeFiles()) {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        lines.forEach((line, i) => {
            // 顶层（无缩进）let / var / 容器字面量
            if (/^(?:export\s+)?(?:let|var)\s/.test(line)) {
                offenders.push(relOf(file) + ':' + (i + 1) + '  顶层可变变量：' + line.trim());
            }
            if (/^(?:export\s+)?const\s+\w+\s*=\s*\{\s*\}|^(?:export\s+)?const\s+\w+\s*=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\b/.test(line)) {
                offenders.push(relOf(file) + ':' + (i + 1) + '  顶层可变容器：' + line.trim());
            }
        });
    }
    assert.deepEqual(offenders, [],
        '工厂文件不许自持可变状态（宿主状态在 ai-panel.ts，模块内自持副本就是两份真相）：\n'
        + offenders.join('\n'));
});

test('④ 每个工厂文件导出至少一个 createXxxDomain（防止把域模块塞进 compose/）', () => {
    const files = composeFiles();
    const offenders = [];
    for (const file of files) {
        const code = readFileSync(file, 'utf8');
        if (!/export function create[A-Za-z0-9]*Domain\s*\(/.test(code)) {
            offenders.push(relOf(file));
        }
    }
    assert.deepEqual(offenders, [], '这些 compose/ 文件没有导出 createXxxDomain（是不是放错了地方？）：\n' + offenders.join('\n'));
});

test('自检：扫到的文件数与目录内 .ts 一致（目录改名 / 扫描失效时不许静默通过）', () => {
    // 与磁盘对账而不是钉死数字：工厂增删不误报，但「扫描器坏了 / 目录被改名」一定露出来。
    const onDisk = readdirSync(COMPOSE_DIR).filter((n) => n.endsWith('.ts')).length;
    assert.ok(onDisk >= 10, 'compose/ 目录里的工厂文件数异常（' + onDisk + '）：目录是否被改名 / 文件是否被误删？');
    assert.equal(composeFiles().length, onDisk, '扫到的 compose/ 文件数少于磁盘上的 .ts 数：扫描逻辑可能失效');
    assert.ok(aiFiles().length > 100, 'ai/ 下扫到的文件数异常（' + aiFiles().length + '）：递归扫描可能坏了');
});
