// settings-pane-mount-wiring：设置页「空容器 pane」的挂载接线守卫。
//
// 起因（2026-12-07）：设置 → Agent Harness → 编排 点开是空白。index.html 里只有一个
// `<div id="settings-orchestration-root"></div>`，真正往里画内容的 mountOrchestrationSettings()
// 在 24f8bf7c「应用页面宿主搬入 shell/app-pages-host.ts」里被误删（import 还在、调用没了）。
// 同一提交还删掉了 settingsPaneStorage 的创建语句，那处后来补过，这处一直没人发现。
//
// 这类漏接线**编译期完全看不见**：import 未使用不报错、空 div 是合法 HTML、构建照过。
// 所以这里用静态断言钉死：index.html 里凡是「只放一个空 div 当宿主」的 settings pane，
// 那个 id 必须在 src/ 下至少被引用一次——没被引用就说明挂载代码丢了，页面会静默空白。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = join(here, '..', '..');
const html = readFileSync(join(frontend, 'index.html'), 'utf8');

/** 递归收集 src/ 下所有 .ts 源码文本（跳过 dist / node_modules）。 */
function readSrcFiles(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
            if (name === 'node_modules' || name === 'dist') continue;
            readSrcFiles(full, out);
        } else if (name.endsWith('.ts')) {
            out.push(readFileSync(full, 'utf8'));
        }
    }
    return out;
}

const srcText = readSrcFiles(join(frontend, 'src')).join('\n');

/** index.html 里「只放一个空 div 当宿主」的 settings pane 宿主 id。 */
function emptyPaneHosts() {
    const ids = [];
    const paneRe = /<div class="settings-pane[^"]*" data-pane="([a-z-]+)">([\s\S]*?)<\/div>\s*(?=<div class="settings-pane|<\/div>\s*<\/div>)/g;
    let m;
    while ((m = paneRe.exec(html))) {
        const body = m[2].trim();
        const only = body.match(/^<div id="([a-z0-9-]+)"><\/div>$/);
        if (only) ids.push({pane: m[1], id: only[1]});
    }
    return ids;
}

test('设置页空容器 pane：宿主 id 必须在 src/ 里被引用（否则挂载代码丢了，页面静默空白）', () => {
    const hosts = emptyPaneHosts();
    assert.ok(hosts.length >= 1, 'index.html 结构变了，没解析到任何空容器 pane，需要更新本守卫的解析');
    for (const {pane, id} of hosts) {
        assert.ok(srcText.includes(id), `settings pane「${pane}」的宿主 #${id} 在 src/ 下没有任何引用——`
            + '挂载代码很可能被误删（参考 24f8bf7c 把 mountOrchestrationSettings 调用删掉的事故）');
    }
});

test('编排设置页：mountOrchestrationSettings 必须真的被调用，且传的是自己的宿主 id', () => {
    const main = readFileSync(join(frontend, 'src', 'main.ts'), 'utf8');
    assert.match(main, /const windowPanes = createWindowPanes\(\{/);
    assert.match(main, /windowPanes\.start\(\);\s*windowLifetime\.add\(windowPanes\.dispose\);/);
    assert.match(main, /get settings\(\) \{ return settings; \}, backend, flash, applySettings,/);
    const panes = readFileSync(join(frontend, 'src/settings/panes/settings-window-panes.ts'), 'utf8');
    assert.match(panes, /import \{mountOrchestrationSettings\} from '\.\/settings-pane-orchestration\.ts';/,
        '缺少 import');
    assert.match(panes, /mountOrchestrationSettings\(document\.getElementById\('settings-orchestration-root'\)/,
        'import 了但没调用：编排设置页会是一个空白容器（2026-12-07 的实际故障）');
    // 两侧都读 settings 同一份真源：getSettings 必须返回 settings 本体，不能是拍下来的快照
    const at = panes.indexOf('mountOrchestrationSettings(');
    const block = panes.slice(at, at + 260);
    assert.match(block, /getSettings: \(\) => ports\.settings/, 'getSettings 必须活引用 settings');
    assert.match(block, /applySettings: \(\) => ports\.applySettings\(\)/, 'applySettings 必须调组合根里的持久化入口');
});
