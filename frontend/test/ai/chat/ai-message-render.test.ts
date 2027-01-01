// ai-message-render.test.ts：消息分发渲染的行为测试（AP-17d 拆出的 chat/ai-message-render.ts）。
// 这是全应用最热的渲染入口，七条分支（改动卡 / 工具 / 助手 / 模型切换 / 收缩留痕 / 应用注入 /
// 用户气泡）任一走错都会表现为「消息画不出来或缺一块」。这里用假 deps 断言**路由**与关键契约
// （渲染目标会话必须透传、归档视图只读、纯附件占位不显示），不比较 DOM 细节。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIMessageRender, AI_ATTACH_PLACEHOLDER} from '../../../src/ai/chat/ai-message-render.ts';
import {buildAskNotice} from '../../../src/ai/agent/ai-agent-notices.ts';
import {createAITranscriptBlocks} from '../../../src/ai/chat/ai-transcript-blocks.ts';

/** 极简 DOM 桩。 */
function makeDom() {
    // 桩节点：带 find/fire 等真 DOM 没有的探针，且要挂 __height 到工厂函数上，
    // 静态形状给不出来 → 工厂与节点都按 any 处理
    const node: any = (tag: any) => {
        const el = {
            tag, className: '', textContent: '', innerHTML: '', offsetHeight: 0, type: '',
            children: [], dataset: {}, attrs: {}, listeners: {},
            lastChild: null,
            classList: {
                add(n) { el.className = (el.className + ' ' + n).trim(); },
                toggle(n, on) {
                    const has = String(el.className).split(' ').includes(n);
                    const want = on === undefined ? !has : !!on;
                    if (want && !has) el.className = (el.className + ' ' + n).trim();
                    if (!want && has) el.className = String(el.className).split(' ').filter((c) => c !== n).join(' ');
                },
                contains(n) { return String(el.className).split(' ').includes(n); },
            },
            append(...kids) { for (const kid of kids) el.appendChild(kid); },
            appendChild(kid) {
                kid.parent = el;
                if (node.__height) kid.offsetHeight = node.__height; // 模拟「进 DOM 后按实高补判」
                el.children.push(kid);
                el.lastChild = kid;
                return kid;
            },
            replaceChildren(...kids) { el.children = []; for (const kid of kids) el.appendChild(kid); },
            setAttribute(k, v) { el.attrs[k] = v; },
            addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
            fire(t, ev = {}) { for (const fn of el.listeners[t] || []) fn(ev); },
            find(pred) {
                for (const kid of el.children) {
                    if (pred(kid)) return kid;
                    const deep = kid.find ? kid.find(pred) : null;
                    if (deep) return deep;
                }
                return null;
            },
            findAll(pred, acc = []) {
                for (const kid of el.children) {
                    if (pred(kid)) acc.push(kid);
                    if (kid.findAll) kid.findAll(pred, acc);
                }
                return acc;
            },
            // 真实 attachUserFold 会写 firstElementChild.style.transform（B48 直连后走真实现）
            get firstElementChild() { return (el.lastChild && el.lastChild.style) ? el.lastChild : {style: {}}; },
        };
        return el;
    };
    // 桩 document 只实现 createElement，形状对不上 lib.dom 的重载签名
    globalThis.document = {
        createElement: (tag) => {
            const el = node(tag);
            // innerHTML 里带 <span> 时要能生成 lastChild（引用标签用）
            Object.defineProperty(el, 'innerHTML', {
                get: () => el._html || '',
                set: (value) => {
                    el._html = value;
                    if (String(value).includes('<span>')) el.lastChild = node('span');
                },
            });
            return el;
        },
    } as any;
    return {make: node, host: node('div'), setHeight: (h) => { node.__height = h; }};
}

const byClass = (c) => (el) => String(el.className).split(' ').includes(c);

