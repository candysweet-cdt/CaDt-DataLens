// ai-panel-deps-contract.test.ts：ai-panel.ts 的工厂调用点 × 模块 deps 类型契约对账。
//
// 为什么需要它：`ai-panel.ts` 是 JS（`checkJs: false`），工厂调用点传的键**不参与**
// 类型检查——键名抄错（`chipAgents` → `chipAgent`）、漏传必填键，都不会在构建期报错，只在运行到
// 那个调用点时才 `undefined`，表现为「某个面板功能静默失灵」或 `main-file-size-guard` 记着的
// 「对象当函数调用导致启动即崩」。这也是「注入面 >15 不搬」那条数字门槛想拦的主要风险——
// 有了本守卫，风险由测试吃掉，键数就不再是阻断条件（判据修订见 AGENTS.md「依赖与状态」）。
//
// 口径（与 AGENTS.md 一致）：
// - 只核对 deps 契约**可静态解析**的工厂：签名 `createXxx(deps: XxxDeps)`，且同文件有
// `type XxxDeps = {…}` / `interface XxxDeps {…}` 对象字面量声明；`ctx: any` 这类共享 ctx、
// `Dict` / `Record<…>` / 交叉联合类型一律跳过（不是契约，硬解析只会误报）。
// - **缺必填键 → 失败**（可选键 `?` 不算）。这条能同时抓住「漏传」和「键名拼错」——拼错的键
// 表现为缺一个必填键 + 多一个未声明键。
// - **多余键不判失败**：宿主常把更大的 ctx 透传进来（实测 `createModelCatalogStore` 多传
// `getSettings`/`now`、`createAIPlanCleanup` 多传 `persistSessions`/`backend`/`flash`），
// 多传在 JS 里无害，判死会逼着改模块类型去容纳宿主的整包 ctx。
// - 自检断言：核对到的调用点数必须 ≥ MIN_CHECKED，否则说明解析退化了（正则漂移 / 目录改名），
// 守卫会变成静默空转——那比没有守卫更糟。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const PANEL = join(SRC, 'ai', 'ai-panel.ts');
const AI_DIR = join(SRC, 'ai');
// 组合工厂改造：工厂调用点从「只在 ai-panel.ts」扩到「ai-panel.ts + compose/*.ts」。
// 若仍只扫主文件，搬进工厂的调用点会整片逃过对账——主文件的受检数会掉，而下限只是下限、
// 不是覆盖面，掉到下限之上就静默放过了。新增工厂文件不需要改这里（按目录扫）。
const COMPOSE_DIR = join(AI_DIR, 'compose');
// 2026-12 扩面：契约工厂不再只住在 src/ai，`shell/` `editor/` `bridge/` `settings/`
// 也有 `createXxx(deps: XxxDeps)`，而它们的调用点几乎都在组合根 main.ts 里。
// 只扫 ai-panel 时这几十个调用点整片裸奔（键名抄错 = 某个按钮点了没反应，typecheck 也看不见）。
const MAIN = join(SRC, 'main.ts');
// 2026-12 扩面：editor/editor-groups.ts 也在构造契约工厂（文档 / PDF / 3D 三个视图域），
// 调用点是显式对象字面量，必须一起对账——否则那三个工厂的 deps 键整片裸奔。
const EDITOR_GROUPS = join(SRC, 'editor', 'editor-groups.ts');
// 实测：主文件 + 组合工厂 + 全域工厂（扫描根扩到 src/ 后）共 194 个受检调用点。
// 低于 150 说明扫描坏了或调用点被搬到扫描范围外。
const MIN_CHECKED = 150;

/** 需要扫描调用点的文件：主文件 + 组合工厂 + 组合根（目录不存在时只有主文件）。 */
function callSiteFiles() {
    const files = [PANEL, join(AI_DIR, 'chat', 'ai-input-stack.ts'), join(AI_DIR, 'chat', 'ai-input-takeover.ts'), join(AI_DIR, 'chat', 'session-input-ports.ts')];
    files.push(join(AI_DIR, 'settings', 'ai-model-selection.ts'), join(AI_DIR, 'settings', 'ai-settings-controls.ts'),
        join(AI_DIR, 'config', 'ai-settings-lifecycle.ts'));
    if (existsSync(COMPOSE_DIR)) {
        for (const name of readdirSync(COMPOSE_DIR)) {
            if (name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.endsWith('.test.ts')) {
                files.push(join(COMPOSE_DIR, name));
            }
        }
    }
    files.push(MAIN, join(AI_DIR, 'settings', 'ai-settings-dialog.ts'));
    if (existsSync(EDITOR_GROUPS)) files.push(EDITOR_GROUPS);
    const windows = join(SRC, 'shell', 'windows');
    files.push(join(windows, 'window-kit.ts'), ...listAiSources(join(windows, 'entries')));
    return files;
}

