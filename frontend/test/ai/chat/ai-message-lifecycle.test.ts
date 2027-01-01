import test from 'node:test';
import assert from 'node:assert/strict';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';
import {bindConversationMessages,createConversationLifecycle} from '../../../src/core/conversation/conversation-lifecycle.ts';
import {createAIMessageHosts} from '../../../src/ai/chat/ai-message-hosts.ts';
import {createAIMessageViewport} from '../../../src/ai/chat/ai-message-viewport.ts';
import {createAIMessageNotes} from '../../../src/ai/chat/ai-message-notes.ts';
import {createAIMessageContent} from '../../../src/ai/chat/ai-message-content.ts';
import {createAIMessageResubmit} from '../../../src/ai/chat/ai-message-resubmit.ts';

// 最小 DOM，不装配 AI 面板或模拟整套面板依赖。
function node() {
    const children: any[] = [];
    const listeners = new Map<string, unknown>();
    const classes = new Set<string>();
    const dom: any = {
        dataset: {}, className: '', children, listeners, parent: null, style: {setProperty() {}},
        get parentNode(){return this.parent;},
        classList: {
            add: (k: string) => classes.add(k), remove: (k: string) => classes.delete(k),
            contains: (k: string) => classes.has(k),
        },
        setAttribute() {}, scrollIntoView() {},
        addEventListener: (name: string, f: unknown) => listeners.set(name, f),
        removeEventListener(name: string, f: unknown) {
            assert.equal(f, listeners.get(name)); listeners.delete(name);
        },
        appendChild(child: any) { child.parent = dom; children.push(child); },
        insertBefore(child: any, before: any) { child.parent = dom; children.splice(children.indexOf(before), 0, child); },
        remove() { if (dom.parent) dom.parent.children.splice(dom.parent.children.indexOf(dom), 1); dom.parent = null; },
        querySelectorAll: (key: string) => children.filter(n => n.className.split(' ').includes(key.slice(1))),
        querySelector: (key: string) => dom.querySelectorAll(key)[0] || null,
    };
    return dom;
}

function replaceGlobal(name: string, value: unknown) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {configurable: true, value});
    return () => {
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
    };
}

test('主宿主按当前会话和可见性现取；支线去重、逐个刷新、移除和退出后不再登记', () => {
    const panel = node(), other = node();
    let messages = node(), id = 'A', visible = true, refreshed = 0;
    const view = createAIMessageHosts({panel:{root:panel, messages: () => messages}, current: () => ({id}), visible: () => visible});
    const stale = {body: other, refresh() { throw new Error('unmounted'); }};
    const side = {body: node(), refresh() { refreshed++; }};
    view.registerSideChatHost('A', stale);
    view.registerSideChatHost('A', side);
    view.registerSideChatHost('A', side);
    assert.equal(view.sideChatHostsOf('A').length, 3);
    assert.equal(view.hostContainer('A'), messages);
    view.notifySideChatHosts('A');
    assert.equal(refreshed, 1);
    id = 'B'; messages = node();
    assert.equal(view.hostContainer('A'), other);
    assert.equal(view.hostContainer('B'), messages);
    visible = false;
    assert.equal(view.hasHost('B'), false);
    view.unregisterSideChatHost('A', stale);
    assert.equal(view.hostContainer('A'), side.body);
    const active: string[] = [];
    view.forEachId(key => active.push(key));
    assert.deepEqual(active, ['A']);
    view.dispose(); view.dispose();
    visible = true;
    view.registerSideChatHost('A', side);
    view.notifySideChatHosts('A');
    assert.equal(view.hasHost('A'), false);
    assert.equal(view.hasHost('B'), false);
    assert.equal(refreshed, 1);
});

