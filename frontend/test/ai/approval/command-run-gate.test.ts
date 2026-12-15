// command-run-gate.test.ts —— 命令审批判定链（run_command / terminal 的执行前闸门）。
//
// 从 ai-panel.ts 搬出（202 行，**安全路径**）。此前这条链路没有任何行为测试：
// 只有 `command-bundle.test.ts` 把 approveCommandForRun 当成一个可注入口来用。
//
// 测试策略：**判定链用真实现**（decidePermission / analyzeDangerousCommand / shellScriptPolicy
// 都是 ai/security 的纯函数），只桩宿主副作用（审计 / 审批卡 / 落盘 / 分类器）。
// 桩掉判定链就等于测了个空壳——真正要守的是「哪些命令会被自动放行」。
//
// 注意：模块里有两处 console.debug 诊断探针（端侧 / 远程分类器结果）。node --test 用 stdout
// 传结果帧，纯文本混进去会让父进程错位解析（AGENTS.md「测试路径上不许往 stdout 写纯文本」），
// 所以本文件开头把 console.debug 换成 noop。
import test from 'node:test';
import assert from 'node:assert/strict';

import {scopeUpgradedToFull} from '../../../src/ai/security/ai-permissions.ts';
import {CLASSIFIER_NOTE_TTL} from '../../../src/ai/security/ai-auto-classifier.ts';
import {createAICommandGate} from '../../../src/ai/approval/command-run-gate.ts';

console.debug = () => {};

const SESSION = {id: 's1', title: '会话'};
const TOOL = {toolCallId: 't1', status: 'idle', content: ''};

function makeGate(overrides = {}) {
    const calls = [];
    const notes = [];
    const deps = Object.assign({
        note: (sessionId, text, ttlMs) => { notes.push({sessionId, text, ttlMs}); calls.push('note:' + text); },
        scopeOf: () => 'auto',
        scopeRootOf: () => 'D:/w',
        ensureProjectRules: async () => null,
        managedEnvVarNames: async () => [],
        matchCommandApproval: () => null,
        gitFlowTokenFor: () => null,
        autoClassifier: () => false,
        logPermission: (...args) => calls.push('log:' + args.slice(0, 4).join('|')),
        persistApprovalMutation: () => calls.push('persist'),
        refreshToolWrap: () => calls.push('refresh'),
        classifyLocal: async () => null,
        classifyRemote: async () => ({allow: false, reason: '模型说不行'}),
        markAutoApproved: (...args) => calls.push('auto:' + args[5]),
        requestApproval: async (session, toolMessage, info) => {
            calls.push('ask:' + info.source);
            return {approved: false, cancelled: true};
        },
    }, overrides);
    return {calls, notes, gate: createAICommandGate(deps)};
}

const run = (gate, command, opts: any = {}) =>
    gate.approve(SESSION, TOOL, command, opts.cwd || 'D:/w', opts.toolName || 'run_command', opts.shell || '');

// ---------- ① 项目规则 deny：一票否决，连审批卡都不弹 ----------

test('项目 deny 规则：直接拒绝，不弹卡、不跑分类器', async () => {
    const {gate, calls} = makeGate({
        // 规则条目是裸命令文本（Bash(...) 前缀只在设置页行语法里剥离，见 parseRuleLines）
        ensureProjectRules: async () => ({command: {deny: ['npm publish'], ask: [], allow: []}}),
        classifyLocal: async () => { throw new Error('deny 分支不该跑分类器'); },
    });
    const out = await run(gate, 'npm publish');
    assert.deepEqual(out, {approved: false, denied: true, rule: 'npm publish'});
    assert.equal(TOOL.status, 'done');
    assert.match(TOOL.content, /项目权限规则禁止/);
    assert.ok(calls.includes('persist'));
    assert.ok(!calls.some((c) => c.startsWith('ask:')));
});

// ---------- ② 危险命令：单次确认，端侧与 AI 都无权放行 ----------

test('危险命令（非 full 档）转人工且标 singleUse', async () => {
    const {gate, calls} = makeGate();
    const out = await run(gate, 'git reset --hard');
    assert.deepEqual(out, {approved: false, cancelled: true});
    assert.ok(calls.includes('ask:dangerous'), '来源必须是 dangerous（单次确认，不进长期授权）');
});

test('环境变量泄漏并入 dangerous：端侧分类器不放行', async () => {
    const {gate, calls} = makeGate({
        managedEnvVarNames: async () => ['MY_SECRET'],
        classifyLocal: async () => ({allow: true, score: 0.01, threshold: 0.15, sourceLabel: '线性'}),
    });
    const out = await run(gate, 'echo $MY_SECRET');
    assert.equal(out.approved, false);
    assert.ok(calls.includes('ask:dangerous'), '引用已存密钥必须转人工，不能被分类器放行');
});

