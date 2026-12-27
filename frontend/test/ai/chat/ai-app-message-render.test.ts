// ai-app-message-render.test.ts：应用注入消息卡渲染的行为测试（AP-17a 拆出的 chat/ai-app-message-render.ts）。
// 锁四件事：① 折叠/展开与「渲染↔原文」切换的状态记忆（重渲染不弹回，是用户实测过两次的回归点）；
// ② Markdown 懒渲染 + 按 key 缓存（收起时不许跑 markdown，展开两次只渲染一次）；
// ③ 图片/视频消息走早退分支，不出折叠区；④ 跨会话 key 不撞（同 index + 同 ts 的两个会话不能共享展开态）。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIAppMessageRender} from '../../../src/ai/chat/ai-app-message-render.ts';

/** 极简 DOM 桩：只实现本渲染器用到的 API。 */
function makeDom() {
    const created = [];
    // 桩节点：带 find/findAll/click 等真 DOM 没有的探针，形状对不上 lib.dom → 按 any 视图使用
    const node: any = (tag: any) => {
        const el: any = {
            tag,
            children: [],
            listeners: {},
            dataset: {},
            className: '',
            textContent: '',
            innerHTML: '',
            type: '',
            classList: {
                add(name) { el.className = (el.className + ' ' + name).trim(); },
                toggle(name, on) {
                    const has = el.className.split(' ').includes(name);
                    const want = on === undefined ? !has : !!on;
                    if (want && !has) el.className = (el.className + ' ' + name).trim();
                    if (!want && has) el.className = el.className.split(' ').filter((c) => c !== name).join(' ');
                },
                contains(name) { return el.className.split(' ').includes(name); },
            },
            append(...kids) { for (const kid of kids) el.appendChild(kid); },
            appendChild(kid) { kid.parent = el; el.children.push(kid); },
            attrs: {},
            setAttribute(name, value) { el.attrs[name] = value; },
            addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
            click() { for (const fn of el.listeners.click || []) fn({target: el}); },
            /** 深度优先找第一个满足条件的后代 */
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
        };
        created.push(el);
        return el;
    };
    // 桩 document 的 createElement 返回假节点，签名对不上 lib.dom 的重载
    globalThis.document = {createElement: node} as any;
    return {created, make: node, host: node('div')};
}

const byClass = (name) => (el) => String(el.className).split(' ').includes(name);
// 「查看指令」主按钮：结论型卡片里还有个同样带 ai-app-msg-toggle 类的「查看原文」按钮，
// 且在 DOM 里排在前面，直接按类名找会拿错。
const mainToggle = (card) => card.find((el) => byClass('ai-app-msg-toggle')(el) && !byClass('ai-app-msg-view-toggle')(el));

function setup(htmlBudget?: number, linkDeps?: {
    openSession?: (id: string) => void;
    sessionInfo?: (id: string) => {title?: string; archived?: boolean} | null;
}) {
    const dom = makeDom();
    const mdCalls = [];
    const mod = createAIAppMessageRender({
        appendUserVideos: (container, videos) => {
            const strip = dom.make('div');
            strip.className = 'ai-user-videos';
            strip.dataset.count = String(videos.length);
            container.appendChild(strip);
        },
        buildImageStrip: (images, stripClass) => {
            const strip = dom.make('div');
            strip.className = stripClass;
            strip.dataset.count = String(images.length);
            return strip;
        },
        renderMarkdown: (text) => { mdCalls.push(text); return '<p>' + text + '</p>'; },
        openSession: linkDeps && linkDeps.openSession,
        sessionInfo: linkDeps && linkDeps.sessionInfo,
    }, htmlBudget);
    return {dom, mdCalls, mod};
}

/** 造一条普通（无图）应用消息。 */
function appMsg(app, content, extra = {}) {
    return {ts: 1700000000000, content, app, ...extra};
}