test('合帧刷新只属于原订阅，同 ID 重挂、同步刷新和销毁都取消旧通知', async () => {
    const hosts = createAIMessageHosts({panel: {root: node(), messages: () => null}, current: () => null, visible: () => false});
    const calls: string[] = [];
    const first = {body: node(), refresh: () => calls.push('first')};
    const next = {body: node(), refresh: () => calls.push('next')};
    hosts.registerSideChatHost('A', first);
    hosts.invalidate('A');
    hosts.unregisterSideChatHost('A', first);
    hosts.registerSideChatHost('A', next);
    await Promise.resolve();
    assert.deepEqual(calls, []);
    hosts.invalidate('A');
    hosts.notifySideChatHosts('A');
    await Promise.resolve();
    assert.deepEqual(calls, ['next']);
    hosts.invalidate('A');
    hosts.dispose();
    await Promise.resolve();
    assert.deepEqual(calls, ['next']);
});

test('所有宿主按手势跟随，异步增高超过一屏仍贴底，截图和上翻不被打断', () => {
    const host = {scrollHeight: 300, scrollTop: 99, clientHeight: 120} as HTMLElement;
    const view = createAIMessageHosts({panel:{root:node(), messages: () => null}, current: () => null, visible: () => false});
    const state=conversationScrollState(host);
    state.setStickBottom(false);
    view.stickHostScroll(host);
    assert.equal(host.scrollTop, 99);
    state.setStickBottom(true);
    state.setScrollHeld(true);
    view.stickHostScroll(host);
    assert.equal(host.scrollTop, 99);
    state.setScrollHeld(false);
    view.stickHostScroll(host);
    assert.equal(host.scrollTop, 300);
});

test('滑轨和视口独立挂载：定位补渲染窗口、合并帧请求；退出移除监听、取消动画和通知', () => {
    const frames: Array<() => void> = [], cancelled: number[] = [];
    const timers = new Map<number, () => void>();
    let sequence = 0;
    const undo = [
        replaceGlobal('document', {createElement: node}),
        replaceGlobal('requestAnimationFrame', (f: () => void) => frames.push(f)),
        replaceGlobal('cancelAnimationFrame', (n: number) => cancelled.push(n)),
        replaceGlobal('setTimeout', (f: () => void) => { timers.set(++sequence, f); return sequence; }),
        replaceGlobal('clearTimeout', (n: number) => timers.delete(n)),
    ];
    try {
        const panel = node(), messages = node(), hit = node();
        const windows = new Map();
        const session = {id: 'A', messages: [{role: 'user', content: 'text'}]};
        const renders: unknown[] = [];
        messages.querySelector = (selector: string) => selector.includes('idx="0"') ? hit : null;
        const view = createAIMessageViewport({
            outline: {
                currentSession: () => session, renderWindowState: () => ({start: 10, len: 0}),
                renderWindows: windows, renderMessages: full => renders.push(full),
                onPanelStateChange: () => renders.push('notify'),
            },
            layout: {
                nodes: () => ({el: {messages} as any, panel}),
                overlay: {statsPopKind: () => '', positionStatsPop() {}},
            },
            railEnabled: () => true,
        });
        const track = panel.children[0].children[0];
        assert.deepEqual([...track.listeners.keys()], ['wheel', 'keydown']);
        assert.equal(view.jumpToSessionMessage(0), true);
        assert.equal(hit.classList.contains('ai-msg-flash'), true);
        assert.deepEqual(windows.get('A'), {start: 0, len: 1});
        view.scheduleOutlineSync(); view.scheduleOutlineSync();
        assert.equal(frames.length, 1);
        const delayed = [...timers.values()];
        assert.equal(delayed.length, 2);
        view.dispose(); view.dispose();
        assert.deepEqual(cancelled, [1]);
        assert.equal(timers.size, 0);
        assert.equal(panel.children.length, 0);
        assert.equal(track.listeners.size, 0);
        assert.equal(hit.classList.contains('ai-msg-flash'), false);
        for (const run of [...frames, ...delayed]) run();
        view.notifyStructure(); view.scheduleOutlineSync();
        assert.equal(view.jumpToSessionMessage(0), false);
        assert.equal(frames.length, 1);
        assert.equal(timers.size, 0);
        assert.deepEqual(renders, [true]);
    } finally {
        for (const restore of undo.reverse()) restore();
    }
});

