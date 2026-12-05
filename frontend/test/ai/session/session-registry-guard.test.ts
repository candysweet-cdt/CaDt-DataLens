// session-registry-guard.test.ts —— 会话列表写入口的守卫。
//
// 背景：`sessions` 曾是 ai-panel.ts 里最散的可变状态之一——18 个业务写点，
// 删除会话有四套写法（批量 filter / 单条 filter / 按 id filter / splice），
// push 有 11 处各自实现。的 P1–P3 把它们收口到 createSessionRegistry：
// 写一律经 `deps.set` 整体替换，读返回活引用，副作用不进模块。
//
// 这个守卫防的是**回潮**：新代码图省事直接 `sessions.push(x)` 或 `sessions = ...`，
// 让写入口重新分裂。三条断言：
// ① 直接写 sessions 的地方只剩三处白名单（声明 / 注册表内部 set / 对外 setSessions）；
// ② 调用的 sessionRegistry 方法必须存在于模块导出上（拼错方法名不会静默变成 no-op；
// 实际上会抛 TypeError，但早发现更好）；
// ③ 注册表本身仍是「写经 set、不原地改」的形态（防实现被改回 push）。
//
// 白名单按**归一化行文本**匹配而不是行号——行号会随无关改动漂移，文本才有意义。
// 改了那三行的写法会让这里变红，这是期望行为：改动写入口必须显式同步本守卫。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createSessionRegistry} from '../../../src/ai/session/ai-session-registry.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const src = stripTypes(readFileSync(fileURLToPath(new URL('../../../src/ai/ai-panel.ts', import.meta.url)), 'utf8'));
const lines = src.split('\n');

/** 允许改会话列表的三行：初始化、注册表内部 setter、对外注入通道。
 *  S2 起数组本体迁到 ai/session/ai-session-list-state.ts，宿主只剩这三处写口。 */
const ALLOWED_WRITES = [
    'initSessionList(persistence.loadInitialSessions());',
    'set: (next) => { replaceSessionList(next); },',
    'setSessions: (value) => { replaceSessionList(value); },',
];

/** 一行是否在写 sessions（赋值 / 原地变更），排除读与同名变量。 */
function writesSessions(code) {
    const bare = code.replace(/\/\/.*$/, '');
    if (/(^|[^\w$])sessions\s*=(?!=)/.test(bare)) return true;
    // S2：整体替换改为调 replaceSessionList，同样只允许白名单那几行
    if (/(^|[^\w$])replaceSessionList\s*\(/.test(bare)) return true;
    if (/(^|[^\w$])sessions\.(push|pop|shift|unshift|splice|sort|reverse|fill)\(/.test(bare)) return true;
    if (/(^|[^\w$])sessions\[[^\]]+\]\s*=(?!=)/.test(bare)) return true;
    return false;
}

test('写入口唯一：直接写 sessions 的只剩三处白名单', () => {
    const offenders = [];
    lines.forEach((text, i) => {
        if (!writesSessions(text)) return;
        const normalized = text.trim();
        if (ALLOWED_WRITES.includes(normalized)) return;
        offenders.push((i + 1) + ': ' + normalized.slice(0, 110));
    });

    assert.deepEqual(offenders, [],
        '这些地方绕过了会话注册表直接写 sessions：\n' + offenders.join('\n')
        + '\n\n改用 sessionRegistry 的方法：add / remove / removeById / removeWhere / replaceAll。\n'
        + '若确属新的唯一写口，把它加进 ALLOWED_WRITES 并写明为什么它不能再收口。');
});

test('白名单自身有效：三条都还能在源码里找到（防止守卫因写法变化而空转）', () => {
    const missing = ALLOWED_WRITES.filter((want) => !lines.some((text) => text.trim() === want));
    assert.deepEqual(missing, [],
        '白名单里有条目在源码中找不到：\n' + missing.join('\n')
        + '\n三行写口的写法改了就必须同步本守卫，否则第一条断言会在不需要时也放行。');
});

test('调用的注册表方法都必须存在（拼错方法名不许悄悄放过）', () => {
    const available = new Set(Object.keys(createSessionRegistry({get: () => [], set: () => {}})));
    const called = new Set();
    for (const m of src.matchAll(/sessionRegistry\.([A-Za-z_$][\w$]*)\s*\(/g)) called.add(m[1]);

    // called 是 Set<any>（正则捕获组）→ 断言处收窄成 string
    const unknown = [...called].filter((name) => !available.has(name as string));
    assert.deepEqual(unknown, [],
        'ai-panel 调用了注册表上不存在的方法：' + unknown.join(', ')
        + '\n现有方法：' + [...available].join(', '));
});

test('注册表实现不变形：写经 deps.set 整体替换，不原地改数组', () => {
    const moduleSrc = readFileSync(
        fileURLToPath(new URL('../../../src/ai/session/ai-session-registry.ts', import.meta.url)), 'utf8');

    // 原地改会让「持有旧引用」的调用方看到变化，而整体替换不会——两种写语义混用
    // 正是改造前散乱的根源，必须在实现层钉住。
    assert.ok(!/\bcurrentList\(deps\)\.(push|pop|shift|unshift|splice|sort|reverse)\(/.test(moduleSrc),
        '注册表不得原地改数组：写一律算出新数组再经 deps.set 回写');
    assert.ok(!/\.push\(/.test(moduleSrc),
        '注册表内部不应出现任何 .push(——add 必须走 [...current, session]');
});
