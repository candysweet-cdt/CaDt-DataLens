// ai-plan-mode-guard：计划模式工具黑名单 + 前缀规则（S0-6 迁出）。
// 这份判定是「计划模式能做什么」的唯一定义，两半（点名清单 / 前缀）必须一起生效——
// 只拦其中一半，计划模式下 mcp__ / plugin__ 仍能产生外部副作用。
import test from 'node:test';
import assert from 'node:assert/strict';
import {isPlanModeDeniedTool} from '../../../src/ai/tools/ai-plan-mode-guard.ts';

test('点名清单内的工具一律拒绝', () => {
    for (const name of ['write_file', 'edit_file', 'delete_path', 'run_command', 'background_command',
        'worktree_manage', 'terminal', 'browser_click', 'browser_type', 'browser_press_key',
        'browser_evaluate', 'browser_hover', 'browser_select', 'browser_resize',
        'todo_write', 'cognition_edit']) {
        assert.equal(isPlanModeDeniedTool(name), true, name + ' 应当被计划模式拦下');
    }
});

test('mcp__ / plugin__ 前缀一律拒绝（外部副作用无法静态判定）', () => {
    assert.equal(isPlanModeDeniedTool('mcp__github__create_issue'), true);
    assert.equal(isPlanModeDeniedTool('plugin__anything'), true);
    // 前缀判定不能被「读起来像只读」的名字绕过
    assert.equal(isPlanModeDeniedTool('mcp__search'), true);
});

test('只读工具放行；缺名不误拦', () => {
    for (const name of ['read_file', 'search_text', 'cognition_read', 'memory_write', 'submit_plan']) {
        assert.equal(isPlanModeDeniedTool(name), false, name + ' 是只读/会话态工具，不该被拦');
    }
    assert.equal(isPlanModeDeniedTool(undefined), false);
    assert.equal(isPlanModeDeniedTool(null), false);
    assert.equal(isPlanModeDeniedTool(''), false);
});

test('精确匹配，不做宽松归一（空格/大小写变体不算命中）', () => {
    assert.equal(isPlanModeDeniedTool('write_file '), false);
    assert.equal(isPlanModeDeniedTool('WRITE_FILE'), false);
});
