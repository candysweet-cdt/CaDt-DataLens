// migration-fidelity.test.ts —— 域搬迁的**保真度**守卫：核对迁出的函数与搬迁前的实现逐字等价。
//
// 为什么需要它（的真实教训）：把 ai-panel.ts 拆成模块的六批里，有一处搬坏了——
// browserSnapshotText 的正文段被改写成「固定三行 / 上限 4000 / 不压平空白 / 空正文也输出」，
// 而原实现是「压平空白 / 1500 字截断并标注已截断 / 空正文不输出」。后果是上下文预算变大、
// 模型误以为读到全文、`if (lines.length === 1)` 兜底变成死代码。
//
// **当时 typecheck 过、38 条行为测试过、源码切片断言也过，一处都没报。** 因为这些守卫验的是
// 「代码在不在 / 类型对不对 / 被点名的性质还在不在」，没有一条验「搬过来的代码和原来一样」。
// 最后是靠一个临时脚本用 `git show <搬迁前 rev>` 逐字比对才发现的。
//
// 这个文件把那次的临时脚本固化下来：每迁出一个函数，就在 MANIFEST 里登记一行——
// 函数名、搬迁前的提交、搬迁前所在文件、搬迁后的模块与签名。守卫每次跑都重新比对。
//
// 已知限制（刻意接受）：
// · 依赖 git 历史。浅克隆 / 无 .git 的环境会 skip（不是 fail）——那种环境下没有可比对的真源。
// · 比对前做归一化（去注释 / 压空白 / 去 TS 注解与泛型实参 / 去非空断言），所以**注释改动
// 不会让它变红**。这是有意的：注释该随搬迁更新（补「为什么」），代码不该变。
// · 只核对登记过的函数。新增搬迁没登记 = 没被保护，所以「迁出函数必须在此登记」本身
// 由下面一条结构测试兜住：它扫新模块的导出函数，发现未登记的就报出来。

import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

// test/core/ → ../ test/ → ../../ frontend/ → ../../../ 仓库根
const REPO = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const SRC = REPO + '/frontend/';

/**
 * 搬迁登记表。
 * - name：函数名（仅用于报错定位）
 * - rev：**搬迁那个提交的父提交**（原实现最后一次出现在 ai-panel.ts 的版本）
 * - from：搬迁前所在文件（相对仓库根）
 * - before / after：两边的函数签名，用来在文本里定位函数体
 * - afterFile：搬迁后的模块（相对 frontend/）
 * - adaptation：模块化后必须改写的写法（语义不变），登记后视为通过
 */
