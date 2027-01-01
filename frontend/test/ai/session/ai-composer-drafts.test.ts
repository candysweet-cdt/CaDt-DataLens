// ai-composer-drafts.test.ts —— 输入框草稿的按会话 / 按工作区暂存。
//
// 第二阶段切口：这 104 行原先只有「源码里有没有这段」的接线断言，
// 而它管的是「在 A 粘的图片会不会被发到 B」这类容易出事的地方。搬成模块后可以真跑：
// ① 按会话隔离：A 的草稿不会出现在 B 上；
// ② 文本落 localStorage、附件只留内存；
// ③ 清空即删（不留空草稿，否则下次切回来会填回旧字）；
// ④ 空会话切走时草稿转存到工作区槽，下次在该工作区新建会话时回填；
// ⑤ 取用即清空（一次性），跨工作区不串门。
//
// **注意**：草稿表是模块级容器（`sessionDrafts()` / `workspaceDraftMap()` 返回活引用，
// 与原实现一致——面板本来就只有一个）。所以每个用例必须有独立的 sessionId 与工作区路径，
// 否则会互相污染。下面的 `sess()` 自动给 id 与路径加用例序号。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIComposerDrafts} from '../../../src/ai/session/ai-composer-drafts.ts';
import {draftLSKey,wsDraftLSKey} from '../../../src/core/storage-keys.ts';
import {kvSetJson} from '../../../src/core/kv-store.ts';

// ---- localStorage 桩（kv-store 走 window.localStorage）----
function installKv() {
    const mem = new Map();
    const previous = globalThis.localStorage;
    globalThis.localStorage = {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: (k) => mem.delete(k),
        clear: () => mem.clear(),
        get length() { return mem.size; },
        key: (i) => [...mem.keys()][i] || null,
    };
    return {mem, restore: () => { globalThis.localStorage = previous; }};
}

function makeEnv() {
    const calls = [];
    const composer = {text: '', attachments: []};
    const deps = {
        readComposer: () => ({text: composer.text, attachments: composer.attachments}),
        applyDraft: (draft) => {
            calls.push('apply:' + (draft ? draft.text : '<null>'));
            composer.text = draft ? draft.text : '';
            composer.attachments = draft ? draft.attachments.slice() : [];
        },
        isVirginSession: (session) => !!(session && session._virgin),
        workspaceKeyOf: (session) => String((session && session.workspace) || '').toLowerCase(),
    };
    return {deps, calls, composer};
}

let caseSeq = 0;

/** 每个用例独立的命名空间：唯一的 sessionId 与工作区路径。 */
function withKv(fn) {
    return async () => {
        caseSeq += 1;
        const ns = 'c' + caseSeq;
        const kv = installKv();
        const env = makeEnv();
        const ws = 'D:/ws-' + ns;
        // 会话（id 与路径都带用例序号；over 可覆盖 workspace）
        const sess = (name, over = {}) => ({id: name + '-' + ns, workspace: ws, ...over});
        try {
            await fn({env, kv, ns, sess, ws});
        } finally {
            kv.restore();
        }
    };
}

// ---------- ① 按会话隔离 ----------

test('按会话隔离：A 的草稿不会出现在 B 上', withKv(async ({env, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    const b = sess('b');
    env.composer.text = 'A 的半句话';
    env.composer.attachments = [{kind: 'image', data: 'AAA'}];
    mod.save(a.id);

    env.composer.text = '';
    env.composer.attachments = [];
    mod.load(b.id, b);
    assert.equal(env.composer.text, '', 'B 没有草稿');
    assert.deepEqual(env.composer.attachments, []);

    mod.load(a.id, a);
    assert.equal(env.composer.text, 'A 的半句话', 'A 的草稿原样回来');
    assert.equal(env.composer.attachments.length, 1, '附件也回来');
}));

// ---------- ② 文本落 KV、附件只留内存 ----------

test('文本落 localStorage、附件只留内存', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    env.composer.text = '要落盘的文字';
    env.composer.attachments = [{kind: 'image', data: 'BIG'}];
    mod.save(sess('a').id);
    const keys = [...kv.mem.keys()];
    assert.equal(keys.length, 1, '只写一个键');
    assert.match(kv.mem.get(keys[0]), /要落盘的文字/, '文本在里面');
    assert.equal(kv.mem.get(keys[0]).includes('BIG'), false, '附件绝不进 localStorage');
}));

