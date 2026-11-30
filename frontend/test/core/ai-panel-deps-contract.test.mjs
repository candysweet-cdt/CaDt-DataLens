// ai-panel-deps-contract.test.mjs：ai-panel.js 的工厂调用点 × 模块 deps 类型契约对账。
//
// 为什么需要它（2026-12-01）：`ai-panel.js` 是 JS（`checkJs: false`），工厂调用点传的键**不参与**
// 类型检查——键名抄错（`chipAgents` → `chipAgent`）、漏传必填键，都不会在构建期报错，只在运行到
// 那个调用点时才 `undefined`，表现为「某个面板功能静默失灵」或 `main-file-size-guard` 记着的
// 「对象当函数调用导致启动即崩」。这也是「注入面 >15 不搬」那条数字门槛想拦的主要风险——
// 有了本守卫，风险由测试吃掉，键数就不再是阻断条件（判据修订见 AGENTS.md「依赖与状态」）。
//
// 口径（与 AGENTS.md 一致）：
// - 只核对 deps 契约**可静态解析**的工厂：签名 `createXxx(deps: XxxDeps)`，且同文件有
//   `type XxxDeps = {…}` / `interface XxxDeps {…}` 对象字面量声明；`ctx: any` 这类共享 ctx、
//   `Dict` / `Record<…>` / 交叉联合类型一律跳过（不是契约，硬解析只会误报）。
// - **缺必填键 → 失败**（可选键 `?` 不算）。这条能同时抓住「漏传」和「键名拼错」——拼错的键
//   表现为缺一个必填键 + 多一个未声明键。
// - **多余键不判失败**：宿主常把更大的 ctx 透传进来（实测 `createModelCatalogStore` 多传
//   `getSettings`/`now`、`createAIPlanCleanup` 多传 `persistSessions`/`backend`/`flash`），
//   多传在 JS 里无害，判死会逼着改模块类型去容纳宿主的整包 ctx。
// - 自检断言：核对到的调用点数必须 ≥ MIN_CHECKED，否则说明解析退化了（正则漂移 / 目录改名），
//   守卫会变成静默空转——那比没有守卫更糟。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const PANEL = join(SRC, 'ai', 'ai-panel.js');
const AI_DIR = join(SRC, 'ai');
// 当前实测核对 20+ 个调用点；低于这个数说明扫描坏了（不是「刚好没东西可查」）
const MIN_CHECKED = 15;

/** 判断 `/` 是正则字面量的开始还是除号/注释（按前一个有效字符猜，与各类词法器同法）。 */
function isRegexStart(text, index) {
    let j = index - 1;
    while (j >= 0 && /\s/.test(text[j])) j -= 1;
    if (j < 0) return true;
    if ('(,=:[!&|?{};+-*%<>~^'.includes(text[j])) return true;
    const word = text.slice(Math.max(0, j - 6), j + 1);
    return /(?:^|[^\w$])(return|typeof|case|in|of|new|delete|void|instanceof)$/.test(word);
}

