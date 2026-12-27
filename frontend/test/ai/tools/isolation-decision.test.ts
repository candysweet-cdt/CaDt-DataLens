import test from 'node:test';
import assert from 'node:assert/strict';
import {decideIsolationManualReview} from '../../../src/ai/tools/isolation-decision.ts';
import {emptyPermissionRules} from '../../../src/ai/security/ai-permissions.ts';

test('隔离区策略：非 Full 档一律人工审批，Full 默认自动', () => {
    assert.equal(decideIsolationManualReview({scope: 'auto', action: 'create'}), true);
    assert.equal(decideIsolationManualReview({scope: 'edit', action: 'export'}), true);
    assert.equal(decideIsolationManualReview({scope: 'read', action: 'discard'}), true);
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'create', rules: emptyPermissionRules()}), false);
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'export', rules: emptyPermissionRules()}), false);
});

test('隔离区策略：项目 ask/deny 与显式审阅要求优先于 Full', () => {
    const rules = emptyPermissionRules();
    rules.write.ask.push('.cadt/worktree/**');
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'export', relPath: '.cadt/worktree/demo', rules}), true);
    const denyRules = emptyPermissionRules();
    denyRules.write.deny.push('.cadt/worktree/**');
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'discard', relPath: '.cadt/worktree/demo', rules: denyRules}), true);
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'export', explicitReview: true, rules: emptyPermissionRules()}), true);
});

test('隔离区策略：规则读取抛错按需要审阅兜底', () => {
    const broken: any = {write: {get deny() { throw new Error('broken'); }}};
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'export', relPath: '.cadt/worktree/demo', rules: broken}), true);
});

test('隔离区策略 fail-closed：规则缺失按需审阅', () => {
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'create'}), true);
    assert.equal(decideIsolationManualReview({scope: 'full', action: 'export', rules: null}), true);
});

test('隔离区策略：discard 检查 delete 规则，真实路径命中也转人工', () => {
    const rules = emptyPermissionRules();
    rules.delete.ask.push('secret/**');
    assert.equal(decideIsolationManualReview({
        scope: 'full', action: 'discard', relPath: '.cadt/worktree/demo', altPaths: ['secret/sub'], rules,
    }), true);
    assert.equal(decideIsolationManualReview({
        scope: 'full', action: 'export', relPath: '.cadt/worktree/demo', altPaths: ['D:/data/worktree/clean'], rules,
    }), false);
});
