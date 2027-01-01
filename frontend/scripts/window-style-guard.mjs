// window-style-guard.mjs：独立窗口的「公共组件样式依赖」守卫。
//
// 起因（2026-12-21 独立窗口样式回归修复）：窗口拆分后，每个独立窗口只引自己的
// styles/windows/*.css，而公共组件的底子（.dlg-btn / .dlg-input / .dialog /
// .set-select* …）原先散落在 app.css、settings.css、overlay.css 里——那些文件只有
// 主窗口引。结果独立窗口里的 createButton / createInput / createModal 造出的控件
// 落回浏览器原生外观，与主窗口不一致。
//
// 本模块给出三条可机检的约定：
//   ① 组件底子单一来源：components/ 下的类不得在别处再有一份基础定义；
//   ② 窗口依赖：窗口用到哪个公共组件工厂，就必须加载对应的组件样式；
//   ③ 组件粒度：窗口按需引组件族，不允许因为「要一个按钮」而拖进整套 UI 样式。
//
// 测试（test/core/window-component-style.test.ts）与构建期守卫
// （scripts/window-entries.mjs 的 guardWindowEntries）共用本模块，口径只有一处。

import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FRONTEND_ROOT = resolve(HERE, '..');
export const SRC = join(FRONTEND_ROOT, 'src');
export const COMPONENT_DIR = join(SRC, 'styles', 'components');

/** 组件样式族 → 组件文件（相对 src/，斜杠分隔）。 */
export const COMPONENT_FILES = [
    'styles/components/buttons.css',
    'styles/components/inputs.css',
    'styles/components/select.css',
    'styles/components/dialogs.css',
    'styles/components/overlays.css',
    'styles/components/feedback.css',
];

/**
 * 公共组件工厂 → 必须加载的组件样式族。
 * 口径：工厂造出的 DOM 带什么类，那个类就必须有底子——否则控件退化成浏览器原生外观。
 */
export const FACTORY_STYLES = {
    createButton: ['styles/components/buttons.css'],
    createIconButton: ['styles/components/buttons.css'],
    createMarkerButton: ['styles/components/buttons.css'],
    createSegmentedControl: ['styles/components/buttons.css'],
    createBlockToolbar: ['styles/components/buttons.css'],
    createInput: ['styles/components/inputs.css'],
    createTextarea: ['styles/components/inputs.css'],
    createNumber: ['styles/components/inputs.css'],
    createSlider: ['styles/components/inputs.css'],
    createPathInput: ['styles/components/inputs.css'],
    createCheckbox: ['styles/components/inputs.css'],
    createSwitch: ['styles/components/inputs.css'],
    createComboSelect: ['styles/components/inputs.css'],
    createSelect: ['styles/components/inputs.css', 'styles/components/select.css'],
    createMultiSelect: ['styles/components/select.css'],
    createModal: ['styles/components/dialogs.css'],
    openModal: ['styles/components/dialogs.css'],
    openActionMenu: ['styles/components/overlays.css'],
    createContextMenu: ['styles/components/overlays.css'],
    installTooltip: ['styles/components/overlays.css'],
    createProgressBar: ['styles/components/feedback.css'],
    renderEmptyState: ['styles/components/feedback.css'],
    createBadge: ['styles/components/feedback.css'],
};

/** 独立窗口入口：HTML → TS 入口（与 vite.config.js 的 windowEntries 对齐）。 */
export const WINDOW_ENTRIES = [
    {html: 'preview.html', entry: 'shell/windows/entries/preview-window.ts', name: '实时预览'},
    {html: 'diff.html', entry: 'shell/windows/entries/diff-window.ts', name: '文件对比'},
    {html: 'debug-console.html', entry: 'shell/windows/entries/debug-console-window.ts', name: '调试控制台'},
    {html: 'terminal.html', entry: 'shell/windows/entries/terminal-window.ts', name: '终端'},
    {html: 'monitor.html', entry: 'monitor-window.ts', name: '会话监控'},
    {html: 'memo.html', entry: 'bridge/memo/memo-window.ts', name: '便签'},
    {html: 'light-view.html', entry: 'shell/windows/entries/light-view-window.ts', name: '轻量查看'},
    {html: 'capture.html', entry: 'shell/windows/entries/capture-window.ts', name: '截图'},
    {html: 'pin.html', entry: 'shell/windows/entries/pin-window.ts', name: '贴图'},
    {html: 'ocr.html', entry: 'shell/windows/entries/ocr-window.ts', name: '文字识别'},
    {html: 'settings-standalone.html', entry: 'shell/windows/entries/settings-window.ts', name: '独立设置'},
];