// ---------- ③ 只读 / full：直接放行 ----------

test('只读命令在 auto 档直接放行（不走分类器）', async () => {
    const {gate, calls} = makeGate({
        classifyLocal: async () => { throw new Error('只读命令不该跑分类器'); },
    });
    const out = await run(gate, 'git status');
    assert.deepEqual(out, {approved: true});
    assert.ok(calls.some((c) => c.startsWith('auto:readonly')));
});

test('full 档直接放行', async () => {
    const {gate} = makeGate({scopeOf: () => 'full'});
    assert.deepEqual(await run(gate, 'node build.js'), {approved: true});
});

// ---------- ④ 端侧分类器：只对非脚本档有放行权 ----------

test('端侧分类器放行（普通命令）', async () => {
    const {gate, calls, notes} = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: true, score: 0.02, threshold: 0.15, sourceLabel: '线性', verdicts: {linear: 'allow'}}),
    });
    const out = await run(gate, 'node build.js');
    assert.deepEqual(out, {approved: true});
    assert.ok(calls.some((c) => c === 'auto:local-classifier'));
    assert.ok(calls.some((c) => c.startsWith('note:端侧分类器已放行')));
    assert.ok(notes.length > 0 && notes.every((n) => n.ttlMs === CLASSIFIER_NOTE_TTL), '判定胶囊必须带自动消失时长');
});

test('脚本档：端侧判安全也不放行（交远程分类器）', async () => {
    const {gate, calls} = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: true, score: 0.03, threshold: 0.15, sourceLabel: '线性'}),
        classifyRemote: async () => ({allow: false, reason: '脚本含别名，无法确认'}),
    });
    const out = await run(gate, 'Get-ChildItem -Recurse', {shell: 'pwsh'});
    assert.equal(out.approved, false, '端侧对脚本只拦不放');
    assert.ok(!calls.some((c) => c === 'auto:local-classifier'));
    assert.ok(calls.some((c) => c.startsWith('note:端侧判安全，但脚本档不由端侧放行')));
    assert.ok(calls.includes('ask:classifier'), '远程也未放行 → 转人工');
});

test('脚本档：远程分类器放行则执行', async () => {
    const {gate, calls} = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: true, score: 0.03, threshold: 0.15, sourceLabel: '线性'}),
        classifyRemote: async () => ({allow: true, reason: '只读目录列举'}),
    });
    const out = await run(gate, 'Get-ChildItem -Recurse', {shell: 'pwsh'});
    assert.deepEqual(out, {approved: true});
    assert.ok(calls.some((c) => c === 'auto:classifier'));
});

// ---------- ⑤ 远程复核与 fail-closed ----------

test('端侧未放行 + 远程放行 → 执行', async () => {
    const {gate, calls} = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: false, score: 0.42, threshold: 0.15, sourceLabel: '线性', reason: '写法可疑'}),
        classifyRemote: async () => ({allow: true, reason: '只是构建脚本'}),
    });
    assert.deepEqual(await run(gate, 'node scripts/build.mjs'), {approved: true});
    assert.ok(calls.some((c) => c === 'auto:classifier'));
});

test('端侧与远程都未放行 → 转人工（带双方结论）', async () => {
    const {gate, calls} = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: false, score: 0.55, threshold: 0.15, sourceLabel: '线性', reason: '删目录'}),
        classifyRemote: async () => ({allow: false, reason: '含删除'}),
    });
    const out = await run(gate, 'node scripts/clean.mjs');
    assert.equal(out.approved, false);
    assert.ok(calls.includes('ask:classifier'));
});

test('autoClassifier 关闭：不进分类器分支，按档位转人工', async () => {
    const {gate, calls} = makeGate({
        autoClassifier: () => false,
        classifyLocal: async () => ({allow: false, score: 0.3, threshold: 0.15, sourceLabel: '线性', reason: '相关关键词'}),
        classifyRemote: async () => { throw new Error('远程未启用时不该调用'); },
    });
    const out = await run(gate, 'node scripts/x.mjs');
    assert.equal(out.approved, false);
    assert.ok(calls.includes('ask:scope'), '分类器未启用时 decidePermission 直接给 ask(scope)，端侧不参与');
});

test('无端侧分类器：全交远程（未启用则转人工）', async () => {
    const pass = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => null,
        classifyRemote: async () => ({allow: true, reason: '安全'}),
    });
    assert.deepEqual(await run(pass.gate, 'node build.js'), {approved: true});

    const fail = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => null,
        classifyRemote: async () => ({allow: false, reason: '不确定'}),
    });
    const out = await run(fail.gate, 'node build.js');
    assert.equal(out.approved, false);
    assert.ok(fail.calls.includes('ask:classifier'));
    assert.ok(TOOL.content === '等待 AI 分类器判定…' || TOOL.content === '' || typeof TOOL.content === 'string');
});