/** 相对 src/ 的展示路径（报错信息用）。 */
function relOf(file) {
    return file.slice(SRC.length).replace(/\\/g, '/');
}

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
        //（实测 ai-panel.ts:14377 处的 `/["`~]/g` 曾让本守卫静默漏掉 20 个调用点）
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

/** 递归列出 src/ 下的非测试 .ts 文件（2026-12 从 src/ai 扩到全域：契约工厂不再只在 ai）。 */
function listAiSources(dir = SRC, acc = []) {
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
    // 组合工厂的签名是 `createXxxDomain(ports: XxxPorts)`：参数名不同、类型后缀不同，
    // 但对账口径完全一样（都是「调用点必须给全必填键」）。只认 Deps 会让新工厂整片裸奔——
    // 而 ai-panel.ts 是 JS（checkJs:false），键名抄错连 typecheck 都不报。
    for (const m of raw.matchAll(/export function ((?:create|install)[A-Za-z0-9_]+)\s*\(\s*(deps|ports)\s*:\s*([A-Za-z0-9_]+)\s*\)/g)) {
        const name = m[1];
        const typeName = m[3];
        if (!/(Deps|Ports)$/.test(typeName)) continue; // Dict / Record / 共享 ctx 不是契约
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

/** 取一段代码里某个工厂的全部「对象字面量实参」调用点。 */
function callSitesOf(panelCode, factoryName) {
    const sites = [];
    const re = new RegExp('\\b' + factoryName + '\\s*\\(', 'g');
    for (const m of panelCode.matchAll(re)) {
        // `function createXxx(` 和 `function installXxx(` 是声明。
        if (/function\s+$/.test(panelCode.slice(Math.max(0, m.index - 40), m.index))) continue;
        let i = m.index + m[0].length;
        while (i < panelCode.length && /\s/.test(panelCode[i])) i += 1;
        if (panelCode[i] !== '{') continue; // 透传 ctx 等非字面量实参：无从对账
        const line = panelCode.slice(0, m.index).split('\n').length;
        sites.push({line, ...objectKeys(panelCode, i)});
    }
    return sites;
}

test('工厂调用点必须给全 deps 类型声明的必填键（主文件 + 组合工厂）', () => {
    const sources = callSiteFiles().map((file) => ({label: relOf(file), code: strip(readFileSync(file, 'utf8'))}));
    const problems = [];
    let checked = 0;
    let factoriesWithCall = 0;
    for (const file of listAiSources()) {
        for (const factory of collectFactories(file)) {
            let sites = 0;
            for (const src of sources) {
                for (const site of callSitesOf(src.code, factory.name)) {
                    sites += 1;
                    checked += 1;
                    const missing = factory.keys.filter((key) => !factory.optional.has(key) && !site.keys.includes(key));
                    if (missing.length) {
                        problems.push(factory.name + '（' + src.label + ':' + site.line + '，契约 ' + factory.typeName + '）缺必填键：'
                            + missing.join(', ') + '  ← 检查是否拼错或漏传');
                    }
                }
            }
            if (sites) factoriesWithCall += 1;
        }
    }
    assert.deepEqual(problems, [], '工厂调用点与 deps 契约不一致：\n' + problems.join('\n'));
    // 诊断走 stderr（测试路径不许往 stdout 写纯文本，见 AGENTS.md「错误处理」）
    process.stderr.write('[deps-contract] 核对 ' + checked + ' 个调用点 / ' + factoriesWithCall + ' 个契约工厂'
        + '（扫描 ' + sources.length + ' 个文件）\n');
    assert.ok(checked >= MIN_CHECKED,
        '只核对了 ' + checked + ' 个调用点（下限 ' + MIN_CHECKED + '）：deps 契约守卫退化成空转了'
        + '（正则漂移、目录改名，或调用点被搬到了扫描范围外）——修扫描，不要下调下限。');
    assert.ok(factoriesWithCall >= 40,
        '只找到 ' + factoriesWithCall + ' 个被构造的契约工厂，低于预期（40）：同样说明扫描坏了。');
});

test('查看窗在扫描范围，缺 backend 会被判定为缺必填键', () => {
    const file = join(SRC, 'shell', 'windows', 'entries', 'light-view-window.ts');
    assert.ok(callSiteFiles().includes(file));
    const view = collectFactories(join(SRC, 'editor', 'views', 'light-view.ts')).find(f => f.name === 'createLightView');
    assert.ok(view && view.keys.includes('backend') && !view.optional.has('backend'));
    const code = strip(readFileSync(file, 'utf8'));
    const [site] = callSitesOf(code, 'createLightView');
    assert.ok(site.keys.includes('backend'));
    const [broken] = callSitesOf(code.replace('createLightView({backend,', 'createLightView({'), 'createLightView');
    assert.ok(!broken.keys.includes('backend'));
});

test('main.ts 必须给全标题栏窗口按钮的安装依赖', () => {
    const name = 'installTitlebarWindowControls';
    const file = join(SRC, 'shell', 'titlebar', 'window-controls.ts');
    const contract = collectFactories(file).find((factory) => factory.name === name);
    assert.ok(contract, '标题栏窗口按钮应声明可核对的安装契约');

    const main = strip(readFileSync(join(SRC, 'main.ts'), 'utf8'));
    const sites = callSitesOf(main, name);
    assert.equal(sites.length, 1, '组合根应显式安装一次标题栏窗口按钮');
    const missing = contract.keys.filter((key) => !contract.optional.has(key) && !sites[0].keys.includes(key));
    assert.deepEqual(missing, [], '标题栏窗口按钮缺必填安装依赖');
});

// ── 第二层：bundle 透传必须用展开形式 ────────────────────────────────────────────────
// 缘起（审查实测，两处 P0）：只读工具 bundle 的 deps 在宿主侧写成固定参数箭头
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

/** 从 `{` 起按花括号配对取整段 deps 字面量（B7 后工厂里写 `} as any),`，不能靠找 `})`）。 */
function objectBody(code, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < code.length; i += 1) {
        if (code[i] === '{') depth += 1;
        else if (code[i] === '}') {
            depth -= 1;
            if (depth === 0) return code.slice(openIdx, i + 1);
        }
    }
    return code.slice(openIdx);
}

test('bundle 工厂的 deps 必须展开透传（固定参数箭头会静默丢实参）', () => {
    // B7：read-bundle 的接线从 ai-panel.ts 搬进 compose/tools-factory.ts。
    // 主文件 + 工厂一起扫——只扫主文件会让它整片逃过对账（与第一层同款口径）。
    const sources = callSiteFiles().map((f) => ({label: relOf(f), code: strip(readFileSync(f, 'utf8'))}));
    const problems = [];
    let checked = 0;
    for (const {factory, module} of BUNDLE_FACTORY_CALLS) {
        let found = false;
        for (const src of sources) {
            const at = src.code.indexOf(factory + '(');
            if (at < 0) continue;
            found = true;
            const i = src.code.indexOf('{', at);
            const body = objectBody(src.code, i);
            for (const m of body.matchAll(/^\s{8,}([A-Za-z_$][\w$]*):\s*(.+?),?$/gm)) {
                const key = m[1];
                const rhs = m[2].trim();
                checked += 1;
                // 裸标识符（对象 / 已绑定函数）直传：形状由调用点负责，不在此规则内
                if (/^[A-Za-z_$][\w$]*$/.test(rhs)) continue;
                // B7：工厂是 .ts，`(...args: any[])` 与 JS 侧 `(...args)` 同为展开透传
                if (/^\(\.\.\.args(?:\s*:\s*any\[\])?\)\s*=>\s*[A-Za-z_$][\w$]*\(\.\.\.args\)$/.test(rhs)) continue;
                if (/^\(\)\s*=>\s*[A-Za-z_$][\w$]*\(\)$/.test(rhs)) continue;
                problems.push(src.label + '：' + factory + ' 的 ' + key + ' 用了非展开形式：' + rhs
                    + '（见 ' + module + ' 的实际调用实参个数）');
            }
        }
        assert.ok(found, '找不到 bundle 工厂调用：' + factory + '（扫了主文件 + compose/*.ts）');
    }
    assert.deepEqual(problems, [], 'bundle 透传丢实参：\n' + problems.join('\n'));
    assert.ok(checked >= 10, '只检查到 ' + checked + ' 个 bundle dep，扫描可能失效');
});

// ── 第三层：B35 会话持久化控制器必须被主文件真实构造一次 ──────────────────────────────
// 通用对账已按目录扫到它，这里再钉一遍「构造点在哪、构造几次」：控制器是本批所有
// 读/写/回退策略的唯一入口，一旦它被搬出扫描范围或改成按需惰性构造，通用对账会
// 静默变绿（下限只是下限），而启动期的读盘顺序会悄悄退回旧写口。
test('会话持久化控制器：主文件只构造一次，必填端口逐个到位', () => {
    const file = join(SRC, 'ai', 'session', 'ai-session-persistence.ts');
    const contract = collectFactories(file).find((factory) => factory.name === 'createAISessionPersistence');
    assert.ok(contract, 'ai-session-persistence.ts 应声明可核对的 deps 契约');

    const sites = callSitesOf(strip(readFileSync(PANEL, 'utf8')), contract.name);
    assert.equal(sites.length, 1, '面板应只构造一次持久化控制器（两个实例就是两份策略位）');
    const missing = contract.keys.filter((key) => !contract.optional.has(key) && !sites[0].keys.includes(key));
    assert.deepEqual(missing, [], '控制器调用点缺必填端口：' + missing.join(', '));
    // 三个「只在控制器里做」的分组：磁盘 store、列表注册表、在途保护
    for (const key of ['store', 'registry', 'guard']) {
        assert.ok(sites[0].keys.includes(key), '控制器调用点缺少 ' + key + ' 端口');
    }
});

test('设置页展示绑定：唯一挂载点纳入扫描，缺少保存命令时对账确实失败', () => {
    const dialog = join(AI_DIR, 'settings', 'ai-settings-dialog.ts');
    assert.ok(callSiteFiles().includes(dialog));
    const file = join(AI_DIR, 'settings', 'ai-chat-display-bindings.ts');
    const contract = collectFactories(file).find((f) => f.name === 'installChatDisplayBindings');
    assert.ok(contract);
    const code = strip(readFileSync(dialog, 'utf8'));
    assert.equal(callSitesOf(code, contract.name).length, 1);
    const changed = code.replace('save: (key, value)', 'wrongSave: (key, value)');
    const [broken] = callSitesOf(changed, contract.name);
    assert.deepEqual(contract.keys.filter((key) => !contract.optional.has(key) && !broken.keys.includes(key)), ['save']);
    assert.match(code, /disposeDisplayBindings\?\.\(\);[\s\S]*disposeDisplayBindings = installChatDisplayBindings\(/);
});

// 预测下一句面板工厂（批次 C：三态辅助目标适配在 turn-suggestion 内完成）：
// 调用点在主文件且是对象字面量，generic 对账覆盖 model / sessions / composer 三个必填分组。
test('预测下一句面板工厂：turn-suggestion 的 deps 契约纳入对账（含 helperModelTarget 原始解析）', () => {
    const file = join(AI_DIR, 'panel', 'turn-suggestion.ts');
    const contract = collectFactories(file).find((factory) => factory.name === 'createPanelSuggestion');
    assert.ok(contract, 'turn-suggestion.ts 应声明可核对的 PanelSuggestionDeps 契约');
    for (const key of ['model', 'sessions', 'composer']) {
        assert.ok(contract.keys.includes(key) && !contract.optional.has(key), '缺必填分组：' + key);
    }
    const code = strip(readFileSync(PANEL, 'utf8'));
    const sites = callSitesOf(code, contract.name);
    assert.equal(sites.length, 1, '面板应只装配一次预测建议工厂');
    const missing = contract.keys.filter((key) => !contract.optional.has(key) && !sites[0].keys.includes(key));
    assert.deepEqual(missing, [], '预测建议工厂缺必填分组：' + missing.join(', '));
    assert.match(code, /createPanelSuggestion\(\{\s*model:\s*\{[\s\S]*?helperModelTarget,\s*configForProfile/,
        '原始 helperModelTarget 与 configForProfile 必须在 model 分组里接线');
});
