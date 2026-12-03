// ai-git-flow-token.test.mjs —— Git 快捷操作一次性窄豁免的令牌表。
//
// 这块逻辑 2026-12-03 从 ai-panel.js 搬出前只有源码级断言（有没有 set/get 这两个函数），
// 没有一处行为测试。搬动的前提是先钉住：
//   ① TTL 15 分钟且**惰性清理**（过期即删、不另起定时器）；
//   ② 按会话归属（A 会话的令牌不给 B 用）；
//   ③ 空 sessionId / 空 root 一律不落表（防「拿空串当键」把豁免发给所有人）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {GIT_FLOW_TOKEN_TTL_MS, createGitFlowTokens} from '../../../src/ai/security/ai-git-flow-token.ts';

function clock(startAt = 1_700_000_000_000) {
    let t = startAt;
    return {now: () => t, advance: (ms) => { t += ms; }};
}

test('set / get：打令牌后能按会话取回根路径', () => {
    const c = clock();
    const tokens = createGitFlowTokens({now: c.now});
    tokens.set('s1', 'D:/ws');
    assert.deepEqual(tokens.get('s1'), {root: 'D:/ws', expiresAt: c.now() + GIT_FLOW_TOKEN_TTL_MS});
    assert.equal(GIT_FLOW_TOKEN_TTL_MS, 15 * 60 * 1000, 'TTL 契约：15 分钟');
});

test('过期：超过 TTL 即失效，且惰性删除（size 跟着降）', () => {
    const c = clock();
    const tokens = createGitFlowTokens({now: c.now});
    tokens.set('s1', 'D:/ws');
    c.advance(GIT_FLOW_TOKEN_TTL_MS);
    assert.equal(tokens.get('s1') !== null, true, '恰好到点仍有效（判据是 now() > expiresAt）');
    c.advance(1);
    assert.equal(tokens.get('s1'), null, '超过 TTL 失效');
    assert.equal(tokens.size(), 0, '失效时顺手从表里删掉，不留垃圾');
});

test('按会话归属：A 的令牌不给 B 用，重新打令牌覆盖旧的', () => {
    const c = clock();
    const tokens = createGitFlowTokens({now: c.now});
    tokens.set('a', 'D:/ws-a');
    tokens.set('b', 'D:/ws-b');
    assert.equal(tokens.get('a').root, 'D:/ws-a');
    assert.equal(tokens.get('b').root, 'D:/ws-b');
    assert.equal(tokens.get('c'), null);
    // 同一会话再点一次 Git 动作：换根并顺延过期时间
    c.advance(60_000);
    tokens.set('a', 'D:/other');
    assert.equal(tokens.get('a').root, 'D:/other');
    assert.equal(tokens.get('a').expiresAt, c.now() + GIT_FLOW_TOKEN_TTL_MS);
    assert.equal(tokens.size(), 2, '覆盖不新增条目');
});

test('空参数不落表：空 sessionId / 空 root 都拒绝', () => {
    const tokens = createGitFlowTokens({now: () => 0});
    tokens.set('', 'D:/ws');
    tokens.set('s1', '');
    tokens.set(null, 'D:/ws');
    tokens.set('s2', null);
    assert.equal(tokens.size(), 0, '空键或空根都不许打令牌');
    assert.equal(tokens.get(''), null);
    assert.equal(tokens.get('s1'), null);
});

test('clear：一次性清空（会话关闭 / 退出登录等场景）', () => {
    const tokens = createGitFlowTokens({now: () => 0});
    tokens.set('a', 'D:/ws');
    tokens.set('b', 'D:/ws');
    assert.equal(tokens.size(), 2);
    tokens.clear();
    assert.equal(tokens.size(), 0);
    assert.equal(tokens.get('a'), null);
});
