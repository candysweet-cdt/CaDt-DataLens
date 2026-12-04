#!/usr/bin/env node
// ai-panel-metrics.mjs：ai-panel.ts 的结构度量（缩减方案的可执行口径）。
//
// 为什么要有它：批次方案若只看总行数，会逼出「为了拆而拆」——把代码搬进新模块，
// 主文件小了、仓库没小、风险还多了。本脚本按**结构成分**出账，让每个批次先回答
// 「我要减的是哪一类」，而不是「我还能拆哪一块」。
//
// 用法（在 frontend/ 下）：
//   node scripts/ai-panel-metrics.mjs           # 人读
//   node scripts/ai-panel-metrics.mjs --json    # 机读（写进批次记录）
//
// 口径说明：
//   · 行数按源码行计（含注释与空行），与 wc -l 一致；
//   · 「语句」按 createAIPanel 函数体**直接子级**统计，互不重叠；
//   · 注释/空行按内容统计，与语句跨度有重叠（注释在函数体内），不要相加；
//   · 公开成员的外部引用扫 src/ 下除 ai-panel.ts 外的 .ts/.js（属性访问与裸标识符都算）。
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PANEL = join(ROOT, 'src', 'ai', 'ai-panel.ts');
const AS_JSON = process.argv.includes('--json');

const src = readFileSync(PANEL, 'utf8');
// 行数与 ai-panel-file-size-guard 同口径：末行换行不算一行（与 wc -l 一致）
const lines = src.split('\n').slice(0, src.endsWith('\n') ? -1 : undefined);
const sf = ts.createSourceFile(PANEL, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
const spanOf = (node) => lineOf(node.end) - lineOf(node.getStart(sf)) + 1;

function findPanel() {
    let found = null;
    (function walk(node) {
        if (!found && ts.isFunctionDeclaration(node) && node.name && node.name.text === 'createAIPanel') found = node;
        ts.forEachChild(node, walk);
    })(sf);
    return found;
}

const panel = findPanel();
if (!panel) {
    console.error('找不到 createAIPanel（文件被改名或结构变了？）');
    process.exit(1);
}

// ---------- 1. 内容统计（代码 / 注释 / 空行） ----------
let comment = 0;
let blank = 0;
for (const line of lines) {
    const text = line.trim();
    if (!text) blank += 1;
    else if (/^(\/\/|\*|\/\*)/.test(text)) comment += 1;
}
const code = lines.length - comment - blank;

// ---------- 2. 语句分类（直接子级，互不重叠） ----------
const namedFns = [];
const factories = [];
const others = [];
let returnStmt = null;
for (const stmt of panel.body.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        namedFns.push({name: stmt.name.text, line: lineOf(stmt.getStart(sf)), size: spanOf(stmt)});
    } else if (ts.isReturnStatement(stmt)) {
        returnStmt = stmt;
    } else if (ts.isVariableStatement(stmt)) {
        const decl = stmt.declarationList.declarations[0];
        const init = decl && decl.initializer;
        if (init && ts.isCallExpression(init) && /^create[A-Z]/.test(init.expression.getText(sf))) {
            factories.push({name: decl.name.getText(sf), callee: init.expression.getText(sf), line: lineOf(stmt.getStart(sf)), size: spanOf(stmt)});
        } else {
            others.push({kind: 'var', line: lineOf(stmt.getStart(sf)), size: spanOf(stmt)});
        }
    } else {
        others.push({kind: ts.SyntaxKind[stmt.kind], line: lineOf(stmt.getStart(sf)), size: spanOf(stmt)});
    }
}
const sum = (list) => list.reduce((acc, item) => acc + item.size, 0);

// 公开成员：返回对象里的属性名（含简写）
const publicMembers = [];
if (returnStmt && returnStmt.expression && ts.isObjectLiteralExpression(returnStmt.expression)) {
    for (const prop of returnStmt.expression.properties) {
        if (prop.name) publicMembers.push(prop.name.getText(sf));
    }
}

// ---------- 3. 转发壳（单语句、只转发一次调用/返回） ----------
const thinForwards = [];
for (const stmt of panel.body.statements) {
    if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue;
    const body = stmt.body.statements;
    if (body.length !== 1) continue;
    const only = body[0];
    const isForward = (ts.isReturnStatement(only) && only.expression)
        || (ts.isExpressionStatement(only) && ts.isCallExpression(only.expression));
    if (isForward) thinForwards.push({name: stmt.name.text, size: spanOf(stmt)});
}

// ---------- 4. 工厂 deps 里的透传箭头 ----------
let passthroughBare = 0;
let passthroughMember = 0;
let getters = 0;
function countPorts(obj) {
    for (const prop of obj.properties) {
        if (ts.isGetAccessorDeclaration(prop)) {
            getters += 1;
        } else if (ts.isPropertyAssignment(prop) && ts.isArrowFunction(prop.initializer)) {
            const params = prop.initializer.parameters;
            const body = prop.initializer.body;
            const rest = params.length === 1 && !!params[0].dotDotDotToken;
            const zero = params.length === 0;
            if (!ts.isCallExpression(body)) continue;
            const argsOk = body.arguments.length === (rest ? 1 : 0)
                && (!rest || body.arguments[0].getText(sf) === params[0].name.getText(sf));
            if (!argsOk) continue;
            if (ts.isIdentifier(body.expression)) passthroughBare += 1;
            else passthroughMember += 1;
        } else if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
            countPorts(prop.initializer);
        }
    }
}
for (const stmt of panel.body.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const init = stmt.declarationList.declarations[0] && stmt.declarationList.declarations[0].initializer;
    if (!init || !ts.isCallExpression(init)) continue;
    const first = init.arguments[0];
    if (first && ts.isObjectLiteralExpression(first)) countPorts(first);
}

