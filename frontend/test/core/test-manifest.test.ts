// test-manifest.test.ts —— `npm test` 清单守卫。
//
// 背景：`frontend/package.json` 的 test 脚本最早是**硬编码文件列表**（没有 glob），新增一个
// `.test.ts` 忘了登记，测试就永远不会跑——本地绿、CI 绿，只有出错时才想起来它没跑过。
// 这条守卫双向核对：目录里的每个测试文件都被某条 script 覆盖，script 里每条登记都真实存在。
//
// test:ai 从 208 个文件的硬编码清单换成目录参数（`node --test test/ai`）——
// 那份清单已经两次把 `node --test` 命令行顶到 Windows cmd 8191 字符上限（见
// docs/finished-plans/editor-completion.md），第三次就不再是改一行清单能收场的了。
// 守卫随之升级：script 里出现**目录参数**（不以 .test.ts 结尾的 test/ 路径）时，
// 按目录递归展开成覆盖集；重复覆盖仍算违规。另加一条「命令行长度」守卫——
// 这次事故的直接诱因是 script 值本身超长，那就把「超长」本身禁掉。

import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runtimeGroups} from '../../scripts/test-runtime.mjs';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/test/core
const testRoot = join(here, '..'); // frontend/test
const frontendRoot = join(testRoot, '..'); // frontend

/** Windows cmd 单条命令上限 8191；npm run 还要包一层 cmd /c，留出余量取 7500。 */
const MAX_SCRIPT_LENGTH = 7500;

function walk(dir, out = []) {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith('.test.ts')) out.push(full);
    }
    return out;
}

const toRel = (abs) => relative(frontendRoot, abs).split(sep).join('/');
const files = walk(testRoot).map(toRel).sort();
const pkg = JSON.parse(readFileSync(join(frontendRoot, 'package.json'), 'utf8'));

/** 从全部 script 里收集「测试路径参数」：文件与目录分开记，并带上出处（哪个 script）。 */
function collectScriptPaths() {
    const fileRefs = [];   // {path, script}
    const dirRefs = [];    // {path, script}
    for (const [script, value] of Object.entries(pkg.scripts || {})) {
        // pkg.scripts 的值是 unknown（package.json 未收窄）→ 读值处放宽
        for (const m of (value as any).matchAll(/(?:^|\s)(test\/[A-Za-z0-9_./-]+)(?=\s|$)/g)) {
            const p = m[1];
            if (p.endsWith('.test.ts')) fileRefs.push({path: p, script});
            else dirRefs.push({path: p, script});
        }
    }
    return {fileRefs, dirRefs};
}

const {fileRefs, dirRefs} = collectScriptPaths();

/** 覆盖集：文件登记 + 目录展开。value: path -> [script...]（用于重复检测）。 */
function buildCoverage() {
    const coverage = new Map();
    const note = (path, script) => {
        if (!coverage.has(path)) coverage.set(path, []);
        coverage.get(path).push(script);
    };
    for (const {path, script} of fileRefs) note(path, script);
    for (const {path, script} of dirRefs) {
        const abs = join(frontendRoot, path);
        assert.ok(existsSync(abs) && statSync(abs).isDirectory(),
            `script ${script} 里的目录参数 ${path} 不存在（改名后没同步）`);
        for (const f of walk(abs)) note(toRel(f), script);
    }
    return coverage;
}

const coverage = buildCoverage();

test('每个测试文件都被某条 npm script 覆盖（文件登记或目录参数）', () => {
    const missing = files.filter((file) => !coverage.has(file));
    assert.deepEqual(missing, [],
        '这些测试文件没有被 frontend/package.json 的任何 npm script 覆盖，永远不会被执行');
});

test('script 里登记的文件路径都真实存在', () => {
    const dangling = fileRefs.filter(({path}) => !files.includes(path)).map(({path}) => path);
    assert.deepEqual(dangling, [], '清单里这些文件不存在（改名 / 删除后没清）');
});

test('没有文件被覆盖两次（文件清单 × 目录参数都会算数）', () => {
    const dup = [...coverage.entries()].filter(([, scripts]) => scripts.length > 1);
    assert.deepEqual(dup.map(([file, scripts]) => file + ' ← ' + scripts.join(' + ')), [],
        '同一测试文件被多条 script 覆盖：npm test 会把它跑两遍，失败报告也会重复一条');
});

test('没有 npm script 的值超过命令行上限（Windows cmd 8191，含 npm 包装取 7500）', () => {
    // 两次「命令行太长」整批不跑都源于 script 本身超长——这里直接禁掉这种形态，
    // 而不是等它撞上后靠拆脚本续命。新增测试该走目录参数或新子脚本。
    const over = Object.entries(pkg.scripts || {})
        .filter(([, value]) => String(value).length > MAX_SCRIPT_LENGTH)
        .map(([script, value]) => script + '（' + String(value).length + ' 字符）');
    assert.deepEqual(over, [], '这些 npm script 超过 ' + MAX_SCRIPT_LENGTH + ' 字符，Windows 上会整批不跑');
});

test('完整 runner 执行所有拥有测试的分组；只有真实架构门前置、独立 smoke 例外', () => {
    const ownerScripts = new Set([...coverage.values()].flat());
    assert.deepEqual([...ownerScripts].sort(), ['test:arch', 'test:smoke', ...runtimeGroups].sort());
    assert.equal(new Set(runtimeGroups).size, runtimeGroups.length);
    assert.equal(pkg.scripts.test, 'npm run -s test:arch && npm run -s test:runtime');
});
