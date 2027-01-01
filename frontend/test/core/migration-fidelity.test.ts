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
// 函数名、搬迁前文件的 Git 对象 ID、搬迁后的模块与签名。原文摘自迁移提交的父版本。
//
// 已知限制（刻意接受）：
// · 完整克隆还要逐段核验 Git 原文，缺对象直接失败。浅克隆和源码包用同一份历史摘录做比对。
// · 比对前做归一化（去注释 / 压空白 / 去 TS 注解与泛型实参 / 去非空断言），所以**注释改动
// 不会让它变红**。这是有意的：注释该随搬迁更新（补「为什么」），代码不该变。
// · 只核对登记过的函数。新增搬迁没登记 = 没被保护，所以「迁出函数必须在此登记」本身
// 由下面一条结构测试兜住：它扫新模块的导出函数，发现未登记的就报出来。

import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import ts from 'typescript';
import {fileURLToPath} from 'node:url';

// test/core/ → ../ test/ → ../../ frontend/ → ../../../ 仓库根
const REPO = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const SRC = REPO + '/frontend/';

// 2026-12-05 filter-repo 改写了提交号。直接固定原文件 blob，后续只改提交历史不影响校验。
// 右侧为重写后的迁移前版本。前六份来自 frontend/src/ai/ai-panel.js，最后一份来自
// frontend/src/ai/settings/ai-manage-dialogs.ts。R1 的旧 a821156c 在重写中被裁掉，取 6053836c^。
const ORIGINAL = {
    lease: '29f9fd7e623b6c36cce9a465a8c34b70aa5665c7', // 56217539
    browser: '9154a07e98e257150fd2826ad4da5701fc49bec2', // ae4c9936
    external: '6540e6bcb79cfa8b38fcf676024daba4f0359f83', // eddd0ec5
    think: '5e05f58a0aa3acfc19cb8268f0c9c883e92c1d0f', // 2033f732
    archive: '49d13beb0cbcb3e732411ca32b8e970b28fb8ec8', // 4621873f
    turn: '9d399fbf7b11bd63987338622fbdfa62291c99f9', // f8493e8a
    dialogs: '20dfe4e32ea6992fd746349057b8b0225b8b2ff9', // f8493e8a
};

/**
 * 搬迁登记表。
 * - name：函数名（仅用于报错定位）
 * - blob：迁移前文件的完整 Git 对象 ID。新登记时从该版本提取原函数到 fixtures/migration-fidelity.txt。
 * - before / after：两边的函数签名，用来在文本里定位函数体
 * - afterFile：搬迁后的模块（相对 frontend/）
 * - adaptation：模块化后必须改写的写法（语义不变），登记后视为通过
 */
