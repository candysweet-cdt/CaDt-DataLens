// ai-tool-failure-guard-wiring.test.ts：工具熔断 / 循环检测的接线守卫（纯函数之外的「真的接上了吗」）。
// 纯函数测试只证明算法对，接线漏了照样不生效——这里用源码断言钉住 executeTool 包装层
// （单点三判据、探测不阻断、记账两路）、拦截阶梯（通知 → 静默 → 接管卡）、接管卡规格
// （按会话唯一、超时跟 askTimeout、超时标失败）、回合首轮 reset、配置闭环与思考循环的对齐，
// 防止改代码时静默断线。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const src = (rel) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');
const panelSrc = stripTypes(src('ai/ai-panel.ts'));
// TE1/TE2：startRound 在 ai/turn/ai-round-runner.ts
const runnerSrc = src('ai/turn/ai-round-runner.ts');
// config 归一化已迁 ai/config/ai-config-normalize.ts（拆分）
const cfgNormSrc = src('ai/config/ai-config-normalize.ts');
const settingsSrc = src('ai/settings/ai-settings-dialog.ts');
const htmlSrc = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');
const treeSrc = src('settings/runtime/settings-tree.ts');
const turnSrc = src('ai/compose/turn-factory.ts');
const cardSrc = stripTypes(src('ai/chat/ai-tool-loop-card.ts'));
// 工具媒体队列 + 执行前后指纹采集（2026-12-12 审计批从 ai-panel.ts 搬出）
const mediaSrc = stripTypes(src('ai/chat/ai-tool-media-snapshot.ts'));
const sessionListSrc = src('ai/session/ai-session-list.ts');

// 截取 executeTool 包装层（到 executeToolInner 定义前），避免被文件里别的同名调用干扰。
const execBlock = (() => {
    const start = panelSrc.indexOf('async function executeTool(name, args, ctx) {');
    const end = panelSrc.indexOf('async function executeToolInner(', start);
    assert.ok(start > 0 && end > start, 'executeTool 包装层必须存在');
    return panelSrc.slice(start, end);
})();

// 接管卡的阶梯 / 规格 / 三路结算住在独立模块（面板只交能力出口），断言读模块源码。
const guardHelpers = cardSrc;

test('executeTool 包装层：执行前单点调用 checkCall（三判据收敛为一处）', () => {
    assert.match(execBlock, /const guardHit = toolFailureGuard\.checkCall\(name, args, sessionId\);/,
        '执行前必须只查一次 checkCall');
    assert.doesNotMatch(execBlock, /shouldBlock|noteCall|recordFailure|recordSuccess/,
        '旧接口已删除，包装层不许再引用');
});

