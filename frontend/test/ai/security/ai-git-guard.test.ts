// ai-git-guard.test.ts：起进程前守卫闸的四种走向（放行 / 拦截 / 不可用 / 宿主没有这道闸）。
// 这里只测前端翻译层；规则本身在 tools/hooks/git-guard.mjs，判定表在 internal/gitguard。
import test from 'node:test';
import assert from 'node:assert/strict';

import {checkGitGuard} from '../../../src/ai/security/ai-git-guard.ts';

const req = {cwd: 'D:\\repo\\pkg', sessionRoot: 'D:\\repo', toolName: 'run_command', command: 'git checkout -- a.txt'};

function backendWith(fn: any) {
    return {GitGuardCheck: fn} as any;
}

test('宿主未提供绑定时不阻断命令（浏览器 mock / 旧后端）', async () => {
    const out = await checkGitGuard({} as any, req);
    assert.equal(out.proceed, true);
    assert.equal(out.text, undefined);
});

test('绑定返回空值按「没有这道闸」处理', async () => {
    const out = await checkGitGuard(backendWith(async () => null), req);
    assert.equal(out.proceed, true);
});

test('skipped / allow 都放行', async () => {
    for (const action of ['skipped', 'allow']) {
        const out = await checkGitGuard(backendWith(async () => ({allowed: true, action})), req);
        assert.equal(out.proceed, true, action + ' 应放行');
    }
});

test('拦截：不放行、留痕 guard-blocked、原文不回显、带不可协商的边界说明', async () => {
    const out = await checkGitGuard(backendWith(async () => ({
        allowed: false,
        action: 'blocked',
        category: 'blocked',
        root: 'D:\\repo',
        message: 'Git 守卫拦截（命中规则：git checkout）：整文件回退类 git 命令不会执行，进程未启动。\n守卫说明：⛔ 已阻止',
    })), req);
    assert.equal(out.proceed, false);
    assert.equal(out.status, 'guard-blocked');
    assert.match(out.text, /命中规则：git checkout/);
    assert.match(out.text, /已启用的仓库根：D:\\repo/);
    assert.match(out.text, /模型无法关闭/);
    assert.equal(out.text.includes('a.txt'), false, '命令原文不该被前端再拼一遍');
});

test('不可用（缺 Node / 超时）：拒绝执行并保留 Go 给的修法', async () => {
    const out = await checkGitGuard(backendWith(async () => ({
        allowed: false,
        action: 'unavailable',
        category: 'node_missing',
        message: 'Git 守卫不可用（node_missing）：本机 PATH 里找不到 node\n该仓库根已登记在 gitGuard.roots',
    })), {...req, command: 'git restore x'});
    assert.equal(out.proceed, false);
    assert.equal(out.status, 'guard-unavailable');
    assert.match(out.text, /node_missing/);
    assert.match(out.text, /gitGuard.roots/);
    // 不可用分支不追加「模型无法关闭」那段（消息本身已经写了修法），也不许悄悄放行。
    assert.equal(out.text.includes('无需重试别的写法'), false);
});

test('绑定抛错按拒绝处理（fail-closed：判不出不等于没判出）', async () => {
    const out = await checkGitGuard(backendWith(async () => {
        throw new Error('绑定通道断开');
    }), req);
    assert.equal(out.proceed, false);
    assert.equal(out.status, 'guard-unavailable');
    assert.match(out.text, /绑定通道断开/);
    assert.match(out.text, /本次没有拉起进程/);
});

test('缺 message 时给出带类别的兜底文案，不返回空字符串', async () => {
    const out = await checkGitGuard(backendWith(async () => ({allowed: false, action: 'blocked', category: 'blocked'})), req);
    assert.equal(out.proceed, false);
    assert.ok(String(out.text).length > 0);
    assert.match(out.text, /blocked/);
});

test('调用参数原样传给绑定（cwd / 会话根 / 工具名 / 命令）', async () => {
    const seen: any[] = [];
    await checkGitGuard(backendWith(async (...args: any[]) => {
        seen.push(args);
        return {allowed: true, action: 'skipped'};
    }), req);
    assert.deepEqual(seen[0], [req.cwd, req.sessionRoot, req.toolName, req.command]);
});

test('错误文本压平空白并限长（多行堆栈不进模型上下文）', async () => {
    const huge = 'Error: line1\n' + 'x'.repeat(400) + '\n    at foo (bar.js:1:1)';
    const out = await checkGitGuard(backendWith(async () => {
        throw new Error(huge);
    }), req);
    assert.equal(out.text.includes('\n    at'), false);
    const reason = String(out.text).split('\n')[0];
    assert.ok(reason.length < 260, '首行原因被限长：' + reason.length);
});
