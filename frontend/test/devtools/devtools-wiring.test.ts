// devtools-wiring.test.ts：开发域两个应用页面（接口调试 / 工具箱）的接线对账。
// 照 ai-tool-wiring 的守卫风格：APP_PAGES 条目 ↔ 图标注册 ↔ mounter 接线 ↔ mock-backend 同名 mock。
// 走源（core/app-pages.js 与 core/icons.js 直接 import），接线点用源码文本核对（照 app-page-per-workspace 先例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {APP_PAGES} from '../../src/core/app-pages.ts';
import {ICONS} from '../../src/core/icons.ts';
import {HTTP_HISTORY_KEY} from '../../src/core/storage-keys.ts';
import {runtimeGroups} from '../../scripts/test-runtime.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

const DEVTOOLS_PAGES = ['http-client', 'codec-toolbox'];

test('APP_PAGES 有「扩展」分组的两个页面，icon 都已在注册表登记', () => {
    for (const id of DEVTOOLS_PAGES) {
        const page = APP_PAGES.find((p) => p.id === id);
        assert.ok(page, `APP_PAGES 缺 ${id}`);
        assert.equal(page.group, '扩展');
        assert.ok(page.label && page.desc, `${id} 的 label / desc 必填`);
        assert.ok(ICONS[page.icon], `${id} 的图标 ${page.icon} 未在 icons.js 注册`);
    }
});

test('devtools 页面不是 perWorkspace（全局单例语义）', () => {
    for (const id of DEVTOOLS_PAGES) {
        const page = APP_PAGES.find((p) => p.id === id);
        assert.ok(!page.perWorkspace, `${id} 不应标 perWorkspace`);
    }
});

