// ai-tool-card-text.test.ts：工具卡 / 审批卡文字层（AP-17b 拆出的 tools/ai-tool-card-text.ts）。
// 这些文案直接出现在工具卡头部与审批卡上，且被 ai-tool-cards.ts 经 ctx 取用；改成纯行为测试
// （而不是源码切片），错误文案 / 少一个状态分支都会当场红。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIToolCardText, spawnCapabilityText} from '../../../src/ai/tools/ai-tool-card-text.ts';

const mod = createAIToolCardText();

test('子代理启动失败不虚构权限，旧熔断回执优先于 done', () => {
    assert.equal(spawnCapabilityText({state: 'error'}), '能力未记录');
    const full = spawnCapabilityText({preset: 'host.full-write', sandboxMode: 'danger-full-access'});
    assert.match(full, /完全权限.*不进 OS 沙箱.*工作区外.*不含命令正文和目标路径/);
    assert.equal(spawnCapabilityText({preset: 'host.full-write', sandboxMode: 'workspace-write'}), '能力 host.full-write · 可写');
    assert.equal(mod.toolStateText({name: 'spawn_agent', status: 'done', content: '【工具熔断】已停止执行该工具（连续同类失败达上限）'}), '已熔断');
    assert.equal(mod.toolStateText({status: 'done', content: '【重复调用拦截】同一工具以完全相同的参数已执行 5 次'}), '已拦截');
});

/** 只够占位条用的 DOM 桩。 */
function makeContainer() {
    return {
        children: [],
        appendChild(kid) { this.children.push(kid); },
        find(cls) {
            return this.children.find((el) => String(el.className).split(' ').includes(cls)) || null;
        },
    };
}
// DOM 桩：node 环境没有 document，createElement 只回被测代码用到的成员（tag/className/
// textContent/children/append/appendChild），对不上 HTMLElement 的完整形状，故 as any 放行
globalThis.document = {
    createElement: (tag) => ({
        tag, className: '', textContent: '', children: [],
        append(...kids) { this.children.push(...kids); },
        appendChild(kid) { this.children.push(kid); },
    }) as any,
} as any;

test('toolArgsSummary：JSON 压平、非 JSON 折空白、统一 120 字截断', () => {
    assert.equal(mod.toolArgsSummary('{"path":"a.md"}'), '{"path":"a.md"}');
    // 带空白的 JSON 会被重新序列化压平
    assert.equal(mod.toolArgsSummary('{ "path" : "a.md" }'), '{"path":"a.md"}');
    // 非 JSON：折叠连续空白
    assert.equal(mod.toolArgsSummary('ls  -la\n  .'), 'ls -la .');
    assert.equal(mod.toolArgsSummary('x'.repeat(200)), 'x'.repeat(120));
    assert.equal(mod.toolArgsSummary(''), '');
    assert.equal(mod.toolArgsSummary(null), '');
});

test('toolStateText：子代理四态', () => {
    const at = (state) => mod.toolStateText({name: 'spawn_agent', agent: {state}});
    assert.equal(at('running'), '运行中…');
    assert.equal(at('stopped'), '已停止');
    assert.equal(at('error'), '失败');
    assert.equal(at('done'), '完成');
});

test('toolStateText：后台命令三态带退出码', () => {
    assert.equal(mod.toolStateText({name: 'background_command', bg: {state: 'running'}}), '后台运行中…');
    assert.equal(mod.toolStateText({name: 'background_command', bg: {state: 'stopped', code: 1}}), '已停止（退出码 1）');
    assert.equal(mod.toolStateText({name: 'background_command', bg: {state: 'exited', code: 0}}), '已结束（退出码 0）');
});

test('read_reference 审批允许不等于读取成功，也不是应用更改', () => {
    const state = (status: string) => mod.toolStateText({name: 'read_reference', status, approval: {kind: 'action', state: 'approved'}});
    assert.equal(state('running'), '读取中…');
    assert.equal(state('done'), '已读取');
    assert.equal(state('error'), '未读取');
});