test('只留附件不留文本时不写 localStorage（省一次无意义写入）', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    env.composer.text = '   ';
    env.composer.attachments = [{kind: 'image', data: 'X'}];
    mod.save(a.id);
    assert.equal(kv.mem.size, 0, '空白文本不落盘');
    env.composer.text = '';
    env.composer.attachments = [];
    mod.load(a.id, a);
    assert.equal(env.composer.attachments.length, 1, '但附件仍在内存里');
}));

test('内存丢了：恢复文本并用本地占位提醒用户重新附图', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    env.composer.text = '重启前写的';
    env.composer.attachments = [{kind: 'image', data: 'X'}];
    mod.save(a.id);

    // 模拟「内存表里没有这条」：直接清掉内存入口不可得，改用新 sessionId + 手写 KV
    // ——这正是重开面板后首次切换的真实形态（内存表是空的，LS 里有文本）。
    const fresh = sess('fresh');
    const key = [...kv.mem.keys()][0].replace(encodeURIComponent(a.id), encodeURIComponent(fresh.id));
    kv.mem.set(key, kv.mem.get([...kv.mem.keys()][0]));
    env.composer.text = '';
    env.composer.attachments = [];
    mod.load(fresh.id, fresh);
    assert.equal(env.composer.text, '重启前写的');
    assert.equal(env.composer.attachments.length,1);
    const missing=env.composer.attachments[0];
    assert.ok(missing.id);
    assert.deepEqual(missing,{id:missing.id,kind:'missing-media',label:'图片未恢复，请移除并重新附加'});
    mod.save(fresh.id);
    assert.equal(JSON.parse(kv.mem.get(key)).missingMedia,true,'再次保存仍保留缺图标识');
    env.composer.attachments=[];
    mod.save(fresh.id);
    assert.deepEqual(JSON.parse(kv.mem.get(key)),{text:'重启前写的'},'主动删除占位后解除阻断');
}));

// ---------- ③ 清空即删 ----------

test('输入区清空 = 这条草稿不要了：删掉而不是存空的', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    env.composer.text = '先写点';
    mod.save(a.id);
    assert.equal(kv.mem.size, 1);

    env.composer.text = '';
    env.composer.attachments = [];
    mod.save(a.id);   // 再存一次（此时输入区已空）
    assert.equal(kv.mem.size, 0, 'localStorage 也删掉');
    mod.load(a.id, a);
    assert.equal(env.composer.text, '', '不会填回旧字');
}));

test('drop：主动丢弃某会话的草稿', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    env.composer.text = '写了一半';
    mod.save(a.id);
    mod.drop(a.id);
    assert.equal(kv.mem.size, 0);
    mod.load(a.id, a);
    assert.equal(env.composer.text, '');
}));

// ---------- ④⑤ 工作区暂存 ----------