function setup(over: any = {}) {
    const dom = makeDom();
    const calls = {fold: [],
        summary: [], tool: [], assistant: [], app: [], actions: [], images: [], videos: [], attach: [],
        unfolded: [], virtual: [],
    };
    const deps = {
        renderChangesSummaryCard: (message, session) => {
            calls.summary.push([message.kind, session.id]);
            const card = dom.make('div');
            card.className = 'ai-changes-card';
            return card;
        },
        renderToolMessage: (wrap, message, options, session) => calls.tool.push([message.name, options, session.id]),
        updateAssistantElement: (wrap, message, streaming, options) => calls.assistant.push([streaming, options.session && options.session.id]),
        renderAppMessage: (wrap, message, index, session) => calls.app.push([index, session.id]),
        appendUserImages: (bubble, images) => calls.images.push((images || []).length),
        appendUserVideos: (bubble, videos) => calls.videos.push((videos || []).length),
        appendUserAttachmentCards: (bubble, message) => calls.attach.push(!!message.attachments),
        appendActions: (wrap, message, index, session, target) => calls.actions.push(index),
        msgHost: () => dom.host,
        openVirtualDoc: (name, content, options) => calls.virtual.push([name, options.readOnlyFixed, options.viewKind]),
        assistantName: typeof over.assistantName === 'function' ? over.assistantName : undefined,
        openSession: typeof over.openSession === 'function' ? over.openSession : undefined,
        sessionInfo: typeof over.sessionInfo === 'function' ? over.sessionInfo : undefined,
        sourceMenu: over.sourceMenu,
        settings: {aiShowEveryTurnMeta: over.everyTurnMeta === true, aiToolChainStyle: over.aiToolChainStyle},
    };
    // 假 deps 不满足 src 的 deps 契约（桩函数签名刻意宽松）；渲染器按 any 视图使用，
    // 因为返回值是桩节点（带 find/fire 探针），不是真 HTMLElement
    const mod: any = createAIMessageRender(deps as any);
    return {dom, calls, mod};
}

const SESSION = {id: 's1', messages: []};

test('旁听对话：轮内隐藏重复工具卡，保留真实回答、原文和回放，重绘记住折叠', () => {
    const {dom, mod, calls} = setup();
    const {kind, label, content} = buildAskNotice({name:'编辑', agentId:'sub-a', askId:'ask-a',
        questions:[{text:'按此实现 saveBlock 吗？',options:['确认','其他接口']}]});
    const reminder = '<system-reminder>\n<time_context>18:09</time_context>\n</system-reminder>';
    const user = {role:'user', ts:12000, app:{kind,label}, content: reminder + '\n' + content};
    const text = '确认。\n<img src=x onerror=alert(1)>';
    const reply = {role:'tool', name:'agent_send', status:'done',
        arguments:JSON.stringify({agentId:'sub-a', askId:'ask-a', message:text}),
        content:'已回答子代理「编辑」的提问（askId=ask-a）：它会把这条当作提问结果继续。'};
    const blocks = createAITranscriptBlocks({blocks:{message:mod.renderMessage}, streamOf:()=>null, msgHost:()=>dom.host,
        settings:{}, thinkFoldState:new Map()} as any);
    const session = {id:'qa', messages:[user,reply]};
    const render = () => {
        const host = dom.make('div');
        blocks.renderTurn({startIndex:0,user,items:[{index:1,message:reply}]},session,true,host);
        return host.find(byClass('ai-agent-dialogue'));
    };
    const card = render();
    assert.equal(card.find(byClass('ai-notice-context')).open, false);
    assert.equal(card.find(byClass('ai-app-msg-env')).textContent, reminder);
    assert.equal(card.find(byClass('ai-dialogue-fold')).attrs['aria-expanded'],'true');
    card.fire('ai-dialogue-style', {detail:true});
    assert.equal(card.find(byClass('ai-dialogue-thread')).hidden,true);
    card.fire('ai-dialogue-style', {detail:false});
    assert.equal(card.find(byClass('ai-dialogue-thread')).hidden,false);
    assert.equal(calls.tool.length + calls.app.length,0);
    const body = card.find(byClass('replying'));
    assert.equal(body.dataset.aiIdx,'1');
    assert.equal(body.find(byClass('ai-dialogue-text')).textContent,text);
    assert.equal(body.find(byClass('ai-dialogue-text')).innerHTML,'');
    assert.ok(card.find(byClass('ai-dialogue-tick')));
    assert.equal(card.find(byClass('ai-dialogue-original')),null);
    card.find(byClass('ai-dialogue-source')).fire('click');
    assert.ok(card.find(byClass('ai-dialogue-original')).find(e => e.textContent === reply.content));
    assert.ok(card.find(byClass('ai-dialogue-original')).find(e => e.textContent === content));
    assert.equal(card.find(byClass('ai-dialogue-thread')).hidden,true);
    const play = card.find(byClass('ai-dialogue-play'));
    play.fire('click');
    assert.equal(body.find(byClass('ai-dialogue-text')).textContent,'');
    play.fire('click');
    assert.equal(body.find(byClass('ai-dialogue-text')).textContent,text);
    card.find(byClass('ai-dialogue-fold')).fire('click');
    assert.equal(render().find(byClass('ai-dialogue-fold')).attrs['aria-expanded'],'false');
    assert.equal(session.messages.length,2);

    // 截图里的工具轮中途注入。归档与主会话共用渲染器，定位必须用归档下标。
    const notice = {...user, notice:true};
    const items = [{message:notice,index:7},{message:reply,index:8}];
    const archive = dom.make('div');
    blocks.renderTurn({startIndex:7, user:null, items},session,false,archive,{archived:true,aiIndexBase:100});
    assert.equal(archive.find(byClass('ai-step-block-label')).textContent,'1 次子代理提问');
    assert.equal(archive.findAll(byClass('ai-agent-dialogue')).length,1);
    assert.equal(archive.find(byClass('replying')).dataset.aiArchiveIdx,'108');
    assert.equal(archive.find(byClass('replying')).dataset.aiIdx,undefined);
    assert.equal(calls.tool.length,0);
});