const MANIFEST = [
    // AP-16a：多实例回合租约 → session/ai-session-lease.ts
    {
        name: 'releaseTurnLease', rev: '8894f750^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function releaseTurnLease(sessionId, onReleased)',
        afterFile: 'src/ai/session/ai-session-lease.ts',
        after: 'function releaseTurnLease(sessionId: string, onReleased?: () => void)',
        adaptation: 'flushAgentNotices(id) → sessions.flushNotices(id)（依赖倒置 E 类：宿主闭包收成 sessions 端口）',
    },
    {
        name: 'releaseLeaseNow', rev: '8894f750^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function releaseLeaseNow(sessionId)',
        afterFile: 'src/ai/session/ai-session-lease.ts',
        after: 'function releaseLeaseNow(sessionId: string)',
    },
    // AP-16b：浏览器宿主能力 → tools/ai-browser-host.ts
    {
        name: 'browserActGate', rev: 'a363c5a0^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function browserActGate(ctx, toolName, input, tab)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'async function browserActGate(ctx: any, toolName: string, input: any, tab: any)',
        adaptation: 'currentScopeOf(session) → sessionPort.scopeOf(session)（session 端口必须改名，'
            + '否则与函数内的同名局部量冲突——那正是本函数曾经的运行时 TypeError）',
    },
    {
        name: 'ensureBrowserTab', rev: 'a363c5a0^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function ensureBrowserTab(session)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'async function ensureBrowserTab(session: any)',
        adaptation: 'browserHost → view（依赖倒置 D 类：端口按宿主语义改名）',
    },
    {
        name: 'browserEvalObject', rev: 'a363c5a0^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function browserEvalObject(raw)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'function browserEvalObject(raw: any)',
    },
    {
        name: 'browserSnapshotText', rev: 'a363c5a0^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function browserSnapshotText(page)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'function browserSnapshotText(page: any)',
    },
    // AP-16c：外部工具审批链 → tools/ai-external-tool-exec.ts
    {
        name: 'desktopDispatchGate', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function desktopDispatchGate(name, session)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'function desktopDispatchGate(name: string, session: any)',
        adaptation: 'desktopMod → desktop.mod（依赖倒置 E 类：按域收成 desktop 端口）',
    },
    {
        name: 'invokeMcpToolWithApproval', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function invokeMcpToolWithApproval(name, input, ctx, approvalText)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function invokeMcpToolWithApproval(name: string, input: any, ctx: any, approvalText?: string)',
        adaptation: 'currentScopeOf / ensureProjectRules / requestCommandApproval → permissions.{scopeOf,projectRules,requestCommandApproval}'
            + '（权限链收成一个端口，语义与顺序不变）；2026-12-07 截图直达模型（desktop-mcp-performance 三期）：'
            + 'mcp.mod.callTool → callMcpTool（内置桌面截图结果带结构化图引用时经附图模块返回最终文本，'
            + '其余调用仍走 mcp.mod.callTool；行为由 ai-external-tool-exec.test.ts「截图直达」四条钉住）',
    },
    {
        name: 'executeMcpTool', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function executeMcpTool(name, input, ctx)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function executeMcpTool(name: string, input: any, ctx: any)',
    },
    {
        name: 'executePluginTool', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function executePluginTool(name, input, ctx)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function executePluginTool(name: string, input: any, ctx: any)',
        adaptation: 'pluginToolsMod → plugin.toolsMod（依赖倒置 E 类：插件域收成 plugin 端口）',
    },
    {
        name: 'notifyPluginTaskDone', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function notifyPluginTaskDone(tool, session, text)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'function notifyPluginTaskDone(tool: any, session: any, text: any)',
    },
    {
        name: 'formatPluginToolResult', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'function formatPluginToolResult(result)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'function formatPluginToolResult(result: any)',
    },
    {
        name: 'invokeExternalMcp', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function invokeExternalMcp(capability, input, ctx)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function invokeExternalMcp(capability: string, input: any, ctx: any)',
        // externalToolsConfig 在宿主是 let（用户改绑定要立刻生效）：模块里必须写成 getter
        // 调用 externalToolsConfig()，宿主侧传 () => externalToolsConfig 保活引用。
        // 这是模块化**必须**的改写，语义不变。
        adaptation: 'externalToolsConfig.mcpBindings → externalToolsConfig().mcpBindings（getter 活引用）',
    },
    {
        name: 'approveExternalProviderUpload', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function approveExternalProviderUpload(toolName, ctx, command)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function approveExternalProviderUpload(toolName: string, ctx: any, command: string)',
        adaptation: 'externalProviderHost() → mcp.providerHost()（依赖倒置 E 类：MCP 域收成 mcp 端口）',
    },
    {
        name: 'approveExternalWrite', rev: '424a5252^', from: 'frontend/src/ai/ai-panel.js',
        before: 'async function approveExternalWrite(toolName, ctx, command)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function approveExternalWrite(toolName: string, ctx: any, command: string)',
        adaptation: 'ensureProjectRules(false) → permissions.projectRules(false)（同 permissions 端口）',
    },
    // S0-2：思考链滚动跟随状态随唯一读者整体迁出 → chat/ai-think-scroll.ts
    {
        name: 'aiThinkScrollState', rev: 'd3cf84d1', from: 'frontend/src/ai/ai-panel.js',
        before: 'function aiThinkScrollState(body)',
        afterFile: 'src/ai/chat/ai-think-scroll.ts',
        after: 'function aiThinkScrollState(body: any): ThinkScrollState',
    },
    // S0-4：归档溢出提示随节流时间戳整体迁出 → session/ai-archive-notice.ts
    {
        name: 'notifyArchiveOverflow', rev: 'cf93d5f6', from: 'frontend/src/ai/ai-panel.js',
        before: 'function notifyArchiveOverflow(dropped)',
        afterFile: 'src/ai/session/ai-archive-notice.ts',
        after: 'function notifyArchiveOverflow(dropped: number)',
    },
    // 依赖倒置 R1：回合执行器的 C 类纯函数下沉（66 键 → 56 键）
    {
        // 权限作用域判定：闭包函数原样搬成模块级纯函数，函数体逐字一致。
        name: 'currentScopeOf', rev: 'a821156c', from: 'frontend/src/ai/ai-panel.js',
        before: 'function currentScopeOf(session)',
        afterFile: 'src/ai/core/ai-constants.ts',
        after: 'function aiScopeOf(session: any)',
    },
    {
        // 会话上下文窗口：闭包里的 entryOf/currentSession 换成「纯函数 + 显式 config」，
        // 「session 缺省取当前会话」的分支留在宿主薄转发（contextWindowOf）里。
        name: 'contextWindowOf', rev: 'a821156c', from: 'frontend/src/ai/ai-panel.js',
        before: 'function contextWindowOf(session)',
        afterFile: 'src/ai/session/ai-session-model-ref.ts',
        after: 'function sessionContextWindow(session: any, config: SessionModelRefConfig)',
        adaptation: 'entryOf(target) → resolveSessionModelRef(session, config).entry（config 由调用方传入）；'
            + 'session===undefined → currentSession() 的默认分支留在宿主 contextWindowOf 薄转发',
    },
    {
        // 回合起点时刻：增加非数组会话的防御（原实现直接读 session.messages.length）。
        name: 'turnStartAt', rev: 'a821156c', from: 'frontend/src/ai/ai-panel.js',
        before: 'function turnStartAt(session, assistantIndex)',
        afterFile: 'src/ai/session/ai-session-store.ts',
        after: 'function turnStartAt(session: any, assistantIndex: any)',
        adaptation: '先取 messages 并按空列表兜底（session 为 null / messages 缺失时返回 0），循环体不变',
    },
    {
        // 请求体积估算：从对话框工厂搬到纯模块，函数体逐字一致（含三个辅助函数）。
        name: 'estimateApiMessagesContext', rev: 'a821156c', from: 'frontend/src/ai/settings/ai-manage-dialogs.ts',
        before: 'function estimateApiMessagesContext(messages: any, anchor: any)',
        afterFile: 'src/ai/chat/ai-token-estimate.ts',
        after: 'function estimateApiMessagesContext(messages: any, anchor: any)',
    },
];

