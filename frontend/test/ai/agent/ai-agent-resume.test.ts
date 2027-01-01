// 子代理跨进程续跑单测（S6）：快照编码 / 归一 / 续跑判定 / 接线护栏。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    encodeAgentRun, normalizeAgentRuns, mergeAgentRun, resumePlanOf, wasInterrupted, clampAgentRounds,
    AI_AGENT_RUN_MAX, AI_AGENT_RUN_MSG_MAX, AI_AGENT_RUN_VERSION,
} from '../../../src/ai/agent/ai-agent-resume.ts';
import {serializeCapabilities} from '../../../src/ai/agent/agent-capabilities.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

// v2 快照必带的能力快照（§8.1）：缺它 resumePlanOf 拒绝续跑（§8.2）
const CAPS = {
    preset: 'host.default',
    tools: {allow: ['read_file', 'search_text'], deny: []},
    fs: {mode: 'read-only', workspaceRoot: 'D:/w', writableRoots: [], readRoots: null},
    execution: {approval: 'never', command: 'sandboxed'},
    delegation: {canSpawn: true, maxDepth: 3},
    interaction: {askParent: true},
    granted: {pluginId: 'host', parentSessionId: 's1', at: 1234},
};

function makeSub(over = {}) {
    return {
        id: 'sub-1', key: 'k1', toolCallId: 'call-1', name: '侦察兵', task: '看一遍仓库',
        depth: 1, mode: 'background', state: 'running', sandboxMode: 'read-only',
        capabilities: CAPS,
        parentSessionId: 's1', rootSessionId: 's1', maxRounds: 40, startedAt: 1000,
        session: {
            workspace: 'D:/w', scope: 'read', ctxLimit: 0, profileId: 'p1', modelId: 'm1',
            messages: [{role: 'user', content: '看一遍仓库'}, {role: 'assistant', content: '好'}],
        },
        flow: {baseRound: 2, roundNo: 3, usage: {totalTokens: 10}},
        ...over,
    };
}

test('思考档位随子代理冷恢复，仅保留模型标识与菜单键', () => {
    const sub: any = makeSub();
    sub.session.reasoningOverride = {profileId: 'p1', modelId: 'm1', level: 'high', extra: 'ignore'};
    const run = encodeAgentRun(sub, 'running');
    const [restored] = normalizeAgentRuns(JSON.parse(JSON.stringify([run])));
    assert.deepEqual(restored.run.reasoningOverride, {profileId: 'p1', modelId: 'm1', level: 'high'});
});

test('encodeAgentRun：v2 快照携带能力快照与授权来源（§8.1）', () => {
    const run = encodeAgentRun(makeSub(), 'running');
    assert.equal(run.v, AI_AGENT_RUN_VERSION);
    assert.equal(run.presetId, 'host.default');
    assert.deepEqual(run.capabilities, serializeCapabilities(CAPS));
    assert.deepEqual(run.grantedBy, {pluginId: 'host', parentSessionId: 's1'});
    assert.equal(run.grantedAt, 1234);
    // 字段保留
    assert.equal(run.id, 'sub-1');
    assert.equal(run.state, 'running');
    assert.equal(run.baseRound, 2);
    assert.equal(run.rounds, 3);
    assert.equal(run.run.profileId, 'p1');
    assert.equal(run.run.modelId, 'm1');
    assert.equal(run.run.messages.length, 2);
    assert.equal(run.run.scope, 'read');
    // 无快照（异常）：capabilities 为 null，归一后不可续
    const bare = encodeAgentRun(makeSub({capabilities: undefined}), 'running');
    assert.equal(bare.capabilities, null);
});

test('encodeAgentRun：转录超限时首条必留、其余取尾部', () => {
    const messages = [{role: 'user', content: 'task'}];
    for (let i = 0; i < AI_AGENT_RUN_MSG_MAX + 20; i += 1) {
        messages.push({role: 'assistant', content: 'm' + i});
    }
    const run = encodeAgentRun(makeSub({session: {...makeSub().session, messages}}), 'running');
    assert.equal(run.run.messages.length, AI_AGENT_RUN_MSG_MAX);
    assert.equal(run.run.messages[0].content, 'task');
    assert.equal(run.run.messages[run.run.messages.length - 1].content,
        'm' + (AI_AGENT_RUN_MSG_MAX + 19));
});

