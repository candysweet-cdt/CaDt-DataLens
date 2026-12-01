// service-boundary.test.mjs：R6「三层角色」的服务边界守卫。
//
// 为什么需要它（2026-12）：core/service.ts 写了「服务之间不互相 get，依赖一律写成显式字段」，
// 但没有任何守卫。现在 Container 只被 main.ts 用、5 个服务是唯一实例，靠自觉还行；
// 一旦域模块多起来，必然有人写 `container.get('ai-session')` 或 `new AISessionService()`
// ——容器立刻退化成全局注册表，服务化的收益归零（状态又有了一堆隐式写点）。
//
// 三条规则（对应 arch-policy.mjs R6）：
//   1. `class *Service` 只许在 src/state/ 声明 —— 服务是「状态的所有者」这一层的产物，
//      写在域目录里会让它和编排层混在一起，谁都能 import 它。
//   2. `new *Service(` 只许在 src/main.ts —— 组合根独占装配权。别处 new 出来的是第二份
//      状态，两份实例各自持有一半写点，比没有服务更难查。
//   3. 服务容器 `.get(` 只许在 src/main.ts —— 域模块拿服务一律走 deps 注入（构造参数），
//      不经容器反查。反查是运行期依赖，静态图上看不见，环与初始化顺序都失控。
//
// 判定「服务容器」的口径：文件 import 了 core/container 才纳入第 3 条检查。
// plugin/plugin-container.ts 有自己的一张 services 表（未 import core/container），
// 属于插件隔离域，天然豁免——不靠白名单，靠 import 关系，避免白名单腐化。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SERVICE_CLASS_DIR, SERVICE_CONSTRUCTOR_FILE} from '../../arch-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', '..', 'src');
const EXTS = ['.ts', '.js', '.tsx', '.mjs'];

function walk(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
            if (!['vendor', 'node_modules'].includes(name)) walk(p, out);
        } else if (EXTS.some((x) => name.endsWith(x)) && !name.endsWith('.test.mjs') && !name.endsWith('.d.ts')) {
            out.push(p);
        }
    }
    return out;
}

const files = walk(SRC).map((abs) => ({
    rel: relative(SRC, abs).split('\\').join('/'),
    src: readFileSync(abs, 'utf8'),
}));

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

// ── 三条件判定谓词 ────────────────────────────────────────────────────────────
// 抽成纯函数是为了可喂样本自检：规则必须「真违规必报、合法写法不报」，
// 只在真实代码上跑绿是不够的——零命中可能是扫描失效，也可能是真的干净。
// 两者必须能区分，否则守卫等于空转（这是 main-file-size-guard 记着的老教训）。

/** R6-1：返回该文件里「位置不对的服务类」列表。 */
export function badServiceClassDecls(rel, src) {
    if (rel.startsWith(SERVICE_CLASS_DIR)) return [];
    const out = [];
    for (const m of src.matchAll(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_]*Service)\b/gm)) {
        out.push({name: m[1], line: lineOf(src, m.index)});
    }
    return out;
}