// ---------- 5. 公开成员的外部引用（慢，--json 时也跑） ----------
function collectSourceFiles(dir, acc = []) {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) collectSourceFiles(full, acc);
        else if (/\.(ts|js)$/.test(name) && !name.endsWith('.d.ts')) acc.push(full);
    }
    return acc;
}
const srcFiles = collectSourceFiles(join(ROOT, 'src')).filter((file) => file !== PANEL);
const srcTexts = srcFiles.map((file) => readFileSync(file, 'utf8'));
function usedOutside(name) {
    const re = new RegExp('(?:\\.|(?<![\\w$.]))' + name + '(?![\\w$])');
    return srcTexts.some((text) => re.test(text));
}
const unreferenced = publicMembers.filter((name) => !usedOutside(name));

// ---------- 6. 相邻具名函数簇（≥3，整段可搬的形状） ----------
const clusters = [];
let run = null;
for (const stmt of panel.body.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const at = lineOf(stmt.getStart(sf));
        if (!run) run = {from: at, to: lineOf(stmt.end), count: 0};
        run.to = lineOf(stmt.end);
        run.count += 1;
    } else if (run) {
        if (run.count >= 3) clusters.push(run);
        run = null;
    }
}
if (run && run.count >= 3) clusters.push(run);
clusters.sort((a, b) => (b.to - b.from) - (a.to - a.from));

// ---------- 7. 函数规模分布 ----------
const buckets = [0, 0, 0, 0, 0];
for (const fn of namedFns) {
    const i = fn.size <= 5 ? 0 : fn.size <= 15 ? 1 : fn.size <= 30 ? 2 : fn.size <= 60 ? 3 : 4;
    buckets[i] += 1;
}

const report = {
    total: lines.length,
    content: {code, comment, blank},
    statements: {
        namedFns: {count: namedFns.length, lines: sum(namedFns)},
        factories: {count: factories.length, lines: sum(factories)},
        returned: returnStmt ? {lines: spanOf(returnStmt), members: publicMembers.length} : null,
        others: {count: others.length, lines: sum(others)},
    },
    functionBuckets: {'<=5': buckets[0], '6-15': buckets[1], '16-30': buckets[2], '31-60': buckets[3], '>60': buckets[4]},
    thinForwards: {count: thinForwards.length, lines: sum(thinForwards)},
    ports: {passthroughBare, passthroughMember, getters},
    publicFace: {members: publicMembers.length, unreferenced},
    clusters: clusters.slice(0, 10).map((item) => ({from: item.from, to: item.to, lines: item.to - item.from + 1, functions: item.count})),
    topFunctions: namedFns.slice().sort((a, b) => b.size - a.size).slice(0, 12),
    topFactories: factories.slice().sort((a, b) => b.size - a.size).slice(0, 8),
};

if (AS_JSON) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
    const rel = relative(ROOT, PANEL).replace(/\\/g, '/');
    console.log('== ' + rel + ' ==');
    console.log(`行数 ${report.total} = 代码 ${code} + 注释 ${comment} + 空行 ${blank}`
        + `（注释/代码 ${(comment / Math.max(1, code) * 100).toFixed(1)}%）`);
    console.log('');
    console.log('语句成分（直接子级，互不重叠）：');
    console.log(`  具名函数   ${String(namedFns.length).padStart(3)} 个 / ${String(sum(namedFns)).padStart(4)} 行`);
    console.log(`  工厂接线   ${String(factories.length).padStart(3)} 个 / ${String(sum(factories)).padStart(4)} 行`);
    console.log(`  返回对象   ${String(publicMembers.length).padStart(3)} 项 / ${String(returnStmt ? spanOf(returnStmt) : 0).padStart(4)} 行`);
    console.log(`  其它语句   ${String(others.length).padStart(3)} 个 / ${String(sum(others)).padStart(4)} 行`);
    console.log('');
    console.log('函数规模：≤5 ' + buckets[0] + ' / 6-15 ' + buckets[1] + ' / 16-30 ' + buckets[2]
        + ' / 31-60 ' + buckets[3] + ' / >60 ' + buckets[4]);
    console.log(`单语句转发壳 ${thinForwards.length} 个 / ${sum(thinForwards)} 行（多数被当值传进端口，删不掉）`);
    console.log(`deps 透传箭头：裸标识符 ${passthroughBare}，成员表达式 ${passthroughMember}；getter 端口 ${getters}`);
    console.log(`公开成员 ${publicMembers.length} 项，外部源码零引用 ${unreferenced.length} 项`
        + (unreferenced.length ? '：' + unreferenced.join(', ') : ''));
    console.log('');
    console.log('最大的相邻函数簇（整段可搬的形状，不等于该搬）：');
    for (const item of report.clusters.slice(0, 8)) {
        console.log(`  @${item.from}-${item.to}  ${item.lines} 行 / ${item.functions} 个函数`);
    }
}
