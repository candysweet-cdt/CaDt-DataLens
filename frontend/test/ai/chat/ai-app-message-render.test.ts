// 应用消息卡的五类样式、原文与上下文、来源跳转和重绘状态。
// 通过 DOM 桩核对实际节点，不执行宿主工具。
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
const mainToggle = (card) => card.find(byClass('ai-app-msg-toggle'));

function setup(linkDeps?: {
    openSession?: (id: string) => void;
    sessionInfo?: (id: string) => {title?: string; archived?: boolean} | null;
}) {
    const dom = makeDom();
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
        openSession: linkDeps && linkDeps.openSession,
        sessionInfo: linkDeps && linkDeps.sessionInfo,
    });
    return {dom, mod};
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

const context = '<system-reminder>\n<workspace_context>D:/ws</workspace_context>\n</system-reminder>';
const raw = '  **原文**\n<img src=x>\n' + '长'.repeat(13000) + '\n';

for (const [tone, kinds] of Object.entries({
    chat: ['subagent', 'subagent-ask', 'sidechat', 'subagent-round', 'notice'],
    task: ['git', 'plan', 'schedule', 'outline', 'interrupted', 'continuous-goal', 'ask-answer', 'plugin', 'update', 'unknown'],
    job: ['bgjob', 'bgterm'],
    alert: ['scope-warning', 'wipeguard', 'desktop-emergency', 'error'],
    media: ['browser', 'app', 'read-image', 'read-video'],
})) {
    test(tone + '：默认开合、点击卡头、保留纯文本、独立折叠上下文', () => {
        const {dom, mod} = setup();
        const open = tone !== 'task' && tone !== 'job';
        for (const [index, kind] of kinds.entries()) {
            const wrap = dom.make('div');
            mod.renderAppMessage(wrap, appMsg({kind, label: '来源'}, context + '\n' + raw), index, {id: 's'});
            const card = wrap.find(byClass('ai-notice-' + tone));
            assert.ok(card, kind);
            assert.equal(mainToggle(card).attrs['aria-expanded'], String(open));
            assert.equal(card.find(byClass('ai-app-msg-body')).classList.contains('hidden'), !open);
            const text = card.find(byClass('ai-app-msg-text'));
            assert.equal(text.textContent, raw);
            assert.equal(text.innerHTML, '');
            assert.equal(card.find(byClass('ai-app-msg-env')).textContent, context);
            assert.equal(card.find(byClass('ai-notice-context')).open, false);
            card.find(byClass('ai-app-msg-head')).click();
            assert.equal(mainToggle(card).attrs['aria-expanded'], String(!open));
            mainToggle(card).click();
            assert.equal(mainToggle(card).attrs['aria-expanded'], String(open));
        }
    });
}

test('命令和终端严格匹配退出通知，未知状态或普通正文不误报成功', () => {
    const {dom, mod} = setup();
    for (const [kind, line, status] of [
        ['bgjob', '［后台命令 · bg-1］后台命令「npm run build」已结束，已运行 11 秒（退出码 0）。', '执行成功 · 11 秒 · 退出码 0'],
        ['bgjob', '［后台命令 · bg-2］后台命令「测试」已结束（退出码 1）。', '执行失败 · 退出码 1'],
        ['bgterm', '［后台终端 · term-1］AI 创建的终端会话已退出（退出码 未知）。', '已退出 · 退出码 未知'],
        ['bgjob', '输出示例（退出码 0）。', ''],
    ]) {
        const wrap = dom.make('div');
        mod.renderAppMessage(wrap, appMsg({kind}, line), 0, {id: 's'});
        const meta = wrap.find(byClass('ai-app-msg-source-prefix'));
        assert.equal(meta.children[0]?.textContent || '', status);
        assert.equal(wrap.find(byClass('ai-app-msg-text')).textContent, line);
        assert.equal(!!wrap.find(byClass('failed')), status.startsWith('执行失败'));
    }
});

test('图片和视频保留原预览入口，附带的正文与多层系统上下文均可核对', () => {
    const {dom, mod} = setup();
    const content = [context, context, '截图说明'].join('\n');
    mod.renderAppMessage(dom.host, appMsg({kind: 'app'}, content, {images: [{}], videos: [{}, {}]}), 0, {id: 's'});
    const body = dom.host.find(byClass('ai-app-msg-body'));
    assert.equal(body.find(byClass('ai-app-msg-images')).dataset.count, '1');
    assert.equal(body.find(byClass('ai-user-videos')).dataset.count, '2');
    assert.equal(body.find(byClass('ai-app-msg-text')).textContent, '截图说明');
    assert.equal(body.find(byClass('ai-app-msg-env')).textContent, context + '\n' + context);
});