test('引用块问答默认收起，手动展开后切换样式及重绘保留时间线', () => {
    const {dom, mod} = setup({aiToolChainStyle:'quote'});
    const reply = {role:'tool', name:'agent_send', status:'done',
        arguments:JSON.stringify({agentId:'sub-a', askId:'ask-a', message:'确认'}),
        content:'已回答子代理「编辑」的提问（askId=ask-a）：它会把这条当作提问结果继续。'};
    const draw = () => mod.renderMessage(reply, 0, SESSION, dom.host).find(byClass('ai-agent-dialogue'));
    const card = draw();
    const fold = card.find(byClass('ai-dialogue-fold'));
    assert.equal(fold.attrs['aria-expanded'], 'false');
    fold.fire('click');
    card.fire('ai-dialogue-style', {detail:false});
    card.fire('ai-dialogue-style', {detail:true});
    assert.equal(fold.attrs['aria-expanded'], 'true');
    assert.equal(draw().find(byClass('ai-dialogue-thread')).hidden, false);
});

test('改动汇总卡：只画卡片并早退，不碰其它分支', () => {
    const {dom, calls, mod} = setup();
    const wrap = mod.renderMessage({role: 'assistant', kind: 'changes-summary'}, 0, SESSION, dom.host, undefined);
    assert.deepEqual(calls.summary, [['changes-summary', 's1']]);
    assert.equal(calls.tool.length + calls.assistant.length + calls.actions.length, 0);
    assert.ok(wrap.find(byClass('ai-changes-card')));
});

test('工具消息：把渲染目标会话与 options 一起透传给工具卡', () => {
    const {dom, calls, mod} = setup();
    const options = {archived: true};
    mod.renderMessage({role: 'tool', name: 'read_file'}, 3, SESSION, dom.host, options);
    assert.deepEqual(calls.tool, [['read_file', options, 's1']]);
    assert.equal(calls.actions.length, 0, '工具卡不挂用户消息动作');
});

test('助手消息：流式加 class，且把渲染会话塞进 updateAssistantElement 的 options', () => {
    const {dom, calls, mod} = setup();
    const wrap = mod.renderMessage({role: 'assistant', status: 'streaming', content: '打字中'}, 1, SESSION, dom.host, {});
    assert.ok(String(wrap.className).includes('streaming'));
    assert.deepEqual(calls.assistant, [[true, 's1']]);
    assert.ok(wrap.find(byClass('ai-bubble')), '要有气泡容器');
});

test('助手空回复：轮中且同模型时整条压没（turn-blank），轮首照常显示信息行', () => {
    const {dom, mod} = setup();
    // 轮首（index 0）：信息行照显示，空回复也不压没（用户看到的是「AI 正在/刚刚回复」的位置）
    const head = mod.renderMessage({role: 'assistant', content: '', status: 'done'}, 0, {id: 's1', messages: []}, dom.host, {});
    assert.ok(head.find(byClass('ai-msg-meta')), '轮首要显示信息行');
    assert.ok(!String(head.className).includes('turn-blank'));

    // 轮中：上一条是同模型 AI 回复 → 信息行稀疏，空回复整条压没
    const session = {id: 's1', messages: [{role: 'assistant', model: 'm1'}]};
    const sparse = mod.renderMessage({role: 'assistant', content: '', model: 'm1', status: 'done'}, 1, session, dom.host, {});
    assert.ok(String(sparse.className).includes('turn-blank'), '连续工具轮的空回复要压没');
    assert.equal(sparse.find(byClass('ai-msg-meta')), null, '稀疏态不挂信息行');
});

