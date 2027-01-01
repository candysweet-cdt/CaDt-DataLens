// state-ownership.test.ts：R5「服务化射程」的守卫（登记 + 只减不增）。
//
// 为什么需要它：arch-policy.mjs 的「状态服务化判据」原本只写了
// 「main.js 顶层的裸 let」，而实际最大的状态簇在 ai-panel.ts 的**闭包**里（142 个）。
// 字面口径不在射程内 → 第 0 刀扩射程会被当成"临时加规矩"。本守卫把那句判据变成
// 可执行的东西：登记一张 ≥20 的最大簇表，实际值超过登记值即红，服务化落地后必须下调。
//
// 口径（与 arch-policy.mjs R5 一致，改一处要同步另一处）：
// 计入：模块级（缩进 0）或顶层工厂 `createXxx(){…}` 函数体（缩进 4）的 let/var，
// 以及该层级的 `const x = new Map()/Set()/WeakMap()/WeakSet()`
// 不计：函数内部的局部 let —— 那是实现细节，不是状态所有权
// 若把函数内 let 也数进来，ai-panel 会变成 381、全仓 3,572（几乎每个文件都"超标"），
// 那样的阈值只会制造噪音。
//
// 本守卫**不做**「全仓 ≤N」硬阈值：240 个文件有此类声明，一刀切等于让所有人加豁免。
// 它只保证「已经点名的最大簇不许悄悄回涨」——回涨正是 11-15 → 11-29 那 14 天发生的事
// （ai-panel 12,300 → 22,877）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import ts from 'typescript';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SERVICE_TARGETS} from '../../arch-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', '..', 'src');