test('普通提示只保留最近六条、流式条始终居底，上翻时不滚动，换消息节点后不写回旧节点', () => {
    const restore = replaceGlobal('document', {createElement: node});
    try {
        const empty = node(), bar = node(), original = node();
        empty.className = 'ai-empty'; bar.className = 'ai-streaming-bar';
        original.appendChild(empty); original.appendChild(bar);
        let current = original;
        conversationScrollState(original).setStickBottom(false);
        const scroll: boolean[] = [];
        const view = createAIMessageNotes({
            view: () => ({selectedId: 'A', renderedId: 'A'}), messages: () => current,
            scrollToBottom: smooth => scroll.push(smooth),
        });
        for (let i = 0; i < 8; i++) view.showNote(String(i));
        assert.deepEqual(original.children.map((n: any) => n.textContent), ['2','3','4','5','6','7',undefined]);
        assert.equal(original.children.at(-1), bar);
        assert.deepEqual(scroll, []);
        current = node();
        conversationScrollState(current).setStickBottom(true);
        view.showNote('local', true);
        assert.equal(current.children[0].className, 'ai-note error');
        assert.equal(original.children.length, 7);
        assert.deepEqual(scroll, [true]);
    } finally { restore(); }
});

test('保存失败按会话投影，切换空档不串台，恢复或删除后精确清除',()=>{
    const restore=replaceGlobal('document',{createElement:node});
    try {
        let active='B', rendered='B';
        const host=node();
        const view=createAIMessageNotes({messages:()=>host,view:()=>({selectedId:active, renderedId:rendered}),
            scrollToBottom:()=>{}});
        view.showNote('普通提示');
        view.setSaveWarning('A','A 保存失败');
        assert.equal(host.children.length,1);
        active='A';
        view.syncSaveWarning();
        assert.equal(host.children.length,1,'选中 A 时消息区仍是 B');
        rendered='A';
        view.syncSaveWarning();
        view.syncSaveWarning();
        assert.equal(host.children.length,2);
        assert.equal(host.children[1].className,'ai-note error');
        assert.equal(host.children[1].dataset.sessionId,'A');
        active=rendered='B';
        view.syncSaveWarning();
        assert.equal(host.children.length,1);
        view.setSaveWarning('B','B 保存失败');
        view.setSaveWarning('A');
        assert.equal(host.children[1].textContent,'B 保存失败');
        view.setSaveWarning('B');
        active=rendered='A';
        view.syncSaveWarning();
        assert.deepEqual(host.children.map(n=>n.textContent),['普通提示']);
    } finally {restore();}
});

test('带 kind 的过程胶囊只留最新一条，并按 kind 清除（其它提示不动）', () => {
    const restore = replaceGlobal('document', {createElement: node});
    try {
        const messages = node();
        const view = createAIMessageNotes({
            view: () => ({selectedId: 'A', renderedId: 'A'}), messages: () => messages,
            scrollToBottom: () => {},
        });
        view.showNote('系统提示');
        view.showNote('流式连接被中断，正在自动重试（1/2）…', false, undefined, 'stream-recovery');
        view.showNote('流式连接被中断，正在自动重试（2/2）…', false, undefined, 'stream-recovery');
        assert.deepEqual(messages.children.map((n: any) => n.textContent), ['系统提示', '流式连接被中断，正在自动重试（2/2）…']);
        view.clearNoteKind('stream-recovery');
        assert.deepEqual(messages.children.map((n: any) => n.textContent), ['系统提示']);
    } finally { restore(); }
});

test('超时提示只有在重试受理后移除', () => {
    const restore = replaceGlobal('document', {createElement: node});
    try {
        const messages = node();
        const view = createAIMessageNotes({
            view: () => ({selectedId: 'A', renderedId: 'A'}), messages: () => messages,
            scrollToBottom: () => {},
        });
        let accepted = false;
        view.showNote('压缩超时', false, undefined, 'compact-timeout', () => accepted);
        const button = messages.children[0].children[0];
        assert.equal(button.textContent, '重新压缩');
        button.listeners.get('click')();
        assert.equal(messages.children.length, 1);
        accepted = true;
        button.listeners.get('click')();
        assert.equal(messages.children.length, 0);
    } finally { restore(); }
});