test('停止或整轮结束后的空助手消息不能被 turn-blank 隐藏', () => {
    const {dom, mod} = setup();
    for (const extra of [{status: 'stopped'}, {status: 'done', finishedAt: 1700000000000}]) {
        const message = {role: 'assistant', model: 'm1', content: '', ...extra};
        const session = {id: 's1', messages: [{role: 'assistant', model: 'm1'}, message]};
        const wrap = mod.renderMessage(message, 1, session, dom.host, {});
        assert.ok(!String(wrap.className).includes('turn-blank'), '轮尾操作栏的承载节点不能隐藏');
    }
});

test('模型切换 / 应急收缩：各自的分隔线与说明', () => {
    const {dom, mod} = setup();
    const sw = mod.renderMessage({role: 'user', kind: 'model-switch', content: '已切到 GPT-5'}, 0, SESSION, dom.host, {});
    assert.ok(sw.find(byClass('ai-model-switch')));
    assert.equal(sw.find(byClass('ai-model-switch-text')).textContent, '已切到 GPT-5');

    const slim = mod.renderMessage({role: 'user', kind: 'slim-note', slimNote: {percent: 93, keptToolResults: 3}}, 1, SESSION, dom.host, {});
    const info = slim.find(byClass('ai-model-switch-info'));
    assert.ok(info);
    assert.match(info.dataset.tip, /约 93%/);
    assert.match(info.dataset.tip, /最近 3 个工具结果/);
    assert.equal(slim.find(byClass('ai-model-switch-text')).textContent, '上下文应急瘦身已介入');
});

test('上级代理派单和补充指令直接展示正文、来源和时间',()=>{
    const {dom,calls,mod}=setup();
    for(const assignment of [true,false]){
        const content='第一行\n<img src=x>';
        const wrap=mod.renderMessage({role:'user',ts:12000,content,app:{kind:'parent-agent',assignment}},2,SESSION,dom.host,{});
        assert.ok(wrap.find(byClass('ai-parent-instruction')));
        assert.equal(wrap.find(byClass('ai-dialogue-text')).textContent,content);
        assert.ok(wrap.find((n:HTMLElement)=>n.textContent===(assignment?'派单':'补充指令')));
        assert.ok(wrap.find((n:{tag:string})=>n.tag==='time'));
        assert.equal(wrap.find(byClass('ai-user-bubble')),null);
    }
    assert.deepEqual(calls.app,[]);
});

test('下级代理回报使用独立头像和标签，后台命令保留作业号',()=>{
    const {dom,calls,mod}=setup();
    for(const kind of ['bgjob','subagent']){
        const app={kind,agentReport:true,label:kind==='bgjob'?'后台命令 · bg-72':'下级代理回报'};
        const wrap=mod.renderMessage({role:'user',content:'已完成',app},3,SESSION,dom.host,{});
        assert.ok(wrap.find(byClass('ai-agent-report')));
        assert.ok(wrap.find(byClass(kind === 'bgjob' ? 'ai-notice-job' : 'ai-notice-chat')));
        assert.equal(wrap.find(byClass('ai-app-msg-body')).classList.contains('hidden'), kind === 'bgjob');
        assert.ok(wrap.find((n:HTMLElement)=>n.textContent==='下级代理'));
        assert.ok(wrap.find((n:HTMLElement)=>n.textContent==='回报'));
        if(kind==='bgjob') assert.ok(wrap.find((n:HTMLElement)=>n.textContent===app.label));
        assert.equal(wrap.find(byClass('ai-dialogue-text')).textContent,'已完成');
    }
    assert.deepEqual(calls.app,[]);
});

test('应用注入消息：走应用卡片渲染器，不建用户气泡', () => {
    const {dom, calls, mod} = setup();
    const wrap = mod.renderMessage({role: 'user', app: {kind: 'git', label: 'Git'}}, 4, SESSION, dom.host, {});
    assert.deepEqual(calls.app, [[4, 's1']]);
    assert.equal(wrap.find(byClass('ai-user-bubble')), null);
});

