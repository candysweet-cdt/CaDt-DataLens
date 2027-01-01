// packages-boundary.test.ts —— 已切出模块的**包边界守卫**（泛化版）。
//
// 参考 opencode `packages/session-ui/src/import-boundaries.test.ts` 的做法：
// 边界靠测试强制，不靠文档约定。它那份只有 90 行，却能保证整个包的边界不被破坏。
//
// 本文件覆盖 切出的 8 个模块。先说明一个容易被误解的事实：
// **它们已经符合「端口适配器」范式**——依赖通过 factory 注入（lease 0 键、registry 3 键、
// browser-host 3 键、timer-bundle 1 键、memory-bundle 2 键、browser-bundle 4 键、
// external-tool-exec 7 键），没有一个直接 import ai-panel 或摸真实 DOM。
// 缺的不是重写，而是**让边界可执行**：没有守卫，下一个改动随时能把它们变回宿主的碎片。
//
// 三条断言（都对所有包生效）：
// ① 不得反向依赖宿主：不许 import ai-panel（那等于绕回整张闭包图）；
// ② 不得操作真实 DOM：浏览器内执行的脚本字符串不算（先剥字符串再判）；
// ③ 不得直接读写宿主全局存储：localStorage / sessionStorage。
//
// 新增一个包时把它加进 PACKAGES 即可。这样「按能力切」这件事就不再是一次性动作，
// 而是有守卫维持的状态。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const FRONTEND = fileURLToPath(new URL('../../', import.meta.url));
const SRC = join(FRONTEND, 'src');

/**
 * 已切出的包。files 为目录时递归收集 .ts/.js。
 * 新增包在这里登记一行——漏登记 = 没被保护。
 */
