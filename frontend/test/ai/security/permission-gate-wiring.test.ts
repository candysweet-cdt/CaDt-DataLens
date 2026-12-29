// permission-gate-wiring.test.ts —— 权限档位能力表的接线守卫（源码级）。
//
// 表本身的行为在 permission-policy.test.ts 里；这里钉「真的接上了、且没接漏」：
// ① 执行侧 deny-only 兜底存在（executeToolInner 入口，读目录 group → 查表 → 只拦 deny）；
// ② 工具表末端按表过滤（toolsForScope 的两个返回点都过 filterByScopePolicy）；
// ③ 六个页面交互分支都调用 browserActGate（漏一个 = 该工具在 read 档能直接执行）；
// ④ 动作审批卡支持通用 rememberLabel，decideApproval 会把站点记进会话。

import {scopeDescription} from '../../../src/ai/panel/pure-misc.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const src = (rel) => readFileSync(fileURLToPath(new URL('../../../src/' + rel, import.meta.url)), 'utf8');

const panel = stripTypes(src('ai/ai-panel.ts'));
const toolDefs = src('ai/tools/ai-tool-defs.ts');
const card = src('ai/security/ai-action-approval-card.ts');

test('执行侧 deny-only 兜底：入口按能力表判定，只拦 deny', () => {
    assert.ok(/import \{[^}]*capabilityOfTool[^}]*policyDenyText[^}]*\} from '\.\/security\/permission-policy\.ts';/.test(panel),
        'ai-panel 必须导入能力表查询函数');
    assert.ok(panel.includes('const policyDenied = policyDenyText(name, capabilityOfTool(name, catalogEntry.group), currentScopeOf(ctx && ctx.session));'),
        'executeToolInner 入口必须有 deny-only 兜底');
    assert.ok(panel.includes('if (policyDenied) return policyDenied;'));
});

test('工具表末端过滤：两个返回点都过 filterByScopePolicy', () => {
    assert.ok(toolDefs.includes("import {capabilityOfTool, resolveScopePolicy} from '../security/permission-policy.ts';"));
    assert.ok(toolDefs.includes('function filterByScopePolicy(list: any, scope: any, planMode: any)'));
    assert.ok(toolDefs.includes('return filterByScopePolicy(list.filter((def: any) => def && allowed.has(def.name)), scope, planMode);'),
        '编排角色分支的返回也要过滤');
    assert.ok(toolDefs.includes('return filterByScopePolicy(list, scope, planMode);'), '完整工具表的返回要过滤');
});

test('六个页面交互分支都过 browserActGate（漏一个就是 read 档可直接执行）', () => {
    // 六个分支的执行体已随 AP-15c 迁到 tools/bundles/browser-bundle.ts；
    // 闸本身（browserActGate）仍在主文件，所以下面两条关于闸内部实现的断言仍读 panel。
    const browserBundle = src('ai/tools/bundles/browser-bundle.ts');
    // 闸本身已随 AP-16b 迁到 tools/ai-browser-host.ts：闸内实现断言读那边。
    const browserHost = src('ai/tools/ai-browser-host.ts');
    for (const tool of ['browser_click', 'browser_type', 'browser_press_key', 'browser_hover', 'browser_select', 'browser_resize']) {
        // 依赖倒置后闸经 deps 注入（gate.act / deps.browserActGate），两种形式都认
        const legacy = "const actGate = await browserActGate(ctx, '" + tool + "', input, tab);";
        const ported = "const actGate = await gate.act(ctx, '" + tool + "', input, tab);";
        assert.ok(browserBundle.includes(legacy) || browserBundle.includes(ported), tool + ' 分支缺少审批闸');
    }
    assert.ok(browserHost.includes('if (resolveScopePolicy(\'web_act\', scope) !== \'ask\') return \'\';'),
        '闸内必须查表决定是否弹卡');
    // 文案搬进注册表（P4 第 4 步）：case 只传 vars，记住键与文案在 ai-action-specs.js
    assert.ok(browserHost.includes("buildActionApprovalSpec('browser_act'"), '闸内审批必须经注册表构造');
    assert.ok(src('core/action-approval-spec.ts').includes("rememberLabel: '本会话允许操作该站点'"),
        '注册表必须带「记住」文案');
});

