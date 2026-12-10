// 通用工具函数防重复护栏（两会话代码收敛后定）。
// 背景：同一份 escapeHtml / formatBytes 曾在 6 个模块各写一遍，其中 3 份漏转单引号是真实 XSS 面。
// 本护栏把「通用函数只许在 core 定义」变成机制：业务模块里再写完整实现即红。
//
// 抓的是「函数定义」特征而非函数名：委托包装（export const humanBytes = formatBytes、
// function aiFormatBytes(){ return formatBytes(...) }）与第三方属性调用（markdownRenderer.utils.escapeHtml）
// 都不算重复，只有真正重写了转义/单位换算逻辑才命中。
// 仿 icon-guard 的基线模式：新文件出现命中直接失败；存量白名单写明原因，只许减不许增。
//
// 2026-12-10 追加第三条：DOM 工厂 el(tag, cls, text) 的同构复制。判据是「标签名来自函数自己的
// 第一个形参」——固定标签的域内构建器（groupTitle(text) 建 div）与委托包装都不算重复。
// 这条是结构性判定（要配对花括号取函数体），不用正则硬凑；已把 8 处存量全部改成委托 core/dom.ts，
// 所以基线为 0：新出现任何一处即红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

function walkJs(dir, out = []) {
    for (const name of readdirSync(dir, {recursive: true, encoding: 'utf8'})) {
        const norm = name.replace(/\\/g, '/');
        if (norm.endsWith('.js') || norm.endsWith('.ts')) out.push(norm);
    }
    return out;
}

// 注释与字符串/模板字面量的内容抹成空格（保留长度与换行），花括号配对只认代码结构。
// 不这么做的话，模板串里一个单独的 `{` 就会让配对错位、整个函数体取不到（实测漏报之一）。
function maskLiterals(src: string): string {
    const out = src.split('');
    const n = src.length;
    const blank = (a: number, b: number) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
    let i = 0;
    while (i < n) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') {
            let end = src.indexOf('\n', i);
            if (end < 0) end = n;
            blank(i, end); i = end; continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            let end = src.indexOf('*/', i + 2);
            end = end < 0 ? n : end + 2;
            blank(i, end); i = end; continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            let j = i + 1;
            while (j < n) {
                if (src[j] === '\\') { j += 2; continue; }
                if (src[j] === c) { j++; break; }
                j++;
            }
            blank(i + 1, Math.max(i + 1, j - 1));
            i = j; continue;
        }
        i++;
    }
    return out.join('');
}

// 五种写法都要覆盖（每一种都曾被实测漏掉）：
// ① 函数声明 / 生成器  ② 函数表达式（const f = function (…)）  ③ 赋值箭头
// ④ 匿名箭头（注入回退 `|| ((tag) => {…})`）  ⑤ 对象 / 类方法简写 `{ el(tag) { … } }`
// 方法简写那条要排除 if/for/while 等关键字，否则会拿控制流块当函数。
// 形参串用 `[^)]*`，不支持嵌套括号（默认值里再写调用）——属已知取舍，不追求解析器级完备。
const FN_RE = new RegExp(
    '(?:' +
    'function\\s*\\*?\\s+(\\w+)\\s*\\(([^)]*)\\)\\s*(?::\\s*[^{]+)?\\{' +
    '|(?:const|let|var)\\s+(\\w+)\\s*=\\s*(?:async\\s+)?function\\s*\\*?\\s*\\(([^)]*)\\)\\s*(?::\\s*[^{]+)?\\{' +
    '|(?:const|let|var)\\s+(\\w+)\\s*=\\s*\\(([^)]*)\\)\\s*(?::[^=]+)?=>\\s*\\{' +
    '|\\(([^)]*)\\)\\s*(?::[^=]+)?=>\\s*\\{' +
    '|(?!(?:if|for|while|switch|catch|with|return|do|else)\\b)(\\w+)\\s*\\(([^)]*)\\)\\s*(?::\\s*[^{]+)?\\{' +
    ')', 'g');

/**
 * 找出「通用 el 同构工厂」：把第一个形参直接当 document.createElement 的标签名，并在体内设置了 className。
 * 判据（缺一不可）：① 标签名 === 第一个形参名；② 体内有 `.className =`；③ 函数体 ≤ 600 字符（防大段 UI 误判）。
 * 返回形如 ["dialogNode(tag, className?, text?)"] 的描述串。
 */