/** 按花括号配对截出函数体（从签名处开始）。 */
function extractFn(text, signature) {
    const start = text.indexOf(signature);
    if (start < 0) return null;
    let depth = 0;
    let seen = false;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '{') { depth += 1; seen = true; }
        else if (ch === '}') {
            depth -= 1;
            if (seen && depth === 0) return text.slice(start, i + 1);
        }
    }
    return null;
}

/** 归一化：只留语义骨架。注释、排版、TS 注解都不该让守卫变红。 */
function normalize(body) {
    const braceAt = body.indexOf('{');
    const bodyOnly = braceAt >= 0 ? body.slice(braceAt) : body;
    return bodyOnly
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/new ([A-Za-z_$][\w$]*)<[^<>]*>/g, 'new $1')
        .replace(/\b(let|const|var)\s+([A-Za-z_$][\w$]*)\s*:\s*[^=;]+?(?==)/g, '$1 $2 ')
        .replace(/\s+/g, ' ')
        .replace(/([A-Za-z_$][\w$]*)\s*!\s*\./g, '$1.')
        .replace(/([A-Za-z_$][\w$]*)\s*:\s*(?:string|number|boolean|any|void|unknown|never)\s*(?=[,)])/g, '$1')
        .replace(/\s*([{}();,:])\s*/g, '$1')
        .trim();
}

