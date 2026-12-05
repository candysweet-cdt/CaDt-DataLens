// decide-result.test.ts —— 审批裁定后的结果文案与审计参数（纯计算）。
//
// 第二阶段切口：这两段原来埋在 decideApproval 的 173 行里，只有集成路径能碰到。
// 抽出来之后「六类审批 × 允许/拒绝 × 是否已停止」可以穷举，文案与留痕字段各自钉死。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    approvalAuditDetail, approvalAuditKind, approvalAuditRule, approvalAuditSubject, approvalResultText,
} from '../../../src/ai/approval/decide-result.ts';

// ---------- 文案：halted 优先 ----------

test('halted 优先于一切：任何 kind / 任何裁定都说「未执行」', () => {
    for (const kind of ['command', 'read', 'action', 'delete', 'worktree', 'orchestration', 'write']) {
        for (const approved of [true, false]) {
            assert.equal(approvalResultText({kind}, approved, true), '用户已停止生成，本次审批未执行。',
                kind + '/' + approved + ' 停止时不许说「正在…」');
        }
    }
});

test('六类审批各自的允许/拒绝文案', () => {
    const table = [
        ['command', true, '正在执行命令…'],
        ['command', false, '用户取消了本次命令'],
        ['read', true, '用户已授权，正在读取…'],
        ['read', false, '用户未授权本次读取'],
        ['action', true, '用户已批准，正在执行…'],
        ['action', false, '用户拒绝了本次操作'],
        ['delete', true, '正在删除…'],
        ['delete', false, '用户取消了本次删除'],
    ];
    for (const [kind, approved, expected] of table) {
        // 表驱动元组的第二列被推断成 string | boolean → 按参数位收窄
        assert.equal(approvalResultText({kind}, approved as boolean, false), expected, kind + '/' + approved);
    }
});

test('worktree：创建与丢弃的进行中文案不同', () => {
    assert.equal(approvalResultText({kind: 'worktree', action: 'create'}, true, false), '正在创建隔离工作区…');
    assert.equal(approvalResultText({kind: 'worktree', action: 'discard'}, true, false), '正在丢弃隔离工作区…');
    assert.equal(approvalResultText({kind: 'worktree'}, false, false), '用户取消了隔离工作区操作');
});

test('orchestration：continue 单独一条；control 与 plan 的进行中/取消文案不同', () => {
    assert.equal(approvalResultText({kind: 'orchestration', continue: true}, false, false),
        '已继续编排计划，等待你的修改意见', '「继续规划」不是拒绝');
    assert.equal(approvalResultText({kind: 'orchestration', mode: 'control'}, true, false), '已批准编排控制，正在执行…');
    assert.equal(approvalResultText({kind: 'orchestration'}, true, false), '已批准编排计划，正在创建…');
    assert.equal(approvalResultText({kind: 'orchestration', mode: 'control'}, false, false), '用户取消了编排控制');
    assert.equal(approvalResultText({kind: 'orchestration'}, false, false), '用户取消了编排计划');
});

test('兜底 = 写文件类审批', () => {
    assert.equal(approvalResultText({kind: 'write'}, true, false), '正在应用更改…');
    assert.equal(approvalResultText({}, false, false), '用户放弃了本次更改');
    assert.equal(approvalResultText(null, true, false), '正在应用更改…', 'null 也不崩');
});

// ---------- 审计 kind ----------

test('审计 kind：命令类区分网页授权；其余按 kind 直映；未知归 write', () => {
    assert.equal(approvalAuditKind({kind: 'command', command: 'curl https://x.com'}), 'command');
    assert.equal(approvalAuditKind({kind: 'command', web: true, command: 'https://x.com'}), 'web');
    assert.equal(approvalAuditKind({kind: 'read'}), 'read');
    assert.equal(approvalAuditKind({kind: 'delete'}), 'delete');
    assert.equal(approvalAuditKind({kind: 'worktree'}), 'worktree');
    assert.equal(approvalAuditKind({kind: 'action'}), 'action');
    assert.equal(approvalAuditKind({kind: 'orchestration'}), 'orchestration');
    assert.equal(approvalAuditKind({kind: 'write'}), 'write');
    assert.equal(approvalAuditKind({}), 'write');
    assert.equal(approvalAuditKind(null), 'write');
});

// ---------- 审计 subject ----------

test('审计 subject：每类都能回答「批准的是哪一条」', () => {
    assert.equal(approvalAuditSubject({kind: 'command', command: 'git status'}), 'git status');
    assert.equal(approvalAuditSubject({kind: 'worktree', name: 'wt-1'}), 'wt-1');
    assert.equal(approvalAuditSubject({kind: 'worktree'}), 'worktree', '都没有时给兜底名');
    assert.equal(approvalAuditSubject({kind: 'action', actionName: 'open_browser_tab'}), 'open_browser_tab');
    assert.equal(approvalAuditSubject({kind: 'action', target: '设置项'}), '设置项', 'target 优先');
    assert.equal(approvalAuditSubject({kind: 'orchestration', title: '计划 A'}), '计划 A');
    assert.equal(approvalAuditSubject({kind: 'write', relPath: 'src/a.ts'}), 'src/a.ts');
    assert.equal(approvalAuditSubject({kind: 'write', path: 'D:/x/a.ts'}), 'D:/x/a.ts', 'relPath 缺失才用 path');
    assert.equal(approvalAuditSubject({kind: 'write'}), '');
});

test('审计 subject：网页授权用域名规则串而不是整条命令', () => {
    const subject = approvalAuditSubject({kind: 'command', web: true, command: 'https://api.example.com/v1/x?q=1'});
    assert.match(subject, /example\.com/, '取域名');
    assert.equal(subject.includes('?q=1'), false, '不留 query');
});

// ---------- rule 与 detail ----------

test('分类器判定摘要：压平空白、截断 160、无则空串', () => {
    // 注意：只压平空白、**不 trim**（与抽出前的实现逐字一致，首尾空格原样保留）
    assert.equal(approvalAuditRule({classifyNote: '  线性：\n  放行  '}), ' 线性： 放行 ');
    assert.equal(approvalAuditRule({classifyNote: 'x'.repeat(300)}).length, 160);
    assert.equal(approvalAuditRule({}), '');
    assert.equal(approvalAuditRule(null), '');
});

test('动作审批的细节：只有 action 类带，其余 null', () => {
    assert.deepEqual(
        approvalAuditDetail({kind: 'action', actionName: 'set_theme', oldValue: 'dark', newValue: 'light', risk: 'low', sessionId: 's1'}),
        {action: 'set_theme', old: 'dark', new: 'light', risk: 'low', sessionId: 's1'},
    );
    for (const kind of ['command', 'read', 'delete', 'worktree', 'orchestration', 'write']) {
        assert.equal(approvalAuditDetail({kind}), null, kind + ' 不该带动作细节');
    }
    assert.equal(approvalAuditDetail(null), null);
});