/** 相对 src/ 的路径写法（统一斜杠）。 */
export function relSrc(abs) {
    return relative(SRC, abs).split(sep).join('/');
}

/** 解析一个相对 import 的落点：原样 → +.ts → +.js → /index.ts。 */
function resolveImport(fromFile, spec) {
    if (!spec.startsWith('.')) return null; // 别名与第三方包不追（窗口入口不许有）
    const base = resolve(dirname(fromFile), spec);
    const candidates = [base, base + '.ts', base + '.js', base + '.mjs', base + '.d.ts', join(base, 'index.ts'), join(base, 'index.js')];
    for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        try {
            if (statSync(candidate).isFile()) return candidate;
        } catch (e) { /* 继续试下一个 */ }
    }
    return null;
}

/** 抽一个源文件里的 import 说明符（静态 import / export from / 动态 import）。 */
export function importSpecifiers(code) {
    const specs = [];
    const re = /(?:^|[\s;])(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(code))) specs.push(m[1]);
    const dyn = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = dyn.exec(code))) specs.push(m[1]);
    return specs;
}

/**
 * 窗口的模块图。
 * @param {string} entryFile 绝对路径
 * @returns {{ts: string[], css: string[], unresolved: string[]}}
 */
export function windowModuleGraph(entryFile) {
    const ts = new Set();
    const css = new Set();
    const unresolved = [];
    const queue = [entryFile];
    while (queue.length) {
        const file = queue.shift();
        if (ts.has(file) || css.has(file)) continue;
        if (file.endsWith('.css')) { css.add(file); continue; }
        ts.add(file);
        let code = '';
        try { code = readFileSync(file, 'utf8'); } catch (e) { unresolved.push(relSrc(file)); continue; }
        for (const spec of importSpecifiers(code)) {
            const target = resolveImport(file, spec);
            if (!target) { if (spec.startsWith('.')) unresolved.push(spec); continue; }
            queue.push(target);
        }
    }
    return {ts: [...ts], css: [...css], unresolved};
}

/** CSS 文件里的 @import（相对该 CSS 文件）。 */
export function cssImports(cssFile) {
    const code = readFileSync(cssFile, 'utf8');
    const specs = [];
    const re = /@import\s+(?:url\()?['"]([^'"]+)['"]\)?\s*;/g;
    let m;
    while ((m = re.exec(code))) specs.push(m[1]);
    return specs;
}

/** CSS 闭包：入口 CSS 加上它递归 @import 的 CSS。 */
export function cssClosure(cssFiles) {
    const seen = new Set();
    const queue = [...cssFiles];
    while (queue.length) {
        const file = queue.shift();
        if (seen.has(file)) continue;
        seen.add(file);
        for (const spec of cssImports(file)) {
            const target = resolveImport(file, spec);
            if (target && target.endsWith('.css')) queue.push(target);
        }
    }
    return [...seen];
}

/** 顶层规则扫描：返回 [{selector, body, file}]（跳过注释与 @media/@keyframes 内部）。 */
export function topLevelRules(cssFiles) {
    const rules = [];
    for (const file of cssFiles) {
        const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ');
        let i = 0;
        let depth = 0;
        let buffer = '';
        let selector = '';
        let inAtRule = false;
        while (i < code.length) {
            const ch = code[i];
            if (ch === '{') {
                if (depth === 0) {
                    selector = buffer.trim();
                    buffer = '';
                    inAtRule = selector.startsWith('@');
                } else {
                    buffer += ch;
                }
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    if (!inAtRule) rules.push({selector, body: buffer, file});
                    buffer = '';
                    selector = '';
                } else {
                    buffer += ch;
                }
            } else {
                buffer += ch;
            }
            i++;
        }
    }
    return rules;
}