test('带 ttl 的判定胶囊到点自动移除，未带 ttl 的系统提示保留', async () => {
    const restore = replaceGlobal('document', {createElement: node});
    try {
        const messages = node();
        const view = createAIMessageNotes({
            view: () => ({selectedId: 'A', renderedId: 'A'}), messages: () => messages,
            scrollToBottom: () => {},
        });
        view.showNote('系统提示');
        view.showNote('AI 分类器判定中：ls', false, 5);
        assert.deepEqual(messages.children.map((n: any) => n.textContent), ['系统提示', 'AI 分类器判定中：ls']);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.deepEqual(messages.children.map((n: any) => n.textContent), ['系统提示']);
    } finally { restore(); }
});

test('消息内容组合根：支线工具消息落在指定宿主并携带所属会话，归档只读索引不串主会话', () => {
    const restore = replaceGlobal('document', {createElement: node});
    try {
        const main = node(), side = node(), seen: unknown[] = [];
        const content = createAIMessageContent({
            images: {sessions: {current: () => ({id: 'A'})}},
            files: {}, preview: {}, documents: {},
            cards: {
                msgHost: () => main,
                renderToolMessage: (_wrap: unknown, _message: unknown, _options: unknown, session: unknown) => seen.push(session),
            },
        } as any);
        const owner = {id: 'B'};
        const card = content.renderMessage({role: 'tool'}, 3, owner, side, {archived: true, aiIndexBase: 40});
        assert.equal(card.dataset.aiArchived, '1');
        assert.equal(card.dataset.aiArchiveIdx, '43');
        assert.equal(card.dataset.aiIdx, undefined, '归档工具卡绝不能命中当前工具写操作');
        assert.equal(main.children.length, 0);
        assert.equal(side.children[0], card);
        assert.equal(seen[0], owner);
    } finally { restore(); }
});

test('消息内容注入的已有读根随会话读取；未覆盖的本地引用不读文件，普通引用只读取一次', async () => {
    const reads: string[] = [];
    const content = createAIMessageContent({
        images: {
            sessions: {current: () => ({id: 'A'})}, readRootsOf: () => [], approvedReadRoots: () => [],
            backend: {ReadImageAsDataURL: async (value: string) => { reads.push(value); return 'data:image/png;base64,AA=='; }},
        },
        files: {
            aiResolveScopePath: (path: string) => {
                if (path !== 'ok.png') throw Object.assign(new Error('not approved'), {outOfWorkspace: true});
                return 'C:/demo/ok.png';
            },
        },
        preview: {}, documents: {}, cards: {},
    } as any);
    const image = node(), unavailable = node();
    image.getAttribute = () => 'ok.png';
    unavailable.getAttribute = () => 'elsewhere.png';
    const root = {querySelectorAll: () => [image, unavailable]};
    content.resolveAIImages(root);
    content.resolveAIImages(root);
    await Promise.resolve();
    assert.deepEqual(reads, ['C:/demo/ok.png']);
    assert.equal(image.dataset.aiLocalName, 'ok.png');
    assert.equal(unavailable.classList.contains('ai-img-broken'), true);
});

function replaySetup() {
    const message = {
        role: 'user', content: '<system-reminder>\n<time_context>x</time_context>\n</system-reminder>\nhello',
        turnStartedAt: 1, app: {kind: 'git'}, images: [{name: 'i', data: 'image'}], videos: [{name: 'v', data: 'video'}],
        attachments: [{kind: 'file', label: 'a', path: 'file.txt', content: 'txt'}],
    };
    const session = {id: 'A', messages: [message, {role: 'user', steer: true, content: 'steer'}, {role: 'assistant'}]};
    const calls: any[] = [];
    const state = {busy: false};
    const view = createAIMessageResubmit({
        editor: {currentSession: () => session}, attachments: {},
        busy: (id: string, options: unknown) => { calls.push(['busy', id, options]); return state.busy; },
        submit: (...args: unknown[]) => calls.push(['submit', ...args]),
        start: async (...args: unknown[]) => { calls.push(['start', ...args]); return {ok: false, reason: 'busy'}; },
        failure: (result: unknown) => calls.push(['failure', result]),
    } as any);
    return {view, calls, session, state, message};
}

