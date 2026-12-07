// test/core/container.test.ts：服务容器（core/ui/container.ts）的行为契约。
//
// 钉住的是「装配正确性」：依赖先于消费者、懒创建、循环/缺失的报错可读、
// 销毁按反向顺序。扩展点（作用域/拦截/热重载/异步）当前未实现，不做断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import {Container} from '../../src/core/ui/container.ts';

const makeDoc = () => ({docs: [], file: null});

test('注册与获取：懒创建，未 get 前不实例化', () => {
    const c = new Container();
    let created = 0;
    c.register({id: 'doc', create: () => { created++; return makeDoc(); }});
    assert.equal(created, 0, '默认 lazy：注册时不应创建');
    assert.equal(c.created('doc'), false);
    const a = c.get('doc');
    assert.equal(created, 1);
    assert.equal(a.docs.length, 0);
    const b = c.get('doc');
    assert.equal(a, b, '同一服务必须复用同一实例');
    assert.equal(created, 1, '第二次 get 不应重复创建');
});

test('依赖顺序：依赖先于消费者创建，且能经 ctx.get 拿到', () => {
    const c = new Container();
    const seq = [];
    c.register({id: 'workspace', create: () => { seq.push('workspace'); return {root: '/w'}; }});
    c.register({id: 'doc', deps: ['workspace'], create: (ctx) => {
        seq.push('doc');
        const ws = ctx.get('workspace');
        return {ws, docs: []};
    }});
    const doc = c.get('doc');
    assert.deepEqual(seq, ['workspace', 'doc'], '依赖必须按声明顺序先创建');
    assert.equal(doc.ws.root, '/w');
});

test('lazy:false 注册即创建', () => {
    const c = new Container();
    let created = 0;
    c.register({id: 'eager', lazy: false, create: () => { created++; return {}; }});
    assert.equal(created, 1);
    assert.equal(c.created('eager'), true);
});

test('循环依赖：报错链可读', () => {
    const c = new Container();
    c.register({id: 'a', deps: ['b'], create: () => ({})});
    c.register({id: 'b', deps: ['a'], create: () => ({})});
    assert.throws(() => c.get('a'), (e: any) => {
        assert.match(e.message, /循环依赖/);
        assert.match(e.message, /a → b → a/, '要指出具体环路径');
        return true;
    });
});

test('缺失依赖：报错指出是谁在依赖', () => {
    const c = new Container();
    c.register({id: 'doc', deps: ['nope'], create: () => ({})});
    assert.throws(() => c.get('doc'), (e: any) => {
        assert.match(e.message, /服务未注册：nope/);
        assert.match(e.message, /被 doc 依赖/);
        return true;
    });
});

test('重复注册与非法定义直接报错', () => {
    const c = new Container();
    c.register({id: 'doc', create: () => ({})});
    assert.throws(() => c.register({id: 'doc', create: () => ({})}), /服务重复注册：doc/);
    // 故意缺字段的非法定义：桩对不上 ServiceDef（id / create 必填），按「喂坏输入」放宽为 any
    assert.throws(() => c.register({create: () => ({})} as any), /缺少 id/);
    assert.throws(() => c.register({id: 'x'} as any), /缺少 create/);
});

test('创建失败：包上服务名，并发出 error 事件', () => {
    const c = new Container();
    const events = [];
    c.onLifecycle((e) => events.push(e));
    c.register({id: 'bad', create: () => { throw new Error('磁盘炸了'); }});
    assert.throws(() => c.get('bad'), /服务创建失败：bad —— 磁盘炸了/);
    assert.ok(events.some((e) => e.type === 'error' && e.id === 'bad' && e.phase === 'create'),
        '创建失败要发出 error 事件供诊断');
    assert.equal(c.created('bad'), false, '创建失败不得留下半成品实例');
});

test('销毁：按依赖的反向顺序，且幂等', () => {
    const c = new Container();
    const order = [];
    c.register({id: 'core-ish', create: () => ({}), dispose: () => order.push('core-ish')});
    c.register({id: 'mid', deps: ['core-ish'], create: () => ({}), dispose: () => order.push('mid')});
    c.register({id: 'top', deps: ['mid'], create: () => ({}), dispose: () => order.push('top')});
    c.get('top');
    c.dispose();
    assert.deepEqual(order, ['top', 'mid', 'core-ish'], '销毁顺序必须是创建顺序的反向');
    assert.deepEqual(c.createdIds(), []);
    c.dispose();
    assert.deepEqual(order, ['top', 'mid', 'core-ish'], '重复 dispose 不得重复调用钩子');
});

test('销毁失败不阻断其余服务：经 error 事件上报', () => {
    const c = new Container();
    const events = [];
    const order = [];
    c.onLifecycle((e) => events.push(e));
    c.register({id: 'a', create: () => ({}), dispose: () => order.push('a')});
    c.register({id: 'b', deps: ['a'], create: () => ({}), dispose: () => { throw new Error('关门失败'); }});
    c.get('b');
    c.dispose();
    assert.deepEqual(order, ['a'], 'b 销毁失败不能拦住 a 的释放');
    assert.ok(events.some((e) => e.type === 'error' && e.id === 'b' && e.phase === 'dispose'));
});

test('生命周期事件：registered → creating → created → disposing → disposed', () => {
    const c = new Container();
    const seen = [];
    c.onLifecycle((e) => seen.push(e.type + ':' + e.id));
    c.register({id: 'doc', create: () => ({})});
    c.get('doc');
    c.dispose();
    assert.deepEqual(seen, [
        'registered:doc', 'creating:doc', 'created:doc', 'disposing:doc', 'disposed:doc',
    ]);
});

test('订阅方抛错不影响装配', () => {
    const c = new Container();
    c.onLifecycle(() => { throw new Error('订阅方自己的 bug'); });
    c.register({id: 'doc', create: () => ({ok: true})});
    assert.equal(c.get('doc').ok, true, '监听器异常不能破坏容器流程');
});

test('诊断接口：ids / graph 反映注册与实例化状态', () => {
    const c = new Container();
    c.register({id: 'workspace', create: () => ({})});
    c.register({id: 'doc', deps: ['workspace'], create: () => ({})});
    assert.deepEqual(c.ids(), ['workspace', 'doc']);
    c.get('doc');
    const g = c.graph();
    assert.deepEqual(g.find((x) => x.id === 'doc'), {id: 'doc', deps: ['workspace'], created: true});
    assert.deepEqual(g.find((x) => x.id === 'workspace').deps, []);
});

test('销毁后拒绝继续使用', () => {
    const c = new Container();
    c.register({id: 'doc', create: () => ({})});
    c.dispose();
    assert.throws(() => c.get('doc'), /容器已销毁/);
    assert.throws(() => c.register({id: 'x', create: () => ({})}), /容器已销毁/);
});

test('tags 是纯元数据：不影响装配行为', () => {
    const c = new Container();
    c.register({id: 'a', tags: ['infra'], create: () => ({})});
    c.register({id: 'b', tags: ['domain'], deps: ['a'], create: () => ({})});
    assert.equal(c.get('b') !== undefined, true, 'tags 不应参与解析逻辑');
    assert.deepEqual(c.ids(), ['a', 'b']);
});