test('用户消息：图片/视频/附件卡/正文/动作全挂上，且时间在页脚', () => {
    const {dom, calls, mod} = setup();
    const wrap = mod.renderMessage({
        role: 'user', content: '看图', images: [{data: 'a'}], videos: [{data: 'b'}], attachments: [{kind: 'file'}],
        ts: 1700000000000,
    }, 7, SESSION, dom.host, {});
    assert.deepEqual(calls.images, [1]);
    assert.deepEqual(calls.videos, [1]);
    assert.deepEqual(calls.attach, [true]);
    assert.equal(wrap.find(byClass('ai-user-text')).textContent, '看图');
    assert.deepEqual(calls.actions, [7], '用户消息要给操作按钮');
    assert.ok(wrap.find(byClass('ai-user-foot')), '页脚要挂时间');
    assert.equal(wrap.dataset.aiIdx, '7');
});

test('归档视图：只读标记 + 不写可点击索引', () => {
    const {dom, mod} = setup();
    const wrap = mod.renderMessage({role: 'user', content: '旧消息'}, 2, SESSION, dom.host, {archived: true});
    assert.ok(String(wrap.className).includes('archived'));
    assert.equal(wrap.dataset.aiArchived, '1');
    assert.equal(wrap.dataset.aiIdx, undefined, '归档回看不能带「当前 messages」的索引（会指错消息）');
});

test('归档视图：宿主给 aiIndexBase 时按全流索引定位（会话滑轨要能跳到压缩前原文）', () => {
    const {dom, mod} = setup();
    const wrap = mod.renderMessage({role: 'user', content: '旧消息'}, 2, SESSION, dom.host, {archived: true, aiIndexBase: 10});
    assert.equal(wrap.dataset.aiArchiveIdx, '12', '归档索引供滑轨查找');
    assert.equal(wrap.dataset.aiIdx, undefined, '归档不占实时消息 ID');
    assert.equal(wrap.dataset.aiArchived, '1', '只读标记保留');
});

test('引用块：拆出单独渲染，点击在只读文档里打开全文', () => {
    const {dom, calls, mod} = setup();
    const content = '<quote source="assistant" index="3" scope="message">\n被引用的原文\n</quote>\n我的追问';
    const wrap = mod.renderMessage({role: 'user', content}, 0, SESSION, dom.host, {});
    const row = wrap.find(byClass('ai-user-quote-row'));
    assert.ok(row, '引用块要有单独的行');
    assert.ok(row.find(byClass('ai-user-quote-mark')), '行首用双引号标记，不画左侧竖线');
    assert.equal(wrap.find(byClass('ai-user-text')).textContent, '我的追问', '引用标记不能进正文');
    // 点击热区在整行（子元素不再各挂一份监听，避免冒泡双触发）
    row.fire('click');
    assert.equal(calls.virtual.length, 1);
    assert.deepEqual(calls.virtual[0].slice(1), [true, 'document'], '一律只读虚拟文档');
});

test('纯附件占位：有附件卡时不显示占位文本，无附件时照常显示', () => {
    const withAttach = setup();
    const wrap1 = withAttach.mod.renderMessage({
        role: 'user', content: AI_ATTACH_PLACEHOLDER, attachments: [{kind: 'file', label: 'a.md', path: '/a.md'}],
    }, 0, SESSION, withAttach.dom.host, {});
    assert.equal(wrap1.find(byClass('ai-user-text')), null, '占位是发给模型的，不该出现在气泡里');

    const noAttach = setup();
    const wrap2 = noAttach.mod.renderMessage({role: 'user', content: AI_ATTACH_PLACEHOLDER}, 0, SESSION, noAttach.dom.host, {});
    assert.equal(wrap2.find(byClass('ai-user-text')).textContent, AI_ATTACH_PLACEHOLDER);
});