function genericElFactories(src: string): string[] {
    const masked = maskLiterals(src);
    const out: string[] = [];
    let m: RegExpExecArray | null;
    FN_RE.lastIndex = 0;
    while ((m = FN_RE.exec(masked))) {
        const name = m[1] || m[3] || m[5] || m[8] || '(匿名箭头)';
        const params = m[2] ?? m[4] ?? m[6] ?? m[7] ?? m[9] ?? '';
        // 形参串可能被外层括号吃掉前缀（匿名箭头），先剥掉非标识符字符；
        // 冒号（类型标注）、问号（可选参数）、等号（默认值）与空白都算形参名之外的东西
        const first = params.split(',')[0].trim().replace(/^[^\w$]+/, '').split(/[:?=\s]/)[0];
        if (!first) continue;
        // FN_RE 的每个分支都以 `{` 结尾，它的位置就是 body 起点
        const bodyStart = m.index + m[0].length - 1;
        let depth = 0;
        let end = -1;
        for (let j = bodyStart; j < masked.length; j++) {
            const c = masked[j];
            if (c === '{') depth++;
            else if (c === '}') { depth--; if (!depth) { end = j; break; } }
        }
        if (end < 0) continue;
        const body = src.slice(bodyStart + 1, end);
        const bodyMasked = masked.slice(bodyStart + 1, end);
        if (body.length > 600) continue;
        // 标签名必须是第一个形参；允许 TS 断言（createElement(tag as string)）。
        // 同时抓住承接 createElement 的变量名：等号右边允许是三目（`ctx.x ? a : document.createElement(tag)`）。
        const decl = bodyMasked.match(/(?:const|let|var)\s+(\w+)\s*=\s*[^;]*?document\.createElement\(\s*(\w+)(?:\s+as\s+[\w$<>[\]|.]+)?\s*\)/);
        if (!decl || decl[2] !== first) continue;
        // className 必须设在同一个变量上——设在别的节点上（如 root.className + createElement(tag) 建 inner）不算同构
        const varName = decl[1];
        if (!new RegExp('(^|[^.\\w$])' + varName + '\\.className\\s*=', 'm').test(bodyMasked)) continue;
        out.push(`${name}(${params.trim().slice(0, 60)})`);
    }
    return out;
}

// 合法但形状相近的实现（例如把 className 设在另一个固定节点上）登记在这里并写明原因。
// 目前为空：库里没有这种形态，新增前先问「真的不能改写成 core/dom.ts 的 el 吗」。
const DOM_FACTORY_EXEMPT: Record<string, string> = {};