test('子代理摘要跨重启保留任务和实际文件变更，不保留差异正文',()=>{
    const sub:any=makeSub();
    sub.session.todos=[{content:'接线',status:'completed'}];
    sub.session.changes=[{path:'D:/w/a.ts',relPath:'a.ts',tool:'edit_file',added:4,removed:1,time:42,diff:'private'}];
    const [saved]=normalizeAgentRuns(JSON.parse(JSON.stringify([encodeAgentRun(sub,'done')])));
    assert.deepEqual(saved.run.todos,sub.session.todos);
    assert.deepEqual(saved.run.changes,[{path:'D:/w/a.ts',relPath:'a.ts',tool:'edit_file',added:4,removed:1,time:42}]);
});

test('旧快照只回填确认成功的写入和补丁，重复归一不重复计数',()=>{
    const snapshot:any=encodeAgentRun(makeSub(),'done');
    delete snapshot.run.changes;
    const write={role:'tool',name:'edit_file',content:'已应用更改：a.ts',status:'done',ts:20,
        approval:{state:'approved',path:'D:/w/a.ts',added:1}};
    snapshot.run.messages.push(write,{...write,status:'error'},{...write,content:'拒绝'},
        {role:'tool',name:'propose_patch',approval:{state:'approved',result:{files:[
            {status:'applied',relPath:'b.ts'},{status:'failed',relPath:'c.ts'},
        ]}}});
    const [saved]=normalizeAgentRuns(normalizeAgentRuns([snapshot]));
    assert.deepEqual(saved.run.changes.map((c:any)=>c.path),['D:/w/a.ts','D:/w/b.ts']);
});

test('encodeAgentRun：缺 id 返回 null', () => {
    assert.equal(encodeAgentRun(null), null);
    assert.equal(encodeAgentRun({}), null);
});

test('轮次预算 0 = 不限：编码 / 归一 / 续跑判定都原样保留（不被 1 或 200 吞掉）', () => {
    const run = encodeAgentRun(makeSub({maxRounds: 0}), 'running');
    assert.equal(run.maxRounds, 0, '快照保留「不限」哨兵');
    const restored = normalizeAgentRuns([run])[0];
    assert.equal(restored.maxRounds, 0, '归一不把 0 压成 1');
    // 不限轮次没有可判满的预算：500 轮的历史记录仍可续跑（`rounds >= 0` 恒真会永远拒绝）
    assert.equal(resumePlanOf({...restored, rounds: 500}).ok, true);
    assert.equal(clampAgentRounds(undefined), 40, '缺字段回落旧默认');
    assert.equal(clampAgentRounds(0), 0);
    assert.equal(clampAgentRounds(-3), 40, '负数不是不限哨兵');
    assert.equal(clampAgentRounds(9999), 200, '有限值仍钳到上限');
});

test('normalizeAgentRuns：丢坏数据、按 id 去重、按 updatedAt 倒序、封顶', () => {
    const good = encodeAgentRun(makeSub(), 'running');
    const bad = normalizeAgentRuns([
        null, 'x', {}, {id: 'no-parent', run: {messages: [{}]}},
        {id: 'no-msgs', parentSessionId: 's1', run: {messages: []}},
        good,
        {...good, updatedAt: (good.updatedAt || 0) + 1000, task: '新的'},
    ]);
    assert.equal(bad.length, 1, '同 id 只留一条');
    assert.equal(bad[0].task, '新的', '后者覆盖前者');
    assert.equal(normalizeAgentRuns(undefined).length, 0);
});

test('mergeAgentRun：同 id 替换并置顶，不改变入参', () => {
    const a = encodeAgentRun(makeSub(), 'running');
    const list = mergeAgentRun([a], {...a, id: 'sub-2', task: '另一个'});
    assert.deepEqual(list.map((r) => r.id), ['sub-2', 'sub-1']);
    assert.equal(list.length, 2);
    assert.ok(list.length <= AI_AGENT_RUN_MAX);
});

test('resumePlanOf：可续与不可续原因（v1 版本过旧 / v2 缺能力快照都拒绝，§8.2）', () => {
    const base = encodeAgentRun(makeSub(), 'running');
    assert.equal(resumePlanOf(base).ok, true);
    assert.match(resumePlanOf({...base, state: 'done'}).reason, /已完成/);
    assert.match(resumePlanOf({...base, rounds: 40, maxRounds: 40}).reason, /轮次预算/);
    assert.match(resumePlanOf({...base, run: {...base.run, messages: []}}).reason, /转录/);
    assert.match(resumePlanOf({...base, run: {...base.run, profileId: ''}}).reason, /模型账号/);
    // v1 旧快照：不做降级恢复（§10.1 无兼容层），一律拒绝续跑
    const v1 = {...base, v: 1, capabilities: null};
    assert.match(resumePlanOf(v1).reason, /快照版本过旧，请重新派单/);
    // v2 但能力快照缺失 / 坏结构：缺关键字段拒绝续跑
    assert.match(resumePlanOf({...base, capabilities: null}).reason, /能力快照/);
    assert.match(resumePlanOf({...base, capabilities: {preset: 'x'}}).reason, /能力快照/);
});