test('超长消息：达阈值直接折叠；未达阈值但超 200 字时进 DOM 后按实高补折', () => {
    // B48：折叠实现直连 chat/ai-user-fold.ts，测试用真实阈值（12 行 / 800 字 / 240px）驱动
    const foldBtns = (host) => host.findAll(byClass('ai-user-fold-btn'));
    const direct = setup();
    direct.mod.renderMessage({role: 'user', content: 'x'.repeat(900)}, 0, SESSION, direct.dom.host, {});
    assert.equal(foldBtns(direct.dom.host).length, 1, '超过 800 字立即折叠');

    // 字符未达阈值：先不折；进 DOM 后按实际高度再判（窄面板里中文长段会很高）
    const tall = setup();
    tall.dom.setHeight(300);
    tall.mod.renderMessage({role: 'user', content: 'y'.repeat(300)}, 0, SESSION, tall.dom.host, {});
    assert.equal(foldBtns(tall.dom.host).length, 1, '>200 字且实高超 240px → 补折');

    const short = setup();
    short.dom.setHeight(100);
    short.mod.renderMessage({role: 'user', content: 'z'.repeat(300)}, 0, SESSION, short.dom.host, {});
    assert.equal(foldBtns(short.dom.host).length, 0, '实高不高就不折（别把短消息也收起）');
});

test('shouldShowTurnMeta：设置全显 / 轮首 / 同模型连续回复 / 换模型', () => {
    const always = setup({everyTurnMeta: true});
    assert.equal(always.mod.shouldShowTurnMeta({id: 's', messages: []}, 5, {role: 'assistant', model: 'a'}), true);

    const mod = setup().mod;
    assert.equal(mod.shouldShowTurnMeta({id: 's', messages: []}, 0, {role: 'assistant'}), true, '轮首显示');
    const messages = [
        {role: 'assistant', model: 'm1'},
        {role: 'tool'},
        {role: 'assistant', model: 'm1'},
    ];
    assert.equal(mod.shouldShowTurnMeta({id: 's', messages}, 2, {role: 'assistant', model: 'm1'}), false,
        '上一条 AI 回复同模型 → 隐藏（连续工具轮的中间回复）');
    assert.equal(mod.shouldShowTurnMeta({id: 's', messages}, 2, {role: 'assistant', model: 'm2'}), true,
        '换模型要显示信息行');
    const afterUser = [{role: 'user'}, {role: 'assistant'}];
    assert.equal(mod.shouldShowTurnMeta({id: 's', messages: afterUser}, 1, {role: 'assistant'}), true,
        '上一条是用户消息 → 新轮次要显示');
});

test('parent 缺省时挂到消息区宿主', () => {
    const {dom, mod} = setup();
    const wrap = mod.renderMessage({role: 'assistant', content: 'hi'}, 0, SESSION, null, {});
    assert.equal(dom.host.children.includes(wrap), true);
});

// ---------- 跨会话来源标签（ai_new_session 从别的会话发来的消息） ----------

test('跨会话消息：气泡上方画来源标签，文案用当前助手名', () => {
    const {dom, mod} = setup({assistantName: () => '小澄'});
    const wrap = mod.renderMessage({
        role: 'user', content: '继续', crossSession: {fromSessionId: 'src', fromSessionTitle: '重构对话流'},
    }, 0, SESSION, dom.host, {});
    const label = wrap.find(byClass('ai-cross-session-label'));
    assert.ok(label, '有 crossSession 就要有来源标签');
    assert.equal(label.children[1].textContent, '由 小澄 从');
    assert.equal(label.children[2].textContent, '重构对话流');
    assert.equal(label.children[3].textContent, '发来');
    assert.equal(label.dataset.tip, '来源会话：重构对话流', '悬浮提示保留来源标题');
    // 位置：标签必须在气泡之前（appendChild 顺序即视觉顺序）
    const idxLabel = wrap.children.indexOf(label);
    const idxBubble = wrap.children.indexOf(wrap.find(byClass('ai-user-bubble')));
    assert.ok(idxLabel >= 0 && idxBubble > idxLabel, '标签要挂在气泡上方');
});

test('跨会话消息：没注入助手名时回落默认名「甜澄」', () => {
    const {dom, mod} = setup();
    const wrap = mod.renderMessage({role: 'user', content: '继续', crossSession: {fromSessionId: 'src'}}, 0, SESSION, dom.host, {});
    const label = wrap.find(byClass('ai-cross-session-label'));
    assert.equal(label.children[1].textContent, '由 甜澄 从');
    assert.equal(label.children[2].textContent, '另一个会话');
});

test('普通用户消息 / 助手消息：不画来源标签', () => {
    const plain = setup();
    const wrap = plain.mod.renderMessage({role: 'user', content: '我自己打的'}, 0, SESSION, plain.dom.host, {});
    assert.equal(wrap.find(byClass('ai-cross-session-label')), null);

    const assistant = setup();
    const reply = assistant.mod.renderMessage({role: 'assistant', content: '收到'}, 1, SESSION, assistant.dom.host, {});
    assert.equal(reply.find(byClass('ai-cross-session-label')), null);
});