function gitShow(rev, path) {
    return execFileSync('git', ['show', `${rev}:${path}`], {cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
}

function revExists(rev) {
    try {
        execFileSync('git', ['cat-file', '-e', `${rev}^{commit}`], {cwd: REPO, stdio: 'ignore'});
        return true;
    } catch (e) {
        return false;
    }
}

function hasGit() {
    try {
        execFileSync('git', ['rev-parse', '--git-dir'], {cwd: REPO, stdio: 'ignore'});
        return true;
    } catch (e) {
        return false;
    }
}

// 同一份历史文件只读一次（ai-panel.ts 有 1.2 MB，15 个函数各读一次太浪费）
const historyCache = new Map();
function historyOf(rev, path) {
    const key = rev + ':' + path;
    if (!historyCache.has(key)) historyCache.set(key, gitShow(rev, path));
    return historyCache.get(key);
}

test('搬迁保真度：登记的迁出函数与原实现逐字等价', (t) => {
    if (!hasGit()) {
        t.skip('没有 .git 历史可比对（浅克隆 / 打包环境）');
        return;
    }
    const missingRevs = [...new Set(MANIFEST.map((m) => m.rev))].filter((rev) => !revExists(rev));
    if (missingRevs.length) {
        t.skip('缺少历史提交：' + missingRevs.join(', '));
        return;
    }

    const failures = [];
    for (const entry of MANIFEST) {
        const oldText = historyOf(entry.rev, entry.from);
        const newText = readFileSync(SRC + entry.afterFile, 'utf8');
        const before = extractFn(oldText, entry.before);
        const after = extractFn(newText, entry.after);
        if (!before) { failures.push(entry.name + '：搬迁前的实现里找不到 ' + entry.before); continue; }
        if (!after) { failures.push(entry.name + '：' + entry.afterFile + ' 里找不到 ' + entry.after); continue; }
        const a = normalize(before);
        const b = normalize(after);
        if (a === b) continue;
        if (entry.adaptation) continue;   // 已人工确认的模块化改写
        // 给出第一处差异，便于定位
        const la = a.split(/(?<=[;{}])/);
        const lb = b.split(/(?<=[;{}])/);
        let idx = 0;
        while (idx < Math.max(la.length, lb.length) && (la[idx] || '').trim() === (lb[idx] || '').trim()) idx += 1;
        failures.push(entry.name + '：第 ' + idx + ' 段起不同\n'
            + '    搬迁前：「' + (la[idx] || '').trim().slice(0, 160) + '」\n'
            + '    搬迁后：「' + (lb[idx] || '').trim().slice(0, 160) + '」');
    }

    assert.deepEqual(failures, [],
        '迁出的函数与搬迁前实现不一致——搬迁应当只换位置，不换行为。\n'
        + '若确属必须的模块化改写（如宿主 let 改成 getter 调用），在 MANIFEST 那条上加 adaptation 并写明理由；\n'
        + '若是无意改动，把实现改回去，并补一条行为测试锁住它。\n\n' + failures.join('\n'));
});

test('保真度登记表自身有效：每条都能定位到两边的实现', (t) => {
    if (!hasGit() || !revExists(MANIFEST[0].rev)) {
        t.skip('没有 git 历史');
        return;
    }
    // 这条防的是「登记表腐化」：签名改过之后 extractFn 找不到函数，上一测试会静默跳过那一条。
    const problems = [];
    for (const entry of MANIFEST) {
        const newText = readFileSync(SRC + entry.afterFile, 'utf8');
        if (!extractFn(newText, entry.after)) {
            problems.push(entry.name + '：' + entry.afterFile + ' 里已找不到签名 ' + entry.after
                + '——函数改名 / 改签名后必须同步本登记表，否则这条保真度检查会静默失效');
        }
    }
    assert.deepEqual(problems, [], problems.join('\n'));
});

test('新增的搬迁必须登记：新模块里的导出函数要么在名单里，要么显式豁免', () => {
    // 防止「迁出了新函数但没登记」——没登记 = 没被保真度保护，而那正是搬坏 browserSnapshotText
    // 时的处境。这里按模块扫 exported function，与登记表对账。
    const registered = new Set(MANIFEST.map((m) => m.afterFile + '::' + m.name));
    // 迁移承载体（factory 返回的 handler 对象、工具 bundle 的键）不是被搬迁的具名函数，
    // 或已经在别处有行为测试覆盖；豁免要写理由。
    const EXEMPT = {
        'src/ai/tools/bundles/memory-bundle.ts': '工具 bundle：handler 是对象键，行为由 ai-tool-wiring + 工具级测试覆盖',
        'src/ai/tools/bundles/browser-bundle.ts': '同上',
        'src/ai/tools/bundles/timer-bundle.ts': '同上（含 createCountupStopSuppressor 的状态机，由 timer-bundle 行为测试覆盖）',
        'src/ai/session/ai-session-lease.ts': '工厂只导出 createSessionLease（返回上面两个已登记的函数）',
        'src/ai/tools/ai-browser-host.ts': '工厂只导出 createBrowserHost（返回已登记的四个函数）',
        'src/ai/tools/ai-external-tool-exec.ts': '工厂只导出 createExternalToolExec（返回已登记的九个函数）',
    };
    const offenders = [];
    for (const modulePath of Object.keys(EXEMPT)) {
        const text = readFileSync(SRC + modulePath, 'utf8');
        for (const m of text.matchAll(/^export (?:async )?function ([A-Za-z_$][\w$]*)/gm)) {
            const key = modulePath + '::' + m[1];
            if (registered.has(key)) continue;
            // 工厂函数本身不算被搬迁的实现
            if (/^create[A-Z]/.test(m[1])) continue;
            offenders.push(key);
        }
    }
    assert.deepEqual(offenders, [],
        '这些导出函数没有登记在 MANIFEST（也就没有保真度保护）：\n' + offenders.join('\n')
        + '\n要么登记，要么在 EXEMPT 里写清为什么不需要。');
});