test('appMessageKey：跨会话同 index 同 ts 也不能撞（否则两个会话共享展开态）', () => {
    const {mod} = setup();
    const message = {ts: 1700000000000};
    const a = mod.appMessageKey(message, 3, {id: 's-a'});
    const b = mod.appMessageKey(message, 3, {id: 's-b'});
    assert.notEqual(a, b);
    assert.equal(mod.appMessageKey(message, 3, {id: 's-a'}), a, '同键必须稳定（重渲染靠它记住状态）');
    assert.match(a, /^s-a:3:/);
});

test('指令型消息：默认收起、正文用 pre 原文，点「查看指令」展开并记住', () => {
    const {dom, mdCalls, mod} = setup();
    const session = {id: 's1'};
    const message = appMsg({kind: 'git', label: 'Git 操作'}, '- 提交 abc123');
    mod.renderAppMessage(dom.host, message, 0, session);

    const card = dom.host.find(byClass('ai-app-msg-card'));
    assert.ok(card, '卡片要挂上');
    const label = card.find(byClass('ai-app-msg-label'));
    assert.equal(label.textContent, 'Git 操作');
    const tag = card.find(byClass('ai-app-msg-tag'));
    assert.equal(tag.textContent, '应用消息');
    const body = card.find(byClass('ai-app-msg-body'));
    assert.ok(String(body.className).includes('hidden'), '指令型默认收起');
    const pre = body.find(byClass('ai-app-msg-text'));
    assert.equal(pre.textContent, '- 提交 abc123', '指令型必须原文，渲染会吃掉标记符号');
    assert.equal(mdCalls.length, 0, '指令型不该跑 markdown');

    const toggle = mainToggle(card);
    assert.ok(toggle.children.some((c) => c.textContent === '查看指令'));
    toggle.click();
    assert.ok(!String(body.className).includes('hidden'), '点一次要展开');

    // 重渲染同一消息：靠 key 记忆保持展开
    const host2 = dom.make('div');
    mod.renderAppMessage(host2, message, 0, session);
    const body2 = host2.find(byClass('ai-app-msg-body'));
    assert.ok(!String(body2.className).includes('hidden'), '展开态要按 key 记住，重渲染不弹回');
});

test('结论型消息（sidechat）：Markdown 懒渲染，收起时不跑、展开只跑一次（缓存）', () => {
    const {dom, mdCalls, mod} = setup();
    const session = {id: 's1'};
    const message = appMsg({kind: 'sidechat', label: '支线结论'}, '## 结论\n- 甲\n- 乙');
    mod.renderAppMessage(dom.host, message, 1, session);

    const card = dom.host.find(byClass('ai-app-msg-card'));
    assert.equal(mdCalls.length, 0, '收起状态不许跑 markdown（懒渲染）');

    const toggle = mainToggle(card);
    toggle.click();
    assert.equal(mdCalls.length, 1, '展开时渲染一次');
    const md = card.find(byClass('ai-md'));
    assert.equal(md.innerHTML, '<p>## 结论\n- 甲\n- 乙</p>');

    toggle.click();  // 收起
    toggle.click();  // 再展开
    assert.equal(mdCalls.length, 1, '同一 key 的 HTML 命中缓存，不重跑 markdown');
});

test('「查看原文」切换：切到原文后记住，重渲染仍是原文视图', () => {
    const {dom, mod} = setup();
    const session = {id: 's1'};
    const message = appMsg({kind: 'subagent', label: '子代理结算'}, '**完成**');
    mod.renderAppMessage(dom.host, message, 2, session);
    const card = dom.host.find(byClass('ai-app-msg-card'));
    const toggle = mainToggle(card);
    toggle.click(); // 先展开，切换按钮才可见可用

    const viewToggle = card.find(byClass('ai-app-msg-view-toggle'));
    assert.ok(viewToggle, '结论型要有「查看原文」切换');
    const rawPre = card.find((el) => byClass('ai-app-msg-text')(el));
    assert.ok(String(rawPre.className).includes('hidden'), '默认是渲染视图，原文先藏着');
    viewToggle.click();
    assert.ok(!String(rawPre.className).includes('hidden'), '切到原文后原文要露出来');

    const host2 = dom.make('div');
    mod.renderAppMessage(host2, message, 2, session);
    const rawPre2 = host2.find((el) => byClass('ai-app-msg-text')(el));
    assert.ok(!String(rawPre2.className).includes('hidden'), '原文视图选择要按 key 记住');
});