/** 声明块里的属性名集合（忽略自定义属性与注释）。 */
export function declarationProps(body) {
    const props = new Set();
    for (const chunk of body.split(';')) {
        const m = chunk.trim().match(/^([a-zA-Z-]+)\s*:/);
        if (m && !m[1].startsWith('--')) props.add(m[1].toLowerCase());
    }
    return props;
}

/** 一个选择器里出现的类名。 */
export function classesIn(selector) {
    const out = [];
    const re = /\.([A-Za-z_][\w-]*)/g;
    let m;
    while ((m = re.exec(selector))) out.push(m[1]);
    return out;
}

/**
 * 判断某条顶层规则是不是「某个类的基础定义」——选择器里只有这一个类
 * （可带伪类 / 伪元素 / 组合元素），没有别的作用域限定。
 */
export function isBareClassDefinition(selector, cls) {
    const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        // 去掉伪类 / 伪元素 / 属性选择器后，只剩「.cls」本身才算基础定义。
        // 「.cls 元素」「.cls .x」「.cls.x」都不是基础定义——那是作用域覆盖或变体。
        const bare = part.replace(/::?[A-Za-z-]+(\([^)]*\))?/g, '').replace(/\[[^\]]*\]/g, '').trim();
        if (bare === '.' + cls) return true;
    }
    return false;
}

/**
 * 组件目录里「有基础定义」的类（按文件归组）。
 * 只有在组件文件里作为基础定义出现的类才算组件底子的一部分——
 * 变体后缀（.dlg-btn.primary 的 primary）与状态类不进这张表。
 * @returns {Map<string, Map<string, {props: Set<string>, selector: string}>>}
 */
export function componentClassMap() {
    const map = new Map();
    for (const rel of COMPONENT_FILES) {
        const file = join(SRC, rel);
        const classes = new Map();
        for (const rule of topLevelRules([file])) {
            for (const cls of classesIn(rule.selector)) {
                if (!isBareClassDefinition(rule.selector, cls)) continue;
                if (classes.has(cls)) continue;
                classes.set(cls, {props: declarationProps(rule.body), selector: rule.selector});
            }
        }
        map.set(rel, classes);
    }
    return map;
}

/**
 * 组件底子的「双份真源」检查。
 *
 * 判定口径：同一个类在组件文件与业务文件里都有**基础定义**，且两处设置了
 * **同一属性**——这就是真正的双份真源（改一处只改到「输的那份」，静默不生效）。
 * 只设了不同属性（例如业务侧补一条 margin-left 定位）不算重复，是合法的增量覆盖。
 *
 * @returns {{file: string, cls: string, component: string, props: string[], componentSelector: string, businessSelector: string}[]}
 */
export function duplicateComponentDefinitions() {
    const map = componentClassMap();
    const owned = new Map();
    for (const [rel, classes] of map) {
        for (const [cls, info] of classes) owned.set(cls, {rel, ...info});
    }
    const violations = [];
    for (const file of businessCssFiles()) {
        for (const rule of topLevelRules([file])) {
            for (const cls of classesIn(rule.selector)) {
                const origin = owned.get(cls);
                if (!origin) continue;
                if (!isBareClassDefinition(rule.selector, cls)) continue;
                if (isExempted(relSrc(file), cls)) continue;
                const props = declarationProps(rule.body);
                const shared = [...props].filter((p) => origin.props.has(p)).sort();
                if (!shared.length) continue;
                const key = file + '|' + cls + '|' + shared.join(',');
                if (violations.some((v) => v.key === key)) continue;
                violations.push({
                    key,
                    file: relSrc(file),
                    cls,
                    component: origin.rel,
                    props: shared,
                    componentSelector: origin.selector.replace(/\s+/g, ' '),
                    businessSelector: rule.selector.replace(/\s+/g, ' '),
                });
            }
        }
    }
    return violations;
}

/**
 * 有意保留自有视觉、不跟公共组件走同一份底子的文件。
 * 每条都要写明理由——豁免本身也是一条会被 review 的记录。
 */
export const STYLE_EXEMPTIONS = [
    {
        file: 'editor/light/light-edit.css',
        classes: ['dialog', 'modal-mask', 'dialog-body', 'dialog-footer'],
        reason: '轻量编辑窗是无边框沉浸式自有外壳（独立入口 light-edit.html，不引公共组件样式）',
    },
];