test('重新生成保留原消息/应用/媒体与文本附件，去掉环境前缀，不把插话当主问题', () => {
    const {view, calls, session, message} = replaySetup();
    const before = JSON.stringify(session);
    view.regenerateLast(null);
    assert.deepEqual(calls[0], ['busy', 'A', {includeCompactStarting: true}]);
    assert.deepEqual(calls[1].slice(0, 3), ['submit', 'hello', 0]);
    assert.equal(calls[1][3].app, message.app);
    assert.deepEqual(calls[1][3].attachments.map((a: any) => a.kind), ['image', 'video', 'file']);
    assert.equal(JSON.stringify(session), before);
    assert.equal(view.canInlineEdit(message as any), false);
    assert.equal(view.canInlineEdit({role: 'user'} as any, {archivedAt: 1} as any), false);
});

test('支线重试复用提交端口，显式指定目标，保留原附件和截断下标', async () => {
    const {view, calls, session, state} = replaySetup();
    const side = {...session, id: 'B'};
    const before = JSON.stringify(side);
    state.busy = true;
    view.regenerateLast(side);
    assert.deepEqual(calls.slice(), [['busy', 'B', {includeCompactStarting: true}]]);
    state.busy = false;
    view.regenerateLast(side);
    await Promise.resolve();
    assert.deepEqual(calls.map(c => c[0]), ['busy', 'busy', 'submit']);
    assert.deepEqual(calls[2].slice(1,3),['hello',0]);
    const opts = calls[2][3];
    assert.equal(opts.sessionHost, side);
    assert.deepEqual(opts.attachments.map((a: any) => a.kind), ['image','video','file']);
    assert.equal(JSON.stringify(side), before);
});

test('只含自动附图的应用注入消息不是手动轮次，不触发重发', () => {
    const {view, calls, message} = replaySetup();
    Reflect.deleteProperty(message, 'turnStartedAt');
    view.regenerateLast(null);
    assert.deepEqual(calls.map(c => c[0]), ['busy']);
});

test('工作侧聊同 ID 快速重挂，旧监听先释放，关闭最后一个宿主后不留监听',async()=>{
    const events:boolean[]=[];
    const hosts=createAIMessageHosts({panel:{root:node(),messages:()=>null},current:()=>null,visible:()=>false,
        watch:async (_id,enabled)=>{events.push(enabled);}});
    const id='side-v1-session-1';
    const first={body:node()},second={body:node()};
    hosts.registerSideChatHost(id,first);
    hosts.registerSideChatHost(id,first);
    await new Promise<void>(r=>setImmediate(r));
    hosts.unregisterSideChatHost(id,first);
    hosts.registerSideChatHost(id,second);
    await new Promise<void>(r=>setImmediate(r));
    assert.deepEqual(events,[true,false,true]);
    hosts.dispose();
    await new Promise<void>(r=>setImmediate(r));
    assert.deepEqual(events,[true,false,true,false]);
});

test('同一功能只注册一次，面板和两个标签页独立刷新，切换及卸载后不串页',async()=>{
    let current='A';
    const panel=node(),one=node(),two=node();
    const calls:string[]=[],frames:any[]=[];
    const install=(view:any)=>({refresh:()=>{calls.push(view.body.name+view.id());},dispose:()=>calls.push('dispose'+view.body.name)});
    const views=[panel,one,two].map((body,i)=>{
        body.closest=()=>body;
        body.name=String(i);
        const life=createConversationLifecycle(body,[install]);
        life.switchSession('A',{refresh(){}});
        return life;
    });
    const hosts=createAIMessageHosts({panel:{root:panel,messages:()=>panel},visible:()=>true,current:()=>({id:current})});
    const h1={body:one,refresh:views[1].refresh},h2={body:two,refresh:views[2].refresh};
    hosts.registerSideChatHost('A',h1);
    hosts.registerSideChatHost('A',h2);
    hosts.eachBody('A',body=>frames.push(body));
    assert.deepEqual(frames,[panel,one,two]);
    current='B';
    views[0].switchSession('B',{refresh(){}});
    hosts.invalidate('A');hosts.invalidate('A');
    hosts.unregisterSideChatHost('A',h1);
    views[1].dispose();
    await Promise.resolve();
    assert.deepEqual(calls,['0A','1A','2A','0B','dispose1','2A']);
    hosts.dispose();
    for(const view of views) view.dispose();
});

