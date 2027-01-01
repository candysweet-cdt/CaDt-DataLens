// ai-dom-refs.test.ts —— 面板 DOM 引用表的守卫。
//
// 这张表是「宿主读 DOM 的唯一入口」（94 个键、405 处 `el.xxx` 引用）。
// 从 ai-panel.ts:684-779 搬出，**引用点一处没改**——所以唯一的风险是：
// 表里漏一个键 / 键名拼错 → 那处读取变成 undefined，不报错、静默失效。
//
// 三道断言：
//   ① 宿主引用的每个 `el.<键>` 表里都有（漏一个立刻红，这是主要防线）；
//   ② 表里没有宿主完全不用的死键（改名后忘了删旧键）；
//   ③ id 选择器不重复（两个键指向同一节点几乎总是复制粘贴留下的错）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PANEL = stripTypes(read('../../../src/ai/ai-panel.ts'));
const REFS = read('../../../src/ai/panel/ai-dom-refs.ts');

/**
 * 剥注释：守卫要区分「提到」与「用到」。
 * 本次就有真实例子——删掉死代码时把 `el.contextCount` 写进说明性注释，
 * 不剥的话守卫会把注释当引用（boundaries.test.ts 里同样的处理）。
 */
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
}

/** 表里定义的键（`createAIDomRefs` 返回对象的第一层键）。 */
function tableKeys() {
    const start = REFS.indexOf('export function createAIDomRefs');
    assert.notEqual(start, -1, '找不到 createAIDomRefs');
    const body = REFS.slice(start);
    const keys = new Set();
    // 键行形如 `        input: panel.querySelector('#ai-input'),`
    for (const m of body.matchAll(/^\s{8}([a-zA-Z_][a-zA-Z0-9_]*)\s*:/gm)) keys.add(m[1]);
    // 简写属性：`        panel,`（宿主的 el.panel 就是这么来的）
    for (const m of body.matchAll(/^\s{8}([a-zA-Z_][a-zA-Z0-9_]*)\s*,$/gm)) keys.add(m[1]);
    return keys;
}