/** 业务 CSS 文件清单（components/ 之外）。 */
export function businessCssFiles() {
    const out = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, {withFileTypes: true})) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.css')) out.push(full);
        }
    };
    walk(join(SRC, 'styles'));
    walk(join(SRC, 'core', 'ui'));
    walk(join(SRC, 'editor', 'light'));
    return out.filter(file => !file.startsWith(COMPONENT_DIR + sep));
}

/** 某文件某类是否在豁免清单里。 */
export function isExempted(relFile, cls) {
    return STYLE_EXEMPTIONS.some((e) => e.file === relFile && e.classes.includes(cls));
}

/**
 * 每个独立窗口需要的公共组件族，以及「为什么需要」的证据。
 *
 * 证据 = 窗口模块图里的某个文件确实调用了对应工厂（factory）。
 * 清单与代码互锁：
 *   · 少声明 → 该窗口用到的组件底子没加载（就是 2026-12-21 这次回归本身）；
 *   · 多声明 → 清单过期，测试会红。
 * 粒度口径：只列窗口**真的会用**的族；不因为「顺手」把整套组件拖进来。
 */
export const WINDOW_STYLE_REQUIREMENTS = [
    {
        // 轻量编辑窗：无边框沉浸式自有外壳（styles/editor/light/light-edit.css），
        // 不用任何公共组件工厂，因此不加载组件族——但清单必须登记它，
        // 否则「它以后悄悄用了一个组件」就没人拦。
        html: 'light-edit.html',
        entry: 'shell/titlebar/light-edit-window.ts',
        families: [],
        evidence: [],
    },
    {
        html: 'preview.html',
        entry: 'shell/windows/entries/preview-window.ts',
        families: ['styles/components/buttons.css'],
        evidence: [{file: 'shell/windows/entries/read-only.ts', factory: 'createButton'}],
    },
    {
        html: 'diff.html',
        entry: 'shell/windows/entries/diff-window.ts',
        families: ['styles/components/buttons.css'],
        evidence: [{file: 'shell/windows/entries/read-only.ts', factory: 'createButton'}],
    },
    {
        html: 'light-view.html',
        entry: 'shell/windows/entries/light-view-window.ts',
        families: ['styles/components/buttons.css'],
        evidence: [{file: 'shell/windows/entries/read-only.ts', factory: 'createButton'}],
    },
    {
        html: 'debug-console.html',
        entry: 'shell/windows/entries/debug-console-window.ts',
        families: ['styles/components/buttons.css', 'styles/components/overlays.css'],
        evidence: [
            {file: 'shell/windows/entries/read-only.ts', factory: 'createButton'},
            {file: 'shell/windows/entries/debug-console-window.ts', factory: 'openActionMenu'},
        ],
    },
    {
        html: 'terminal.html',
        entry: 'shell/windows/entries/terminal-window.ts',
        families: ['styles/components/buttons.css', 'styles/components/dialogs.css', 'styles/components/overlays.css'],
        evidence: [
            {file: 'shell/windows/entries/read-only.ts', factory: 'createButton'},
            {file: 'shell/windows/entries/terminal-window.ts', factory: 'createModal'},
            {file: 'shell/windows/entries/terminal-window.ts', factory: 'openActionMenu'},
        ],
    },
    {
        html: 'monitor.html',
        entry: 'monitor-window.ts',
        families: ['styles/components/buttons.css'],
        evidence: [
            {file: 'shell/windows/entries/read-only.ts', factory: 'createButton'},
            {file: 'ai/agent/ai-monitor-view.ts', factory: 'createIconButton'},
        ],
    },
    {
        // 截图遮罩：工具条图标钮走 buttons；二级菜单里的粗细 / 大小 / 强度滑杆是 createSlider，走 inputs。
        html: 'capture.html',
        entry: 'shell/windows/entries/capture-window.ts',
        families: ['styles/components/buttons.css', 'styles/components/inputs.css'],
        evidence: [
            {file: 'shell/windows/entries/read-only.ts', factory: 'createButton'},
            {file: 'capture/toolbar/capture-toolbar.ts', factory: 'createIconButton'},
            {file: 'capture/toolbar/capture-toolbar.ts', factory: 'createSlider'},
        ],
    },
    {
        // 钉在桌面的贴图：右键菜单的文字钮 + 失败页的「关闭」钮。
        html: 'pin.html',
        entry: 'shell/windows/entries/pin-window.ts',
        families: ['styles/components/buttons.css'],
        evidence: [
            {file: 'shell/windows/entries/read-only.ts', factory: 'createButton'},
            {file: 'capture/pin/capture-pin.ts', factory: 'createButton'},
        ],
    },
    {
        // 截图文字识别的结果窗：顶栏的文字钮（复制 / 保存 / 关闭）+ 失败页的「关闭」钮 + 可编辑的文本框。
        html: 'ocr.html',
        entry: 'shell/windows/entries/ocr-window.ts',
        families: ['styles/components/buttons.css', 'styles/components/inputs.css'],
        evidence: [
            {file: 'shell/windows/entries/read-only.ts', factory: 'createButton'},
            {file: 'capture/ocr/capture-ocr-result.ts', factory: 'createButton'},
            {file: 'capture/ocr/capture-ocr-result.ts', factory: 'createTextarea'},
        ],
    },
    {
        html: 'memo.html',
        entry: 'bridge/memo/memo-window.ts',
        families: [
            'styles/components/buttons.css',
            'styles/components/inputs.css',
            'styles/components/dialogs.css',
            'styles/components/overlays.css',
        ],
        evidence: [
            {file: 'bridge/memo/memo-window.ts', factory: 'createButton'},
            {file: 'bridge/memo/bridge-memo-view.ts', factory: 'createInput'},
            {file: 'bridge/memo/memo-window.ts', factory: 'createModal'},
            {file: 'core/ui/window-context-menu.ts', factory: 'createContextMenu'},
        ],
    },
    {
        html: 'settings-standalone.html',
        entry: 'shell/windows/entries/settings-window.ts',
        families: [
            'styles/components/buttons.css',
            'styles/components/inputs.css',
            'styles/components/select.css',
            'styles/components/dialogs.css',
            'styles/components/overlays.css',
            'styles/components/feedback.css',
        ],
        evidence: [
            {file: 'shell/windows/entries/settings-window.ts', factory: 'createButton'},
            {file: 'settings/panes/settings-pane-envvars.ts', factory: 'createInput'},
            {file: 'settings/panes/settings-pane-lifecycle.ts', factory: 'createSelect'},
            {file: 'shell/windows/entries/settings-window.ts', factory: 'openModal'},
            {file: 'shell/windows/entries/settings-window.ts', factory: 'installTooltip'},
            {file: 'core/ui-kit.ts', factory: 'createBadge'},
        ],
    },
];