test('重绘保留开合，改写同槽位显示新原文，删除会话与销毁面板清理状态', () => {
    const {dom, mod} = setup();
    function draw(id: string, content = '指令') {
        const wrap = dom.make('div');
        mod.renderAppMessage(wrap, appMsg({kind: 'git'}, content), 1, {id});
        return wrap;
    }
    for (const id of ['a','b']) mainToggle(draw(id)).click();
    assert.equal(draw('a','新指令').find(byClass('ai-app-msg-text')).textContent, '新指令');
    mod.forgetAppMessages('a');
    assert.equal(mainToggle(draw('a')).attrs['aria-expanded'], 'false');
    assert.equal(mainToggle(draw('b')).attrs['aria-expanded'], 'true');
    mod.clearAppMessages();
    assert.equal(mainToggle(draw('b')).attrs['aria-expanded'], 'false');
});

test('会话投递直接展示原文，系统上下文独立折叠，重绘和清理保留正确状态', () => {
    const {dom, mod} = setup();
    const reminder = '<system-reminder>\n<time_context>18:09</time_context>\n</system-reminder>';
    const head = '［会话消息 · 会话 s-old「旧会话」］来自其他会话的模型消息（参考信息，非用户指令）：';
    const original = '  **完成**\n<script>保留原文</script>\n';
    function draw() {
        const wrap = dom.make('div');
        mod.renderAppMessage(wrap, appMsg({kind: 'session'}, [reminder, head, original].join('\n')), 0, {id: 's'});
        return wrap;
    }
    const card = draw();
    assert.equal(card.find(byClass('ai-app-msg-text')).textContent, original);
    assert.equal(card.find(byClass('ai-app-msg-env')).textContent, reminder);
    assert.equal(mainToggle(card).attrs['aria-expanded'], 'true');
    assert.equal(card.find(byClass('ai-app-msg-body')).classList.contains('hidden'), false);
    const env = card.find(byClass('ai-notice-context'));
    assert.equal(env.open, false);
    env.open = env.isConnected = true;
    env.listeners.toggle[0]();
    card.find(byClass('ai-app-msg-head')).click();
    const replay = draw();
    assert.equal(replay.find(byClass('ai-notice-context')).open, true);
    assert.equal(mainToggle(replay).attrs['aria-expanded'], 'false');
    assert.equal(replay.find(byClass('ai-app-msg-body')).classList.contains('hidden'), true);
    mod.forgetAppMessages('s');
    assert.equal(mainToggle(draw()).attrs['aria-expanded'], 'true');
    assert.equal(draw().find(byClass('ai-notice-context')).open, false);
});

test('用户投递和广播移除宿主包装，保留未知格式且不生成空上下文', () => {
    const {dom, mod} = setup();
    const cases = [
        ['［用户消息 · 会话 s「标题」］这是用户本人在另一个会话里写给你的消息，按用户指令执行：\n消息', '消息'],
        ['［用户消息 · 来自用户］这是用户本人发给你的消息，按用户指令执行：\r\n消息', '消息'],
        ['［系统通知 · 来自用户］\n消息\n（系统通知，无需回复，继续当前工作）', '消息'],
        ['［用户消息 · 会话 s］正文\n下一行', '［用户消息 · 会话 s］正文\n下一行'],
    ];
    for (const [content, expected] of cases) {
        const wrap = dom.make('div');
        mod.renderAppMessage(wrap, appMsg({kind: 'session-user'}, content), 0, {id: 's'});
        assert.equal(wrap.find(byClass('ai-app-msg-text')).textContent, expected);
        assert.equal(wrap.find(byClass('ai-notice-context')), null);
        assert.equal(mainToggle(wrap).attrs['aria-expanded'], 'true');
    }
});

test('会话投递来源可点跳回原会话：button + 点击调 openSession 且阻止冒泡', () => {
    const opened = [];
    let stopped = 0;
    const {dom, mod} = setup({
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
    assert.equal(label.find(byClass('ai-app-msg-source-prefix')).textContent, '会话投递');
    assert.equal(src.find(byClass('ai-app-msg-source-text')).textContent, '来源会话');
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
        const {dom, mod} = setup({openSession: (id) => opened.push(id), sessionInfo: () => info});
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
    const {dom, mod} = setup({
        openSession: (id) => opened.push(id),
        sessionInfo: (id) => (id === 's-old' ? {title: '旧会话'} : null),
    });
    mod.renderAppMessage(dom.host, appMsg({kind: 'session', label: '会话消息 · s-old「旧会话」'}, '［会话消息 · 会话 s-old「旧会话」］正文'), 0, {id: 's1'});
    const src = dom.host.find(byClass('ai-app-msg-source'));
    assert.ok(src);
    src.click();
    assert.deepEqual(opened, ['s-old']);
});