test('图片应用消息：铺图后早退，不建折叠区；hint 按来源分支', () => {
    const {dom, mod} = setup();
    const session = {id: 's1'};
    mod.renderAppMessage(dom.host, appMsg({kind: 'browser'}, '截图', {images: [{data: 'x'}]}), 0, session);
    let card = dom.host.find(byClass('ai-app-msg-card'));
    assert.equal(card.find(byClass('ai-app-msg-toggle')), null, '带图消息不该有折叠区');
    assert.match(card.find(byClass('ai-app-msg-hint')).textContent, /浏览器工具截图/);

    const host2 = dom.make('div');
    mod.renderAppMessage(host2, appMsg({kind: 'app'}, '窗口', {images: [{data: 'x'}]}), 0, session);
    assert.match(host2.find(byClass('ai-app-msg-hint')).textContent, /应用窗口截图/);

    // 其它带图来源（read_image）：用正文做页脚，去掉注入用的方括号
    const host3 = dom.make('div');
    mod.renderAppMessage(host3, appMsg({kind: 'image'}, '[已读取图片]', {images: [{data: 'x'}]}), 0, session);
    assert.equal(host3.find(byClass('ai-app-msg-hint')).textContent, '已读取图片');
});

test('引用块整行点击：在 .ai-tool-chain-quote 里点头部行可展开 / 收起，卡片样式不接管', () => {
    const {dom, mod} = setup();
    const session = {id: 's1'};
    const message = appMsg({kind: 'git', label: 'Git 操作'}, '- 提交 abc123');

    // 引用块样式：整行（头部）可点，点一次展开、再点收起
    const wrap = dom.make('div');
    wrap.closest = (sel) => (sel === '.ai-tool-chain-quote' ? {} : null);
    mod.renderAppMessage(wrap, message, 0, session);
    const card = wrap.find(byClass('ai-app-msg-card'));
    const head = card.find(byClass('ai-app-msg-head'));
    const body = card.find(byClass('ai-app-msg-body'));
    head.click();
    assert.ok(!String(body.className).includes('hidden'), '引用块里点整行应展开');
    head.click();
    assert.ok(String(body.className).includes('hidden'), '引用块里再点整行应收起');

    // 卡片样式：头部点击不接管（仍只走「查看指令」开关）
    const wrap2 = dom.make('div');
    mod.renderAppMessage(wrap2, message, 1, session);
    const card2 = wrap2.find(byClass('ai-app-msg-card'));
    card2.find(byClass('ai-app-msg-head')).click();
    assert.ok(String(card2.find(byClass('ai-app-msg-body')).className).includes('hidden'),
        '卡片样式点头部不应展开（只有开关文字响应）');
});

test('视频应用消息：走 appendUserVideos 并给提示，正文仍可折叠', () => {
    const {dom, mod} = setup();
    const session = {id: 's1'};
    mod.renderAppMessage(dom.host, appMsg({kind: 'app'}, '录屏', {videos: [{data: 'x'}, {data: 'y'}]}), 0, session);
    const card = dom.host.find(byClass('ai-app-msg-card'));
    const strip = card.find(byClass('ai-user-videos'));
    assert.ok(strip, '视频要经 appendUserVideos 挂上');
    assert.equal(strip.dataset.count, '2');
    assert.ok(card.find(byClass('ai-app-msg-toggle')), '无图时仍有折叠区');
});