test('「记住」链路：卡片画勾选框、规格透传字段、decideApproval 落会话', () => {
    assert.ok(card.includes('approval.rememberLabel ||'), '卡片要支持通用 rememberLabel');
    assert.ok(card.includes("'data-ai-action-remember': 'session'"));
    assert.ok(card.includes("app ? {'data-ai-action-remember': 'desktop-app'} : {'data-ai-action-remember': 'session'}"),
        '桌面应用白名单与浏览器会话授权必须使用不同的勾选框值');
    assert.ok(card.includes("sessionBox.checked ? (app ? 'desktop-app' : 'session') : ''"));
    assert.ok(src('ai/tools/ai-external-tool-exec.ts').includes("answer.remember === 'desktop-app' && review.canAdd === true"),
        '仅明确勾选应用白名单并满足持久授权条件后方可请求写入');
    const actions = src('ai/approval/action-requests.ts');
    assert.ok(panel.includes('createApprovalWorkflow({'));
    assert.ok(src('ai/approval/approval-workflow.ts').includes('const actions = createActionRequests({'));
    assert.ok(actions.includes('rememberLabel: spec.rememberLabel,'), 'requestActionApproval 必须把 rememberLabel 带进 approval');
    assert.ok(actions.includes('rememberPayload: spec.rememberPayload,'));
    // 记住策略已迁到 ai/approval：断言「面板把决定权交给它」，
    // 分支细节由 test/ai/approval/remember-plan.test.ts 逐条覆盖（含 browser_act）。
    // 审批登记簿搬迁后，落点从 ai-panel 换到 approval/pending-registry.ts。
    const registry = src('ai/approval/pending-registry.ts');
    assert.ok(registry.includes('planRemember({'), 'decideApproval 必须经 ai/approval 计算记住策略');
    assert.ok(src('ai/approval/remember-plan.ts').includes("actionName === 'browser_act'"),
        'browser_act 的记住必须在策略层处理');
    assert.ok(registry.includes("action.target === 'browserOrigin'") || registry.includes('session.browserActAllowOrigins'),
        '记住结果写回宿主的会话站点集合');
});

test('会话字段两处登记：normalizeSession 与 buildSessionMeta', () => {
    // N2 起 normalizeSession 在 session/ai-session-normalize.ts
    assert.ok(src('ai/session/ai-session-normalize.ts').includes('browserActAllowOrigins: Array.isArray(raw.browserActAllowOrigins)'),
        'normalizeSession 必须归一该字段');
    const store = src('ai/session/ai-session-store.ts');
    assert.ok(store.includes('browserActAllowOrigins: Array.isArray(session && session.browserActAllowOrigins)'),
        'buildSessionMeta 必须落盘该字段');
});

test('auto 档文案与行为同源（页面交互也会问）', () => {
    const description = scopeDescription('auto');
    assert.match(description, /风险.*询问/);
    assert.match(description, /网页.*点击.*输入.*询问/, '页面点击和输入必须明确提示会询问');
});

test('工具表可见性与表一致：read 档看不到任何 deny 能力的工具', async () => {
    const {createAIToolDefs} = await import('../../../src/ai/tools/ai-tool-defs.ts');
    const {capabilityOfTool, resolveScopePolicy} = await import('../../../src/ai/security/permission-policy.ts');
    const {AI_TOOL_CATALOG} = await import('../../../src/ai/tools/ai-tool-defs.ts');
    const defs = createAIToolDefs({appControlOn: () => true, mcpToolDefs: () => []});
    const session = {id: 's-snapshot', scope: 'auto'};

    for (const scope of ['read', 'edit', 'auto', 'full']) {
        const names = defs.toolsForScope(scope, false, {...session, scope}).map((t) => t.name);
        for (const name of names) {
            const catalog = AI_TOOL_CATALOG[name];
            if (!catalog) continue;
            const capability = capabilityOfTool(name, catalog.group);
            assert.notEqual(resolveScopePolicy(capability, scope), 'deny',
                scope + ' 档下发了被表 deny 的工具：' + name);
        }
    }

    const readNames = defs.toolsForScope('read', false, {...session, scope: 'read'}).map((t) => t.name);
    for (const name of ['read_file', 'list_dir', 'web_search', 'browser_navigate', 'browser_snapshot']) {
        assert.ok(readNames.includes(name), 'read 档应能' + name);
    }
    for (const name of ['write_file', 'edit_file', 'delete_path', 'run_command', 'browser_click', 'browser_evaluate']) {
        assert.ok(!readNames.includes(name), 'read 档不该下发 ' + name);
    }
    const editNames = defs.toolsForScope('edit', false, {...session, scope: 'edit'}).map((t) => t.name);
    for (const name of ['write_file', 'delete_path', 'run_command', 'browser_click']) {
        assert.ok(editNames.includes(name), 'edit 档应下发 ' + name + '（走审批卡）');
    }
    assert.ok(editNames.includes('browser_evaluate'), 'browser_evaluate 在写权限档下发（走脚本审批卡）');
    const fullNames = defs.toolsForScope('full', false, {...session, scope: 'full'}).map((t) => t.name);
    assert.ok(fullNames.includes('browser_evaluate'), 'full 档应下发 browser_evaluate');
});
