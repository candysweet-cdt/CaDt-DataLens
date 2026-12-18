import test from 'node:test';
import assert from 'node:assert/strict';
import {runArchCommand} from '../../scripts/arch-check.mjs';

test('真实项目：与 Git 基点逐项比较', async () => {
    // This is exactly the standalone arch:check command, including the immutable
    // UI merge-base scan and all registered partition/cycle checks.
    assert.equal(await runArchCommand(), 0, '前端分层检查未通过');
});