/**
 * 窗口级豁免：整个窗口有意保留自有视觉层，不跟公共组件走同一份底子。
 * 每条都要写明理由——豁免本身也是一条会被 review 的记录。
 */
export const WINDOW_STYLE_EXEMPTIONS = [
    {
        html: 'light-edit.html',
        reason: '轻量编辑窗是无边框沉浸式自有视觉层：styles/editor/light/light-edit.css 自带按钮规格与对话框外壳规格，整窗统一在那一套观感里。',
    },
];

/** 独立窗口不该拖进来的大型业务样式（主窗口专属）。设置候选窗有显式豁免。 */
export const BIG_BUSINESS_STYLES = [
    'styles/app.css', 'styles/ai.css', 'styles/settings.css', 'styles/overlay.css',
    'styles/terminal.css', 'styles/writing.css', 'styles/onboarding.css', 'styles/theme-light.css',
];

/** 大型业务样式的豁免（每条都要写明理由）。 */
export const BIG_STYLE_EXEMPTIONS = [
    {
        html: 'settings-standalone.html',
        styles: ['styles/app.css', 'styles/settings.css', 'styles/overlay.css', 'styles/theme-light.css'],
        reason: '独立设置候选窗要渲染完整的设置对话框（设置页布局规则住在 app.css / settings.css）',
    },
];
/** 组件工厂的定义文件（core/ui 下 export function / export const 的声明处）。 */
let factoryDefs = null;
/** 工厂别名（public.ts 里 createButton as Button 这种重导出）。 */
let factoryAliases = null;