test('空会话切走：草稿转存到工作区槽，下次同工作区新建会话时回填', withKv(async ({env, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const empty = sess('a', {_virgin: true});
    env.composer.text = '没发出去的话';
    env.composer.attachments = [{kind: 'image', data: 'IMG'}];
    mod.save(empty.id);
    mod.stashWorkspace(empty);
    mod.drop(empty.id);   // 空会话被删掉

    const fresh = sess('b', {_virgin: true});
    env.composer.text = '';
    env.composer.attachments = [];
    mod.load(fresh.id, fresh);
    assert.equal(env.composer.text, '没发出去的话', '文字接住了');
    assert.equal(env.composer.attachments.length, 1, '附件也接住了');
}));

test('取用即清空：同工作区第二个空会话不会再拿到同一份', withKv(async ({env, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a', {_virgin: true});
    env.composer.text = '只该被接一次';
    mod.save(a.id);
    mod.stashWorkspace(a);
    mod.drop(a.id);

    const b = sess('b', {_virgin: true});
    mod.load(b.id, b);
    assert.equal(env.composer.text, '只该被接一次');

    const c = sess('c', {_virgin: true});
    mod.load(c.id, c);
    assert.equal(env.composer.text, '', '第二次拿不到（一次性）');
}));

test('跨工作区不串门', withKv(async ({env, sess, ws}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a', {_virgin: true});
    env.composer.text = '仓库 A 的话';
    mod.save(a.id);
    mod.stashWorkspace(a);
    mod.drop(a.id);

    const other = sess('b', {_virgin: true, workspace: ws + '-other'});
    env.composer.text = '';
    mod.load(other.id, other);
    assert.equal(env.composer.text, '', '另一个工作区的新会话不该拿到 A 的草稿');
}));

test('非空会话不接工作区草稿（只在空会话上回填）', withKv(async ({env, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a', {_virgin: true});
    env.composer.text = '暂存的';
    mod.save(a.id);
    mod.stashWorkspace(a);
    mod.drop(a.id);

    const busy = sess('b', {_virgin: false});
    mod.load(busy.id, busy);
    assert.equal(env.composer.text, '', '有内容的会话不抢别人的草稿');
}));

test('工作区槽：取用带上附件；只写 LS 时兜底恢复文本（附件回不来）', withKv(async ({env, kv, sess, ws}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a', {_virgin: true});
    env.composer.text = '跨重启的文字';
    env.composer.attachments = [{kind: 'image', data: 'X'}];
    mod.save(a.id);
    mod.stashWorkspace(a);
    mod.drop(a.id);

    // ① 同一实例：内存槽里有，文字与附件都在
    const taken = mod.takeWorkspace({id: 'x', workspace: ws});
    assert.equal(taken.text, '跨重启的文字');
    assert.equal(taken.attachments.length, 1, '内存槽带附件');

    // ② 模拟重启：内存槽空了，只剩 localStorage 里那条工作区草稿
    //（直接按模块用的同一条键写 LS，避免猜键名）
    const otherWs = (ws + '-ls').toLowerCase();
    kvSetJson(wsDraftLSKey(otherWs), {text: '只存在磁盘里的字'});
    const fromLs = mod.takeWorkspace({id: 'y', workspace: otherWs});
    assert.equal(fromLs.text, '只存在磁盘里的字');
    assert.deepEqual(fromLs.attachments, [], '附件不落盘，只能回文字');
}));

// ---------- setDraft（支线引用预填） ----------

test('setDraft：给还没切过去的会话预填（写内存 + localStorage）', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    mod.setDraft(a.id, '引用块内容');
    assert.equal(kv.mem.size, 1, '文本落盘（切过去后 load 能恢复）');
    env.composer.text = '';
    mod.load(a.id, a);
    assert.equal(env.composer.text, '引用块内容');
}));

test('setDraft：空文本等于清掉 localStorage（内存里那份空白文本灌进输入区等于空）', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a');
    mod.setDraft(a.id, '先写');
    mod.setDraft(a.id, '  ');
    assert.equal(kv.mem.size, 0, 'localStorage 已清（下次切过去不会恢复旧字）');
    mod.load(a.id, a);
    assert.equal(env.composer.text.trim(), '', '输入区等价于空');
}));

// ---------- 边界 ----------