test('跨会话来源标签：宿主接线后可点跳回原会话（当前标题 + button + 提示）', () => {
    const opened = [];
    const {dom, mod} = setup({
        assistantName: () => '小澄',
        openSession: (id) => opened.push(id),
        sessionInfo: (id) => (id === 'src' ? {title: '来源会话新名', archived: false} : null),
    });
    const wrap = mod.renderMessage({
        role: 'user', content: '继续', crossSession: {fromSessionId: 'src', fromSessionTitle: '旧标题'},
    }, 0, SESSION, dom.host, {});
    const label = wrap.find(byClass('ai-cross-session-label'));
    assert.ok(label);
    assert.equal(label.tag, 'button', '可点态用原生 button（键盘可达）');
    assert.ok(label.classList.contains('clickable'));
    assert.equal(label.find(byClass('ai-cross-session-title')).textContent, '来源会话新名');
    assert.equal(label.find(byClass('ai-source-chev')), null);
    assert.equal(label.dataset.tip, '打开来源会话：来源会话新名', '提示用查表后的当前会话标题');
    for (const fn of label.listeners.click || []) fn({stopPropagation() {}});
    assert.deepEqual(opened, ['src']);
});

test('跨会话来源右键只打开菜单，面板沿用单击，标签页读取最新来源', () => {
    const opened = [];
    let items = [];
    let source = {title: '原名', archivedAt: 0, sideOf: ''};
    let hasTabs = true;
    const {dom, mod} = setup({
        openSession: id => opened.push(id),
        sessionInfo: () => source,
        sourceMenu: {
            show: (rows, x, y, options) => { items = rows; assert.deepEqual([x, y, options], [21, 34, {variant: 'compact'}]); },
            outlet: () => hasTabs ? spec => opened.push(spec) : null,
            byId: id => id === 'src' ? source : null,
        },
    });
    const wrap = mod.renderMessage({role: 'user', content: '继续', crossSession: {fromSessionId: 'src'}}, 0, SESSION, dom.host, {});
    const label = wrap.find(byClass('ai-cross-session-label'));
    const rightClick = () => {
        const calls = [];
        for (const fn of label.listeners.contextmenu || []) fn({
            clientX: 21, clientY: 34, preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop'),
        });
        assert.deepEqual(calls, ['prevent', 'stop']);
    };
    rightClick();
    assert.deepEqual(opened, []);
    assert.deepEqual(items.map(item => item.label), ['在面板打开', '在标签页打开']);
    assert.deepEqual(items.map(item => item.icon), ['sidebar', 'layout-dock']);
    items[0].action();
    source.title = '新名';
    items[1].action();
    source.archivedAt = 1;
    items[1].action();
    assert.deepEqual(opened, ['src', {sessionId: 'src', title: '新名'}]);
    source.archivedAt = 0;
    hasTabs = false;
    rightClick();
    assert.deepEqual(items.map(item => item.label), ['在面板打开']);
    hasTabs = true;
    source.sideOf = 'parent';
    rightClick();
    assert.equal(items.length, 1);
});

test('跨会话来源标签：来源已归档 / 已删除时禁用，不可点只给原因', () => {
    for (const [info, tip] of [[{title: '旧会话', archived: true}, '来源会话已归档，无法打开'], [null, '来源会话已删除，无法打开']]) {
        const opened = [];
        const {dom, mod} = setup({
            openSession: (id) => opened.push(id),
            sessionInfo: () => info,
        });
        const wrap = mod.renderMessage({
            role: 'user', content: '继续', crossSession: {fromSessionId: 'src', fromSessionTitle: '旧会话'},
        }, 0, SESSION, dom.host, {});
        const label = wrap.find(byClass('ai-cross-session-label'));
        assert.ok(label);
        assert.equal(label.tag, 'span');
        assert.equal(label.find(byClass('ai-cross-session-title')).textContent, '旧会话');
        assert.ok(label.classList.contains('disabled'));
        assert.equal(label.find(byClass('ai-source-chev')), null);
        assert.equal(label.dataset.tip, tip);
        label.fire('click');
        assert.deepEqual(opened, []);
    }
});