test('executeTool 包装层：参数契约校验在守卫与钩子前，无效调用只走一次参数记账', () => {
    const prepareAt = execBlock.indexOf('const prepared = prepareToolCall(');
    const invalidAt = execBlock.indexOf('toolFailureGuard.recordInvalidCall(');
    const clearAt = execBlock.indexOf('toolFailureGuard.clearArgumentErrors(');
    const guardAt = execBlock.indexOf('const guardHit = toolFailureGuard.checkCall(');
    const hookAt = execBlock.indexOf("await runLifecycle('pre-tool-use'");
    assert.ok(prepareAt > 0 && invalidAt > prepareAt, '前置校验与参数记账必须存在');
    assert.ok(clearAt > prepareAt && guardAt > clearAt && hookAt > guardAt,
        '有效参数先清旧参数账，再进入原有守卫与生命周期');
    assert.match(execBlock, /if \(!prepared\.ok\)[\s\S]*?return toolErrorText\(prepared\.issue\.code/,
        '前 N 次直接返回结构化 tool:error，不执行工具');
    assert.match(execBlock, /return toolLoopHost\.blockText\(invalid\.hit, name, args\)/,
        '超过全局阈值后复用现有拦截流程');
    assert.doesNotMatch(execBlock, /assertRequiredToolParams/, '旧抛错校验已迁入契约');
});

test('executeTool 包装层：硬拦返回完整 tool 结果（不 throw），第 3 次起带「结束本轮」', () => {
    assert.match(execBlock, /if \(guardHit && !guardHit\.probe\) \{[\s\S]*?return toolLoopHost\.blockText\(guardHit, name, args\);/,
        '硬拦必须返回 tool 结果文本——throw 会被记成工具失败诱发再试');
    assert.doesNotMatch(execBlock, /throw new Error\('【/,
        '拦截不许用 throw');
});

test('executeTool 包装层：探测放行分支必须继续执行（不能 return）', () => {
    const probeAt = execBlock.indexOf('if (guardHit && guardHit.probe) {');
    assert.ok(probeAt > 0, '必须有探测放行分支');
    const probeBlock = execBlock.slice(probeAt, execBlock.indexOf('const hookCtx', probeAt));
    assert.match(probeBlock, /flash\(/);
    assert.doesNotMatch(probeBlock, /deliverAgentNotice/);
    assert.doesNotMatch(probeBlock, /return/, '探测绝不能 return——否则结果层永远学不到「世界变了」');
    assert.ok(execBlock.indexOf('await executeToolInner(name, args, ctx)') > probeAt,
        '探测之后必须继续走到执行体');
});

test('executeTool 包装层：抛错与结果都走 recordCall 记账', () => {
    assert.match(execBlock, /catch \(e\) \{[\s\S]*?toolFailureGuard\.recordCall\(name, args, null, e, sessionId(?:,[\s\S]*?\))?;[\s\S]*?throw e;/,
        '工具抛错必须记失败');
    assert.match(execBlock, /toolFailureGuard\.recordCall\(name, args, result, null, sessionId(?:,[\s\S]*?\))?;/,
        '成功 / 结果型失败都必须走同一个记账入口');
});

test('executeTool 包装层：截图类工具的附加媒体要进守卫签名（否则连截被误判重复）', () => {
    assert.match(execBlock, /const toolSnap = toolMedia\.begin\(ctx && ctx\.session\);/,
        '执行前必须记基线（消息数 + 队列长度）');
    assert.match(execBlock, /\.\.\.await toolMedia\.attach\(name, toolSnap\)/,
        '抛错与成功两路记账都要把本次新附加的图片/视频交过去');
    // 采集实现住在 chat/ai-tool-media-snapshot.ts：队列（read_image）与直 push（browser_screenshot / app_control）两条落点都要覆盖
    assert.match(mediaSrc, /pending\.get\(session\)[\s\S]*?session\.messages/,
        '采集要同时覆盖队列与直 push 两种落点');
});

test('executeTool 包装层：浏览器动作的页面状态要进守卫签名（否则连按回车被误判重复）', () => {
    assert.match(execBlock, /\.\.\.await toolMedia\.attach\(name, toolSnap\)/,
        '执行后必须采集页面状态再记账（抛错与成功两路都要）');
    assert.match(mediaSrc, /deps\.browserState\(tabId\)/,
        '页面状态经 BrowserState 按会话标签取 title+url');
    assert.match(mediaSrc, /if \(toolName === 'hidden_browser_read'\) return \[\[\], null\]/,
        '隐藏读取不能采集无关的可见页面或附件');
});

test('拦截阶梯：只向用户发桌面提示，第 3 次弹卡', () => {
    assert.doesNotMatch(guardHelpers, /deps\.deliverNotice/);
    assert.match(guardHelpers, /deps\.notifyDesktop/);
    assert.match(guardHelpers, /if \(hit\.blockedCount >= 3\) await awaitCard\(/,
        '第 3 次被拦必须等接管卡');
    assert.match(guardHelpers, /Number\(ctx && ctx\.agentDepth\) > 0\) return;/,
        '子代理不投主会话信箱、也不弹卡');
});

test('接管卡：按会话唯一 + 复用并发批次的同一个 promise', () => {
    assert.match(guardHelpers, /const key = 'toolloop:' \+ String\(session && session\.id\);/,
        'key 按会话唯一（并发批次不能发第二张卡）');
    assert.match(guardHelpers, /const live = cards\.get\(key\);[\s\S]*?if \(live\) return live;/,
        '已有卡直接复用，不新发 request');
    assert.match(guardHelpers, /kind: 'tool-loop',[\s\S]*?priority: 100,/,
        '与思考循环同级');
});

test('接管卡：超时跟 askTimeout，0 时落 120 秒异常保护兜底', () => {
    assert.match(guardHelpers, /const asked = Math\.max\(0, Number\(deps\.askTimeout\(\)\) \|\| 0\);/,
        '超时必须来自设置里的「提问超时」（宿主经 getter 交进来）');
    assert.match(guardHelpers, /const timeoutSec = asked > 0 \? asked : 120;/,
        '0 = 不限时的提问不能放大成异常循环无限等待');
    assert.match(guardHelpers, /meta: timeoutSec > 0 \? timeoutSec \+ ' s后自动停止本轮' : undefined,/,
        '底注两态：有超时才显示');
    assert.match(guardHelpers, /timeoutSec: timeoutSec \|\| undefined,/,
        '0 = 不传 timeoutSec（无 timer，卡一直挂着）');
    assert.match(guardHelpers, /timeoutValue: 'stop',/);
});

test('接管卡：超时标失败红点、用户点停止不标', () => {
    const timeoutAt = guardHelpers.indexOf("if (outcome.source === 'timeout') {");
    assert.ok(timeoutAt > 0, '必须区分超时与手动停止');
    const timeoutBlock = guardHelpers.slice(timeoutAt, guardHelpers.indexOf('// 用户点「停止本轮」', timeoutAt));
    assert.match(timeoutBlock, /deps\.markFailed\(session\)/,
        '超时要把会话标成失败（列表红点）');
    assert.match(timeoutBlock, /notifyDesktop\(/);
    assert.match(timeoutBlock, /deps\.stopStream\(sessionId\)/);
    const manualBlock = guardHelpers.slice(guardHelpers.lastIndexOf('// 用户点「停止本轮」'));
    assert.doesNotMatch(manualBlock, /markFailed|setSessionUnread/,
        '用户主动停的不算失败，不许标红点');
    assert.match(guardHelpers, /if \(outcome\.source === 'cancelled'\) \{[\s\S]*?return;/,
        '轮已被停止时不做结算（别把 stopGeneration 打到已结束的轮上）');
});

test('接管卡：轮已停 / 已收尾时不再挂卡（否则超时会打到已结束的轮上）', () => {
    assert.match(guardHelpers, /const stream = ctx && ctx\.stream;/);
    assert.match(guardHelpers, /if \(stream && \(stream\.stopped \|\| stream\.finished\)\) return;/,
        '并批里另一个工具刚停掉本轮时不能再挂卡');
    // 用户主动停的通告不该用错误色（与「不算失败」的语义一致）
    assert.match(guardHelpers, /deps\.note\(sessionId, '工具循环：已停止本轮', false\)/);
});

test('接管卡：「继续观察」把被拦计数归零（没有定时器）', () => {
    assert.match(guardHelpers, /if \(outcome\.value === 'continue'\) \{[\s\S]*?deps\.resetBlocked\(sessionId\);/,
        '继续观察必须归零，否则卡一关下次被拦立刻又弹');
    assert.doesNotMatch(guardHelpers, /RECHECK|2 分钟|setTimeout/, '不再有冷却定时器');
});

test('guard 创建用 getter 实时读配置阈值（改设置立即生效）', () => {
    assert.match(panelSrc, /createToolFailureGuard\(\{[\s\S]*?maxAttempts: \(\) => \(config\.toolExecEnabled === false \? 0 : config\.toolFailureMax\)[\s\S]*?\}\)/,
        'maxAttempts 必须是 getter，不能是固定值快照');
});

test('工具执行总开关：关闭时熔断 getter 退化为 0，设置页与归一化闭环', () => {
    assert.match(panelSrc, /maxAttempts: \(\) => \(config\.toolExecEnabled === false \? 0 : config\.toolFailureMax\)/,
        '总开关关闭必须让 maxAttempts 返回 0（checkCall 恒不命中）');
    assert.match(htmlSrc, /id="ai-opt-tool-exec-host"/, '设置页必须有工具并行与熔断总开关的挂载点');
    assert.match(src('ai/panel/ai-dom-refs.ts'), /createSwitch\(\{id: 'ai-opt-tool-exec-enabled'\}\)/, '总开关经公共工厂动态生成（静态 set-switch 会触发 UI 守卫）');
    assert.match(cfgNormSrc, /toolExecEnabled: stored\.toolExecEnabled !== false/, '归一化默认开启、显式 false 保留');
});

test('配置闭环：归一化 → 设置渲染 → change 写回 → 持久化', () => {
    assert.match(cfgNormSrc, /toolFailureMax: resolveToolFailureMax\(stored\.toolFailureMax\)/,
        'config 归一化必须走 resolveToolFailureMax（0 关闭 / 有效 3–20）');
    assert.match(settingsSrc, /opt\.toolFailureMax\.value = String\(resolveToolFailureMax\(getConfig\(\)\.toolFailureMax\)\)/,
        '设置页渲染必须走同一归一化');
    assert.match(settingsSrc, /getConfig\(\)\.toolFailureMax = resolveToolFailureMax\(opt\.toolFailureMax\.value\)[\s\S]*?saveAIConfig\(\)/,
        'change 必须写回并持久化');
});

test('回合首轮 reset 必须在 pre-step 钩子之后（钩子失败不被抹掉）', () => {
    const at = runnerSrc.indexOf("if (s.roundNo === 1) {", runnerSrc.indexOf('function startRound('));
    assert.ok(at > 0, 'startRound 里必须有首轮分支');
    const block = runnerSrc.slice(at, at + 800);
    const hookAt = block.indexOf("fireHook('agent/pre-step'");
    const resetAt = block.indexOf('audit.resetToolFailures(session.id)');
    assert.ok(hookAt > 0 && resetAt > hookAt,
        'reset 必须在 pre-step 钩子之后——钩子可能同步调工具，其失败不该被 reset 抹掉');
});

test('设置项登记：select 选项在 resolveToolFailureMax 值域内 + 风险登记 + 文案说明固定阈值', () => {
    const sel = htmlSrc.match(/<select id="ai-opt-tool-failure-max"[\s\S]*?<\/select>/);
    assert.ok(sel, '设置页必须有 toolFailureMax 的 select');
    const values = [...sel[0].matchAll(/<option value="(\d+)"/g)].map((m) => Number(m[1]));
    assert.ok(values.includes(0), '必须有「关闭」选项（value=0）');
    assert.ok(values.includes(5), '必须有默认值 5');
    for (const v of values) {
        assert.ok(v === 0 || (v >= 3 && v <= 20), '选项 ' + v + ' 必须落在 0 或 3–20');
    }
    assert.ok(treeSrc.includes("'ai-opt-tool-failure-max'"), 'settings-tree 必须有风险登记');
    // 循环检测阈值是代码常量 3 / 8，只受 0 = 关闭影响——不写这句用户会以为能调
    assert.match(htmlSrc, /重复调用检测使用固定阈值/,
        'toolFailureMax 的说明必须写清「重复调用检测用固定阈值 3 / 8」');
});

// —— 思考循环卡对齐（同一 askTimeout、删 recheck、超时标失败） ——

test('思考循环卡：超时取 askTimeout，0 时兜底 120 s', () => {
    assert.match(turnSrc, /const LOOP_GUARD_FALLBACK_SEC = 120;/);
    assert.match(turnSrc, /const asked = Math\.max\(0, Number\(ports\.guardCfg\.timeoutSec\(\)\) \|\| 0\);/,
        '超时必须是 getter 读设置（改设置立即生效）');
    assert.match(turnSrc, /return asked > 0 \? asked : LOOP_GUARD_FALLBACK_SEC;/);
    assert.match(panelSrc, /guardCfg: \{timeoutSec: \(\) => Math\.max\(0, Number\(config\.askTimeout\) \|\| 0\)\}/,
        '面板必须把 askTimeout 的 getter 交过去');
});

test('思考循环卡：底注只留一句「N s后自动停止本轮」', () => {
    assert.match(turnSrc, /meta: timeoutSec \+ ' s后自动停止本轮',/);
    assert.doesNotMatch(turnSrc, /2 分钟内仍重复|未选择将停止本轮/);
});

test('思考循环卡：recheck 整套已删除', () => {
    assert.doesNotMatch(turnSrc, /loopGuardDisarmedUntil|LOOP_GUARD_RECHECK_MS|'recheck'/);
    assert.doesNotMatch(runnerSrc, /loopGuardDisarmedUntil/);
});

test('思考循环卡：超时标失败红点 + 通知，手动停止不标', () => {
    const stopAt = turnSrc.indexOf('function applyLoopGuardOutcome(');
    const stopBlock = turnSrc.slice(stopAt, turnSrc.indexOf('function cancelLoopGuardPrompt(', stopAt));
    assert.match(stopBlock, /if \(outcome\.source === 'timeout'\) \{[\s\S]*?markSessionFailed\(session\);[\s\S]*?notifyDesktop\(/,
        '思考循环超时同样标失败（与工具循环同一口径）');
    const manual = stopBlock.slice(stopBlock.indexOf('} else {', stopBlock.indexOf("if (outcome.source === 'timeout')")));
    assert.doesNotMatch(manual.split('if (!s.finished)')[0], /markSessionFailed/,
        '用户点停止不标失败');
});

test('会话列表：setSessionUnread 的 force 绕过「正看着该会话就不标未读」', () => {
    assert.match(sessionListSrc, /function setSessionUnread\(session: any, kind: any, opts\?: \{force\?: boolean\}\)/);
    assert.match(sessionListSrc, /if \(!\(opts && opts\.force === true\) && reading\(session\.id\)\) \{/,
        'force=true 时不能走「正在看就清掉未读」的抑制分支');
    assert.match(panelSrc, /reading:\s*messageHosts\.reading/, '面板和标签页共用实际可见性判断');
    assert.match(panelSrc, /markSessionFailed: \(s\) => setSessionUnread\(s, 'error', \{force: true\}\)/,
        'turn 域经端口拿 force 写口，不在回合模块里直接改 session.unread');
    assert.match(panelSrc, /markFailed: \(s\) => setSessionUnread\(s, 'error', \{force: true\}\)/,
        '工具循环卡的失败标记同样走 force 写口');
});