test('空 sessionId：save / drop / setDraft 都是 no-op', withKv(async ({env, kv}) => {
    const mod = createAIComposerDrafts(env.deps);
    env.composer.text = 'x';
    mod.save('');
    mod.drop('');
    mod.setDraft('', 'y');
    assert.equal(kv.mem.size, 0);
}));

test('stashWorkspace：没有草稿 / 空会话对象时不动', withKv(async ({env, kv, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    mod.stashWorkspace(null);
    mod.stashWorkspace({});
    mod.stashWorkspace(sess('none'));
    assert.equal(kv.mem.size, 0);
}));

test('支线带回：追加正文保留可见的未保存文字与图片，不触发发送', withKv(async ({env, sess}) => {
    const mod = createAIComposerDrafts(env.deps);
    const a = sess('a'), other = sess('other');
    env.composer.text = '主对话写到一半';
    env.composer.attachments = [{kind: 'image', name: 'local.png'}];
    mod.appendText(a.id, '旁路结论', true);
    assert.equal(env.composer.text, '主对话写到一半\n\n旁路结论');
    assert.deepEqual(env.composer.attachments, [{kind: 'image', name: 'local.png'}]);
    mod.setDraft(other.id, '另一条草稿');
    mod.appendText(other.id, '追加', false);
    assert.equal(mod.readText(other.id), '另一条草稿\n\n追加');
    assert.equal(env.composer.text, '主对话写到一半\n\n旁路结论');
}));

test('会话胶囊只持久化位置与 ID，跨会话和空会话工作区槽可恢复',withKv(async({env,kv,sess})=>{
    const a=sess('source'),b=sess('target'),id='session-my9a8p2mohwje';
    const text='看 '+id,links=[{start:2,id}];
    const applied=[];
    const mod=createAIComposerDrafts({...env.deps,readComposer:()=>({text,attachments:[],links:[{start:2,id,title:'不存标题'},{start:0,id}]}),
        applyDraft:draft=>applied.push(draft)});
    mod.save(a.id);
    const [key,saved]=[...kv.mem][0];
    assert.deepEqual(JSON.parse(saved),{text,links});
    kv.mem.set(key.replace(encodeURIComponent(a.id),encodeURIComponent(b.id)),saved);
    mod.load(b.id,b);assert.deepEqual(applied.at(-1),{text,attachments:[],links});
    mod.stashWorkspace(a);assert.deepEqual(mod.takeWorkspace(a)?.links,links);
    mod.setDraft(b.id,text,false,[],[]);assert.deepEqual(mod.readLinks(b.id),[]);
}));

test('无正文引用独立恢复，不把同一草稿的文件数据写入 KV',withKv(async({env,kv,sess})=>{
    const mod=createAIComposerDrafts(env.deps), a=sess('source'), b=sess('target');
    mod.setDraft(a.id,'',false,[{kind:'message_quote',label:'引用',content:'问这句',id:'q',data:'private'}, {kind:'image',data:'private'}]);
    const key=[...kv.mem.keys()][0], saved=kv.mem.get(key);
    assert.ok(!saved.includes('private'));
    kv.mem.set(key.replace(encodeURIComponent(a.id),encodeURIComponent(b.id)),saved);
    mod.load(b.id,b);
    assert.equal(env.composer.attachments.length,2);
    assert.equal(env.composer.attachments[0].content,'问这句');
    assert.equal(env.composer.attachments[1].kind,'missing-media');
}));

test('侧聊读回：重复图只提示一次，保留手写标记并平移后续引用与会话链接',withKv(async({env,kv,sess})=>{
    const mod=createAIComposerDrafts(env.deps),a=sess('source'),b=sess('target');
    const mark='[图片1]',prefix='手写'+mark,quote='[引用1：内容]',id='session-abc';
    const text=prefix+mark+mark+quote+id;
    const span=(start:number,mark:string)=>({v:1,start,end:start+mark.length,mark});
    const images=[0,1].map(i=>({kind:'image',id:'img-'+i,resourceId:'asset',data:'secret',
        composerSpan:span(prefix.length+i*mark.length,mark)}));
    const items=[...images,{kind:'message_quote',id:'q',label:'内容',content:'原始引用',composerSpan:span(text.indexOf(quote),quote)}];
    mod.setDraft(a.id,text,false,items,[{start:text.indexOf(id),id}]);
    assert.equal(mod.readText(a.id),text);
    assert.deepEqual(mod.readItems(a.id),items);
    const [key,saved]=[...kv.mem][0];
    assert.ok(!saved.includes('secret'));
    kv.mem.set(key.replace(encodeURIComponent(a.id),encodeURIComponent(b.id)),saved);
    assert.equal(mod.readText(b.id),prefix+quote+id);
    assert.deepEqual(mod.readLinks(b.id),[{start:prefix.length+quote.length,id}]);
    const restored=mod.readItems(b.id);
    assert.deepEqual(restored.map(i=>i.kind),['message_quote','missing-media']);
    assert.deepEqual(restored[0].composerSpan,span(prefix.length,quote));
    assert.ok(restored[1].id);
}));

test('工作区快照：元素截图不写盘，错位图和手写文字不误删，空白纯图淘汰',withKv(async({env,kv,sess,ws})=>{
    const mod=createAIComposerDrafts(env.deps),a=sess('source');
    const text='[图片1]手写';
    mod.setDraft(a.id,text,false,[{kind:'element',shot:{data:'secret'}}]);
    mod.stashWorkspace(a);
    const saved=kv.mem.get(wsDraftLSKey(ws.toLowerCase()));
    assert.ok(!saved.includes('secret'));
    const other=ws.toLowerCase()+'-restart';
    kvSetJson(wsDraftLSKey(other),JSON.parse(saved));
    const restored=mod.takeWorkspace({workspace:other});
    assert.equal(restored.text,text);
    assert.equal(restored.attachments[0].kind,'missing-media');
    assert.equal(mod.takeWorkspace({workspace:other}),null);
    const image={id:'img',kind:'image',data:'secret',composerSpan:{v:1,start:1,end:6,mark:'[图片1]'}};
    mod.setDraft(a.id,text,false,[image]);
    assert.equal(JSON.parse(kv.mem.get(draftLSKey(a.id))).text,text);
    mod.setDraft(a.id,' [图片1]',false,[image]);
    assert.equal(kv.mem.size,1,'只剩原工作区槽，无纯图空草稿');
}));

import {createDraftChannel} from '../../../src/ai/session/conversation-drafts.ts';

test('共享草稿支持同会话多视图、输入法保护、独立退订和附件清空',()=>{
    const drafts=createDraftChannel();
    const attach=(id:string)=>{
        const input=new EventTarget() as HTMLElement;
        const life=new AbortController();
        let entry={text:'',attachments:[] as object[]};
        const publish=drafts.bind(id,input,()=>entry,next=>{entry=next;},life.signal);
        return {input,life,get:()=>entry,set:(text:string)=>{entry={text,attachments:[]};publish();}};
    };
    const a=attach('a'),b=attach('a'),c=attach('a'),d=attach('b');
    a.set('旧内容');
    assert.equal(c.get().text,'旧内容');
    assert.equal(d.get().text,'');
    b.input.dispatchEvent(new Event('compositionstart'));
    b.set('拼音');
    c.life.abort();
    a.set('新内容');
    assert.equal(b.get().text,'拼音');
    b.input.dispatchEvent(new Event('compositionend'));
    assert.equal(a.get().text,'拼音');
    assert.equal(c.get().text,'旧内容');
    drafts.write('a',{text:'文件',attachments:[{kind:'file'}]});
    assert.equal(b.get().attachments.length,1);
    drafts.write('a',{text:'',attachments:[]});
    assert.deepEqual(a.get().attachments,[]);
    assert.equal(b.get().text,'');
});