test('宿主环境块（system-reminder）原文弱化展示，不参与 Markdown', () => {
    const {dom, mod} = setup();
    const session = {id: 's1'};
    // 起轮注入的宿主环境块形状：<system-reminder>\n<子块名>…\n</system-reminder>（见 ai-turn-reminder.ts）
    const content = '<system-reminder>\n<workspace_context>工作区 D:/ws</workspace_context>\n</system-reminder>\n## 结论';
    mod.renderAppMessage(dom.host, appMsg({kind: 'sidechat'}, content), 0, session);
    const card = dom.host.find(byClass('ai-app-msg-card'));
    assert.ok(card.find(byClass('ai-app-msg-env')), '宿主环境块要单独 pre 展示');
    const toggle = mainToggle(card);
    toggle.click();
    // 环境块被剥离后剩下的正文才进 markdown
    const md = card.find(byClass('ai-md'));
    assert.equal(md.innerHTML, '<p>## 结论</p>');
});

test('HTML LRU：不同卡淘汰后按需重算，折叠态和正在显示的内容不变', () => {
    const {dom, mdCalls, mod} = setup(1100);
    function show(text: string, id: string, open = false) {
        const host = dom.make('div');
        mod.renderAppMessage(host, appMsg({kind: 'subagent'}, text), 0, {id});
        const card = host.find(byClass('ai-app-msg-card'));
        if (open) mainToggle(card).click();
        return card;
    }
    const a = '甲'.repeat(200);
    const b = '乙'.repeat(200);
    const first = show(a, 's1', true);
    assert.equal(show(a, 's1').find(byClass('ai-md')).innerHTML, '<p>' + a + '</p>');
    assert.deepEqual(mdCalls, [a]);
    show(b, 's2', true);
    const replay = show(a, 's1');
    assert.ok(!replay.find(byClass('ai-app-msg-body')).classList.contains('hidden'));
    assert.equal(replay.find(byClass('ai-md')).innerHTML, '<p>' + a + '</p>');
    assert.equal(first.find(byClass('ai-md')).innerHTML, '<p>' + a + '</p>');
    assert.deepEqual(mdCalls, [a, b, a]);
});

test('同会话同槽同时间改写：显示新的 Markdown；删除会话和销毁面板清状态', () => {
    const {dom, mdCalls, mod} = setup();
    function draw(id: string, text: string) {
        const wrap = dom.make('div');
        mod.renderAppMessage(wrap, appMsg({kind: 'sidechat'}, text), 2, {id});
        return wrap.find(byClass('ai-app-msg-card'));
    }
    mainToggle(draw('s1', '**旧结论**')).click();
    mainToggle(draw('s2', '**保留我**')).click();
    assert.equal(draw('s1', '**新结论**').find(byClass('ai-md')).innerHTML, '<p>**新结论**</p>');
    mod.forgetAppMessages('s1');
    assert.ok(draw('s1', '**新结论**').find(byClass('ai-app-msg-body')).classList.contains('hidden'));
    mainToggle(draw('s1', '**新结论**')).click();
    assert.equal(mdCalls.filter(text => text === '**新结论**').length, 2);
    assert.ok(!draw('s2', '**保留我**').find(byClass('ai-app-msg-body')).classList.contains('hidden'));
    mod.clearAppMessages();
    assert.ok(draw('s2', '**保留我**').find(byClass('ai-app-msg-body')).classList.contains('hidden'));
});


