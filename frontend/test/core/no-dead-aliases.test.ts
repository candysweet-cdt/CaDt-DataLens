// no-dead-aliases.test.ts —— 转发别名不许「定义了没人用」。
//
// 背景：把方法从宿主搬进兄弟模块时，宿主留了一行转发壳
// const xxx = (...args) => mod.xxx(...args);
// 234 个这样的壳里，实测有 34 个从未被调用过（模块化过程中的残留）。
// 它们无害但会积累：读代码时以为「这个能力宿主在用」，实际入口在别处；
// 更糟的是壳可能指向错误的对象（renderProjectRuleTable 曾指向 settingsMod，
// 而方法实际在 permMod —— 一旦有人调用就是 TypeError）。
//
// 判据：别名在**剥掉注释后的全文**里只出现一次（定义行自己）= 零引用。
// 有人用（直接调 / 传进 deps 对象 / 挂在返回对象上）都算引用，不会误报。
//
// ⚠ 剥注释必须只认行首的 `/*`：ai-panel 里有 `writeRuleSubject(...) + '/**'` 这种字符串
// 字面量，按行内任意位置判定会从那里进入块注释、吞掉几十行真代码（本次踩过）。
// 文件末尾有金丝雀自证。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = new URL('../../src/ai/ai-panel.ts', import.meta.url);
const raw = readFileSync(SRC, 'utf8');
// 迁移 .ts 后转发壳变成 `const x = (...args: any[]) => (mod.m as any)(...args);`，
// 别名正则按「无标注」的形状写的，先擦掉类型语法再解析（见 test/_helpers/source-normalize.mjs）。
const lines = stripTypes(raw).split('\n');

function stripComments(all) {
    const out = [];
    let inBlock = false;
    for (const line of all) {
        if (inBlock) {
            const end = line.indexOf('*/');
            if (end >= 0) { inBlock = false; out.push(line.slice(end + 2)); }
            else out.push('');
            continue;
        }
        const t = line.trimStart();
        if (t.startsWith('/*')) {
            const end = line.indexOf('*/');
            if (end >= 0) out.push(line.slice(end + 2));
            else inBlock = true;
            continue;
        }
        out.push(t.startsWith('//') ? '' : line);
    }
    return out.join('\n');
}

const stripped = stripComments(lines);

function countRefs(name) {
    const esc = name.replace(/\$/g, '\\$');
    return (stripped.match(new RegExp('(?<![A-Za-z0-9_$.])' + esc + '(?![A-Za-z0-9_$])', 'g')) || []).length;
}

/** 所有单行转发别名：`const X = (...args) => MOD.METHOD(...args);` */
function aliases() {
    const out = [];
    lines.forEach((line, i) => {
        const m = line.match(/^    const (\w+) = \(\.\.\.args\) => (\w+)\.(\w+)\(\.\.\.args\);$/);
        if (m) out.push({line: i + 1, alias: m[1], mod: m[2], method: m[3]});
    });
    // P4 将输入/接管域的单行转发改成直接解构。扫描 createAIPanel 的直属语句：
    // 避免把事件处理器、回调等子作用域的短命局部变量计作宿主别名。
    const source = ts.createSourceFile('ai-panel.ts', raw, ts.ScriptTarget.Latest, true);
    const root = source.statements.find((s): s is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(s) && s.name?.text === 'createAIPanel');
    const direct = [];
    for (const statement of root?.body?.statements ?? []) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const d of statement.declarationList.declarations) {
            if (!ts.isObjectBindingPattern(d.name) || !d.initializer || !ts.isIdentifier(d.initializer)) continue;
            const mod = d.initializer.text;
            if (!/Mod$/.test(mod) && !['inputStack', 'settingsControls', 'settingsLifecycle', 'settingsDisplay'].includes(mod)) continue;
            for (const item of d.name.elements) {
                if (!ts.isIdentifier(item.name) || item.dotDotDotToken) continue;
                direct.push({
                    line: source.getLineAndCharacterOfPosition(item.getStart(source)).line + 1,
                    alias: item.name.text, mod, method: item.propertyName?.getText(source) || item.name.text,
                });
            }
        }
    }
    return {single: out, direct};
}

test('金丝雀：剥注释不许吞代码（历史教训：字符串里的 /** 会误开块注释）', () => {
    // 基准必须取「同一管道的前一步」：stripTypes 会擦掉 `Parameters<typeof aiAddUnique>`，
    // 拿原文 raw 当基准会让擦除本身被误报成「剥注释吞了代码」。
    const before = (lines.join('\n').match(/aiAddUnique/g) || []).length;
    const after = (stripped.match(/aiAddUnique/g) || []).length;
    assert.equal(after, before,
        '剥注释后 aiAddUnique 从 ' + before + ' 处变成 ' + after + ' 处——剥注释失效，本门结论不可信');
});

test('解析出的别名数量在合理区间（防正则整体失效后「零死别名」的假绿）', () => {
    const {single, direct} = aliases();
    assert.ok(single.length >= 80, '单行转发解析失效');
    assert.ok(direct.length >= 16 && direct.some(d => d.alias === 'flushMessageQueue') &&
        direct.some(d => d.alias === 'attachSelection'), '队列与输入区解构转发漏扫');
    const n = single.length + direct.length;
    assert.ok(n > 100, '只解析出 ' + n + ' 个转发别名，正则可能失效了');
});

test('转发别名必须有人用：定义后零引用的一律删掉', () => {
    const {single, direct} = aliases();
    const dead = [...single, ...direct]
        .filter((a) => countRefs(a.alias) <= 1)
        .map((a) => 'L' + a.line + ' ' + a.alias + ' → ' + a.mod + '.' + a.method)
        .sort();
    assert.deepEqual(dead, [],
        '这些转发别名定义了但零引用（要么接到调用点，要么删掉）：\n' + dead.join('\n'));
});