const PACKAGES = [
    {name: 'approval', files: ['ai/approval']},
    {name: 'session-lease', files: ['ai/session/ai-session-lease.ts']},
    {name: 'session-registry', files: ['ai/session/ai-session-registry.ts']},
    // ：从 ai-session-list.ts 拆出的决策层（18 个纯函数 / 零 DOM / 零注入）
    {name: 'session-list-model', files: ['ai/session/session-list-model.ts']},
    {name: 'browser-host', files: ['ai/tools/ai-browser-host.ts']},
    {name: 'external-tool-exec', files: ['ai/tools/ai-external-tool-exec.ts']},
    // 截图直达模型（desktop-mcp-performance 三期）：工厂 + 纯判定，读图 / 入队全经 deps 注入。
    {name: 'desktop-screenshot', files: ['ai/tools/ai-desktop-screenshot.ts']},
    {name: 'memory-bundle', files: ['ai/tools/bundles/memory-bundle.ts']},
    {name: 'browser-bundle', files: ['ai/tools/bundles/browser-bundle.ts']},
    {name: 'timer-bundle', files: ['ai/tools/bundles/timer-bundle.ts']},
    // 普查发现：下面这些**本来就是纯函数库**（零 DOM / 零注入 / 零反向依赖），
    // 只是从来没被守卫登记过——也就是说，任何一次改动都能悄悄把它们变回宿主碎片。
    // 登记进来后它们的边界才算真正固定住。全部由本次普查实测确认（见提交说明）。
    {name: 'group-model', files: ['ai/group/ai-group-model.ts']},
    {name: 'command-rules', files: ['ai/security/ai-command-rules.ts']},
    {name: 'session-store', files: ['ai/session/ai-session-store.ts']},
    {name: 'config-model', files: ['ai/core/ai-config-model.ts']},
    {name: 'usage-templates', files: ['ai/usage/ai-usage-templates.ts']},
    {name: 'ai-constants', files: ['ai/core/ai-constants.ts']},
    // 二次普查（判据改为「工厂之外的独立顶层函数」）补登记的纯函数库
    {name: 'model-catalog', files: ['ai/core/model-catalog.ts']},
    {name: 'permissions', files: ['ai/security/ai-permissions.ts']},
    // S0-2：状态随实现迁出后的小模块。都不 import 宿主、不摸 DOM，
    // 登记进来是为了把边界钉死（下一个改动不能顺手让它们爬回 ai-panel）。
    {name: 'think-scroll', files: ['ai/chat/ai-think-scroll.ts']},
    {name: 'lifecycle-started', files: ['ai/session/ai-lifecycle-started.ts']},
    // S0-3：面板级序号 / 世代令牌。无宿主依赖，id 形态由 ai/core/ai-seq 的测试钉住。
    {name: 'ai-seq', files: ['ai/core/ai-seq.ts']},
    // S0-4：时间闸门与归档溢出提示（状态随实现迁出，提示动作仍由宿主注入）。
    {name: 'ai-throttle', files: ['ai/core/ai-throttle.ts']},
    {name: 'archive-notice', files: ['ai/session/ai-archive-notice.ts']},
    // S0-5：面板运行时缓存（滚动槽宽/平滑期、组装产出指标与留痕冷却）。
    {name: 'scroll-runtime', files: ['core/conversation/conversation-scroll-state.ts']},
    {name: 'build-metrics', files: ['ai/chat/ai-build-metrics.ts']},
    // S0-6：计划模式的工具策略（名单 + 前缀规则同一入口）。
    {name: 'plan-mode-guard', files: ['ai/tools/ai-plan-mode-guard.ts']},
    // S1：配置落盘路径（无 DOM、无会话，读写经 deps 注入）。P5 Batch 3 下沉 core/ai-settings，独立设置候选与主域共用。
    {name: 'config-writer', files: ['core/ai-settings/config-writer.ts']},
    // S2/S3：会话列表本体与进行中登记（容器/世代号，无 DOM）。
    {name: 'session-list-state', files: ['ai/session/ai-session-list-state.ts']},
    {name: 'session-inflight', files: ['ai/session/ai-session-inflight.ts']},
    // S4a：原地编辑会话（交互态，无 DOM）。
    {name: 'inline-edit-state', files: ['ai/chat/ai-inline-edit-state.ts']},
    // S4b：压缩任务独占槽（全局单例，无 DOM）。
    {name: 'compact-run', files: ['ai/session/ai-compact-run.ts']},
    // S7：压缩生命周期（发起/租约/收尾结算 + 准备闸），状态与实现同迁。
    {name: 'compact-flow', files: ['ai/session/ai-compact-flow.ts']},
    // TE1/TE2：一轮的发请求与收尾（只经流表访问器，不持有 stream 状态）。
    {name: 'round-runner', files: ['ai/turn/ai-round-runner.ts']},
    // TE3：工具批次编排（执行体仍在面板，插桩顺序不动）。
    {name: 'tool-round', files: ['ai/turn/ai-tool-round.ts']},
    // TE4：起轮编排（取消令牌与替换防线在模块内，宿主只给依赖）。
    {name: 'turn-start', files: ['ai/turn/ai-turn-start.ts']},
    // TE-SKILLS：技能扫描与按会话根分桶的缓存（缓存随扫描走，槽对象身份稳定）。
    {name: 'skill-scan', files: ['ai/skills/ai-skill-scan.ts']},
    // N1：消息/审批/提问的读回归一化（纯函数，无 DOM、无状态）。
    {name: 'message-normalize', files: ['ai/chat/ai-message-normalize.ts']},
    // N2：会话记录的读回归一化（同族纯函数）。
    {name: 'session-normalize', files: ['ai/session/ai-session-normalize.ts']},
    // 未登记：ai/usage/ai-usage-quota.ts —— 它直接用 window.localStorage 存用量快照，
    // 是**真实的浏览器依赖**（不是假阳性）。要成包得先把存储改成注入，属独立改造。
    // 这类「看起来是纯逻辑、其实摸浏览器」的情况，正是逐个核对而非按行数估值的原因。
];

function collect(rel) {
    const abs = join(SRC, rel);
    if (statSync(abs).isFile()) return [abs];
    const out = [];
    for (const name of readdirSync(abs)) {
        const full = join(abs, name);
        if (statSync(full).isDirectory()) out.push(...collect(relative(SRC, full).replace(/\\/g, '/')));
        else if (/\.(ts|js)$/.test(name)) out.push(full);
    }
    return out;
}

