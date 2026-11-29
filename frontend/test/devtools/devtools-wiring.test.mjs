// devtools-wiring.test.mjs：开发域两个应用页面（接口调试 / 工具箱）的接线对账。
// 照 ai-tool-wiring 的守卫风格：APP_PAGES 条目 ↔ 图标注册 ↔ mounter 接线 ↔ mock-backend 同名 mock。
// 走源（core/app-pages.js 与 core/icons.js 直接 import），接线点用源码文本核对（照 app-page-per-workspace 先例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {APP_PAGES} from '../../src/core/app-pages.js';
import {ICONS} from '../../src/core/icons.js';
import {HTTP_HISTORY_KEY} from '../../src/core/storage-keys.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

const DEVTOOLS_PAGES = ['http-client', 'codec-toolbox'];

test('APP_PAGES 有「开发」分组的两个页面，icon 都已在注册表登记', () => {
    for (const id of DEVTOOLS_PAGES) {
        const page = APP_PAGES.find((p) => p.id === id);
        assert.ok(page, `APP_PAGES 缺 ${id}`);
        assert.equal(page.group, '开发');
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

test('main.js 以 spread 接线 devtoolsPageMounters，依赖以 getter 注入（不拍快照）', () => {
    const main = read('src/main.js');
    assert.match(main, /import \{devtoolsPageMounters\} from '\.\/devtools\/mounters\.js';/);
    assert.match(main, /\.\.\.devtoolsPageMounters\(\{/);
    assert.match(main, /get backend\(\) \{ return backend; \}/);
    assert.match(main, /get openVirtualDoc\(\) \{ return openVirtualDoc; \}/);
    assert.match(main, /get openPath\(\) \{ return openPath; \}/);
    // 域逻辑不进 main.js：main 只允许出现挂载器集合引用，不允许出现页面工厂与 devtools 内部实现符号
    assert.doesNotMatch(main, /createHttpPage|createToolboxPane|isSensitiveHeader|maskEntry|decodeJwt/);
});

test('mounters.js 两个页面键名与 APP_PAGES 对齐', () => {
    const mounters = read('src/devtools/mounters.js');
    for (const id of DEVTOOLS_PAGES) {
        assert.match(mounters, new RegExp(`'${id}': \\(root\\) => `), `mounters.js 缺 ${id} 挂载器`);
    }
});

test('mock-backend 有全部五个绑定的同名 mock（漏了 dev 模式调用即崩）', () => {
    const mock = read('src/dev/mock-backend.js');
    assert.match(mock, /async SendHttpRequest\(requestJson\)/);
    assert.match(mock, /async AbortHttpRequest\(\)/);
    assert.match(mock, /async ListHttpCollections\(\)/);
    assert.match(mock, /async SaveHttpCollection\(\)/);
    assert.match(mock, /async DeleteHttpCollection\(id\)/);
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
    assert.match(read('src/core/storage-keys.js'), /export const HTTP_HISTORY_KEY/);
});

test('http-page 不自挂 document 级监听、不写裸表单控件（弹层 / 控件硬规范）', () => {
    const page = read('src/devtools/http/http-page.js');
    assert.doesNotMatch(page, /document\.addEventListener\('?(keydown|pointerdown|mousedown)/);
    assert.doesNotMatch(page, /createElement\('(input|select|textarea)'\)/);
    assert.match(page, /createInput\(/); // 控件一律走 core/form-controls.js 工厂
});

test('测试清单已登记：package.json test:devtools 三个文件 + codec 并入 ui-core', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.match(pkg.scripts.test, /npm run -s test:devtools/);
    assert.match(pkg.scripts['test:devtools'], /test\/devtools\/http-request\.test\.mjs/);
    assert.match(pkg.scripts['test:devtools'], /test\/devtools\/http-history\.test\.mjs/);
    assert.match(pkg.scripts['test:devtools'], /test\/devtools\/devtools-wiring\.test\.mjs/);
    assert.match(pkg.scripts['test:ui-core'], /test\/core\/codec\.test\.mjs/);
});