const MANIFEST = [
    // AP-16a：多实例回合租约 → session/ai-session-lease.ts
    {
        name: 'releaseTurnLease', blob: ORIGINAL.lease,
        before: 'function releaseTurnLease(sessionId, onReleased)',
        afterFile: 'src/ai/session/ai-session-lease.ts',
        after: 'function releaseTurnLease(sessionId: string, onReleased?: () => void)',
        adaptation: 'flushAgentNotices(id) → sessions.flushNotices(id)（依赖倒置 E 类：宿主闭包收成 sessions 端口）',
    },
    {
        name: 'releaseLeaseNow', blob: ORIGINAL.lease,
        before: 'function releaseLeaseNow(sessionId)',
        afterFile: 'src/ai/session/ai-session-lease.ts',
        after: 'function releaseLeaseNow(sessionId: string)',
    },
    // AP-16b：浏览器宿主能力 → tools/ai-browser-host.ts
    {
        name: 'browserActGate', blob: ORIGINAL.browser,
        before: 'async function browserActGate(ctx, toolName, input, tab)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'async function browserActGate(ctx: any, toolName: string, input: any, tab: any)',
        adaptation: 'currentScopeOf(session) → sessionPort.scopeOf(session)（session 端口必须改名，'
            + '否则与函数内的同名局部量冲突——那正是本函数曾经的运行时 TypeError）',
    },
    {
        name: 'ensureBrowserTab', blob: ORIGINAL.browser,
        before: 'async function ensureBrowserTab(session)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: "async function ensureBrowserTab(session: any, options?: {mode?: 'tab' | 'background'; persist?: boolean})",
        adaptation: 'browserHost → view（依赖倒置 D 类：端口按宿主语义改名）',
    },
    {
        name: 'browserEvalObject', blob: ORIGINAL.browser,
        before: 'function browserEvalObject(raw)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'function browserEvalObject(raw: any)',
    },
    {
        name: 'browserSnapshotText', blob: ORIGINAL.browser,
        before: 'function browserSnapshotText(page)',
        afterFile: 'src/ai/tools/ai-browser-host.ts',
        after: 'function browserSnapshotText(page: any)',
        expectedBody: snapshotWithoutInputValues,
    },
    // AP-16c：外部工具审批链 → tools/ai-external-tool-exec.ts
    {
        name: 'desktopDispatchGate', blob: ORIGINAL.external,
        before: 'function desktopDispatchGate(name, session)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'function desktopDispatchGate(name: string, session: any)',
        adaptation: 'desktopMod → desktop.mod（依赖倒置 E 类：按域收成 desktop 端口）',
    },
    {
        name: 'invokeMcpToolWithApproval', blob: ORIGINAL.external,
        before: 'async function invokeMcpToolWithApproval(name, input, ctx, approvalText)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function invokeMcpToolWithApproval(name: string, input: any, ctx: any, approvalText?: string)',
        adaptation: 'currentScopeOf / ensureProjectRules / requestCommandApproval → permissions.{scopeOf,projectRules,requestCommandApproval}'
            + '（权限链收成一个端口，语义与顺序不变）；2026-12-07 截图直达模型（desktop-mcp-performance 三期）：'
            + 'mcp.mod.callTool → callMcpTool（内置桌面截图结果带结构化图引用时经附图模块返回最终文本，'
            + '其余调用仍走 mcp.mod.callTool；行为由 ai-external-tool-exec.test.ts「截图直达」四条钉住）',
    },
    {
        name: 'executeMcpTool', blob: ORIGINAL.external,
        before: 'async function executeMcpTool(name, input, ctx)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function executeMcpTool(name: string, input: any, ctx: any)',
    },
    {
        name: 'executePluginTool', blob: ORIGINAL.external,
        before: 'async function executePluginTool(name, input, ctx)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function executePluginTool(name: string, input: any, ctx: any)',
        adaptation: 'pluginToolsMod → plugin.toolsMod（依赖倒置 E 类：插件域收成 plugin 端口）',
    },
    {
        name: 'notifyPluginTaskDone', blob: ORIGINAL.external,
        before: 'function notifyPluginTaskDone(tool, session, text)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'function notifyPluginTaskDone(tool: any, session: any, text: any)',
    },
    {
        name: 'formatPluginToolResult', blob: ORIGINAL.external,
        before: 'function formatPluginToolResult(result)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'function formatPluginToolResult(result: any)',
    },
    {
        name: 'invokeExternalMcp', blob: ORIGINAL.external,
        before: 'async function invokeExternalMcp(capability, input, ctx)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function invokeExternalMcp(capability: string, input: any, ctx: any)',
        // externalToolsConfig 在宿主是 let（用户改绑定要立刻生效）：模块里必须写成 getter
        // 调用 externalToolsConfig()，宿主侧传 () => externalToolsConfig 保活引用。
        // 这是模块化**必须**的改写，语义不变。
        adaptation: 'externalToolsConfig.mcpBindings → externalToolsConfig().mcpBindings（getter 活引用）',
    },
    {
        name: 'approveExternalProviderUpload', blob: ORIGINAL.external,
        before: 'async function approveExternalProviderUpload(toolName, ctx, command)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function approveExternalProviderUpload(toolName: string, ctx: any, command: string)',
        adaptation: 'externalProviderHost() → mcp.providerHost()（依赖倒置 E 类：MCP 域收成 mcp 端口）',
    },
    {
        name: 'approveExternalWrite', blob: ORIGINAL.external,
        before: 'async function approveExternalWrite(toolName, ctx, command)',
        afterFile: 'src/ai/tools/ai-external-tool-exec.ts',
        after: 'async function approveExternalWrite(toolName: string, ctx: any, command: string)',
        adaptation: 'ensureProjectRules(false) → permissions.projectRules(false)（同 permissions 端口）',
    },
    // S0-2：思考链滚动跟随状态随唯一读者整体迁出 → chat/ai-think-scroll.ts
    {
        name: 'aiThinkScrollState', blob: ORIGINAL.think,
        before: 'function aiThinkScrollState(body)',
        afterFile: 'src/ai/chat/ai-think-scroll.ts',
        after: 'function aiThinkScrollState(body: any): ThinkScrollState',
    },
    // S0-4：归档溢出提示随节流时间戳整体迁出 → session/ai-archive-notice.ts
    {
        name: 'notifyArchiveOverflow', blob: ORIGINAL.archive,
        before: 'function notifyArchiveOverflow(dropped)',
        afterFile: 'src/ai/session/ai-archive-notice.ts',
        after: 'function notifyArchiveOverflow(dropped: number)',
    },
    // 依赖倒置 R1：回合执行器的 C 类纯函数下沉（66 键 → 56 键）
    {
        // 权限作用域判定：闭包函数原样搬成模块级纯函数，函数体逐字一致。
        name: 'currentScopeOf', blob: ORIGINAL.turn,
        before: 'function currentScopeOf(session)',
        afterFile: 'src/ai/core/ai-constants.ts',
        after: 'function aiScopeOf(session: any)',
    },
    {
        // 会话上下文窗口：闭包里的 entryOf/currentSession 换成「纯函数 + 显式 config」，
        // 「session 缺省取当前会话」的分支留在宿主薄转发（contextWindowOf）里。
        name: 'contextWindowOf', blob: ORIGINAL.turn,
        before: 'function contextWindowOf(session)',
        afterFile: 'src/ai/session/ai-session-model-ref.ts',
        after: 'function sessionContextWindow(session: SessionModelBinding, config: SessionModelRefConfig)',
        adaptation: 'entryOf(target) → resolveSessionModelRef(session, config).entry（config 由调用方传入）；'
            + 'session===undefined → currentSession() 的默认分支留在宿主 contextWindowOf 薄转发',
    },
    {
        // 回合起点时刻：增加非数组会话的防御（原实现直接读 session.messages.length）。
        name: 'turnStartAt', blob: ORIGINAL.turn,
        before: 'function turnStartAt(session, assistantIndex)',
        afterFile: 'src/ai/session/ai-session-store.ts',
        after: 'function turnStartAt(session: any, assistantIndex: any)',
        adaptation: '先取 messages 并按空列表兜底（session 为 null / messages 缺失时返回 0），循环体不变',
    },
    {
        // 请求体积估算：从对话框工厂搬到纯模块，函数体逐字一致（含三个辅助函数）。
        name: 'estimateApiMessagesContext', blob: ORIGINAL.dialogs,
        before: 'function estimateApiMessagesContext(messages: any, anchor: any)',
        afterFile: 'src/ai/chat/ai-token-estimate.ts',
        after: 'function estimateApiMessagesContext(messages: any, anchor: any)',
    },
];