/** R6-2：返回该文件里「不该在这里 new 的服务实例」列表。 */
export function badServiceInstantiations(rel, src) {
    if (rel === SERVICE_CONSTRUCTOR_FILE) return [];
    const out = [];
    for (const m of src.matchAll(/new\s+([A-Za-z0-9_]*Service)\s*\(/g)) {
        out.push({name: m[1], line: lineOf(src, m.index)});
    }
    return out;
}

/** R6-3：返回该文件里「域模块反查服务容器」的位置列表。 */
export function badContainerLookups(rel, src) {
    if (rel === SERVICE_CONSTRUCTOR_FILE) return [];
    // 只检查真正用了 core/container 的文件：插件容器有自己的 services 表，不算
    if (!/from\s+['"][^'"]*core\/container(\.ts)?['"]/.test(src)) return [];
    const out = [];
    for (const m of src.matchAll(/\b(?:services|container|this\.container|ctx\.container)\.get\s*\(/g)) {
        out.push({call: m[0].trim(), line: lineOf(src, m.index)});
    }
    return out;
}

test('R6-1 服务类只在 state/ 分区声明', () => {
    const problems = [];
    let found = 0;
    for (const f of files) {
        // 统计所有声明（含 state/ 内的合法项），用于自检下限
        for (const _ of f.src.matchAll(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[A-Za-z0-9_]*Service\b/gm)) found += 1;
        for (const bad of badServiceClassDecls(f.rel, f.src)) {
            problems.push(f.rel + ':' + bad.line + ' 声明了 class ' + bad.name
                + '，但服务类只能放在 src/' + SERVICE_CLASS_DIR);
        }
    }
    assert.deepEqual(problems, [], 'R6-1 违规：\n' + problems.join('\n'));
    // 自检：现在 state/ 下应该有 5 个服务；扫描失效时 found 会是 0，那守卫就是空转
    assert.ok(found >= 5, '只找到 ' + found + ' 个 *Service 类（下限 5）：扫描失效了？'
        + '（服务类改名 / state/ 目录改名？）修扫描，不要下调下限。');
    process.stderr.write('[service-boundary] ' + found + ' 个服务类声明，全部在 ' + SERVICE_CLASS_DIR + '\n');
});

test('R6-2 服务实例只由组合根创建', () => {
    const problems = [];
    let found = 0;
    for (const f of files) {
        for (const _ of f.src.matchAll(/new\s+[A-Za-z0-9_]*Service\s*\(/g)) found += 1;
        for (const bad of badServiceInstantiations(f.rel, f.src)) {
            problems.push(f.rel + ':' + bad.line + ' 直接 new ' + bad.name + '()，'
                + '但服务实例只能由 src/' + SERVICE_CONSTRUCTOR_FILE + ' 装配（别处 new 会造出第二份状态）');
        }
    }
    assert.deepEqual(problems, [], 'R6-2 违规：\n' + problems.join('\n'));
    assert.ok(found >= 5, '只找到 ' + found + ' 处 new *Service(（下限 5）：扫描失效了？');
});

test('R6-3 服务容器只能由组合根反查，域模块走构造注入', () => {
    const problems = [];
    let checked = 0;
    for (const f of files) {
        if (/from\s+['"][^'"]*core\/container(\.ts)?['"]/.test(f.src)) checked += 1;
        for (const bad of badContainerLookups(f.rel, f.src)) {
            problems.push(f.rel + ':' + bad.line + ' 反查服务容器（' + bad.call + '）：'
                + '域模块拿服务一律经 deps/构造参数注入，不经容器反查');
        }
    }
    assert.deepEqual(problems, [], 'R6-3 违规：\n' + problems.join('\n'));
    assert.ok(checked >= 1, '没有任何文件 import core/container：R6-3 的判定口径失效了'
        + '（容器路径改了？），修扫描而不是删规则。');
});

// 样本自检（2026-12）：三条规则都喂一组合法 / 违规样本。
// 合法样本抄的是「第 0 刀要写的 AIConfigService」的真实形状——如果规则会拦住它，
// 说明规范要求的东西自相矛盾，必须当场改规则而不是改样本。
test('R6 判定谓词自检：合法服务写法全过，三类违规全报', () => {
    const svcFile = [
        "import {Container} from '../core/container.ts';",
        'export class AIConfigService {',
        '    readonly id = "ai-config";',
        '    private readonly configs = new Map<string, unknown>();',
        '    constructor(private readonly container: Container) {}',
        '    dispose() { this.configs.clear(); }',
        '}',
    ].join('\n');
    const ctorFile = [
        "import {Container} from './core/container.ts';",
        "import {AIConfigService} from './state/ai-config-service.ts';",
        'const services = new Container();',
        "services.register({id: 'ai-config', create: (c) => new AIConfigService(c.container)});",
        "const aiCfg = services.get('ai-config');",
    ].join('\n');
    const domainFile = [
        "import {Container} from '../core/container.ts';",
        'export function createAITools(deps) {',
        '    const cfg = deps.aiConfig;',
        '    return {cfg};',
        '}',
    ].join('\n');

    // 合法：state/ 声明 + main.ts 构造与反查 + 域模块只收注入
    assert.deepEqual(badServiceClassDecls('state/ai-config-service.ts', svcFile), []);
    assert.deepEqual(badServiceInstantiations('main.ts', ctorFile), []);
    assert.deepEqual(badContainerLookups('main.ts', ctorFile), []);
    assert.deepEqual(badServiceInstantiations('ai/tools/bundles/command-bundle.ts', domainFile), []);
    assert.deepEqual(badContainerLookups('ai/tools/bundles/command-bundle.ts', domainFile), []);

    // 违规 1：把服务类写进域目录
    assert.equal(badServiceClassDecls('ai/tools/command-bundle.ts', svcFile).length, 1);
    // 违规 2：域模块自己 new 服务
    const badDomainNew = domainFile + '\nconst svc = new AIConfigService(null);\n';
    assert.equal(badServiceInstantiations('ai/tools/command-bundle.ts', badDomainNew).length, 1);
    // 违规 3：域模块反查容器
    const badDomainGet = domainFile + "\nconst svc = services.get('ai-config');\n";
    assert.equal(badContainerLookups('ai/tools/command-bundle.ts', badDomainGet).length, 1);
    // 不算违规：没 import core/container 的文件（插件容器有自己的表）
    const pluginCtor = "const services = new Map();\nconst x = services.get('a');\n";
    assert.deepEqual(badContainerLookups('plugin/plugin-container.ts', pluginCtor), []);
});

// R7 不配「getter 是活引用还是快照」的守卫（arch-policy.mjs R7 已写明理由）：那要判运行时行为，
// 静态扫描判不出。这里只钉住 deps 里**能机械判定**的那一类：调用点传了内联 new Map/Set。
// 类型侧的同类约束由 deps-container-guard.test.mjs 覆盖，此处只兜「对象字面量实参」的盲区。
//
// 口径必须用**调用点**而不是「向上找 Deps = {」：函数签名里的
// `createAIBackingWorkspace(deps: AIBackingWorkspaceDeps)` 和模块自己的
// `type ...Deps = {...}` 都会被后者误判（实测 ai-backing-workspace.ts:20-22 的
// cache/inflight/retryAt 是模块自己持有的状态，不是 deps 实参）。
//
// 且只能查**真 deps 工厂**：`createCheckbox({...})` 这类 UI 工厂的参数是配置对象，
// 里面的 new Set() 是控件内部状态，不是状态所有权转移（实测 settings-pane-plan-cleanup.ts:89-90）。
// 判定「真 deps 工厂」沿用 ai-panel-deps-contract.test.mjs 的口径：
// 源码里有 `export function createXxx(deps: XxxDeps)` 的声明。
const DEP_FACTORY_DECL = /export function (create[A-Za-z0-9_]+)\s*\(\s*deps\s*:\s*([A-Za-z0-9_]+Deps)\s*\)/g;
const DEP_CALL = /\b(create[A-Za-z0-9_]+)\s*\(\s*\{/g;

/** 全仓扫出「签名是 createXxx(deps: XxxDeps)」的工厂名。 */
function collectDepsFactories() {
    const names = new Set();
    for (const f of files) {
        for (const m of f.src.matchAll(DEP_FACTORY_DECL)) names.add(m[1]);
    }
    return names;
}

/** 从 `{` 起配对，返回区间 [open, close]。 */
function matchBrace(code, open) {
    let depth = 0;
    for (let i = open; i < code.length; i += 1) {
        const c = code[i];
        if (c === '{') depth += 1;
        else if (c === '}') { depth -= 1; if (depth === 0) return i; }
    }
    return -1;
}

/** 找出源码里所有「deps 字面量实参里内联可变容器」的位置。depsFactories 为空则查全部 create*。 */
export function findInlineContainersInDeps(code, depsFactories) {
    const hits = [];
    for (const m of code.matchAll(DEP_CALL)) {
        // 声明（function createXxx(）不是调用点
        if (/function\s+$/.test(code.slice(Math.max(0, m.index - 40), m.index))) continue;
        if (depsFactories && depsFactories.size && !depsFactories.has(m[1])) continue;
        const open = m.index + m[0].length - 1;
        const close = matchBrace(code, open);
        if (close < 0) continue;
        const body = code.slice(open, close + 1);
        for (const c of body.matchAll(/new\s+(Map|Set|WeakMap|WeakSet)\s*\(/g)) {
            hits.push({factory: m[1], kind: c[1], offset: open + c.index, index: m.index});
        }
    }
    return hits;
}

const DEPS_FACTORIES = collectDepsFactories();

test('R7 域模块的 deps 对象字面量里不得内联可变容器', () => {
    const problems = [];
    for (const f of files) {
        for (const hit of findInlineContainersInDeps(f.src, DEPS_FACTORIES)) {
            problems.push(f.rel + ':' + lineOf(f.src, hit.offset) + ' 给 ' + hit.factory
                + ' 传了内联 new ' + hit.kind + '()：把可变容器交给模块等于转移状态所有权'
                + '（见 deps-container-guard.test.mjs 的文件头说明）');
        }
    }
    assert.deepEqual(problems, [], 'R7 违规：\n' + problems.join('\n'));
    // 自检：真 deps 工厂扫不出几个说明口径失效（不是「刚好干净」）
    assert.ok(DEPS_FACTORIES.size >= 20,
        '只识别出 ' + DEPS_FACTORIES.size + ' 个 deps 工厂（下限 20）：口径失效了？');
    process.stderr.write('[service-boundary] R7 检查了 ' + DEPS_FACTORIES.size + ' 个 deps 工厂的调用点\n');
});

// 双向自检：扫描必须「真违规必报、模块自持状态与 UI 工厂参数不报」。
// 只在真实代码上跑 0 命中是不够的——0 命中可能是扫描失效，也可能是真的干净，
// 这两者必须能区分开，否则守卫等于空转。
test('R7 扫描口径自检：能抓到真违规，不误报模块自持状态与 UI 工厂参数', () => {
    const factories = new Set(['createXxx']);
    const bad = 'const mod = createXxx({\n  cache: new Map(),\n  icon: iconSvg("a"),\n});\n';
    const ok = 'export function createYyy(deps: YyyDeps) {\n  const cache = new Map();\n  return cache;\n}\n';
    const decl = 'type MyDeps = {\n  backend: () => void;\n};\n';
    const ui = 'const box = createCheckbox({\n  items: new Set(),\n});\n';

    assert.equal(findInlineContainersInDeps(bad, factories).length, 1, '扫描抓不到 deps 实参里的内联容器');
    assert.equal(findInlineContainersInDeps(bad, factories)[0].factory, 'createXxx');
    assert.equal(findInlineContainersInDeps(ok, factories).length, 0, '把模块自持状态误报成了 deps 实参');
    assert.equal(findInlineContainersInDeps(decl, factories).length, 0, '把类型声明误报成了 deps 实参');
    assert.equal(findInlineContainersInDeps(ui, factories).length, 0, '把 UI 工厂的配置参数误报成了 deps');
});
