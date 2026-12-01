// state-ownership.test.mjs：R5「服务化射程」的守卫（登记 + 只减不增）。
//
// 为什么需要它（2026-12）：arch-policy.mjs 的「状态服务化判据」原本只写了
// 「main.js 顶层的裸 let」，而实际最大的状态簇在 ai-panel.js 的**闭包**里（142 个）。
// 字面口径不在射程内 → 第 0 刀扩射程会被当成"临时加规矩"。本守卫把那句判据变成
// 可执行的东西：登记一张 ≥20 的最大簇表，实际值超过登记值即红，服务化落地后必须下调。
//
// 口径（与 arch-policy.mjs R5 一致，改一处要同步另一处）：
//   计入：模块级（缩进 0）或顶层工厂 `createXxx(){…}` 函数体（缩进 4）的 let/var，
//         以及该层级的 `const x = new Map()/Set()/WeakMap()/WeakSet()`
//   不计：函数内部的局部 let —— 那是实现细节，不是状态所有权
//   若把函数内 let 也数进来，ai-panel 会变成 381、全仓 3,572（几乎每个文件都"超标"），
//   那样的阈值只会制造噪音。
//
// 本守卫**不做**「全仓 ≤N」硬阈值：240 个文件有此类声明，一刀切等于让所有人加豁免。
// 它只保证「已经点名的最大簇不许悄悄回涨」——回涨正是 11-15 → 11-29 那 14 天发生的事
// （ai-panel 12,300 → 22,877）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SERVICE_TARGETS} from '../../arch-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', '..', 'src');

const MUTABLE = /^(?:export\s+)?(?:let|var)\s+[A-Za-z_$]/;
const CONTAINER = /^(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\s*\(/;

/** 按 R5 口径数一个文件里的宿主顶层可变状态声明。 */
function countHostState(source) {
    const lines = source.split('\n');
    // 顶层工厂函数体的缩进约定是 4（`export function createXxx(deps) {` 下一层）
    let hostIndent = null;
    for (const line of lines) {
        if (/^(?:export\s+)?(?:async\s+)?function\s+(?:create|init)[A-Za-z0-9_]*\s*\(/.test(line)) {
            hostIndent = 4;
            break;
        }
    }
    let n = 0;
    for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
        const ind = line.length - line.replace(/^\s+/, '').length;
        const atHostLevel = ind === 0 || (hostIndent != null && ind === hostIndent);
        if (!atHostLevel) continue;
        if (MUTABLE.test(t) || CONTAINER.test(t)) n += 1;
    }
    return n;
}

const DECISIONS = new Set(['planned', 'partial', 'exempt']);

test('R5 登记表本身合法：文件存在、decision 枚举内、note 非空', () => {
    const problems = [];
    for (const t of SERVICE_TARGETS) {
        if (!existsSync(join(SRC, t.file))) problems.push(t.file + '：文件不存在（改名了？同步 SERVICE_TARGETS）');
        if (!DECISIONS.has(t.decision)) problems.push(t.file + '：decision 非法（' + t.decision + '）');
        if (!t.note || t.note.length < 10) problems.push(t.file + '：note 太短，写清为什么这样处置');
        if (!Number.isInteger(t.mutable) || t.mutable <= 0) problems.push(t.file + '：mutable 必须是正整数');
    }
    assert.deepEqual(problems, [], 'R5 登记表有问题：\n' + problems.join('\n'));
    assert.ok(SERVICE_TARGETS.length >= 8,
        '只登记了 ' + SERVICE_TARGETS.length + ' 个状态簇（下限 8）：登记表被删或被截断了？');
});

test('R5 宿主顶层可变状态只减不增', () => {
    const problems = [];
    let checked = 0;
    for (const t of SERVICE_TARGETS) {
        const path = join(SRC, t.file);
        if (!existsSync(path)) continue; // 上一条已报
        const actual = countHostState(readFileSync(path, 'utf8'));
        checked += 1;
        if (actual > t.mutable) {
            problems.push(t.file + '：宿主顶层可变状态 ' + actual + ' 个，超过登记值 ' + t.mutable + '。\n'
                + '    新增状态请放进 state/ 的服务（core/container.ts 装配），不要把 let 加回宿主。\n'
                + '    确属合理的上调，改 arch-policy.mjs 的 SERVICE_TARGETS 并在提交信息里说明。');
        }
    }
    assert.deepEqual(problems, [], 'R5 违规：\n' + problems.join('\n'));
    assert.equal(checked, SERVICE_TARGETS.length, '有登记项没被检查（文件缺失？）');
    // 诊断走 stderr：测试路径不许往 stdout 写纯文本（见 AGENTS.md「错误处理」）
    process.stderr.write('[state-ownership] 核对 ' + checked + ' 个登记状态簇\n');
});

// 反向验证：口径扫描本身不能悄悄失效。
// 没有这条，正则漂移（比如顶层工厂从 create 改名成 make）会让所有文件都数出 0，
// 守卫变成永远绿的空转——这比没有守卫更糟。
test('R5 统计口径有效：ai-panel 的闭包状态必须被数到', () => {
    const panel = SERVICE_TARGETS.find((t) => t.file === 'ai/ai-panel.js');
    assert.ok(panel, 'SERVICE_TARGETS 里少了 ai/ai-panel.js');
    const actual = countHostState(readFileSync(join(SRC, panel.file), 'utf8'));
    // 下限随服务化下调：S0 前 137，S0 后 113，S1/S2 后又少了 16 个。
    // 这条只防「扫描口径失效数出 0」，所以门槛取一个明显低于当前值、又不可能由真实重构达到的线。
    assert.ok(actual >= 80,
        'ai-panel.js 只数出 ' + actual + ' 个宿主顶层声明（期望 ≥80）：R5 的统计口径失效了'
        + '（顶层工厂函数的缩进约定变了？），修扫描，不要下调期望值。');
});
