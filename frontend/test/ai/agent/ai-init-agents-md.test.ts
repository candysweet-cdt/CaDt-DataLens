// ai-init-agents-md.test.ts —— /init（生成 AGENTS.md 模板）的行为验收。
//
// 背景：这段流程原先整段写在 ai-panel.ts 闭包里，只能靠源码切片断言「写了哪几行」，
// 无法验证「忙时不动、已存在不覆盖、失败要落成可回滚的工具消息」。搬到
// agent/ai-init-agents-md.ts 之后，用假宿主把五条分支跑一遍——这也是本批的主要收益：
// **可测缝**，不是行数。
//
// 夹具口径：write.apply 就是宿主 applyWorkspaceWrite 的替身（真实实现含审批与落盘，
// 属安全路径，这里只断言传参形状与后续状态流转）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIInitAgentsMd} from '../../../src/ai/agent/ai-init-agents-md.ts';

function makeEnv(over: any = {}) {
    // calls 声明 any：桩按需挂探针字段（readPath / statusAtWrite / lastKeepScroll），
    // 字面量推断只会得到初始的 5 个键。
    const calls: any = {note: [], apply: [], persist: 0, log: [], render: 0};
    const session = over.session === undefined
        ? {id: 's1', messages: []}
        : over.session;
    const deps = {
        sessions: {
            current: () => session,
            visible: (id:string):boolean => over.visible?.(id) ?? (over.isOpen !== false && deps.sessions.current()?.id===id),
        },
        guard: {busy: () => !!over.busy},
        workspace: {
            projectRoot: () => (over.root === undefined ? 'D:/proj' : over.root),
            join: (root, rel) => root + '/' + rel,
        },
        files: {
            readText: async (path, limit) => {
                calls.readPath = path;
                calls.readLimit = limit;
                if (over.readThrows) throw new Error('ENOENT');
                return over.readResult === undefined ? null : over.readResult;
            },
        },
        write: {
            apply: async (target, toolMessage, info) => {
                calls.apply.push({session: target, toolMessage, info});
                // 写闸执行的那一刻，工具消息必须还是 pending（写完才由本流程收尾）
                calls.statusAtWrite = toolMessage.status;
                if (over.applyThrows) throw new Error('write-failed');
                return over.applyResult === undefined ? '已写入 AGENTS.md' : over.applyResult;
            },
        },
        persist: {
            sessions: () => { calls.persist += 1; },
            log: (target) => { calls.log.push(target); },
        },
        ui: {
            note: (text, isError) => { calls.note.push({text, isError}); },
            renderMessages: (keepScroll) => { calls.render += 1; calls.lastKeepScroll = keepScroll; },
        },
    };
    const mod = createAIInitAgentsMd(deps);
    return {mod, calls, session, deps, run: () => mod.run()};
}

test('生成中拒绝执行：只提示，不读盘、不写消息', async () => {
    const env = makeEnv({busy: true});
    await env.run();
    assert.equal(env.calls.note.length, 1);
    assert.match(env.calls.note[0].text, /请先停止当前生成/);
    assert.equal(env.calls.note[0].isError, true);
    assert.equal(env.calls.apply.length, 0);
    assert.equal(env.session.messages.length, 0);
});

test('没有工作区：只提示，不写消息', async () => {
    const env = makeEnv({root: ''});
    await env.run();
    assert.match(env.calls.note[0].text, /没有工作区/);
    assert.equal(env.calls.apply.length, 0);
    assert.equal(env.session.messages.length, 0);
});

test('AGENTS.md 已存在：提示路径并停下，不覆盖', async () => {
    const env = makeEnv({readResult: {text: '# 已有内容', truncated: false}});
    await env.run();
    assert.equal(env.calls.readPath, 'D:/proj/AGENTS.md');
    assert.equal(env.calls.readLimit, 1024, '只读前 1KB 判存在即可');
    assert.match(env.calls.note[0].text, /AGENTS\.md 已存在：D:\/proj\/AGENTS\.md/);
    assert.equal(env.calls.apply.length, 0);
});

test('文件不存在（读抛错）时继续创建——这是首次生成的正常路径', async () => {
    const env = makeEnv({readThrows: true});
    await env.run();
    assert.equal(env.calls.apply.length, 1);
    assert.equal(env.session.messages.length, 3);
});