/** 宿主里真正被读的键（`el.<键>`），注释不算。 */
function usedKeys() {
    const keys = new Set();
    for (const m of stripComments(PANEL).matchAll(/\bel\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) keys.add(m[1]);
    return keys;
}

/** src/ai 下所有 .ts/.js 里以 `el.<键>` 读过的键（宿主 + 经 deps 拿到 el 的下游模块）。 */
function allElRefs() {
    const AI = fileURLToPath(new URL('../../../src/ai/', import.meta.url));
    const keys = new Set();
    const walk = (dir) => {
        for (const name of readdirSync(dir)) {
            const full = join(dir, name);
            if (statSync(full).isDirectory()) { walk(full); continue; }
            if (!/\.(ts|js)$/.test(name)) continue;
            for (const m of stripComments(readFileSync(full, 'utf8')).matchAll(/\bel\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
                keys.add(m[1]);
            }
        }
    };
    walk(AI);
    return keys;
}

test('表里必须有宿主引用到的每一个键（漏一个 = 那处读取变 undefined，不报错）', () => {
    const table = tableKeys();
    const missing = [...usedKeys()].filter((k) => !table.has(k)).sort();
    assert.deepEqual(missing, [],
        '这些键宿主在用、表里没有：' + missing.join(', ') +
        '\n（加键忘了同步 ai-dom-refs.ts，或键名拼写不一致）');
});

test('表里不许有谁都不用的死键（改名后忘了删旧键）', () => {
    const table = tableKeys();
    const used = allElRefs();
    const dead = [...table].filter((k) => k !== 'panel' && !used.has(k)).sort();
    assert.deepEqual(dead, [],
        '这些键在表里但没有任何模块以 el.<键> 读它：' + dead.join(', ') + '\n（改名残留或从未使用）');
});

test('id 选择器不重复：两个键指向同一节点几乎总是复制粘贴的错', () => {
    const seen = new Map();
    const dups = [];
    // 兼顾表内直接查询和用作插入锚点后以简写属性返回的节点（如 moreBtn）。
    const typedSelectors = [...REFS.matchAll(/^\s*(?:const\s+)?(\w+)\s*[:=]\s*(?:panel\.querySelector|required)<(\w+)>\('([^']+)'\)/gm)];
    assert.ok(typedSelectors.length > 80, '不能因查询带泛型或启用必需节点，就跳过重复选择器检查');
    for (const m of typedSelectors) {
        const [, key, , sel] = m;
        if (seen.has(sel)) dups.push(seen.get(sel) + ' 与 ' + key + ' 都指向 ' + sel);
        else seen.set(sel, key);
    }
    assert.deepEqual(dups, [], '重复选择器：' + dups.join('；'));
});

test('DOM 引用声明与实际模板元素标签吻合', () => {
    const html = read('../../../index.html');
    const tags = new Map([...html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g)].map(([, tag, id]) => [id, tag.toLowerCase()]));
    const expected: Record<string, string> = {
        HTMLButtonElement: 'button', HTMLTextAreaElement: 'textarea', HTMLInputElement: 'input',
        HTMLDivElement: 'div', HTMLSpanElement: 'span', HTMLLabelElement: 'label',
        SVGSVGElement: 'svg', SVGCircleElement: 'circle',
    };
    const refs: string[][] = [...REFS.matchAll(/(?:panel\.querySelector|required)<(\w+)>\('#([^']+)'\)/g)];
    // 公共视图持有的输入、统计节点也必须和 index.html 对齐。
    const shared=readFileSync(new URL('../../../src/core/ui/conversation-view.ts',import.meta.url),'utf8');
    for(const [,fn,key] of shared.matchAll(/\b(get|button)\('([a-z-]+)'\)/g)) {
        const type=fn==='button' ? 'HTMLButtonElement' : key==='input' ? 'HTMLTextAreaElement' : 'HTMLElement';
        refs.push(['',type,'ai-'+key]);
    }
    assert.ok(refs.length > 80, '必须覆盖主要的面板 ID 引用');
    for (const [, type, id] of refs) {
        assert.ok(tags.has(id), '#' + id + ' 不在模板里');
        if (type !== 'HTMLElement') assert.equal(tags.get(id), expected[type], '#' + id + ' 的标签和声明不符');
    }
});

test('宿主一行构造、不再就地写 querySelector 表（防止表又在面板里长回来）', () => {
    assert.match(PANEL, /const el = createAIDomRefs\(panel\);/, '宿主应由 createAIDomRefs 构造 el');
    // 面板里若再出现成规模的 el 字面量（连续 5 行 querySelector + 键名），说明表长回去了
    const inline = [...PANEL.matchAll(/^\s{8}[a-zA-Z_][a-zA-Z0-9_]*:\s*panel\.querySelector\(/gm)];
    assert.equal(inline.length, 0,
        'ai-panel.ts 里还有 ' + inline.length + ' 行就地 querySelector 键行（表应只在 ai-dom-refs.ts）');
});

test('键数落在合理区间（防止解析失效后静默变成 0）', () => {
    const table = tableKeys();
    assert.ok(table.size > 80, '解析出的键只有 ' + table.size + ' 个，可能是正则失效了');
    assert.ok(table.size < 120, '键数 ' + table.size + ' 异常增长，确认是否真的加了这么多节点');
});

// ── B30a：设置页节点表 ─────────────────────────────────────────────────────
//
// 同一套风险：键名拼错 → `opt.xxx` 变 undefined（设置页少一个控件，不报错）。
// 表已搬进 ai-dom-refs.ts，这里补上「引用 → 表」的正向断言。

function settingsTableKeys() {
    const start = REFS.indexOf('export function createAISettingsDomRefs');
    assert.notEqual(start, -1, '找不到 createAISettingsDomRefs');
    const end = REFS.indexOf('export function createAIDomRefs');
    const body = REFS.slice(start, end < 0 ? undefined : end);
    const keys = new Set();
    for (const m of body.matchAll(/^\s{8}([a-zA-Z_][a-zA-Z0-9_]*)\s*:/gm)) keys.add(m[1]);
    return keys;
}

test('设置页节点表：宿主与设置页引用的每个 opt.<键> 都在表里', () => {
    const keys = settingsTableKeys();
    assert.ok(keys.size > 140, '设置页节点表只解析出 ' + keys.size + ' 个键，解析口径可能失效');
    const sources = {
        'ai-panel.ts': PANEL,
        'settings/ai-settings-dialog.ts': read('../../../src/ai/settings/ai-settings-dialog.ts'),
        'settings/ai-settings-menus.ts': read('../../../src/ai/settings/ai-settings-menus.ts'),
        'settings/ai-model-settings.ts': read('../../../src/ai/settings/ai-model-settings.ts'),
    };
    const missing = [];
    for (const [name, src] of Object.entries(sources)) {
        for (const m of stripComments(src).matchAll(/\bopt\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
            if (!keys.has(m[1])) missing.push(name + '：opt.' + m[1]);
        }
    }
    assert.deepEqual(missing, [], '这些 opt 键在表里没有对应节点（引用会是 undefined）：\n' + missing.join('\n'));
});

test('设置页节点表：查询范围仍是 document（浮窗里节点不在面板容器内）', () => {
    const start = REFS.indexOf('export function createAISettingsDomRefs');
    const end = REFS.indexOf('export function createAIDomRefs');
    const body = REFS.slice(start, end);
    assert.ok(!/panel\.querySelector/.test(body), '设置页节点不能用 panel.querySelector 查：浮窗宿主拿不到');
    assert.match(body, /document\.getElementById\('ai-opt-model'\)/, '抽查一个真实节点');
});

// ── 工作区上下文注入开关 + 预览接线 ─────────────────────────────────────────
// 时间快照（aiInjectTimeContext）此前无条件注入、设置页也没有开关（用户反馈漏项），
// 预览框则要求「开关行 ↔ AI_INJECT_OPTION_MAP ↔ DOM 表 ↔ index.html」四处对齐：
// 少任何一处，开关点了没反应或预览恒为空，且都不报错。
test('注入开关接线：时间快照开关行、映射、DOM 表与预览框四处对齐', () => {
    const html = read('../../../index.html');
    const constants = read('../../../src/ai/core/ai-constants.ts');
    const dialog = read('../../../src/ai/settings/ai-settings-dialog.ts');
    assert.match(html, /id="ai-opt-inject-time"/, 'index.html 缺时间快照开关行');
    assert.match(html, /id="ai-opt-inject-preview"/, 'index.html 缺注入预览框');
    assert.match(html, /时间快照/, '开关行标题应为「时间快照」');
    assert.match(constants, /injectTimeContext:\s*'aiInjectTimeContext'/, 'AI_INJECT_OPTION_MAP 缺时间快照映射');
    assert.match(REFS, /injectTimeContext:\s*document\.getElementById\('ai-opt-inject-time'\)/, 'DOM 表缺 injectTimeContext');
    assert.match(REFS, /injectPreview:\s*document\.getElementById\('ai-opt-inject-preview'\)/, 'DOM 表缺 injectPreview');
    assert.match(dialog, /refreshInjectPreview\(\)/, '设置页应有预览刷新入口');
    assert.match(dialog, /workspaceContextPreview/, '设置页应经 workspaceContextPreview 取预览文本（真实组装路径）');
});

// 项目与记忆 / 个性化 / 环境变量三张卡的预览框：与工作区框同口径四处对齐，
// 且 AGENTS.md 占位必须走真实组装的 injectionPreview（全文不进预览框）。
test('注入预览接线：三张卡预览框、DOM 表与 injectionPreview 对齐', () => {
    const html = read('../../../index.html');
    const dialog = read('../../../src/ai/settings/ai-settings-dialog.ts');
    for (const id of ['ai-opt-inject-preview-project', 'ai-opt-inject-preview-persona', 'ai-opt-inject-preview-env']) {
        assert.match(html, new RegExp('id="' + id + '"'), 'index.html 缺预览框 ' + id);
    }
    assert.match(REFS, /injectPreviewProject:\s*document\.getElementById\('ai-opt-inject-preview-project'\)/, 'DOM 表缺 injectPreviewProject');
    assert.match(REFS, /injectPreviewPersona:\s*document\.getElementById\('ai-opt-inject-preview-persona'\)/, 'DOM 表缺 injectPreviewPersona');
    assert.match(REFS, /injectPreviewEnv:\s*document\.getElementById\('ai-opt-inject-preview-env'\)/, 'DOM 表缺 injectPreviewEnv');
    assert.match(dialog, /injectionPreview/, '设置页应经 injectionPreview 取三组预览（真实组装路径）');
    assert.match(dialog, /inject-preview-file/, 'AGENTS.md 占位应渲染成可点击打开的文件链接');
});

// 「示例」徽标（2026-12-20）：独立设置窗没有会话、窗口也不绑定工作区，真实预览必然只剩
// 「（未打开工作区）」——预览一律改走示例输入，四张卡各配一个徽标，明确「这不是当前状态」。
// 四处对齐：index.html 徽标节点 ↔ DOM 表 ↔ 设置页渲染 ↔ 面板示例判定（bootState.scope）。
test('注入预览示例徽标接线：四框徽标、DOM 表、渲染与面板示例判定四处对齐', () => {
    const html = read('../../../index.html');
    const dialog = read('../../../src/ai/settings/ai-settings-dialog.ts');
    const panel = read('../../../src/ai/ai-panel.ts');
    for (const id of ['ai-opt-inject-preview-sample', 'ai-opt-inject-preview-project-sample',
        'ai-opt-inject-preview-persona-sample', 'ai-opt-inject-preview-env-sample']) {
        assert.match(html, new RegExp('id="' + id + '"'), 'index.html 缺示例徽标 ' + id);
    }
    assert.match(REFS, /injectPreviewSample:\s*document\.getElementById\('ai-opt-inject-preview-sample'\)/, 'DOM 表缺 injectPreviewSample');
    assert.match(REFS, /injectPreviewProjectSample:\s*document\.getElementById\('ai-opt-inject-preview-project-sample'\)/, 'DOM 表缺 injectPreviewProjectSample');
    assert.match(REFS, /injectPreviewPersonaSample:\s*document\.getElementById\('ai-opt-inject-preview-persona-sample'\)/, 'DOM 表缺 injectPreviewPersonaSample');
    assert.match(REFS, /injectPreviewEnvSample:\s*document\.getElementById\('ai-opt-inject-preview-env-sample'\)/, 'DOM 表缺 injectPreviewEnvSample');
    assert.match(dialog, /renderInjectSampleBadge/, '设置页应渲染示例徽标');
    assert.match(dialog, /workspaceSample/, '设置页应消费三张卡预览的示例标记');
    assert.match(panel, /bootState\.scope === 'settings'/, '面板应按设置窗启动状态判定示例模式');
});