// 每条规则：name + 定义特征正则（跨行匹配函数体里的标志性字面量）+ 唯一合法定义处 + 存量豁免（含原因）
const RULES = [
    {
        name: 'HTML 转义函数',
        // 函数名恰好 escapeHtml（大小写不敏感），且函数体做 5 实体转义。
        // 用精确名而非 escape\w*：escapeXmlText / escapeAttr / escapeClosingTag 是给模型/图表/插件上下文的
        // 不同语义转义，不该算 HTML innerHTML 转义的重复（见下方豁免表，双保险）。
        re: /(?:function\s+escapeHtml\s*\(|escapeHtml\s*=\s*(?:\(|function))[\s\S]{0,400}?&amp;[\s\S]{0,200}?&lt;/i,
        owner: 'core/escape.ts',
        // 语义不同的转义函数，写明原因；只许减不许增
        exempt: {
            'ai/core/ai-persona.ts': 'escapeXmlText 是给模型看的 XML 转义（&<>，无引号），非 HTML innerHTML',
            'bridge/memo/memo-docx.ts': 'escapeXml 是 docx XML 转义（&<>），非 HTML',
            'plugin/context/plugin-context.ts': 'escapeAttr/escapeClosingTag 是插件上下文防注入转义，非 HTML',
            'core/render/layout-render.ts': 'graph 关系图 SVG 文本转义，图表产物',
            'core/render/wordcloud-render.ts': '词云 SVG 文本转义，图表产物',
        },
    },
    {
        name: '字节数人可读格式化',
        // 函数体内出现 KB/MB 单位表 + 1024 换算（真正的实现，不是委托）
        re: /(?:function\s+\w*(?:formatBytes|humanBytes|humanSizeBytes|aiFormatBytes)\w*\s*\(|\w*(?:formatBytes|humanBytes|humanSizeBytes|aiFormatBytes)\w*\s*=\s*\()[\s\S]{0,300}?['"]KB['"][\s\S]{0,100}?['"]MB['"]/,
        owner: 'core/humanize.ts',
        exempt: {},
    },
];

// 合法定义处本身也要存在，防止 core 模块被误删后护栏空跑
test('core 唯一实现文件仍在', () => {
    for (const rule of RULES) {
        assert.ok(readFileSync(join(SRC, rule.owner), 'utf8').length > 0, `${rule.name} 的 core 实现 ${rule.owner} 缺失`);
    }
});

test('通用工具函数只在 core 定义，业务模块不得重写实现', () => {
    const files = walkJs(SRC);
    const offenders = [];
    for (const rel of files) {
        if (rel.endsWith('.test.js')) continue;
        const src = readFileSync(join(SRC, rel), 'utf8');
        for (const rule of RULES) {
            if (rel === rule.owner) continue;
            if (rule.exempt[rel]) continue;
            if (rule.re.test(src)) offenders.push(`${rel}：${rule.name}`);
        }
    }
    assert.deepEqual(offenders, [],
        '以下文件重写了 core 已有的通用工具函数（应改为 import core 模块，或把新用法登记进豁免并写明原因）：\n' +
        offenders.join('\n'));
});

// ---- DOM 工厂 el(tag, cls, text) 的同构复制（2026-12-10 追加，基线 0）----

test('DOM 工厂只在 core/dom.ts 定义，业务模块不得重写 el 同构实现', () => {
    const offenders: string[] = [];
    for (const rel of walkJs(SRC)) {
        if (!rel.endsWith('.ts')) continue;
        if (rel === 'core/dom.ts') continue;
        if (DOM_FACTORY_EXEMPT[rel]) continue;
        const hits = genericElFactories(readFileSync(join(SRC, rel), 'utf8'));
        for (const hit of hits) offenders.push(`${rel}：${hit}`);
    }
    assert.deepEqual(offenders, [],
        '以下文件重写了 core/dom.ts 已有的 el(tag, cls, text)（应 import {el} 或 {el as 别名}；' +
        '标签名来自第一个形参才算重复，固定标签的域内构建器不受影响）。' +
        '确属合法形状且无法改写的，登记进 DOM_FACTORY_EXEMPT 并写明原因：\n' + offenders.join('\n'));
});

test('DOM 工厂判定自检：该抓的形状都抓得到、该放行的都不误伤', () => {
    const caught = [
        // ① 函数声明（3 参）
        'function dialogNode(tag: any, className?: any, text?: any) {\n const node = document.createElement(tag);\n if (className) node.className = className;\n return node;\n}',
        // ② const 箭头
        'const el = (tag: any, className?: any, text?: any) => {\n const node = document.createElement(tag);\n node.className = className;\n return node;\n};',
        // ③ 注入回退里的匿名箭头（形参串会被外层括号污染）
        'const node = dialog.node || ((tag, className, text) => {\n const el = document.createElement(tag);\n if (className) el.className = className;\n return el;\n});',
        // ④ 两参变体
        'function el(tag: string, cls?: string): HTMLElement {\n const node = document.createElement(tag);\n if (cls) node.className = cls;\n return node;\n}',
        // ⑤ 可选参数 + 注入回退（形参带 ?，first 提取没剥问号就永不匹配）
        'const node = (tag?: any, cls?: any, text?: any) => {\n const el = ctx.dialogNode ? ctx.dialogNode(tag, cls, text) : document.createElement(tag);\n if (cls) el.className = cls;\n return el;\n};',
        // ⑥ 函数表达式（const f = function (…)）——曾被漏报
        'const el = function (tag: string, cls?: string) {\n const node = document.createElement(tag);\n if (cls) node.className = cls;\n return node;\n};',
        // ⑦ 生成器声明
        'function* el(tag: string, cls?: string) {\n const node = document.createElement(tag);\n if (cls) node.className = cls;\n return node;\n}',
        // ⑧ 对象方法简写
        'const api = { el(tag, cls) {\n const node = document.createElement(tag);\n if (cls) node.className = cls;\n return node;\n} };',
        // ⑨ className 不带空格 + TS 断言 + createElement 里带注释
        'function el(tag: string, cls?: string) {\n const node = document.createElement(/* 标签 */ tag as string);\n if (cls) node.className=cls;\n return node;\n}',
        // ⑩ 函数体里有含单独花括号的模板串（不抹字面量会让配对错位）
        'function el(tag: string, cls?: string) {\n const tpl = `{ 单独的左括号会骗过朴素配对 }`;\n const node = document.createElement(tag);\n if (cls) node.className = cls;\n void tpl;\n return node;\n}',
    ];
    const passed = [
        // 固定标签的域内构建器
        'function groupTitle(text: string) {\n const t = document.createElement("div");\n t.className = "set-group-title";\n t.textContent = text;\n return t;\n}',
        // 委托包装
        'function dialogNode(tag: any, className?: any, text?: any) {\n return domEl(tag, className, text);\n}',
        // 注入优先 + 回退到 core 的委托（ai-timer 迁移后的形态）
        'const node = (tag?: any, cls?: any, text?: any) => (ctx.dialogNode ? ctx.dialogNode(tag, cls, text) : domEl(tag, cls, text));',
        // 标签名与第一个形参**不等**：className 设在另一个固定节点上——这条锁住「形参相等」判据，
        // 实现若把 ce[1] !== first 的相等判断去掉，这里会红
        'function section(tag: string, items: string[]) {\n const root = document.createElement("div");\n root.className = "section";\n const inner = document.createElement(tag);\n void inner;\n return root;\n}',
        // 只透传标签、不设 className 的辅助
        'function wrap(tag: string) {\n return document.createElement(tag);\n}',
        // 配置驱动建元素
        'function make(cfg: {tag: string, cls: string}) {\n const node = document.createElement(cfg.tag);\n node.className = cfg.cls;\n return node;\n}',
    ];
    for (const s of caught) {
        assert.equal(genericElFactories(s).length, 1, '应命中却漏了：\n' + s);
    }
    for (const s of passed) {
        assert.equal(genericElFactories(s).length, 0, '不该命中却报了：\n' + s);
    }
    // 描述串也钉住：实现若把 name/params 取错，长度断言看不出来
    assert.deepEqual(
        genericElFactories('function dialogNode(tag: any, className?: any, text?: any) {\n const n = document.createElement(tag);\n if (className) n.className = className;\n return n;\n}'),
        ['dialogNode(tag: any, className?: any, text?: any)']);
});
