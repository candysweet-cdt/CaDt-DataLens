// maven-panel.test.ts —— Maven 侧边栏面板的接线/生命周期守卫（源码文本级，无 DOM 依赖）。
// 面板强依赖 document，node 环境无 jsdom；这里用源码断言钉住评审修复的关键不变量：
//   · H1 工作区切换清缓存（dataCache 的 id 不含 root，不清会串味）
//   · M4 异步数据加载的 root/seq 竞态守卫
//   · 执行通道复用 runCommand、goal 弹层走 overlay-stack、表单走工厂
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const panelSrc = readFileSync(join(root, 'src/maven/maven-panel.ts'), 'utf8');
const styleSrc = readAllStyles();

// 回归：树节点 depth 必须随层级递增。曾把生存期/依赖项/模块全写死 depth:0，
// 导致它们与父项目齐平、整体缩进错乱。这里钉住 depth 作为参数据级传递。
test('V3：树节点 depth 随层级递增（不再写死 0/1）', () => {
    assert.ok(/function projectChildren\(info: any, rel: any, depth: any\)/.test(panelSrc), 'projectChildren 必须接收 depth 参数');
    assert.ok(/function lifecycleGroup\(rel: any, depth: any\)/.test(panelSrc), 'lifecycleGroup 必须接收 depth');
    assert.ok(/function lazyGroup\(kind: any, rel: any, label: any, icon: any, depth: any\)/.test(panelSrc), 'lazyGroup 必须接收 depth');
    // 子节点 = 父 depth + 1（叶子 / 模块递归 / lazy 子层）
    assert.ok(/depth: depth \+ 1/.test(panelSrc), '叶子节点 depth 必须是父级 +1');
    assert.ok(/projectChildren\(mod, mod\.relPath, depth \+ 1\)/.test(panelSrc), '模块递归 depth 必须 +1');
    assert.ok(/children: lazyChildren\(id, kind, rel, depth \+ 1\)/.test(panelSrc), 'lazy 子节点 depth 必须 +1');
    assert.ok(/children: projectChildren\(info, '', 1\)/.test(panelSrc), '根项目子节点从 depth 1 起');
});

// 回归：依赖坐标很长，树行必须能横向撑开 + 容器横滚，不能用 ellipsis 截断（用户看不全坐标）。
test('V2：maven 树行横向撑开、不 ellipsis 截断（依赖坐标看全）', () => {
    const row = styleSrc.slice(styleSrc.indexOf('.mv-row {'), styleSrc.indexOf('.mv-row:hover'));
    assert.ok(/width:\s*max-content/.test(row), '.mv-row 必须 width:max-content 让长行撑开');
    assert.ok(/min-width:\s*100%/.test(row), '.mv-row 短行需 min-width:100% 占满以便 hover 高亮整行');
    const label = styleSrc.slice(styleSrc.indexOf('.mv-label {'), styleSrc.indexOf('.mv-sub {'));
    assert.ok(!/text-overflow:\s*ellipsis/.test(label), '.mv-label 不得用 ellipsis 截断坐标');
    const sub = styleSrc.slice(styleSrc.indexOf('.mv-sub {'), styleSrc.indexOf('.mv-group {'));
    assert.ok(!/text-overflow:\s*ellipsis/.test(sub), '.mv-sub 不得用 ellipsis 截断');
    const tree = styleSrc.slice(styleSrc.indexOf('.maven-tree {'), styleSrc.indexOf('.mv-row {'));
    assert.ok(/overflow:\s*auto/.test(tree), '.maven-tree 需 overflow:auto 提供横滚条');
});

