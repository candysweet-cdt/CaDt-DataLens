// p5-settings-participants.test.ts：P5 设置保存参与者与真实控件夹具。
// 覆盖退出集成人移交的其余页面写者（系统集成 / 单文件打开方式 / 开发者模式 / 环境变量 / Run 模板），
// 以及隐藏复用不把失败草稿当已保存的回归守卫。只用合成数据与真 DOM；不碰真实配置、注册表或用户模板。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {inBrowser} from '../_helpers/ui-browser.ts';
import {createSnapshotWriter, settleSnapshotForClose} from '../../src/settings/runtime/standalone-host.ts';

const MODULES = ['./test/_helpers/p5-settings-participants-fixture.ts'];
const STRICT = {strict: true};


test('独立设置候选入口只接设置域：不 import main.ts / bridge-ui / ai-panel，不含 shared-app 正文', () => {
    const entry = readFileSync(new URL('../../src/shell/windows/entries/settings-window.ts', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../../settings-standalone.html', import.meta.url), 'utf8');
    const vite = readFileSync(new URL('../../vite.config.js', import.meta.url), 'utf8');
    const forbidden = ['/main.ts', '/bridge/bridge-ui.ts', '/shell/windows/dom-refs.ts', '/ai/ai-panel.ts'];
    for (const spec of forbidden) {
        assert.ok(!entry.includes("'" + spec + "'"), '候选入口不得直接依赖 ' + spec);
        assert.ok(!entry.includes('"' + spec + '"'), '候选入口不得直接依赖 ' + spec);
    }
    assert.ok(!/from ['"][^'"]*\/ai\//.test(entry), '候选入口不得接入 AI 域模块');
    assert.ok(html.includes('<!-- settings-modal -->'), '候选 HTML 只预留设置对话框族占位');
    assert.ok(!html.includes('shared-app'), '候选 HTML 不得注入 shared-app 整页正文');
    assert.ok(html.includes('src="/src/shell/windows/entries/settings-window.ts"'), '候选 HTML 只加载独立设置入口');
    assert.ok(vite.includes('settingsStandalone: fileURLToPath(new URL(\'./settings-standalone.html\''), '候选入口必须产出独立 HTML');
    assert.ok(vite.includes("name: 'cadt-settings-standalone'"), '候选入口只抽取主题与对话框族');
    assert.ok(!/replace\('<!-- shared-app -->'/.test(vite.split("function settingsStandaloneEntry")[1] || ''), '候选插件不得复用 shared-app 注入');
});

test('打开方式与关闭行为（真控件）：可追踪后端写纳入退出预检', t => {
    const html = '<select id="opt-open-mode"><option value="tab">tab</option><option value="window">window</option></select>'
        + '<select id="opt-close-action"><option value="exit">exit</option><option value="ask">ask</option><option value="tray">tray</option></select>';
    inBrowser(t, MODULES, async ({verifyOpenModeAndCloseActionClose}, check) => {
        await verifyOpenModeAndCloseActionClose(check);
    }, '', html, STRICT);
});

test('系统集成开关（真控件）：在途等待、失败阻止退出、可重试且不重复写', t => {
    inBrowser(t, MODULES, async ({verifyIntegrationClose}, check) => {
        await verifyIntegrationClose(check);
    }, '', '', STRICT);
});

test('单文件打开方式与开发者模式（真控件）：异步后端写纳入退出预检', t => {
    inBrowser(t, MODULES, async ({verifySingleFileLaunchAndDeveloperClose}, check) => {
        await verifySingleFileLaunchAndDeveloperClose(check);
    }, '', '', STRICT);
});

test('环境变量存储方式（真控件）：在途等待、失败可见、重试成功后清除失败态', t => {
    const envHtml = '<div id="dlg-env-editor"><div class="dialog-head"></div><div class="dialog-footer"></div></div>'
        + '<div id="envvar-add-slot"></div><div id="env-opt-value-row"></div>'
        + '<select id="envvar-encrypted"><option value="plain">plain</option><option value="encrypted">encrypted</option></select>'
        + '<div id="envvar-list"></div><div id="envvar-storage-hint"></div>';
    inBrowser(t, MODULES, async ({verifyEnvVarsClose}, check) => {
        await verifyEnvVarsClose(check);
    }, '', envHtml, STRICT);
});

test('Run 模板（真控件）：防抖冲刷只写一次，失败保留原页与修改并可重试', t => {
    const html = '<select id="run-template-lang"></select><input id="run-template-input">';
    inBrowser(t, MODULES, async ({verifyRunTemplateClose}, check) => {
        await verifyRunTemplateClose(check);
    }, '', html, STRICT);
});

test('便签否决后设置解冻且不重复写（真控件 + 审查接线）', t => {
    inBrowser(t, MODULES, async ({verifyMemoVetoThawNoDuplicate}, check) => {
        await verifyMemoVetoThawNoDuplicate(check);
    }, '', '', STRICT);
});


test('Run 模板读写同源：设置侧写 settings.runConfigs，执行侧从同一设置对象解析（不执行模板）', () => {
    const root = '../../src/';
    const read = rel => readFileSync(new URL(root + rel, import.meta.url), 'utf8');
    const pane = read('settings/panes/settings-pane-run.ts');
    const ui = read('terminal/run-ui.ts');
    const run = read('terminal/run.ts');
    const format = read('core/format-settings.ts');
    assert.match(pane, /deps\.settings\.runConfigs\[lang\] = templateInput\.value/);
    assert.match(pane, /setTimeout\(\(\) => \{/);
    assert.match(ui, /deps\.settings\.runConfigs && deps\.settings\.runConfigs\[langId\]/);
    assert.match(ui, /typeof override === 'string' && override\.trim\(\) \? override/);
    assert.match(run, /deps\.templateFor\(recipe\.lang, templateOverride\)/);
    assert.match(format, /runConfigs: \{\},/);
    // 两份读写都只认同一设置键；没有任何第二份存储或 Go 侧副本（设置走 SETTINGS_KEY 快照）。
    const settingsSnap = read('settings/settings-ui.ts');
    assert.ok(settingsSnap.includes('deps.settings.key'), '设置侧落盘走 settings.key 快照');
    assert.ok(!/runConfigs/.test(read('shell/windows/entries/terminal-window.ts') || ''), '执行窗不另存模板副本');
});

test('隐藏复用不把失败草稿当已保存：重读路径先保留失败内存值，成功重试后才广播', () => {
    const src = readFileSync(new URL('../../src/settings/settings-ui.ts', import.meta.url), 'utf8');
    const reload = src.slice(src.indexOf('function reloadSettingsFromDisk'));
    assert.ok(reload.includes("if (snapshotWriter.failed()) { if (snapshotWriter.write()) broadcastSettings(); return; }"),
        '隐藏复用重读必须先处理未成功保存的草稿，不能用旧磁盘值覆盖');
    let diskOk = false;
    let writes = 0;
    let broadcasts = 0;
    const errors: string[] = [];
    const writer = createSnapshotWriter(() => {
        writes++;
        if (!diskOk) throw Error('synthetic denied');
    }, message => errors.push(message));
    assert.equal(writer.write(), false);
    assert.equal(writer.failed(), true);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /设置未保存/);
    diskOk = true;
    assert.equal(writes, 1);
    assert.equal(settleSnapshotForClose(writer, () => broadcasts++), true);
    assert.equal(writes, 2, '重试成功只补一次写');
    assert.equal(broadcasts, 1, '只有真正写入成功后才广播');
    assert.equal(writer.failed(), false);
    assert.equal(settleSnapshotForClose(writer, () => broadcasts++), true);
    assert.equal(writes, 2, '空闲预检不得重复写');
    assert.equal(broadcasts, 1);
});

// 写者台账守卫（P5 Batch 2）：退出预检只接「可恢复写」；破坏性清理不进退出预检、
// 也不得在退出时自动重放。新增参与者必须显式更新本清单（台账同步更新）。
test('退出预检参与者清单：只允许可恢复写，破坏性清理不得登记', () => {
    const allow = new Set([
        'settings-snapshot',        // SETTINGS_KEY 快照（失败重试当前内存值）
        'settings-autostart',       // 开机自启（失败回滚 + 重试）
        'settings-integration',     // 文件关联 / 右键菜单 / 技能注册
        'settings-single-file-launch',
        'settings-developer-mode',
        'settings-envvars',
        'settings-open-mode',       // SetOpenMode 可追踪写（P5 Batch 2）
        'settings-close-action',    // SetCloseAction 可追踪写（P5 Batch 2）
        'run-template',             // 400ms 防抖冲刷
        'ai-chat-font',             // 300ms 字体防抖冲刷
        'ai-project-rules',         // 项目规则串行队列
        'ai-config-writer',         // AI 配置 CAS 写（P5 Batch 2）
        'settings-capture',         // 截图设置：关设置前等在途保存落定（可恢复写）
    ]);
    const found = new Map<string, string>();
    const walk = (dir: string) => {
        for (const item of readdirSync(dir, {withFileTypes: true})) {
            const path = join(dir, item.name);
            if (item.isDirectory()) walk(path);
            else if (/\.[jt]s$/.test(item.name)) {
                const text = readFileSync(path, 'utf8');
                for (const match of text.matchAll(/registerSettingsCloseCheck\(\s*['"]([^'"]+)['"]/g)) {
                    found.set(match[1], path.replace(/\\/g, '/'));
                }
                // createTrackedBackendWrite 内部登记：参与者名写在工厂参数的 name 键上。
                for (const match of text.matchAll(/createTrackedBackendWrite[\s\S]{0,160}?name:\s*['"]([^'"]+)['"]/g)) {
                    found.set(match[1], path.replace(/\\/g, '/'));
                }
            }
        }
    };
    walk(new URL('../../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const unexpected = [...found.keys()].filter(name => !allow.has(name));
    assert.deepEqual(unexpected, [], '出现未登记的退出预检参与者：' + JSON.stringify(unexpected));
    const missing = [...allow].filter(name => !found.has(name));
    assert.deepEqual(missing, [], '清单里的参与者已不在源码中，请同步本守卫与写者台账：' + JSON.stringify(missing));
    // 破坏性写（删除 / 清理 / 还原）所在文件不得登记退出预检：它们是确认制的一次性动作，
    // 失败可见即可，退出时不自动重放、不重新执行清理。
    const destructive = [/StorageClear\(/, /StorageClearPlanFiles\(/, /WipeGuardClear\(/, /WipeGuardRestore\(/, /WipeGuardSnapshotRestore\(/, /ActivityClear\(/];
    for (const [name, path] of found) {
        const text = readFileSync(path, 'utf8');
        for (const pattern of destructive) {
            assert.ok(!pattern.test(text), `参与者 ${name}（${path}）的文件不得包含破坏性写 ${pattern}`);
        }
    }
});

// P5 Batch 2：格式/语言常量与 viewOptionsFor 单一来源；候选接通 formats/lang 动态页。
test('语言常量与 viewOptionsFor 下沉 core：writing-ui 委托，候选共用同一份且不再 UNWIRED', () => {
    const root = '../../src/';
    const read = (rel: string) => readFileSync(new URL(root + rel, import.meta.url), 'utf8');
    const langDefs = read('core/lang-defs.ts');
    const viewOptions = read('core/view-options.ts');
    const writing = read('editor/writing/writing-ui.ts');
    const entry = read('shell/windows/entries/settings-window.ts');
    // 唯一来源：表只允许在 core 定义，writing-ui / 候选不得复制第二份。
    assert.match(langDefs, /export const LANG_DEFS/, 'LANG_DEFS 必须在 core/lang-defs.ts');
    assert.match(langDefs, /export const ENCODINGS[\s\S]*export const INDENTS[\s\S]*export const EOLS/, '编码/缩进/换行选项在 core');
    assert.match(viewOptions, /export function viewOptionsFor\(fmt/, 'viewOptionsFor 必须在 core/view-options.ts');
    assert.ok(!/const LANG_DEFS = \[/.test(writing), 'writing-ui 不得复制语言表');
    assert.ok(!/const ENCODINGS = /.test(writing) && !/const VIEWS = /.test(writing), 'writing-ui 不得复制视图/编码选项表');
    assert.match(writing, /from '\.\.\/\.\.\/core\/lang-defs\.ts'/, 'writing-ui 改读 core 语言表');
    assert.match(writing, /coreViewOptionsFor\(fmt, doc, \{\.\.\.opts, extraViews: pluginViewOptions\}\)/, 'writing-ui 只保留插件视图注入的委托');
    // 候选接通 formats/lang：读同一份 core 常量 + settings-pane-lang 真实 pane。
    assert.match(entry, /from '\.\.\/\.\.\/\.\.\/core\/lang-defs\.ts'/, '候选读 core 语言表');
    assert.match(entry, /createSettingsPaneLang/, '候选必须装配 settings-pane-lang');
    assert.match(entry, /fmtTable: \(\) => langPane\.renderFmtTable\(\)/, '候选 formats 总览已接通');
    assert.match(entry, /formatPane: \(id: string\) => langPane\.renderFormatPane\(id\)/, '候选格式详情页已接通');
    assert.match(entry, /langPane: \(id: string\) => langPane\.renderLangPane\(id\)/, '候选语言环境页已接通');
    assert.ok(!/fmtTable: \(\) => flash\(UNWIRED_PAGES/.test(entry), 'formats 总览不得再报未接入');
    // AI 配置窄端口：writer 已接入退出预检（ai-config-writer 参与者）；候选 AI 页在 R2 边界下仍未接。
    const writer = read('core/ai-settings/config-writer.ts');
    assert.match(writer, /registerSettingsCloseCheck\('ai-config-writer', settleForClose\)/, 'AI 配置 writer 必须登记退出预检');
    assert.match(writer, /throw new Error\('AI 配置在另一窗口再次修改，本次修改尚未保存'\)/, 'CAS 二次冲突不得假成功');
});
