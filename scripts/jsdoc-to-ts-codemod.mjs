#!/usr/bin/env node
// jsdoc-to-ts-codemod.mjs：把开了 // @ts-check 的 .js 里 JSDoc 类型注解机械搬运成 TS 原生注解，
// 加速 .js → .ts 迁移（方案 docs/unfinished-plans/frontend-ts-migration.md）。
// 定位是「机械搬运 80%」：无法安全转换的形态记 warning、保留原样；转换后仍需逐文件 typecheck 收尾。
// 用 TypeScript 编译器 API 解析 JSDoc 类型节点、基于文本编辑保留原格式；--apply 写盘前自检语法。

import {createRequire} from 'node:module';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

// typescript 是 frontend 的 devDependency，从 frontend/package.json 解析
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(HERE);
const require = createRequire(join(REPO_ROOT, 'frontend', 'package.json'));
const ts = require('typescript');

const printer = ts.createPrinter();

// JSDoc 专有类型节点：printer 打印出来不是合法 TS 类型（会泄漏注释原文 / 带 * ? ! ... 前缀），
// 一律不进 typeText，由调用方按类型分别特殊处理或记 warning。
const UNSAFE_JSDOC_KINDS = new Set([
    ts.SyntaxKind.JSDocAllType,        // *
    ts.SyntaxKind.JSDocUnknownType,    // ?
    ts.SyntaxKind.JSDocTypeLiteral,    // 点号子参数合并出的结构
    ts.SyntaxKind.JSDocVariadicType,   // ...T
    ts.SyntaxKind.JSDocNullableType,   // ?T
    ts.SyntaxKind.JSDocNonNullableType,// !T
    ts.SyntaxKind.JSDocOptionalType,   // T=
    ts.SyntaxKind.JSDocFunctionType,   // function(A): B
    ts.SyntaxKind.JSDocNamepathType,
]);

/** 递归检查类型树里有没有 JSDoc 专有节点（有则整体不安全） */
function isSafeTypeNode(node) {
    if (!node) return false;
    if (UNSAFE_JSDOC_KINDS.has(node.kind)) return false;
    let safe = true;
    ts.forEachChild(node, (child) => {
        if (safe && ts.isTypeNode(child) && !isSafeTypeNode(child)) safe = false;
    });
    return safe;
}

/** 把安全的类型节点打印成 TS 类型字符串；不安全或空返回 null */
function typeText(node, sf) {
    if (!node || !isSafeTypeNode(node)) return null;
    const t = printer.printNode(ts.EmitHint.Unspecified, node, sf).replace(/\s+/g, ' ').trim();
    if (!t || t === '*' || t === '?' || t === 'any' || t.startsWith('@') || t.includes('@param')) return null;
    return t;
}

/** rest 参数类型 {...T} → T[] */
function variadicTypeText(typeNode, sf) {
    const inner = typeNode.type;
    const it = typeText(inner, sf);
    return it ? `${it}[]` : null;
}

/** 点号子参数合并出的 JSDocTypeLiteral → 对象类型 {a: T; b?: U}；无法合成返回 null */
function synthTypeLiteral(typeNode, sf, prefix) {
    const props = typeNode.jsDocPropertyTags || [];
    if (!props.length) return null;
    const fields = [];
    for (const p of props) {
        const full = p.name ? p.name.getText(sf) : (p.name?.text ?? '');
        const pn = prefix && full.startsWith(prefix + '.') ? full.slice(prefix.length + 1) : full;
        if (!pn || pn.includes('.')) return null; // 嵌套点号无法安全表达
        const pt = typeText(p.typeExpression?.type, sf);
        if (!pt) return null;
        fields.push(`${pn}${p.isBracketed ? '?' : ''}: ${pt}`);
    }
    return `{ ${fields.join('; ')} }`;
}

/** 找函数参数右括号位置（跳过块注释等 trivia）；无括号（单参箭头）返回 -1 */
function closeParenPos(node, sf) {
    const from = node.parameters.length ? node.parameters.end : node.getStart(sf);
    const limit = node.body ? node.body.getStart(sf) : node.end;
    let i = ts.skipTrivia(sf.text, from);
    if (i < limit && sf.text[i] === ')') return i + 1;
    return -1;
}

