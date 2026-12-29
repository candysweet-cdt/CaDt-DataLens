import test from 'node:test';
import assert from 'node:assert/strict';
import {planChanges, readChanges, sourceShape} from '../../scripts/test-changed.mjs';

const entry = 'test/reading/reading-model.test.ts';
const editor = 'test/editor/nav-history.test.ts';
const src = 'src/reading/reading-model.ts';
const consumer = 'test/core/other.test.ts';
const baseline = "export function f(): number { return 0; }";
const files = {[entry]: 'test("a", check);', [editor]: 'test("b", check);',
    [src]: "export function f(): number { return 7; }", [consumer]: "readSource('reading-model.ts');"};
const registered = [entry, editor, consumer];
const plan = (changes, extra = {}) => planChanges(changes, {
    registered, current: p => files[p] || '', previous: p => p.startsWith('frontend/test/') ? 'test("a", check);' : baseline, ...extra,
});
const modified = p => ({status:'M',path:'frontend/'+p});

test('快测整合 Git 的 NUL 状态记录；保留空格和未跟踪文件，不误拆路径', () => {
    assert.deepEqual(readChanges('M\0frontend/test/reading/a b.test.ts\0D\0old.ts\0', 'new.ts\0'), [
        {status:'M',path:'frontend/test/reading/a b.test.ts'}, {status:'D',path:'old.ts'}, {status:'?',path:'new.ts'},
    ]);
    for (const invalid of ['M','M\0','M\0a']) assert.throws(() => readChanges(invalid,''));
});
test('仅修改已登记的独立领域用例：精确到文件；重复项只跑一次', () => {
    assert.deepEqual(plan([modified(entry), modified(editor), modified(entry)]), {
        kind:'partial', source:[], files:[editor,entry],
    });
});
test('安全叶子实现调整纳入领域用例和跨域显式消费者', () => {
    assert.deepEqual(plan([modified(src)]), {kind:'partial',source:[src],files:[consumer,entry]});
});
test('聊天叶子覆盖整个子域和跨域引用，敏感测试与删除导出回退全量', () => {
    const leaf = 'src/ai/chat/ai-truncation.ts';
    const chat = 'test/ai/chat/ai-ask-quote.test.ts';
    const sensitive = 'test/ai/chat/ai-privacy.test.ts';
    const options = {registered: [chat, sensitive, consumer, editor],
        current: p => p === leaf ? files[src] : p === consumer ? "read('ai-truncation.ts')" : 'test("b", check);'};
    assert.deepEqual(plan([modified(leaf)], options), {kind:'partial',source:[leaf],files:[chat,sensitive,consumer]});
    assert.deepEqual(plan([modified(chat)], options), {kind:'partial',source:[],files:[chat]});
    assert.equal(plan([modified(sensitive)], options).kind,'full');
    assert.equal(plan([modified(chat)], {...options, previous: () => 'export const helper = 1;'}).kind,'full');
});
test('快测不能替代 CI；空、过多、未知、共享、不可信路径、保密相关均全量', () => {
    assert.equal(plan([modified(entry)],{ci:true}).kind,'full');
    for(const changes of [
        [], Array.from({length:13}, () => modified(entry)),
        [modified('src/ai/ai-panel.ts')], [modified('package-lock.json')], [modified('src/core/ui/public.ts')],
        [modified('test/editor/browser-element-pick.test.ts')],
        [modified('test/editor/security/widget.test.ts')],
        [modified('test/reading/not-registered.test.ts')], [modified('../frontend/test/reading/x.test.ts')],
        [modified(entry), {status:'?',path:'internal/new.go'}], [{...modified(entry),status:'D'}],
    ]) assert.equal(plan(changes).kind,'full',JSON.stringify(changes));
});
test('公开签名/导入、推导的导出类型、动态加载和共享测试禁止局部猜测', () => {
    for (const text of [
        "export function f(): string { return ''; }",
        "import {something} from '../core/shared.ts'; " + baseline,
        "export function f() { return 7; }",
        "export function f(): number { import(name); return 7; }",
        "export function f(): number { import /* a */ ('./feature'); return 7; }",
        'globalThis.ready = true; ' + baseline,
        "export function f(): number {",
    ]) assert.equal(plan([modified(src)],{current:p=>p===src?text:files[p] || ''}).kind,'full',text);
    assert.equal(sourceShape('export const a = ;'),null);
    for (const content of ['export function helper() {}', 'await import(which);', 'await import /* documented */ ("./data");', 'new Worker(url);']) {
        assert.equal(plan([modified(entry)],{current:()=>content}).kind,'full',content);
    }
});