test('normalizeAgentRuns：v1 保留展示但带 v:1 + 无能力快照；v2 解析能力快照', () => {
    const v2 = encodeAgentRun(makeSub(), 'running');
    const v1 = {
        id: 'sub-old', parentSessionId: 's1', v: 1, name: '旧代理', task: '旧任务',
        state: 'interrupted', sandboxMode: 'read-only', maxRounds: 40,
        updatedAt: 1,
        run: {workspace: 'D:/w', scope: 'read', profileId: 'p1', modelId: 'm1',
            messages: [{role: 'user', content: '旧任务'}]},
    };
    const list = normalizeAgentRuns([v1, v2]);
    assert.equal(list.length, 2);
    const old = list.find((r) => r.id === 'sub-old');
    assert.equal(old.v, 1);
    assert.equal(old.capabilities, null);
    assert.match(resumePlanOf(old).reason, /版本过旧/);
    const fresh = list.find((r) => r.id === 'sub-1');
    assert.equal(fresh.v, AI_AGENT_RUN_VERSION);
    assert.equal(fresh.capabilities.preset, 'host.default');
    assert.equal(fresh.presetId, 'host.default');
});

test('wasInterrupted：只认进程退出时仍在 running 的快照', () => {
    const base = encodeAgentRun(makeSub(), 'running');
    assert.equal(wasInterrupted(base), true);
    assert.equal(wasInterrupted({...base, state: 'interrupted'}), false);
});

test('opencodeSessionId 随子代理快照往返；旧快照缺字段按空串（恢复层补生成）', () => {
    const sub: any = makeSub();
    sub.session.opencodeSessionId = 'datalens-abc12345';
    const run = encodeAgentRun(sub, 'running');
    assert.equal(run.run.opencodeSessionId, 'datalens-abc12345');
    const round = JSON.parse(JSON.stringify([run]));
    const [restored] = normalizeAgentRuns(round);
    assert.equal(restored.run.opencodeSessionId, 'datalens-abc12345');
    delete round[0].run.opencodeSessionId;
    const [legacy] = normalizeAgentRuns(round);
    assert.equal(legacy.run.opencodeSessionId, '');
});

test('接线：子代理会话生成 OpenCode 会话身份，恢复时沿用快照 / 旧快照补生成', () => {
    const src = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    assert.match(src, /opencodeSessionId: newOpencodeSessionId\(\),/);
    assert.match(src, /opencodeSessionId: detail\.opencodeSessionId \|\| newOpencodeSessionId\(\),/);
});

test('接线：面板在启动补载后重建记录，且不自动续跑', () => {
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    // agentRuns 归一已随 normalizeAIConfig 迁到 ai/config/ai-config-normalize.ts（拆分）
    const cfgNorm = readFileSync(new URL('../../../src/ai/config/ai-config-normalize.ts', import.meta.url), 'utf8');
    // saveAgentRun 的实现随组合工厂 B6 进城（compose/agent-factory.ts），panel 不再写字面量。
    // 守卫跟着搬家：两条断言分别钉「实现存在」与「实现确实被注入 createAISubagents」。
    const factory = readFileSync(new URL('../../../src/ai/compose/agent-factory.ts', import.meta.url), 'utf8');
    assert.match(panel, /subagentsMod\.restoreAgentRuns\(session\)/);
    assert.match(factory, /function saveAgentRun\(snapshot: any\): void/);
    assert.match(factory, /saveAgentRun,/);
    assert.match(cfgNorm, /agentRuns: normalizeAgentRuns\(stored\.agentRuns\)/);
});

test('接线：子代理在轮边界与终态写快照', () => {
    const src = readFileSync(new URL('../../../src/ai/agent/ai-subagents.ts', import.meta.url), 'utf8');
    const round = src.slice(src.indexOf('function runSubRound(sub: any) {'), src.indexOf('function runSubRound(sub: any) {') + 400);
    assert.match(round, /persistRun\(sub, 'running'\)/);
    const finalize = src.slice(src.indexOf('function finalizeSubAgent('), src.indexOf('function finalizeSubAgent(') + 400);
    assert.match(finalize, /persistRun\(sub, state\)/);
    assert.match(src, /restoreAgentRuns, resumeAgentRun, persistRun,/);
});