/**
 * 转换源码文本，返回 {code, warnings, edits}。
 * @param {string} text 原源码
 * @param {string} [filename] 用于警告定位与 ScriptKind 判定
 */
export function transform(text, filename = '<input>') {
    const kind = filename.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const sf = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, kind);
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    /** @type {Array<{start:number,end:number,text:string}>} */
    const edits = [];
    /** @type {string[]} */
    const warnings = [];
    const handledCast = new Set();

    // 1. 可调用体：@param → 参数注解，@returns → 返回注解
    function handleCallable(node, externalDocs) {
        if (!node.parameters || !ts.isFunctionLike(node)) return;
        const docs = externalDocs || node.jsDoc || [];
        const paramTags = new Map();
        let returnType = null;
        for (const doc of docs) {
            for (const tag of doc.tags || []) {
                if (tag.kind === ts.SyntaxKind.JSDocParameterTag) {
                    const full = tag.name ? tag.name.getText(sf) : '';
                    const ty = tag.typeExpression?.type;
                    if (!full || !ty) {
                        if (full) warnings.push(`${filename}: @param ${full} 无类型，保留原样`);
                        continue;
                    }
                    if (ty.kind === ts.SyntaxKind.JSDocTypeLiteral) {
                        const synth = synthTypeLiteral(ty, sf, full);
                        if (synth) paramTags.set(full, {type: synth, optional: !!tag.isBracketed});
                        else warnings.push(`${filename}: @param ${full} 点号子参数无法自动合成，保留原样待人工`);
                    } else if (full.includes('.')) {
                        warnings.push(`${filename}: @param ${full} 是点号子参数，需人工合并进父对象类型`);
                    } else if (ty.kind === ts.SyntaxKind.JSDocVariadicType) {
                        const vt = variadicTypeText(ty, sf);
                        if (vt) paramTags.set(full, {type: vt, optional: false, rest: true});
                        else warnings.push(`${filename}: @param ${full} rest 类型无法解析，保留原样`);
                    } else if (ty.kind === ts.SyntaxKind.JSDocOptionalType) {
                        const it = typeText(ty.type, sf);
                        if (it) paramTags.set(full, {type: it, optional: true});
                        else warnings.push(`${filename}: @param ${full} 可选类型无法解析，保留原样`);
                    } else {
                        const t = typeText(ty, sf);
                        if (t) paramTags.set(full, {type: t, optional: !!tag.isBracketed});
                        else warnings.push(`${filename}: @param ${full} 类型无法安全转换，保留原样待人工`);
                    }
                } else if (tag.kind === ts.SyntaxKind.JSDocReturnTag) {
                    const t = typeText(tag.typeExpression?.type, sf);
                    if (t) returnType = t;
                }
            }
        }
        // 参数注解
        const paramNames = new Set(node.parameters.map((p) => p.name.getText(sf)));
        let returnHandled = false; // 无括号单参箭头在补括号时一并加返回类型
        for (const p of node.parameters) {
            const name = p.name.getText(sf);
            const info = paramTags.get(name);
            if (!info || p.type) continue;
            if (p.dotDotDotToken) {
                edits.push({start: p.name.end, end: p.name.end, text: `: ${info.type}`});
                continue;
            }
            const optional = info.optional && !p.initializer ? '?' : '';
            // 无括号单参箭头：必须在参数外包括号，否则 "s: string =>" 非法。
            // 判定看箭头起始到 parameters.pos 之间有没有 '('（不能看 p.getStart，它会跳过前导括号）。
            const beforeParams = sf.text.slice(node.getStart(sf), node.parameters.pos);
            const bareSingleParam = ts.isArrowFunction(node) && node.parameters.length === 1 && !beforeParams.includes('(');
            if (bareSingleParam) {
                // 补括号时就近带上返回类型（closeParenPos 在原文本找不到括号，会丢 @returns）
                const ret = returnType && !node.type ? `: ${returnType}` : '';
                if (ret) returnHandled = true;
                edits.push({start: p.getStart(sf), end: p.end, text: `(${name}${optional}: ${info.type})${ret}`});
                continue;
            }
            edits.push({start: p.name.end, end: p.name.end, text: `${optional}: ${info.type}`});
        }
        // 名字失配（解构 / rest / name 不同）→ warn，提示人工
        for (const full of paramTags.keys()) {
            if (!paramNames.has(full)) {
                warnings.push(`${filename}: @param ${full} 与函数形参不匹配（可能解构/名字不同），保留原样待人工`);
            }
        }
        // 返回类型（无括号单参箭头已在补括号时处理）
        if (returnType && !node.type && !returnHandled) {
            const close = closeParenPos(node, sf);
            if (close > 0) edits.push({start: close, end: close, text: `: ${returnType}`});
            else warnings.push(`${filename}: @returns ${returnType} 无法定位参数右括号，保留原样待人工`);
        }
    }

    // 2. /** @type {T} */ (expr) → (expr as T)；变量声明 → const x: T = ...
    function handleTypeTag(node) {
        for (const doc of node.jsDoc || []) {
            for (const tag of doc.tags || []) {
                if (tag.kind !== ts.SyntaxKind.JSDocTypeTag) continue;
                const t = typeText(tag.typeExpression?.type, sf);
                if (!t) {
                    warnings.push(`${filename}: @type 类型无法安全转换，保留原样待人工`);
                    continue;
                }
                if (ts.isParenthesizedExpression(node)) {
                    if (handledCast.has(node)) continue; // 同节点多 doc 只处理一次
                    handledCast.add(node);
                    edits.push({start: doc.getStart(sf), end: doc.end, text: ''});
                    // 类型加括号，避免 "as (e: Event) => void" 被解析成箭头函数。
                    // cast 位置分两种：node 是被成员访问/调用的对象时插括号内侧
                    // （(e as T).x，否则 "as T.x" 错）；否则插括号外侧（(expr) as T，
                    // 否则箭头体 "((e)=>{...} as T)" 非法）。
                    const parent = node.parent;
                    const isMemberTarget = !!parent && (
                        ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent)) && parent.expression === node)
                    );
                    const pos = isMemberTarget ? node.end - 1 : node.end;
                    edits.push({start: pos, end: pos, text: ` as (${t})`});
                } else if (ts.isVariableStatement(node)) {
                    const targets = node.declarationList.declarations.filter((d) => !d.type && ts.isIdentifier(d.name));
                    if (!targets.length) {
                        warnings.push(`${filename}: @type 变量声明为解构或已带类型，注释保留待人工处理`);
                        continue;
                    }
                    for (const d of targets) edits.push({start: d.name.end, end: d.name.end, text: `: ${t}`});
                    edits.push({start: doc.getStart(sf), end: doc.end, text: ''});
                }
            }
        }
    }

    // 3. @typedef：按 doc 块聚合（同块多 typedef 合成一条编辑），保留说明文字
    function handleTypedef(node) {
        for (const doc of node.jsDoc || []) {
            const typedefs = (doc.tags || []).filter((t) => t.kind === ts.SyntaxKind.JSDocTypedefTag);
            if (!typedefs.length) continue;
            if ((doc.tags || []).some((t) => t.kind === ts.SyntaxKind.JSDocTemplateTag)) {
                warnings.push(`${filename}: @typedef 带 @template，需人工补泛型参数，保留原样`);
                continue;
            }
            const decls = [];
            let ok = true;
            for (const td of typedefs) {
                const name = td.name?.text;
                if (!name) { ok = false; break; }
                const props = td.typeExpression?.jsDocPropertyTags || [];
                if (props.length) {
                    const fields = [];
                    for (const p of props) {
                        const pn = p.name?.text ?? (p.name ? p.name.getText(sf) : '');
                        const pt = typeText(p.typeExpression?.type, sf);
                        if (!pn || !pt) { ok = false; break; }
                        fields.push(`${pn}${p.isBracketed ? '?' : ''}: ${pt}`);
                    }
                    if (!ok) break;
                    decls.push(`type ${name} = {${nl}    ${fields.join(`;${nl}    `)};${nl}};`);
                } else {
                    const inline = typeText(td.typeExpression?.type, sf);
                    if (!inline || inline === 'Object') { ok = false; break; }
                    decls.push(`type ${name} = ${inline};`);
                }
            }
            if (!ok) {
                warnings.push(`${filename}: @typedef 无法安全转换，保留原样待人工`);
                continue;
            }
            // 说明文字可能多行，每行都要加注释前缀，否则后续行会变成裸代码
            const comment = doc.comment
                ? doc.comment.split(/\r?\n/).map((l) => `// ${l}`).join(nl) + nl
                : '';
            edits.push({start: doc.getStart(sf), end: doc.end, text: comment + decls.join(nl)});
        }
    }

    function visit(node) {
        if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
            handleCallable(node);
        }
        // 箭头函数常以 const f = (x) => ... 声明，JSDoc 挂在外层 VariableStatement 上
        if (ts.isVariableStatement(node) && node.jsDoc?.length) {
            for (const decl of node.declarationList.declarations) {
                if (decl.initializer && ts.isArrowFunction(decl.initializer)) {
                    handleCallable(decl.initializer, node.jsDoc);
                }
            }
        }
        // @template 提示（不转泛型，属「非机械 20%」）
        for (const doc of node.jsDoc || []) {
            if ((doc.tags || []).some((t) => t.kind === ts.SyntaxKind.JSDocTemplateTag)) {
                warnings.push(`${filename}: @template 未转换，需人工补泛型参数`);
                break;
            }
        }
        handleTypeTag(node);
        handleTypedef(node);
        ts.forEachChild(node, visit);
    }
    visit(sf);

    // 按位置倒序应用编辑，统计实际应用数（重叠跳过的不算）
    edits.sort((a, b) => b.start - a.start || b.end - a.end);
    let out = text;
    let lastStart = Infinity;
    let applied = 0;
    for (const e of edits) {
        if (e.end > lastStart) {
            warnings.push(`${filename}: 编辑区间重叠，跳过一处（可能同块多 typedef，已由聚合逻辑规避）`);
            continue;
        }
        out = out.slice(0, e.start) + e.text + out.slice(e.end);
        lastStart = e.start;
        applied += 1;
    }
    return {code: out, warnings: [...new Set(warnings)], edits: applied};
}