test('应用消息展开与收起使用同一类型名，未知指令保留原文案', () => {
    for (const [kind, subject] of [['ask-answer', '回答'], ['plan', '计划'], ['subagent', '结果'],
        ['subagent-ask', '提问'], ['session-user', '消息'], ['session', '消息'], ['wipeguard', '告警'],
        ['schedule', '指令'], ['unknown', '指令']]) {
        const {dom, mod} = setup();
        mod.renderAppMessage(dom.host, appMsg({kind, label: kind}, '正文'), 1, {id: 's'});
        const toggle = mainToggle(dom.host.find(byClass('ai-app-msg-card')));
        assert.ok(toggle.children.some(c => c.textContent === '查看' + subject), kind);
        toggle.click();
        assert.ok(toggle.children.some(c => c.textContent === '收起' + subject), kind);
    }
});

test('会话投递来源可点跳回原会话：button + 点击调 openSession 且阻止冒泡', () => {
    const opened = [];
    let stopped = 0;
    const {dom, mod} = setup(undefined, {
        openSession: (id) => opened.push(id),
        // 会话改过名：提示用查表后的当前标题
        sessionInfo: (id) => (id === 'session-src' ? {title: '来源会话新名', archived: false} : null),
    });
    const message = appMsg({kind: 'session', label: '会话消息 · session-src「来源会话」', sender: {id: 'session-src', title: '来源会话'}},
        '［会话消息 · 会话 session-src「来源会话」］正文');
    mod.renderAppMessage(dom.host, message, 0, {id: 's1'});
    const card = dom.host.find(byClass('ai-app-msg-card'));
    const label = card.find(byClass('ai-app-msg-label'));
    const src = label.find(byClass('ai-app-msg-source'));
    assert.ok(src, '来源要做成独立可点元素');
    assert.equal(src.tag, 'button');
    assert.ok(src.classList.contains('clickable'));
    assert.equal(src.dataset.tip, '打开来源会话：来源会话新名');
    assert.ok(src.find(byClass('ai-source-chev')), '可点态带箭头（图标由注册表提供）');
    assert.ok(label.find(byClass('ai-app-msg-source-prefix')), '「会话消息 · 」前缀留在按钮外');
    // 点击：调 openSession 且阻止冒泡（引用块整行点击不跟着展开）
    for (const fn of src.listeners.click || []) fn({stopPropagation: () => { stopped++; }});
    assert.deepEqual(opened, ['session-src']);
    assert.equal(stopped, 1);
});

test('来源会话已归档 / 已删除：不可点、无箭头，只留原因提示', () => {
    const cases: Array<[{title?: string; archived?: boolean} | null, string]> = [
        [{title: '旧会话', archived: true}, '来源会话已归档，无法打开'],
        [null, '来源会话已删除，无法打开'],
    ];
    for (const [info, tip] of cases) {
        const opened = [];
        const {dom, mod} = setup(undefined, {openSession: (id) => opened.push(id), sessionInfo: () => info});
        const message = appMsg({kind: 'session-user', label: '用户消息 · session-x「旧会话」', sender: {id: 'session-x', title: '旧会话'}}, '正文');
        mod.renderAppMessage(dom.host, message, 0, {id: 's1'});
        const src = dom.host.find(byClass('ai-app-msg-source'));
        assert.ok(src);
        assert.equal(src.tag, 'span');
        assert.ok(src.classList.contains('disabled'));
        assert.equal(src.dataset.tip, tip);
        assert.equal(src.find(byClass('ai-source-chev')), null);
        src.click();
        assert.deepEqual(opened, []);
    }
});

test('旧消息（无 app.sender）：从正文前缀解析来源会话 id 仍可点', () => {
    const opened = [];
    const {dom, mod} = setup(undefined, {
        openSession: (id) => opened.push(id),
        sessionInfo: (id) => (id === 's-old' ? {title: '旧会话'} : null),
    });
    mod.renderAppMessage(dom.host, appMsg({kind: 'session', label: '会话消息 · s-old「旧会话」'}, '［会话消息 · 会话 s-old「旧会话」］正文'), 0, {id: 's1'});
    const src = dom.host.find(byClass('ai-app-msg-source'));
    assert.ok(src);
    src.click();
    assert.deepEqual(opened, ['s-old']);
});