/** 只剥注释（保留字符串）：判断 import 路径时不能把路径本身剥掉。 */
function stripComments(text) {
    return text
        .replace(/\r\n/g, '\n')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((line) => line.replace(/(^|[^:\\])\/\/.*$/, '$1'))
        .join('\n');
}

/** 剥注释与字符串字面量：注释里提到、或作为「注入页面执行的脚本」出现在字符串里，都不算违规。 */
function strip(text) {
    return stripComments(text)
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

const filesOf = (pkg) => pkg.files.flatMap(collect);
const label = (f) => relative(SRC, f).replace(/\\/g, '/');

test('① 包不得反向依赖宿主（import ai-panel）', () => {
    const offenders = [];
    // 用「只剥注释」的文本判：import 路径本身就是字符串，剥掉字符串就无从判断了。
    // 三种写法都要认：具名/默认导入、副作用导入、动态 import / require。
    const PATTERNS = [
        /\bfrom\s*['"][^'"]*ai-panel[^'"]*['"]/,
        /^\s*import\s+['"][^'"]*ai-panel[^'"]*['"]/m,
        /\bimport\(\s*['"][^'"]*ai-panel[^'"]*['"]\s*\)/,
        /\brequire\(\s*['"][^'"]*ai-panel[^'"]*['"]\s*\)/,
    ];
    for (const pkg of PACKAGES) {
        for (const f of filesOf(pkg)) {
            const code = stripComments(readFileSync(f, 'utf8'));
            if (PATTERNS.some((re) => re.test(code))) {
                offenders.push(`${pkg.name}: ${label(f)}`);
            }
        }
    }
    assert.deepEqual(offenders, [],
        '切出来的包不许爬回宿主——一旦 import ai-panel，它就重新成为整张闭包图的一部分：\n'
        + offenders.join('\n'));
});

test('② 包不得操作真实 DOM（注入页面的脚本字符串不算）', () => {
    const offenders = [];
    // 判据要求 `.` 后紧跟标识符：`document.getElementById` 命中，而正则字面量里的
    // `/context window.*(exceed)/` 不命中（`. 后面是 *`）——后者是 普查时
    // 误报出来的：ai-constants 的上下文超窗正则被当成了 DOM 访问。
    for (const pkg of PACKAGES) {
        for (const f of filesOf(pkg)) {
            const code = strip(readFileSync(f, 'utf8'));
            const m = code.match(/\b(document|window|navigator)\.(?=[A-Za-z_$])/);
            if (!m) continue;
            const idx = code.indexOf(m[0], m.index);
            const ctx = code.slice(Math.max(0, idx - 40), idx + 40).replace(/\s+/g, ' ');
            offenders.push(`${pkg.name}: ${label(f)} 含 ${m[0]}（…${ctx}…）`);
        }
    }
    assert.deepEqual(offenders, [],
        '包是纯逻辑，不该依赖浏览器环境（要在 worker / node 里也能跑）：\n' + offenders.join('\n'));
});

test('③ 包不得直接用宿主存储（localStorage / sessionStorage）', () => {
    const offenders = [];
    for (const pkg of PACKAGES) {
        for (const f of filesOf(pkg)) {
            const code = strip(readFileSync(f, 'utf8'));
            if (/\b(localStorage|sessionStorage)\b/.test(code)) offenders.push(`${pkg.name}: ${label(f)}`);
        }
    }
    assert.deepEqual(offenders, [],
        '存储要走注入的 deps（宿主决定用 localStorage 还是别的）：\n' + offenders.join('\n'));
});

test('登记表自身有效：每个包都能解析到至少一个文件', () => {
    const empty = PACKAGES.filter((pkg) => filesOf(pkg).length === 0).map((pkg) => pkg.name);
    assert.deepEqual(empty, [],
        '这些包登记了但找不到文件（改名 / 移动后必须同步本表，否则它的边界检查静默失效）：'
        + empty.join(', '));
});