/** 用 TS 解析器检查产物语法，返回诊断消息数组 */
function syntaxDiagnostics(code, file) {
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return (sf.parseDiagnostics || []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

// ── CLI ────────────────────────────────────────────────────────────────
function main() {
    const argv = process.argv.slice(2);
    const flags = argv.filter((a) => a.startsWith('--'));
    const files = argv.filter((a) => !a.startsWith('--'));
    const unknown = flags.filter((f) => f !== '--apply' && f !== '--check');
    if (unknown.length) { console.error(`未知参数: ${unknown.join(' ')}`); process.exit(2); }
    const apply = flags.includes('--apply');
    const check = flags.includes('--check');
    if (apply && check) { console.error('--apply 与 --check 互斥'); process.exit(2); }
    if (!files.length) {
        console.error('用法: node scripts/jsdoc-to-ts-codemod.mjs [--apply|--check] <file...>');
        process.exit(2);
    }
    let changed = false;
    for (const file of files) {
        let before;
        try {
            before = readFileSync(file, 'utf8');
        } catch (e) {
            console.error(`${file}: 读取失败 (${e.code || e.message})`);
            process.exitCode = 2;
            continue;
        }
        if (apply && !file.endsWith('.ts')) {
            console.error(`${file}: --apply 只接受 .ts（请先 git mv 改名，避免把 TS 注解写进 .js）`);
            process.exitCode = 2;
            continue;
        }
        const {code, warnings, edits} = transform(before, file);
        if (warnings.length) console.error(warnings.join('\n'));
        if (code === before) { console.log(`${file}: 无变化`); continue; }
        changed = true;
        if (apply) {
            const diag = syntaxDiagnostics(code, file);
            if (diag.length) {
                console.error(`${file}: 转换产物有 ${diag.length} 处语法错误，拒绝写入：\n  ${diag.slice(0, 5).join('\n  ')}`);
                process.exitCode = 1;
                continue;
            }
            writeFileSync(file, code, 'utf8');
            console.log(`${file}: 已写入（${edits} 处编辑）`);
        } else {
            console.log(`${file}: ${edits} 处编辑（dry-run，未写盘）`);
        }
    }
    if (check && changed) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