function buildFactoryIndex() {
    if (factoryDefs) return;
    factoryDefs = new Map();
    factoryAliases = new Map();
    const dir = join(SRC, 'core', 'ui');
    const walk = (d) => {
        for (const entry of readdirSync(d, {withFileTypes: true})) {
            const full = join(d, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
                const code = readFileSync(full, 'utf8');
                for (const factory of Object.keys(FACTORY_STYLES)) {
                    const decl = new RegExp('export\\s+(?:async\\s+)?(?:function|const)\\s+' + factory + '\\b');
                    if (decl.test(code)) factoryDefs.set(factory, full);
                }
            }
        }
    };
    walk(dir);
    // 别名：public.ts 里的 createButton as Button
    const barrel = join(SRC, 'core', 'ui', 'public.ts');
    const code = readFileSync(barrel, 'utf8');
    for (const m of code.matchAll(/\\b([A-Za-z_]\\w*)\\s+as\\s+([A-Za-z_]\\w*)/g)) {
        const original = m[1];
        const alias = m[2];
        if (!FACTORY_STYLES[original]) continue;
        if (!factoryAliases.has(original)) factoryAliases.set(original, new Set());
        factoryAliases.get(original).add(alias);
    }
}

/** 某个工厂在窗口代码里是否被真的调用（而不是只在 barrel 里被重导出）。 */
function factoryCalled(factory, files) {
    buildFactoryIndex();
    const def = factoryDefs.get(factory);
    const names = [factory, ...(factoryAliases.get(factory) || [])];
    const pattern = new RegExp('\\b(' + names.join('|') + ')\\s*\\(');
    for (const file of files) {
        if (def && file === def) continue; // 定义处不算调用
        const code = readFileSync(file, 'utf8');
        if (pattern.test(code)) return true;
    }
    return false;
}
export function checkWindowComponentStyles(entryFile) {
    const graph = windowModuleGraph(entryFile);
    const closure = cssClosure(graph.css);
    const loadedRel = new Set(closure.map(relSrc));
    const used = new Set();
    for (const factory of Object.keys(FACTORY_STYLES)) {
        if (factoryCalled(factory, graph.ts)) used.add(factory);
    }
    const required = new Set();
    for (const factory of used) {
        for (const rel of FACTORY_STYLES[factory]) required.add(rel);
    }
    const missing = [...required].filter(rel => !loadedRel.has(rel)).sort();
    return {
        required: [...required].sort(),
        loaded: [...loadedRel].sort(),
        missing,
        used: [...used].sort(),
        graph,
    };
}

/**
 * 窗口的组件样式依赖核对。
 * @returns {{missing: string[], extra: string[], evidenceMissing: string[], bigStyles: string[], loaded: string[], closure: string[]}}
 */
export function checkWindowStyleRequirements(requirement) {
    const graph = windowModuleGraph(join(SRC, requirement.entry));
    const closure = new Set(cssClosure(graph.css).map(relSrc));
    const missing = requirement.families.filter(family => !closure.has(family));
    const loaded = [...closure].filter(f => f.startsWith('styles/components/'));
    const extra = loaded.filter(f => !requirement.families.includes(f));
    const tsSet = new Set(graph.ts);
    const evidenceMissing = [];
    for (const item of requirement.evidence || []) {
        const file = join(SRC, item.file);
        if (!tsSet.has(file)) { evidenceMissing.push(item.file + '（不在窗口模块图里）'); continue; }
        const code = readFileSync(file, 'utf8');
        if (!new RegExp('\\b' + item.factory + '\\s*\\(').test(code)) {
            evidenceMissing.push(item.file + ' 里没有调用 ' + item.factory);
        }
    }
    const exempt = BIG_STYLE_EXEMPTIONS.find(e => e.html === requirement.html);
    const allowed = new Set(exempt ? exempt.styles : []);
    const bigStyles = [...closure].filter(f => BIG_BUSINESS_STYLES.includes(f) && !allowed.has(f));
    return {missing, extra, evidenceMissing, bigStyles, loaded, closure: [...closure].sort()};
}