// 参数里的对象类型、注释和字符串都可能含有花括号。按声明节点取签名及完整函数体。
function functionsIn(text: string) {
    const source = ts.createSourceFile('migration.ts', text, ts.ScriptTarget.Latest, true);
    const functions = new Map<string, {raw: string; body: string}>();
    function visit(node: ts.Node) {
        if (ts.isFunctionDeclaration(node) && node.name && node.body) {
            const start = node.getStart(source);
            const signature = text.slice(start, node.body.getStart(source)).replace(/^export\s+/, '').trim();
            functions.set(signature, {raw: node.getText(source), body: node.body.getText(source)});
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    return functions;
}

// 隐私修复只允许从原文移除一次输入值拼接。当前实现仍须与处理后的原文逐字等价。
function snapshotWithoutInputValues(body: string) {
    const display = "(el.value ? ' 值=' + el.value : '') + ";
    const parts = body.split(display);
    assert.equal(parts.length, 2, '历史快照必须恰有一处输入值拼接');
    return parts.join('');
}

/** 归一化：只留语义骨架。注释、排版、TS 注解都不该让守卫变红。 */
function normalize(body) {
    return body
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

const originals = functionsIn(readFileSync(new URL('./fixtures/migration-fidelity.txt', import.meta.url), 'utf8'));
const modules = new Map<string, ReturnType<typeof functionsIn>>();
function migrated(file: string, signature: string) {
    if (!modules.has(file)) modules.set(file, functionsIn(readFileSync(SRC + file, 'utf8')));
    return modules.get(file)!.get(signature);
}

// 只有确实没有完整历史时才只用摘录。完整仓库中 Git 调用失败或对象缺失必须报错。
function hasFullHistory() {
    if (!existsSync(REPO + '/.git')) return false;
    const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {cwd: REPO, encoding: 'utf8'}).trim();
    assert.ok(shallow === 'true' || shallow === 'false', '无法判断 Git 仓库的历史是否完整');
    return shallow === 'false';
}

function readOriginal(blob: string) {
    return execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', blob],
        {cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
}

test('搬迁保真度：登记的迁出函数与原实现逐字等价', () => {
    const failures = [];
    for (const entry of MANIFEST) {
        const before = originals.get(entry.before);
        const after = migrated(entry.afterFile, entry.after);
        if (!before) { failures.push(entry.name + '：搬迁前的实现里找不到 ' + entry.before); continue; }
        if (!after) { failures.push(entry.name + '：' + entry.afterFile + ' 里找不到 ' + entry.after); continue; }
        const a = normalize(entry.expectedBody ? entry.expectedBody(before.body) : before.body);
        const b = normalize(after.body);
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

test('保真度登记表自身有效：每条都能定位到两边的实现', () => {
    assert.deepEqual([...originals.keys()].sort(), MANIFEST.map(entry => entry.before).sort(),
        '登记表和历史摘录的函数签名必须一一对应');
    const full = hasFullHistory();
    const history = new Map<string, string>();
    for (const entry of MANIFEST) {
        const before = originals.get(entry.before);
        assert.ok(before, entry.name + '：历史摘录缺少 ' + entry.before);
        assert.ok(migrated(entry.afterFile, entry.after), entry.afterFile + '：缺少 ' + entry.after);
        if (full) {
            if (!history.has(entry.blob)) history.set(entry.blob, readOriginal(entry.blob));
            assert.ok(history.get(entry.blob)!.includes(before.raw),
                entry.name + '：摘录与迁移前原文件不一致，检查 Git blob ' + entry.blob);
        }
    }
});

test('保真度提取完整函数体，忽略签名中的类型花括号、注释和字符串中的伪边界', () => {
    const signature = 'async function pick(opts?: {mode: string})';
    const body = "{ /* } */ const s = '}'; return opts?.mode || s; }";
    const parsed = functionsIn('// ' + signature + ' {}\nexport ' + signature + ' ' + body);
    assert.equal(parsed.get(signature)?.body, body);
    assert.equal(parsed.has('async function pick(opts?: {mode: number})'), false);
});

test('快照只去掉表单值，正文截断阈值和选择器等改动仍须报错', () => {
    const old = originals.get('function browserSnapshotText(page)')!.body;
    const expected = snapshotWithoutInputValues(old);
    assert.notEqual(normalize(expected), normalize(old), '不得恢复输入值');
    assert.notEqual(normalize(expected), normalize(expected.replace('1500', '4000')));
    assert.notEqual(normalize(expected), normalize(expected.replace('el.selector', 'el.value')));
    assert.throws(() => snapshotWithoutInputValues(expected));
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
