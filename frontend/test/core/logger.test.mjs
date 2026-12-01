// logger.test.mjs —— core/logger.ts 的分流契约。
//
// 钉死的是「诊断级别不许落 stdout」这条硬约束（node --test 帧解析会被 console.log/info/debug
// 的纯文本打乱，见 AGENTS.md「错误处理」）：一旦有人把 logger 改成转发 console.log，这里先红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLogger} from '../../src/core/logger.ts';

const LEVELS = ['log', 'info', 'debug', 'warn', 'error'];

// 临时接管 console 的五个方法，跑完原样还原（node:test 的报表走 process.stdout，不受影响）。
function withConsole(fn) {
    const calls = {log: [], info: [], debug: [], warn: [], error: []};
    const saved = {};
    for (const level of LEVELS) {
        saved[level] = console[level];
        console[level] = (...args) => { calls[level].push(args); };
    }
    try {
        return fn(calls);
    } finally {
        for (const level of LEVELS) console[level] = saved[level];
    }
}

// 装上 / 卸掉一个假的调试控制台（main.js 挂在 window.__debugConsole 上的那个形状）。
function withSink(fn) {
    const pushes = [];
    globalThis.__debugConsole = {push: (level, args) => { pushes.push({level, args}); }};
    try {
        return fn(pushes);
    } finally {
        delete globalThis.__debugConsole;
    }
}

test('debug / info 只进调试控制台面板，一个字节都不落 stdout', () => {
    withSink((pushes) => withConsole((calls) => {
        const log = createLogger('plugins');
        log.debug('加载开始');
        log.info('加载完成', {sources: 3});
        assert.deepEqual(pushes, [
            {level: 'debug', args: ['[plugins] 加载开始']},
            {level: 'info', args: ['[plugins] 加载完成', {sources: 3}]},
        ]);
        assert.deepEqual(calls.log, [], 'logger 不得往 stdout 写（会打乱 node --test 的结果帧）');
        assert.deepEqual(calls.info, [], 'logger 不得往 stdout 写');
        assert.deepEqual(calls.debug, [], 'logger 不得往 stdout 写');
        assert.deepEqual(calls.warn, []);
        assert.deepEqual(calls.error, []);
    }));
});

test('面板还没建时 debug / info 回落 console.warn（stderr），仍不碰 stdout', () => {
    withConsole((calls) => {
        const log = createLogger('boot');
        log.debug('启动早期诊断');
        log.info('启动早期信息');
        assert.deepEqual(calls.warn, [['[boot] 启动早期诊断'], ['[boot] 启动早期信息']]);
        for (const level of ['log', 'info', 'debug', 'error']) {
            assert.deepEqual(calls[level], [], level + ' 不该被调用');
        }
    });
});

test('warn / error 交给 console 补丁落面板与 jsonl，自己不再 push（否则面板记两条）', () => {
    withSink((pushes) => withConsole((calls) => {
        const log = createLogger('wipeguard');
        const boom = new Error('指纹获取失败');
        log.warn('配置同步失败（后端不可用？）', boom);
        log.error('告警投递失败');
        assert.deepEqual(pushes, [], 'warn / error 由 console 补丁统一收口，logger 不重复 push');
        assert.deepEqual(calls.warn, [['[wipeguard] 配置同步失败（后端不可用？）', boom]]);
        assert.deepEqual(calls.error, [['[wipeguard] 告警投递失败']]);
        assert.deepEqual(calls.log, []);
        assert.deepEqual(calls.info, []);
        assert.deepEqual(calls.debug, []);
    }));
});

test('scope 渲染成 [scope] 前缀；不传 scope 时原样输出（给调用方自带前缀的场景）', () => {
    withSink((pushes) => {
        createLogger('cursor').debug('setDragCursor(ew)');
        createLogger().info('[hook-bus] 同步模式不支持 async 监听器');
        assert.deepEqual(pushes.map((p) => p.args[0]), [
            '[cursor] setDragCursor(ew)',
            '[hook-bus] 同步模式不支持 async 监听器',
        ]);
    });
});

test('附加参数原样透传（Error / 对象不提前字符串化，面板才留得住栈）', () => {
    withSink((pushes) => {
        const err = new Error('会话根读取失败');
        createLogger('workspace').debug('会话根读取失败，按窗口根处理', err);
        const [, extra] = pushes[0].args;
        assert.equal(extra, err, 'Error 必须是同一个对象引用');
    });
});

test('空消息不炸：undefined / null 一律当空串', () => {
    withSink((pushes) => {
        const log = createLogger('plugins');
        log.info(undefined);
        log.debug(null);
        assert.deepEqual(pushes.map((p) => p.args[0]), ['[plugins] ', '[plugins] ']);
    });
});