test('公共消息事件按视图归属处理文件定位与菜单，释放后不再响应',()=>{
    const calls:unknown[]=[];
    function setup(id:string){
        const body=Object.assign(new EventTarget(),{
            closest:()=>({dataset:{aiRefPath:id,aiRefLine:'7',aiRefCol:'3'}}),
        });
        const controller=new AbortController();
        bindConversationMessages(body as unknown as HTMLElement,controller.signal,{
            handleMessageClick:()=>calls.push(id),
            openTargets:targets=>calls.push(...targets),
            showAIMessageContextMenu:()=>calls.push('menu-'+id),
        });
        return {body,controller};
    }
    const a=setup('a'),b=setup('b');
    a.controller.abort();
    for(const {body} of [a,b]){
        body.dispatchEvent(new Event('click'));
        body.dispatchEvent(new Event('contextmenu',{cancelable:true}));
        const consumed=new Event('contextmenu',{cancelable:true});
        consumed.preventDefault();
        body.dispatchEvent(consumed);
    }
    assert.deepEqual(calls,['b',{path:'b',line:7,column:3},'menu-b']);
    b.controller.abort();
});

test('后台主会话标签单独订阅，按会话刷新所有镜像且不调用其他面板', async()=>{
    const calls:string[]=[];
    let selected='A';
    const hosts=createAIMessageHosts({panel:{root:node(),messages:()=>node()},current:()=>({id:selected}),visible:()=>true,
        watch:async (id,on)=>{calls.push(id+on);}});
    const first={body:node(),refresh:()=>{calls.push('one');}};
    const second={body:node(),refresh:()=>{calls.push('two');}};
    hosts.registerSideChatHost('B',first);
    hosts.registerSideChatHost('B',second);
    await new Promise<void>(r=>setImmediate(r));
    assert.deepEqual(calls,['Btrue']);
    calls.length=0;
    hosts.refreshSession('B',()=>calls.push('panel'));
    await new Promise<void>(r=>setImmediate(r));
    assert.deepEqual(calls,['one','two']);
    selected='B';
    calls.length=0;
    hosts.refreshSession('B',()=>calls.push('panel'));
    await new Promise<void>(r=>setImmediate(r));
    assert.deepEqual(calls.sort(),['one','panel','two']);
    hosts.dispose();
});

test('同会话的重试提示和恢复事件同时落到两个标签，不污染主面板',()=>{
    const restore=replaceGlobal('document',{createElement:node});
    try {
        const panel=node(), left=node(), right=node();
        const notes=createAIMessageNotes({messages:()=>panel,view:()=>({selectedId:'A',renderedId:'A'}),
            eachBody:(id,visit)=>(id==='B'?[left,right]:[panel]).forEach(visit),scrollToBottom(){}});
        notes.noteForSession('B','重试',false,undefined,'stream-recovery');
        assert.deepEqual([panel,left,right].map(body=>body.children.length),[0,1,1]);
        notes.clearNoteKind('stream-recovery','B');
        assert.deepEqual([panel,left,right].map(body=>body.children.length),[0,0,0]);
    } finally {restore();}
});

test('已挂载但未展示的标签仍更新，不视作已读',()=>{
    const hosts=createAIMessageHosts({panel:{root:node(),messages:()=>null},current:()=>null,visible:()=>false});
    const body=node();
    let shown=false;
    body.checkVisibility=()=>shown;
    hosts.registerSideChatHost('B',{body});
    assert.equal(hosts.hasHost('B'),true);
    assert.equal(hosts.reading('B'),false);
    shown=true;
    assert.equal(hosts.reading('B'),true);
    hosts.dispose();
});