test('没有当前会话：读到「文件不存在」后安静返回，不写空会话', async () => {
    const env = makeEnv({session: null, readThrows: true});
    await env.run();
    assert.equal(env.calls.apply.length, 0);
});

test('正常路径：先落 user / assistant / tool 三条消息，再经写闸落盘并收尾', async () => {
    const env = makeEnv({readThrows: true});
    await env.run();

    const [user, assistant, tool] = env.session.messages;
    assert.equal(user.role, 'user');
    assert.match(user.content, /^\/init/, '/init 必须带 user 消息开新组，否则会被并进上一回合');
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.toolCalls.length, 1);
    assert.equal(assistant.toolCalls[0].name, 'write_file');
    assert.equal(JSON.parse(assistant.toolCalls[0].arguments).path, 'AGENTS.md');
    assert.equal(tool.role, 'tool');
    assert.equal(tool.name, 'write_file');
    assert.equal(env.calls.statusAtWrite, 'pending', '进写闸时工具消息必须是 pending');
    assert.equal(tool.toolCallId, assistant.toolCalls[0].id, '工具消息必须挂回调用的 id');

    const call = env.calls.apply[0];
    assert.equal(call.session, env.session);
    assert.equal(call.toolMessage, tool);
    assert.equal(call.info.appInitiated, true, '/init 是用户命令代发，不受隔离会话主根只读约束');
    assert.equal(call.info.path, 'D:/proj/AGENTS.md');
    assert.equal(call.info.relPath, 'AGENTS.md');
    assert.equal(call.info.newFile, true);
    assert.equal(call.info.eol, 'lf');
    assert.equal(call.info.hasBom, false);
    assert.equal(call.info.enc, 'utf-8');
    assert.match(call.info.content, /^# AGENTS\.md/);
    for (const section of ['## 项目概述', '## 目录结构', '## 约定', '## 常用命令']) {
        assert.ok(call.info.content.includes(section), '模板缺少章节：' + section);
    }
    assert.equal(typeof call.info.added, 'number', '写入卡需要 diff 统计');
    assert.equal(typeof call.info.removed, 'number');
    assert.ok(Array.isArray(call.info.diff), '写入卡需要 diff 预览行');

    assert.equal(tool.status, 'done');
    assert.equal(tool.content, '已写入 AGENTS.md', '工具消息要带上写闸返回的结果');
    assert.equal(env.calls.persist, 1, '写完必须落盘');
    assert.deepEqual(env.calls.log, [env.session], '对话日志同样要排队');
});

test('渲染时机：写前画一次「pending 工具卡」，写后只在仍是当前会话时重画', async () => {
    const env = makeEnv({readThrows: true, isOpen: true});
    await env.run();
    assert.equal(env.calls.render, 2, '开面板时：写入前 + 写入后各一次');
    assert.equal(env.calls.lastKeepScroll, true);
});

test('写盘期间切走会话：写后不再重画（对象身份守卫）', async () => {
    const env = makeEnv({readThrows: true, isOpen: true});
    // 写闸执行时把「当前会话」换掉，模拟用户在审批期间切走
    env.deps.write.apply = async (target, toolMessage) => {
        env.deps.sessions.current = () => ({id: 'other', messages: []});
        return 'ok';
    };
    await env.run();
    assert.equal(env.calls.render, 1, '已经不是当前会话：写后那次重画必须跳过');
});

test('面板关闭时不重画，但消息与落盘照常完成', async () => {
    const env = makeEnv({readThrows: true, isOpen: false});
    await env.run();
    assert.equal(env.calls.render, 0);
    assert.equal(env.calls.persist, 1);
});

test('写闸抛错：工具消息保持 pending（交给既有错误路径），异常向上抛', async () => {
    const env = makeEnv({readThrows: true, applyThrows: true});
    await assert.rejects(() => env.run(), /write-failed/);
    const tool = env.session.messages.at(-1);
    assert.equal(tool.role, 'tool');
    assert.equal(tool.status, 'pending', '写入失败不能假装 done');
    assert.equal(env.calls.persist, 0, '失败不触发落盘');
});