/** 去注释与字符串/正则字面量（保留换行与整体长度），让结构扫描不被文案里的括号/引号/冒号骗。 */
function strip(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        const next = text[i + 1];
        if (ch === '/' && next === '/') {
            while (i < text.length && text[i] !== '\n') { out += ' '; i += 1; }
            continue;
        }
        if (ch === '/' && next === '*') {
            out += '  ';
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
                out += text[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            out += '  ';
            i += 2;
            continue;
        }
        // 正则字面量必须整体吃掉：`/["`~]/` 里的引号若按字符串处理，会把后面几万字符一起吞掉
        //（实测 ai-panel.js:14377 处的 `/["`~]/g` 曾让本守卫静默漏掉 20 个调用点）
        if (ch === '/' && isRegexStart(text, i)) {
            out += ' ';
            i += 1;
            let inClass = false;
            while (i < text.length) {
                const c = text[i];
                if (c === '\\') { out += '  '; i += 2; continue; }
                if (c === '[') inClass = true;
                else if (c === ']') inClass = false;
                else if (c === '/' && !inClass) { out += ' '; i += 1; break; }
                else if (c === '\n') { out += '\n'; i += 1; break; } // 未闭合：当作除号放弃
                out += ' ';
                i += 1;
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            out += quote;
            i += 1;
            while (i < text.length) {
                if (text[i] === '\\') { out += '  '; i += 2; continue; }
                if (text[i] === quote) { out += quote; i += 1; break; }
                out += text[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
}

/**
 * 从 `{` 起配对，返回顶层成员名与「是否可选」。
 * 成员分隔符按 `,` 与 `;` 都算：类型字面量用 `;`，对象字面量用 `,`。
 */
function objectKeys(code, openIdx) {
    const keys = [];
    const optional = new Set();
    let depth = 0;
    let segStart = openIdx + 1;
    const take = (seg) => {
        const trimmed = seg.replace(/\n/g, ' ');
        const m = /^\s*(?:get\s+|set\s+|async\s+)?([A-Za-z_$][\w$]*)\s*(\??)\s*[:(]/.exec(seg)
            || /^\s*(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*(\??)\s*$/.exec(trimmed);
        if (!m) return;
        if (!keys.includes(m[1])) keys.push(m[1]);
        if (m[2] === '?') optional.add(m[1]);
    };
    for (let i = openIdx; i < code.length; i += 1) {
        const ch = code[i];
        if (ch === '{' || ch === '(' || ch === '[') { depth += 1; continue; }
        if (ch === '}' || ch === ')' || ch === ']') {
            depth -= 1;
            if (depth === 0) { take(code.slice(segStart, i)); return {keys, optional}; }
            continue;
        }
        if (depth === 1 && (ch === ',' || ch === ';')) { take(code.slice(segStart, i)); segStart = i + 1; }
    }
    return {keys, optional};
}

/** 递归列出 src/ai 下的非测试 .ts 文件。 */
function listAiSources(dir = AI_DIR, acc = []) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) listAiSources(path, acc);
        else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) acc.push(path);
    }
    return acc;
}

/** 解析一个模块文件里所有「deps 契约可静态解析」的工厂。 */
function collectFactories(file) {
    const raw = readFileSync(file, 'utf8');
    const code = strip(raw);
    const out = [];
    for (const m of raw.matchAll(/export function (create[A-Za-z0-9_]+)\s*\(\s*deps\s*:\s*([A-Za-z0-9_]+)\s*\)/g)) {
        const name = m[1];
        const typeName = m[2];
        if (!/Deps$/.test(typeName)) continue; // Dict / Record / 共享 ctx 不是契约
        const decl = new RegExp('(?:type|interface)\\s+' + typeName + '\\s*=?').exec(code);
        if (!decl) continue;
        const brace = code.indexOf('{', decl.index);
        if (brace < 0) continue;
        const head = code.slice(decl.index, brace);
        if (/[&|]|Partial<|Pick<|Omit<|Required</.test(head)) continue; // 交叉/联合/工具类型不硬解
        const parsed = objectKeys(code, brace);
        if (!parsed.keys.length) continue;
        out.push({file: file.slice(SRC.length).replace(/\\/g, '/'), name, typeName, ...parsed});
    }
    return out;
}

/** 取 ai-panel.js 里某个工厂的全部「对象字面量实参」调用点。 */
function callSitesOf(panelCode, factoryName) {
    const sites = [];
    const re = new RegExp('\\b' + factoryName + '\\s*\\(', 'g');
    for (const m of panelCode.matchAll(re)) {
        // 声明处（`function createXxx(`）不是调用点
        if (/function\s+$/.test(panelCode.slice(Math.max(0, m.index - 40), m.index))) continue;
        let i = m.index + m[0].length;
        while (i < panelCode.length && /\s/.test(panelCode[i])) i += 1;
        if (panelCode[i] !== '{') continue; // 透传 ctx 等非字面量实参：无从对账
        const line = panelCode.slice(0, m.index).split('\n').length;
        sites.push({line, ...objectKeys(panelCode, i)});
    }
    return sites;
}

test('ai-panel.js 的工厂调用点必须给全 deps 类型声明的必填键', () => {
    const panelCode = strip(readFileSync(PANEL, 'utf8'));
    const problems = [];
    let checked = 0;
    let factoriesWithCall = 0;
    for (const file of listAiSources()) {
        for (const factory of collectFactories(file)) {
            const sites = callSitesOf(panelCode, factory.name);
            if (!sites.length) continue;
            factoriesWithCall += 1;
            for (const site of sites) {
                checked += 1;
                const missing = factory.keys.filter((key) => !factory.optional.has(key) && !site.keys.includes(key));
                if (missing.length) {
                    problems.push(factory.name + '（ai-panel.js:' + site.line + '，契约 ' + factory.typeName + '）缺必填键：'
                        + missing.join(', ') + '  ← 检查是否拼错或漏传');
                }
            }
        }
    }
    assert.deepEqual(problems, [], '工厂调用点与 deps 契约不一致：\n' + problems.join('\n'));
    // 诊断走 stderr（测试路径不许往 stdout 写纯文本，见 AGENTS.md「错误处理」）
    process.stderr.write('[deps-contract] 核对 ' + checked + ' 个调用点 / ' + factoriesWithCall + ' 个契约工厂\n');
    assert.ok(checked >= MIN_CHECKED,
        '只核对了 ' + checked + ' 个调用点（下限 ' + MIN_CHECKED + '）：deps 契约守卫退化成空转了'
        + '（正则漂移或目录改名？），这比没有守卫更危险——修扫描，不要下调下限。');
    assert.ok(factoriesWithCall >= 10,
        '只找到 ' + factoriesWithCall + ' 个在面板里被构造的契约工厂，低于预期（10）：同样说明扫描坏了。');
});

// ── 第二层：bundle 透传必须用展开形式 ────────────────────────────────────────────────
// 缘起（2026-12-01 审查实测，两处 P0）：只读工具 bundle 的 deps 在宿主侧写成固定参数箭头
// `(outline, lang) => formatOutlineText(outline, lang)`，而模块里实际调用是三个实参
// `formatOutlineText(path, outline, {section, sectionsOnly, offset, limit})` → 第三个实参被
// 静默截断，code_outline 的分页/过滤整条失效；`(ctx, tool, path) => resolveScanRoot(ctx, tool,
// path)` 同样丢掉 `{allowFile:true}`，search_text 搜单个文件直接报「path 必须是目录」。
// 键集合守卫看不见这种错（键都在），bundle 自身的测试也看不见（它直接构造模块、绕过接线）。
// 规则：bundle 工厂的 deps 是宿主函数的**逐字透传**，一律 `(...args) => fn(...args)`；
// 只有零参适配器 `() => fn()` 允许例外（模块也按零参调用）。
const BUNDLE_FACTORY_CALLS = [
    {factory: 'createReadToolHandlers', module: 'ai/tools/bundles/read-bundle.ts'},
];

test('bundle 工厂的 deps 必须展开透传（固定参数箭头会静默丢实参）', () => {
    const panel = strip(readFileSync(PANEL, 'utf8'));
    const problems = [];
    let checked = 0;
    for (const {factory, module} of BUNDLE_FACTORY_CALLS) {
        const at = panel.indexOf(factory + '(');
        assert.ok(at >= 0, '找不到 bundle 工厂调用：' + factory);
        let i = panel.indexOf('{', at);
        const body = panel.slice(i, panel.indexOf('})', i));
        for (const m of body.matchAll(/^\s{8,}([A-Za-z_$][\w$]*):\s*(.+?),?$/gm)) {
            const key = m[1];
            const rhs = m[2].trim();
            checked += 1;
            // 裸标识符（对象 / 已绑定函数）直传：形状由调用点负责，不在此规则内
            if (/^[A-Za-z_$][\w$]*$/.test(rhs)) continue;
            if (/^\(\.\.\.args\)\s*=>\s*[A-Za-z_$][\w$]*\(\.\.\.args\)$/.test(rhs)) continue;
            if (/^\(\)\s*=>\s*[A-Za-z_$][\w$]*\(\)$/.test(rhs)) continue;
            problems.push(factory + ' 的 ' + key + ' 用了非展开形式：' + rhs + '（见 ' + module + ' 的实际调用实参个数）');
        }
    }
    assert.deepEqual(problems, [], 'bundle 透传丢实参：\n' + problems.join('\n'));
    assert.ok(checked >= 10, '只检查到 ' + checked + ' 个 bundle dep，扫描可能失效');
});