const MUTABLE = /^(?:export\s+)?(?:let|var)\s+[A-Za-z_$]/;
const CONTAINER = /^(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\s*\(/;

/**
 * 按 R5 口径数一个文件里的宿主顶层可变状态声明（**用 TypeScript AST，不按缩进**）。
 *
 * 为什么改成 AST（2026-12-02）：原实现按「缩进 0 或 4」判，在**格式不统一**的文件上会数错。
 * 典型例：`editor/editor-groups.ts` / `bridge/bridge-memo-view.ts` 里有模块级函数
 * （缩进 0），它们的函数体也在缩进 4，于是几十个**函数内部局部 let** 被当成宿主状态：
 * 前者数出 26（真实 18），后者数出 24（真实 11）。
 *
 * 更危险的是反例：`ai/ai-panel.ts` 里 `requestActionApproval` / `requestApproval` 两个
 * 内层函数被写成了**缩进 0**（JS 不依赖缩进，它们仍在 createAIPanel 内）。缩进口径在这种
 * 文件上凑巧算对（113），但只要有人把某个内层函数改回缩进 4，数字就会莫名变化。
 *
 * AST 直接判断变量语句是否直属模块或 create/init 工厂的函数体，
 * 与格式无关。实测三方对账（缩进 / 手写括号匹配 / AST）后以 AST 为准：
 *   ai-panel 113（三方一致）、editor-groups 18、bridge-memo-view 11。
 */
function countHostState(source, filePath) {
    const scriptKind = /\.tsx?$/.test(filePath) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);

    const isFactory = (node) => (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node))
        && !!node.name && /^(?:create|init)[A-Z]/.test(node.name.text);

    const isContainerInit = (node) => {
        const init = node.initializer;
        return !!init && ts.isNewExpression(init) && ts.isIdentifier(init.expression)
            && ['Map', 'Set', 'WeakMap', 'WeakSet'].includes(init.expression.text);
    };

    let n = 0;
    const visit = (node) => {
        // SourceFile 没有父节点，必须直接识别。只看直属变量语句，排除 for 初始化和 catch 参数。
        if (ts.isVariableStatement(node)) {
            const scope = node.parent;
            if (scope === sf || (ts.isBlock(scope) && isFactory(scope.parent))) {
                const list = node.declarationList;
                const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
                for (const decl of list.declarations) {
                    if (!isConst || isContainerInit(decl)) n += 1;
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return n;
}

test('R5 统计模块直属状态：未初始化的 let/var、多声明、四种容器各计一次', () => {
    const source = `
        export let backend: unknown, runtime = null;
        var pending;
        const cache = new Map<string, string>(), active = new Set();
        const nodes = new WeakMap(), visited = new WeakSet();
        const limit = 12;
    `;
    assert.equal(countHostState(source, 'host.ts'), 7);
});

test('R5 同时统计模块和 create/init 工厂的直属状态', () => {
    const source = `
        let app = null;
        function createPanel() {
            let ready = false;
            const streams = new Map();
        }
        function initShell() { var open = false; }
    `;
    assert.equal(countHostState(source, 'host.ts'), 4);
});

test('R5 不计普通函数、回调、局部块与循环变量', () => {
    const source = `
        function createPanel(ready: boolean) {
            if (ready) { let local = 1; }
            for (let i = 0; i < 2; i++) { const temp = new Set(); }
            return () => { let callbackLocal = 1; };
        }
        function helper() { let local = 1; const cache = new Map(); }
        try { let temporary = 1; } catch (err) {}
    `;
    assert.equal(countHostState(source, 'host.ts'), 0);
});

const DECISIONS = new Set(['planned', 'partial', 'exempt']);

test('R5 登记表本身合法：文件存在、decision 枚举内、note 非空', () => {
    const problems = [];
    for (const t of SERVICE_TARGETS) {
        if (!existsSync(join(SRC, t.file))) problems.push(t.file + '：文件不存在（改名了？同步 SERVICE_TARGETS）');
        if (!DECISIONS.has(t.decision)) problems.push(t.file + '：decision 非法（' + t.decision + '）');
        if (!t.note || t.note.length < 10) problems.push(t.file + '：note 太短，写清为什么这样处置');
        if (!Number.isInteger(t.mutable) || t.mutable <= 0) problems.push(t.file + '：mutable 必须是正整数');
    }
    assert.deepEqual(problems, [], 'R5 登记表有问题：\n' + problems.join('\n'));
    assert.ok(SERVICE_TARGETS.length >= 8,
        '只登记了 ' + SERVICE_TARGETS.length + ' 个状态簇（下限 8）：登记表被删或被截断了？');
});

test('R5 宿主顶层可变状态只减不增', () => {
    const problems = [];
    let checked = 0;
    for (const t of SERVICE_TARGETS) {
        const path = join(SRC, t.file);
        if (!existsSync(path)) continue; // 上一条已报
        const actual = countHostState(readFileSync(path, 'utf8'), path);
        checked += 1;
        if (actual > t.mutable) {
            problems.push(t.file + '：宿主顶层可变状态 ' + actual + ' 个，超过登记值 ' + t.mutable + '。\n'
                + '    新增状态请放进 state/ 的服务（core/ui/container.ts 装配），不要把 let 加回宿主。\n'
                + '    确属合理的上调，改 arch-policy.mjs 的 SERVICE_TARGETS 并在提交信息里说明。');
        }
    }
    assert.deepEqual(problems, [], 'R5 违规：\n' + problems.join('\n'));
    assert.equal(checked, SERVICE_TARGETS.length, '有登记项没被检查（文件缺失？）');
    // 诊断走 stderr：测试路径不许往 stdout 写纯文本（见 AGENTS.md「错误处理」）
    process.stderr.write('[state-ownership] 核对 ' + checked + ' 个登记状态簇\n');
});

// 反向验证：口径扫描本身不能悄悄失效。
// 没有这条，正则漂移（比如顶层工厂从 create 改名成 make）会让所有文件都数出 0，
// 守卫变成永远绿的空转——这比没有守卫更糟。
test('R5 统计口径有效：ai-panel 的闭包状态必须被数到', () => {
    const panel = SERVICE_TARGETS.find((t) => t.file === 'ai/ai-panel.ts');
    assert.ok(panel, 'SERVICE_TARGETS 里少了 ai/ai-panel.ts');
    const actual = countHostState(readFileSync(join(SRC, panel.file), 'utf8'), join(SRC, panel.file));
    // 专用审批编辑器表已随功能删除，审批工厂仅保留当前卡和折叠标志。
    // 哨兵仍按同一组功能的实际 AST 计数，绝不降低 40 的下限；同时单独限制宿主不得回涨。
    const workflow = join(SRC, 'ai/approval/approval-workflow.ts');
    const extracted = countHostState(readFileSync(workflow, 'utf8'), workflow);
    assert.equal(extracted, 2, '审批工厂只持有当前卡标识和折叠状态');
    const hosts = join(SRC, 'ai/chat/ai-message-hosts.ts');
    const viewport = join(SRC, 'ai/chat/ai-message-viewport.ts');
    const hostState = countHostState(readFileSync(hosts, 'utf8'), hosts);
    const viewportState = countHostState(readFileSync(viewport, 'utf8'), viewport);
    assert.equal(hostState, 2, '消息宿主只有标签表和销毁标记');
    assert.equal(viewportState, 1, '滑轨实例归属视口');
    const stateIn = (file: string) => countHostState(readFileSync(join(SRC, file), 'utf8'), join(SRC, file));
    const display = stateIn('ai/settings/ai-settings-display.ts');
    const controls = stateIn('ai/settings/ai-settings-controls.ts');
    const input = stateIn('ai/chat/ai-input-bindings.ts');
    assert.equal(display, 2, '字体保存与显示快照归属显示域');
    assert.equal(controls, 5, '两个浮层各有节点及句柄，外加共享销毁标记');
    assert.equal(input, 4, '组字状态、挂载标志、停止选项及计时器归属输入绑定');
    const budget = stateIn('ai/chat/ai-context-budget.ts');
    const compact = stateIn('ai/session/ai-compact-policy.ts');
    // 面板的 dismissedPlanApproval 已迁为 createPlanDismissals 按会话维护的 Map。
    const planDismissals = stateIn('ai/chat/ai-plan-approval.ts');
    assert.equal(planDismissals, 1, '计划审批收起状态只归属计划审批模块');
    assert.equal(budget, 1, '组装 usage 锚点归属预算域');
    assert.equal(compact, 1, '自动压缩连击计数只归属压缩策略（实际溢出恢复由轮内原请求持有者负责）');
    // 面板的 loadingEarlier 重入锁已迁为逐宿主的 scroll.paging。状态表替代原来的单个 let；
    // 贴底、槽宽、平滑期、截图暂停原本就在滚动模块，不计入面板迁出量。
    const scrollState = stateIn('core/conversation/conversation-scroll-state.ts');
    assert.equal(scrollState, 5, '滚动模块只持有宿主状态表与四项滚动状态');
    const chat = readFileSync(join(SRC, 'ai/compose/chat-factory.ts'), 'utf8');
    assert.match(chat, /const scroll\s*=\s*conversationScrollState\(host\);\s*if\s*\(scroll\.paging\b/);
    assert.match(chat, /scroll\.paging\s*=\s*true;\s*try\s*\{[\s\S]*?finally\s*\{\s*scroll\.paging\s*=\s*false;/);
    assert.ok(actual <= 25, '不得把迁出的审批、消息、输入、设置和预算状态重新堆回面板');
    // 只计原有状态，不用新增的生命周期标志冲抵。
    assert.ok(actual + extracted + planDismissals + (hostState - 1) + viewportState + display + (controls - 1) + (input - 3) + budget + compact + (scrollState - 4) >= 40,
        'ai-panel 与其审批、消息工厂的原闭包声明计数异常：' + actual + '+' + extracted);
});