// 回归：切到 Maven 视图时必须隐藏其它侧栏面板（结构 / AI 会话 / Git），
// 否则它们会叠在 maven-panel 上面（实测：点 M 图标后仍显示「结构」头 + AI 会话列表）。
// 与 database / app-pages 视图同款显隐机制，漏一条就红。
test('V1：maven 视图隐藏其它侧栏面板（structure / ai-sessions / git）', () => {
    // 三个 id 是一条逗号分隔的组合选择器，只有末位后面才是 `{ display: none; }`——
    // 从首个 maven 隐藏选择器截取到该规则块的 `}`，再逐个断言。
    const start = styleSrc.indexOf('aside[data-sidebar-view="maven"] #git-panel');
    assert.ok(start >= 0, '必须有 maven 视图的面板隐藏规则');
    const block = styleSrc.slice(start, styleSrc.indexOf('}', start));
    for (const id of ['git-panel', 'structure-panel', 'ai-sessions-panel']) {
        assert.ok(block.includes(`aside[data-sidebar-view="maven"] #${id}`),
            `maven 视图必须隐藏 #${id}（否则面板叠在 Maven 上面）`);
    }
    assert.ok(/display:\s*none/.test(block), '该组合选择器必须是 display:none');
    assert.ok(/aside:not\(\[data-sidebar-view="maven"\]\) #maven-panel\s*\{[^}]*display:\s*none/.test(styleSrc),
        '非 maven 视图必须隐藏 #maven-panel');
});

test('H1：工作区切换清缓存（syncTrigger 检测 key 变化 → resetCaches）', () => {
    assert.ok(/function resetCaches\(\)/.test(panelSrc), '必须有统一的 resetCaches 清缓存入口');
    assert.ok(/if \(trigger\.key !== before\) resetCaches\(\)/.test(panelSrc),
        'syncTrigger 必须在工作区 key 变化时清 dataCache/errors（否则新项目显示旧项目数据）');
    const reset = panelSrc.slice(panelSrc.indexOf('function resetCaches()'), panelSrc.indexOf('function syncButton()'));
    assert.ok(/dataCache\.clear\(\)/.test(reset) && /errors\.clear\(\)/.test(reset),
        'resetCaches 必须清 dataCache 与 errors');
    assert.ok(/projectInfo = null/.test(reset) && /infoKey = ''/.test(reset),
        'resetCaches 必须清项目结构缓存（按 root 缓存）');
});

test('M4：loadData 异步回调有 root/seq 竞态守卫', () => {
    const load = panelSrc.slice(panelSrc.indexOf('async function loadData('), panelSrc.indexOf('// ---------- 执行 ----------'));
    assert.ok(/const root = trigger\.root/.test(load) && /const seq = renderSeq/.test(load),
        'loadData 发起前必须捕获 root 与 seq');
    assert.ok(/root !== trigger\.root \|\| seq !== renderSeq/.test(load),
        'await 后必须校验 root/seq 未变，否则丢弃旧响应（不写缓存、不重绘）');
    assert.ok(/finally[\s\S]*loading\.delete\(id\)/.test(load), 'loading 标记必须在 finally 清理（异常路径不泄漏）');
});

test('执行通道复用 runCommand；goal 走 modal-shell；表单走工厂', () => {
    assert.ok(/deps\.runCommand\(\{/.test(panelSrc), '生存期命令必须走运行通道（继承门禁/超时杀树/GBK）');
    assert.ok(/openModal\(/.test(panelSrc), 'goal 弹层走 core/ui/modal-shell（它负责注册 overlay-stack / Esc 栈序）');
    assert.ok(/createInput\(\{/.test(panelSrc) && /createSwitch\(\{/.test(panelSrc),
        'goal 输入框与执行开关必须走 form-controls 工厂');
    assert.ok(!/window\.addEventListener\('keydown|document\.addEventListener\('keydown/.test(panelSrc),
        '不得自挂 window/document 级 Esc 监听（弹层硬规范）');
});

test('数据命令用固定 kind 白名单，不给任意 goal 开口子', () => {
    assert.ok(/kind === 'dependency-tree'/.test(panelSrc) &&
        /kind === 'effective-pom'/.test(panelSrc), '前端只发固定三种数据 kind');
    assert.ok(/DATA_TIMEOUT_MS/.test(panelSrc), '数据命令必须有超时');
});