test('main.js 接线 devtoolsPageMounters，依赖以 getter 注入（不拍快照）', () => {
    const main = read('src/main.ts');
    assert.match(main, /import \{devtoolsPageMounters\} from '\.\/devtools\/mounters\.ts';/);
    assert.match(main, /devtools: devtoolsPageMounters\(\{/);
    assert.match(main, /devtoolsPageMounters\(\{[\s\S]*?\bbackend,/);
    assert.match(main, /get openVirtualDoc\(\) \{ return openVirtualDoc; \}/);
    assert.match(main, /get openPath\(\) \{ return openPath; \}/);
    // 域逻辑不进 main.js：main 只允许出现挂载器集合引用，不允许出现页面工厂与 devtools 内部实现符号
    assert.doesNotMatch(main, /createHttpPage|createToolboxPane|isSensitiveHeader|maskEntry|decodeJwt/);
});

test('mounters.js 两个页面键名与 APP_PAGES 对齐', () => {
    const mounters = read('src/devtools/mounters.ts');
    for (const id of DEVTOOLS_PAGES) {
        assert.match(mounters, new RegExp(`'${id}': \\(root\\) => `), `mounters.js 缺 ${id} 挂载器`);
    }
});

test('mock-backend 有全部五个绑定的同名 mock（漏了 dev 模式调用即崩）', () => {
    const mock = read('src/dev/mock-backend.ts');
    assert.match(mock, /async SendHttpRequest\(requestJson: any\)/);
    assert.match(mock, /async AbortHttpRequest\(\)/);
    assert.match(mock, /async ListHttpCollections\(\)/);
    assert.match(mock, /async SaveHttpCollection\(\)/);
    assert.match(mock, /async DeleteHttpCollection\(id: any\)/);
    // mock 返回的信封形状含 ok / status / body.kind（页面渲染依赖）
    assert.match(mock, /kind: 'text'/);
});

test('Go 绑定基线已登记全部五个方法', () => {
    const baseline = read('../testdata/app_bindings_baseline.txt');
    assert.match(baseline, /^AbortHttpRequest$/m);
    assert.match(baseline, /^SendHttpRequest$/m);
    assert.match(baseline, /^ListHttpCollections$/m);
    assert.match(baseline, /^SaveHttpCollection$/m);
    assert.match(baseline, /^DeleteHttpCollection$/m);
});

test('storage-keys 已登记 HTTP_HISTORY_KEY，键名符合命名约定', () => {
    assert.equal(HTTP_HISTORY_KEY, 'cadt.http.history.v1');
    assert.match(read('src/core/storage-keys.ts'), /export const HTTP_HISTORY_KEY/);
});

test('http-page 不自挂 document 级监听、不写裸表单控件（弹层 / 控件硬规范）', () => {
    const page = read('src/devtools/http/http-page.ts');
    assert.doesNotMatch(page, /document\.addEventListener\('?(keydown|pointerdown|mousedown)/);
    assert.doesNotMatch(page, /createElement\('(input|select|textarea)'\)/);
    assert.match(page, /createInput\(/); // 控件一律走 core/form-controls.js 工厂
});

test('超时数字控件外层用 span 而非 label（label 隐式关联减号按钮致 hover 误高亮）', () => {
    const page = read('src/devtools/http/http-page.ts');
    const css = read('src/devtools/devtools.css');
    // createNumber 的 DOM 是 [button(-), input, button(+)]，被 <label> 包住时浏览器
    // 隐式关联第一个 labelable 元素（减号按钮），hover 整行会让减号误入 :hover 高亮。
    // 数字控件必须显式传 'span' 外壳；开关仍用默认 label 以支持「点文字切换」。
    assert.match(page, /wrapLabel\('超时\(ms\)', timeout\.element, 'span'\)/);
    assert.match(page, /function wrapLabel\(text: any, element: any, tag: any = 'label'\)/);
    // 样式选择器要同时覆盖 label（开关）与 span（数字）两种外壳
    assert.match(css, /\.devtools-http-settings > :is\(label, span\)/);
});

test('发送失败走页面内常驻错误横幅（不能只靠右下角 5s flash）', () => {
    const page = read('src/devtools/http/http-page.ts');
    const css = read('src/devtools/devtools.css');
    // 横幅三件套：构建 / 显示 / 清除，且 role=alert 可被辅助技术读到
    assert.match(page, /function buildErrorBar\(/);
    assert.match(page, /function showError\(message: any\)/);
    assert.match(page, /function clearError\(/);
    assert.match(page, /setAttribute\('role', 'alert'\)/);
    // 页面装配时挂上横幅、发送开头清旧错误
    assert.match(page, /buildToolbar\(page\);\s*buildErrorBar\(page\);/);
    assert.match(page, /async function sendRequest\(\) \{\s*clearError\(\);/);
    // 三条致命失败路径都叠加了 showError（URL 校验 / 网络异常 / 信封解析）
    assert.match(page, /if \(!norm\.ok\) \{\s*showError\(norm\.error\);/);
    assert.match(page, /showError\(msg\);/);
    assert.match(page, /showError\('响应信封解析失败/);
    // 样式存在且用主题红（不写死颜色）
    assert.match(css, /\.devtools-http-error-bar\[hidden\] \{ display: none; \}/);
    assert.match(css, /\.devtools-http-error-bar \{[\s\S]*?var\(--red\)/);
});

test('测试清单已登记：package.json test:devtools 三个文件 + codec 并入 ui-core', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.match(pkg.scripts.test, /npm run -s test:runtime/);
    assert.ok(runtimeGroups.includes('test:devtools'), '完整 runner 必须执行 devtools');
    assert.match(pkg.scripts['test:devtools'], /test\/devtools\/http-request\.test\.ts/);
    assert.match(pkg.scripts['test:devtools'], /test\/devtools\/http-history\.test\.ts/);
    assert.match(pkg.scripts['test:devtools'], /test\/devtools\/devtools-wiring\.test\.ts/);
    assert.match(pkg.scripts['test:ui-core'], /test\/core\/codec\.test\.ts/);
});

test('正则测试器接线：转换器注册 + Worker 隔离 + 主线程禁跑用户正则（路线图 §4.2）', () => {
    const pane = read('src/devtools/toolbox-pane.ts');
    const worker = read('src/devtools/regex-worker.ts');
    const core = read('src/devtools/regex-test.ts');
    // 转换器注册与引擎导入
    assert.match(pane, /id: 'regex', label: '正则测试', custom: 'regex'/);
    assert.match(pane, /import \{REGEX_FLAGS, DEFAULT_MATCH_LIMIT\} from '\.\/regex-test\.ts';/);
    // Worker 隔离：经 new Worker(URL) 执行 regex-worker.js，200ms 超时常量存在
    assert.match(pane, /new Worker\(new URL\('\.\/regex-worker\.ts', import\.meta\.url\), \{type: 'module'\}\)/);
    assert.match(pane, /REGEX_TIMEOUT_MS = 200/);
    assert.match(pane, /disposeRegexWorker\(\); \/\/ Worker 随页面卸载释放/);
    // 主线程不 new RegExp（用户正则只在 Worker 里编译执行）
    assert.doesNotMatch(pane, /new RegExp\(/);
    // Worker 壳：实现收口在 core/regex-test.js，Node 测试走 handleRegexJob
    assert.match(worker, /import \{runRegexJob\} from '\.\/regex-test\.ts';/);
    assert.match(worker, /export function handleRegexJob\(/);
    assert.match(core, /export function runRegexJob\(/);
    // 专属样式已落 devtools.css
    assert.match(read('src/devtools/devtools.css'), /\.devtools-toolbox-regex-head/);
});