// ---------- ⑥ 其余档位：转人工 ----------

test('read 档的非只读命令：转人工（source=scope）', async () => {
    const {gate, calls} = makeGate({scopeOf: () => 'read'});
    const out = await run(gate, 'node build.js');
    assert.equal(out.approved, false);
    assert.ok(calls.includes('ask:scope'));
});

test('会话级记住的命令：直接放行（sessionAllow）', async () => {
    const {gate, calls} = makeGate({
        matchCommandApproval: () => ({mode: 'exact', command: 'npm test'}),
        classifyLocal: async () => { throw new Error('会话已授权不该跑分类器'); },
    });
    assert.deepEqual(await run(gate, 'npm test'), {approved: true});
    assert.ok(calls.some((c) => c.startsWith('auto:session')));
});

test('Git 快捷豁免只对 auto 档生效，且不适用于 terminal 通道', async () => {
    const token = {root: 'D:/w'};
    const gitSafe = makeGate({
        scopeOf: () => 'auto',
        gitFlowTokenFor: () => token,
        classifyLocal: async () => { throw new Error('git 流程豁免不该跑分类器'); },
    });
    assert.deepEqual(await run(gitSafe.gate, 'git push origin main'), {approved: true});

    const terminal = makeGate({
        scopeOf: () => 'auto',
        gitFlowTokenFor: () => token,
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: false, score: 0.5, threshold: 0.15, sourceLabel: '线性'}),
    });
    const out = await run(terminal.gate, 'git push origin main', {toolName: 'terminal'});
    assert.equal(out.approved, false, 'terminal 的 cwd 是「终端 <id>」，不能靠偶然事实挡住豁免');
});

test('端侧缺票无云端改判；等待期间切到 full 仍只询问一次，不生成学习证据', async () => {
    for (const score of [null, 0.01]) {
        let scope = 'auto';
        let pending;
        const {gate, calls} = makeGate({
            scopeOf: () => scope,
            autoClassifier: () => true,
            classifyLocal: async () => {
                await Promise.resolve();
                scope = 'full';
                return {manualRequired: true, allow: false, score, reason: '模型未就绪'};
            },
            classifyRemote: () => assert.fail('强制人工不做远程复核'),
            requestApproval: async (_session, _message, info) => {
                pending = info;
                if (scopeUpgradedToFull(scope, info.source, info.manualRequired)) return {approved: true};
                return {approved: false, cancelled: true};
            },
        });
        const result = await run(gate, 'sample_alpha');
        assert.equal(result.approved, false);
        assert.equal(pending.manualRequired, true);
        assert.equal(pending.singleUse, true);
        assert.equal(pending.classifyInfo, undefined);
        assert.equal(pending.classifyScore, undefined);
        assert.equal(scopeUpgradedToFull(scope, pending.source), true, '普通流程不改');
        assert.ok(!calls.some(c => c.startsWith('auto:')));
    }
});

test('强制人工不改变更早的项目禁止或健康票的原流程', async () => {
    const no = makeGate({
        autoClassifier: () => true,
        ensureProjectRules: async () => ({command: {deny: ['sample_alpha'], ask: [], allow: []}}),
        classifyLocal: () => assert.fail('项目禁止必须优先'),
    });
    assert.equal((await run(no.gate, 'sample_alpha')).denied, true);
    assert.ok(!no.calls.some(c => c.startsWith('ask:')));
    const yes = makeGate({
        autoClassifier: () => true,
        classifyLocal: async () => ({allow: true, manualRequired: false, score: 0.01, threshold: 0.15, sourceLabel: '测试', layers: []}),
    });
    assert.equal((await run(yes.gate, 'sample_alpha')).approved, true);
    assert.ok(yes.calls.includes('auto:local-classifier'));
});

test('代号失效：远程等待中更迭后不能批准或再次请求，单次人工无可学习票', async () => {
    let generation = 6, requests = 0, card;
    const {gate, calls} = makeGate({
        autoClassifier: () => true,
        getSemanticReadiness: () => ({generation}),
        classifyLocal: async () => ({allow: false, semanticGeneration: 6, score: 0.5, threshold: 0.15, layers: []}),
        classifyRemote: async (_session, _text, _cwd, _hint, evidence) => {
            requests++;
            assert.equal(evidence.current(), true);
            await Promise.resolve();
            generation++;
            return {allow: true};
        },
        requestApproval: async (_session, _tool, info) => {card = info; return {approved: false};},
    });
    assert.equal((await run(gate, 'sample_alpha')).approved, false);
    assert.equal(requests, 1);
    assert.equal(card.manualRequired, true);
    assert.equal(card.singleUse, true);
    assert.equal(card.classifyInfo, undefined);
    assert.ok(!calls.some(c => c.startsWith('auto:')));
});