test('toolStateText：审批五态 × 三种 kind', () => {
    const st = (approval, extra = {}) => mod.toolStateText({name: 'write_file', approval, ...extra});
    assert.equal(st({state: 'pending'}), '等待审批…');
    // approved：命令在跑 → 执行中；worktree → 创建/丢弃；其余 → 应用中
    assert.equal(st({kind: 'command', state: 'approved'}, {status: 'running'}), '执行中…');
    assert.equal(st({kind: 'worktree', state: 'approved', action: 'create'}, {status: 'running'}), '创建中…');
    assert.equal(st({kind: 'worktree', state: 'approved', action: 'discard'}, {status: 'running'}), '丢弃中…');
    assert.equal(st({kind: 'edit', state: 'approved'}, {status: 'running'}), '应用中…');
    // approved 但已不 running：落到终态
    assert.equal(st({kind: 'command', state: 'approved'}), '已执行');
    assert.equal(st({kind: 'worktree', state: 'approved', action: 'discard'}), '已丢弃');
    assert.equal(st({kind: 'worktree', state: 'approved', action: 'create'}), '已创建');
    assert.equal(st({kind: 'edit', state: 'approved'}), '已应用');
    // 中断优先于「已应用」
    assert.equal(st({kind: 'edit', state: 'approved'}, {interrupted: true}), '已停止');
    assert.equal(st({kind: 'worktree', state: 'denied', action: 'discard'}), '已保留');
    assert.equal(st({kind: 'worktree', state: 'denied', action: 'create'}), '未创建');
    assert.equal(st({kind: 'edit', state: 'denied'}), '已放弃');
    assert.equal(st({state: 'cancelled'}), '已取消');
    assert.equal(st({kind: 'command', state: 'failed'}), '执行失败');
    assert.equal(st({kind: 'worktree', state: 'failed'}), '操作失败');
    assert.equal(st({kind: 'edit', state: 'failed'}), '应用失败');
});

test('toolStateText：无审批时的兜底（拒绝 / 等待 / 执行中 / 中断 / 失败 / 完成）', () => {
    assert.equal(mod.toolStateText({activityStatus: 'denied'}), '已拒绝');
    assert.equal(mod.toolStateText({status: 'pending'}), '等待审批…');
    assert.equal(mod.toolStateText({status: 'running'}), '执行中…');
    assert.equal(mod.toolStateText({interrupted: true}), '中断');
    assert.equal(mod.toolStateText({status: 'error'}), '失败');
    assert.equal(mod.toolStateText({status: 'done'}), '完成');
});

test('待审批占位条：五种 kind 的文案，且挂到容器', () => {
    // 桩：cases 是 [审批桩, 期望正则] 的异构表，逐项标 any 让 approval 可按需带 mode 等字段
    const cases: Array<[any, RegExp]> = [
        [{kind: 'command'}, /命令待审批/],
        [{kind: 'worktree'}, /隔离工作区操作待审批/],
        [{kind: 'action'}, /操作待审批/],
        [{kind: 'edit'}, /更改待审批/],
    ];
    for (const [approval, re] of cases) {
        const box = makeContainer();
        // 桩：box 只实现占位条用到的 children/appendChild/find，故 as any 放行
        mod.renderPendingApprovalPlaceholder(box as any, approval);
        const hint = box.find('ai-approval-placeholder');
        assert.ok(hint, approval.kind + ' 没挂占位条');
        const text = hint.children.find((el) => String(el.className).includes('ai-approval-placeholder-text'));
        assert.match(text.textContent, re);
        assert.ok(hint.children.some((el) => String(el.className).includes('ai-approval-placeholder-dot')), '要点号');
    }
});

test('approvalTraceNote：自动放行带来源标签，未知来源退裸文案', () => {
    assert.equal(mod.approvalTraceNote({actor: 'auto', autoRule: 'family'}), '（自动放行：已知命令族）');
    assert.equal(mod.approvalTraceNote({actor: 'auto', autoRule: 'agent-caps'}), '（自动放行：子代理可写范围）');
    assert.equal(mod.approvalTraceNote({actor: 'auto', autoRule: 'unknown-rule'}), '（自动放行）');
    assert.equal(mod.approvalTraceNote({actor: 'auto'}), '（自动放行）');
});

test('approvalTraceNote：用户批准分「记住同类 / 记住本次 / 仅这次」', () => {
    assert.equal(mod.approvalTraceNote({actor: 'user', remember: 'family'}), '（用户已批准；本会话同类命令已记住）');
    assert.equal(mod.approvalTraceNote({actor: 'user', remember: 'session'}), '（用户已批准；已记住本次授权）');
    assert.equal(mod.approvalTraceNote({actor: 'user', remember: 'always'}), '（用户已批准；已记住本次授权）');
    assert.equal(mod.approvalTraceNote({actor: 'user'}), '（用户已批准）');
    assert.equal(mod.approvalTraceNote({actor: 'system'}), '');
    assert.equal(mod.approvalTraceNote(null), '');
});
