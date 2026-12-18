import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildSessionOutlineItems, buildSessionOutlineParts, assistantPreviewAfter, isShortcutMessage, createSessionOutlineController} from '../../../src/ai/session/session-outline.ts';
import {readAllStyles} from '../../_helpers/css.ts';

// 会话结构（用户消息定位条）的数据整理规则：
// 只留用户说过的消息，轮次序号连续，超长文本压成一行，条数超上限只保留最近的。

test('只保留用户消息，系统注记 / 静默注入 / 应用注入 / 模型切换都不算一轮', () => {
    const messages = [
        {role: 'user', content: '第一条'},
        {role: 'assistant', content: '好的'},
        {role: 'tool', content: 'tool output'},
        {role: 'user', content: '系统注记', systemNote: true},
        {role: 'user', content: '静默注入', silent: true},
        {role: 'user', content: '定时任务指令', app: {label: '定时任务'}},
        {role: 'user', content: '切换模型', kind: 'model-switch'},
        {role: 'user', content: '第二条'},
    ];
    const out = buildSessionOutlineItems(messages);
    assert.equal(out.total, 2);
    assert.deepEqual(out.items.map((item) => item.index), [0, 7]);
    assert.deepEqual(out.items.map((item) => item.round), [1, 2]);
    assert.deepEqual(out.items.map((item) => item.text), ['第一条', '第二条']);
    assert.equal(out.truncated, false);
});

test('快捷操作（Git + 其他）计入滑轨，定时任务/截图/通知等应用消息不计入', () => {
    const messages = [
        {role: 'user', content: '第一轮'},
        {role: 'user', content: '［Git 快捷操作 · 提交并推送］\n工作区：D:/repo', app: {kind: 'git', label: 'Git 快捷操作 · 提交并推送'}},
        {role: 'assistant', content: '提交完成'},
        {role: 'user', content: '［快捷操作 · 维护认知索引］\n维护索引', app: {kind: 'git', label: '快捷操作 · 维护认知索引', icon: 'book-plus'}},
        {role: 'assistant', content: '索引已更新'},
        {role: 'user', content: '［快捷操作 · 维护文件大纲］\n维护大纲', app: {kind: 'outline', label: '快捷操作 · 维护文件大纲'}},
        {role: 'user', content: '[定时任务 · 每日巡检]\n请检查构建', app: {kind: 'schedule', label: '定时任务 · 每日巡检'}},
        {role: 'user', content: '浏览器截图', app: {kind: 'browser', label: '浏览器截图'}, images: [{}]},
        {role: 'user', content: '子代理通知', app: {kind: 'subagent', label: '子代理通知'}},
        {role: 'user', content: '第二轮'},
    ];
    const out = buildSessionOutlineItems(messages);
    assert.deepEqual(out.items.map((item) => item.text), [
        '第一轮', 'Git 快捷操作 · 提交并推送', '快捷操作 · 维护认知索引', '快捷操作 · 维护文件大纲', '第二轮',
    ]);
    assert.deepEqual(out.items.map((item) => item.index), [0, 1, 3, 5, 9]);
    assert.deepEqual(out.items.map((item) => item.round), [1, 2, 3, 4, 5]);
    // 快捷操作标题取卡片 label，不是整段提示词；summary 仍是紧随其后的助手回复
    assert.equal(out.items[1].summary, '提交完成');
    assert.equal(out.items[2].summary, '索引已更新');
    assert.equal(out.items[3].summary, '');
});

test('旧会话无 app 元数据时按 label/正文前缀认回快捷操作', () => {
    assert.equal(isShortcutMessage({role: 'user', app: {kind: 'git'}, content: 'x'}), true);
    assert.equal(isShortcutMessage({role: 'user', app: {label: '快捷操作 · 生成更新日志'}, content: 'x'}), true);
    assert.equal(isShortcutMessage({role: 'user', app: {kind: 'schedule', label: '定时任务 · x'}, content: 'x'}), false);
    assert.equal(isShortcutMessage({role: 'assistant', app: {kind: 'git'}, content: 'x'}), false);
    assert.equal(isShortcutMessage({role: 'user', content: '普通消息'}), false);
});

test('气泡标题截断到 160 字符，超长提示词不会撑满 tooltip', () => {
    const long = '一段很长的用户消息 '.repeat(60);
    const out = buildSessionOutlineItems([
        {role: 'user', content: long},
        {role: 'user', app: {kind: 'git', label: 'G'.repeat(200)}, content: '快捷操作'},
    ]);
    assert.equal(out.items[0].text.length, 161); // 160 字符 + 省略号
    assert.ok(out.items[0].text.endsWith('…'));
    assert.ok(!out.items[0].text.includes('\n'), '标题必须是单行');
    assert.equal(out.items[1].text.length, 161, '快捷操作 label 同样要截断');
});

test('视觉契约：定位跳转时快捷操作卡片也会闪烁高亮', () => {
    const css = readAllStyles();
    assert.match(css, /\.ai-msg\.ai-msg-flash\.ai-app-msg \.ai-app-msg-card \{ animation: ai-msg-flash/);
});

// 控制器：activeIndex 是「某一份快照第 N 轮」的游标，换会话后对新会话毫无意义。
// 不复位的话，切换瞬间滑轨高亮与轨道滚动位置还停在旧会话的刻度上（
// 「跳会话后滑轨没变」的观感来源之一）。
test('分段构建：压缩前原文进滑轨，索引接在 live 之后且轮次连续', () => {
    const live = [{role: 'user', content: '现在的问题'}];
    const archived = [{role: 'user', content: '旧问题'}, {role: 'assistant', content: '旧回答'}];
    const sidecar = [{role: 'user', content: '更早的问题'}, {role: 'assistant', content: '更早的回答'}];
    const out = buildSessionOutlineParts([
        {messages: sidecar, indexOf: (i) => live.length + archived.length + i},
        {messages: archived, indexOf: (i) => live.length + i},
        {messages: live},
    ]);
    assert.deepEqual(out.items.map((item) => item.text), ['更早的问题', '旧问题', '现在的问题']);
    // 索引与消息渲染同口径：live 0，内存归档接在后面，侧车再后面
    assert.deepEqual(out.items.map((item) => item.index), [3, 1, 0]);
    assert.deepEqual(out.items.map((item) => item.round), [1, 2, 3]);
    // 助手预览只在段内找：压缩前的回复不串到压缩后
    assert.equal(out.items[0].summary, '更早的回答');
    assert.equal(out.items[1].summary, '旧回答');
    assert.equal(out.items[2].summary, '');
});

test('controller: 滑轨快照把侧车与内存归档一并列入（正文定位，不需区分归档段）', () => {
    const session = {
        id: 's-a',
        messages: [{role: 'user', content: '现在的问题'}],
        archived: [{role: 'user', content: '旧问题'}, {role: 'assistant', content: '旧回答'}],
    };
    // controller 依赖是最小 duck-typed 桩 → 放宽调用点
    const ctl = (createSessionOutlineController as any)({
        el: {messages: null},
        currentSession: () => session,
        sidecarStateOf: () => ({messages: [{role: 'user', content: '更早的问题'}]}),
        onPanelStateChange: null,
        renderWindowState: () => ({start: 0}),
        renderWindows: new Map(),
        renderMessages: () => {},
    });
    const snap = ctl.snapshot();
    assert.deepEqual(snap.items.map((item) => item.text), ['更早的问题', '旧问题', '现在的问题']);
    assert.deepEqual(snap.items.map((item) => item.index), [536870912, 268435456, 0]);
});

test('controller: 换会话复位 activeIndex，同会话保留', () => {
    // 吞掉 jumpTo 的闪烁清理定时器（1600ms），避免拖慢测试退出。
    const realSetTimeout = globalThis.setTimeout;
    // 假定时器只需返回数字 id（Node 下 setTimeout 类型带 __promisify__）→ 放宽
    globalThis.setTimeout = (() => 0) as any;
    try {
        const sessionA = {id: 's-a', messages: [
            {role: 'user', content: '甲一'},
            {role: 'assistant', content: '回复'},
            {role: 'user', content: '甲二'},
        ]};
        const sessionB = {id: 's-b', messages: [{role: 'user', content: '乙一'}]};
        let current = sessionA;
        // el / renderWindowState 都是最小 duck-typed 桩 → 放宽调用点
        const ctl = (createSessionOutlineController as any)({
            el: {messages: {querySelector: () => ({
                classList: {remove() {}, add() {}},
                scrollIntoView() {},
                get offsetWidth() { return 0; },
            })}},
            currentSession: () => current,
            onPanelStateChange: null,
            renderWindowState: () => ({start: 0}),
            renderWindows: new Map(),
            renderMessages: () => {},
        });
        assert.equal(ctl.snapshot().activeIndex, -1);
        assert.equal(ctl.jumpTo(0), true);
        assert.equal(ctl.snapshot().activeIndex, 0);
        // 切到会话 B：上一份快照的游标（0 = A 的第 1 轮）必须复位
        current = sessionB;
        assert.equal(ctl.snapshot().activeIndex, -1);
        // 同会话内反复快照不误复位
        assert.equal(ctl.jumpTo(0), true);
        assert.equal(ctl.snapshot().activeIndex, 0);
        assert.equal(ctl.snapshot().activeIndex, 0);
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }
});

test('换行与连续空白压成单行，空文本用图片数量兜底', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: '第一行\n\n第二行\t结束'},
        {role: 'user', content: '', images: [{}, {}]},
    ]);
    assert.equal(out.items[0].text, '第一行 第二行 结束');
    assert.equal(out.items[1].text, '（2 张图片）');
});

test('剥掉开头的宿主环境块，只预览用户正文', () => {
    const content = '<system-reminder>\n<workspace_context>\n当前活动文件：a.js\n</workspace_context>\n</system-reminder>\n\n真的改了吗我怎么没看见';
    const out = buildSessionOutlineItems([{role: 'user', content}]);
    assert.equal(out.items[0].text, '真的改了吗我怎么没看见');
});

test('剥掉开头的引用块，只预览用户正文', () => {
    const content = '<quote source="assistant" index="713" scope="selection">\n建议装 VS Build Tools\n</quote>\n\n你推荐哪个';
    const out = buildSessionOutlineItems([{role: 'user', content}]);
    assert.equal(out.items[0].text, '你推荐哪个');
});

test('环境块 + 引用块连续剥掉，只留正文', () => {
    const content = '<system-reminder>\n<workspace_context>\n当前活动文件：a.js\n</workspace_context>\n</system-reminder>\n\n' +
        '<quote source="assistant" index="3" scope="message">\n引用的回复\n</quote>\n\n正文在这里';
    const out = buildSessionOutlineItems([{role: 'user', content}]);
    assert.equal(out.items[0].text, '正文在这里');
});

test('只有引用块没有正文的消息不占行，带图片仍以数量兜底', () => {
    const quote = '<quote source="assistant" index="3" scope="message">\n引用的回复\n</quote>';
    const out = buildSessionOutlineItems([
        {role: 'user', content: quote},
        {role: 'user', content: quote, images: [{}]},
        {role: 'user', content: '正文'},
    ]);
    assert.equal(out.total, 2);
    assert.deepEqual(out.items.map((item) => item.index), [1, 2]);
    assert.deepEqual(out.items.map((item) => item.text), ['（1 张图片）', '正文']);
});

test('只有环境块的纯注入消息不占行，带图片/视频仍以数量兜底', () => {
    const reminder = '<system-reminder>\n<workspace_context>\n当前活动文件：a.js\n</workspace_context>\n</system-reminder>';
    const out = buildSessionOutlineItems([
        {role: 'user', content: reminder},
        {role: 'user', content: reminder, images: [{}, {}]},
        {role: 'user', content: reminder, videos: [{}]},
        {role: 'user', content: '正文'},
    ]);
    assert.equal(out.total, 3);
    assert.deepEqual(out.items.map((item) => item.index), [1, 2, 3]);
    assert.deepEqual(out.items.map((item) => item.round), [1, 2, 3]);
    assert.deepEqual(out.items.map((item) => item.text), ['（2 张图片）', '（1 个视频）', '正文']);
});

test('插话（steer）不占新轮号，但作为可定位项列出并带标记', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: '第一轮'},
        {role: 'assistant', content: '好的'},
        {role: 'user', content: '补充一句', steer: true},
        {role: 'assistant', content: '继续'},
        {role: 'user', content: '第二轮'},
    ]);
    assert.deepEqual(out.items.map((item) => item.text), ['第一轮', '补充一句', '第二轮']);
    assert.deepEqual(out.items.map((item) => item.round), [1, 1, 2]);
    assert.deepEqual(out.items.map((item) => item.steer === true), [false, true, false]);
});

test('超过上限只保留最近若干轮，并标记 truncated', () => {
    const messages = [];
    for (let i = 0; i < 10; i += 1) messages.push({role: 'user', content: '第 ' + i + ' 轮'});
    const out = buildSessionOutlineItems(messages, {max: 3});
    assert.equal(out.total, 10);
    assert.equal(out.truncated, true);
    assert.equal(out.items.length, 3);
    assert.deepEqual(out.items.map((item) => item.text), ['第 7 轮', '第 8 轮', '第 9 轮']);
    // 序号仍按全量计算，不因截断从 1 重新开始
    assert.deepEqual(out.items.map((item) => item.round), [8, 9, 10]);
});

test('空会话与非法输入不报错', () => {
    assert.deepEqual(buildSessionOutlineItems([]).items, []);
    assert.deepEqual(buildSessionOutlineItems(null).items, []);
    assert.deepEqual(buildSessionOutlineItems(undefined).items, []);
    assert.equal(buildSessionOutlineItems([{role: 'user', content: 'x'}], {max: 0}).items.length, 1);
});

test('时间戳取 ts，缺失时退回 turnStartedAt', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: 'a', ts: 100},
        {role: 'user', content: 'b', turnStartedAt: 200},
        {role: 'user', content: 'c'},
    ]);
    assert.deepEqual(out.items.map((item) => item.ts), [100, 200, 0]);
});

// ---- 导航滑轨气泡描述（summary）----

test('summary 取该轮用户消息之后最近一条助手回复正文', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: '第一轮'},
        {role: 'assistant', content: '这是第一轮的回复'},
        {role: 'user', content: '第二轮'},
        {role: 'assistant', content: '这是第二轮的回复'},
    ]);
    assert.deepEqual(out.items.map((item) => item.summary), ['这是第一轮的回复', '这是第二轮的回复']);
});

test('summary 跳过 tool 结果与注入类消息，找到真正的助手回复', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: '问题'},
        {role: 'tool', content: '工具输出'},
        {role: 'assistant', content: '', silent: true},
        {role: 'assistant', content: '最终回答'},
    ]);
    assert.equal(out.items[0].summary, '最终回答');
});

test('summary 遇下一轮用户消息即停，末尾待回复的轮次 summary 为空', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: '第一轮'},
        {role: 'assistant', content: '第一轮的回复'},
        {role: 'user', content: '第二轮（待回复）'},
    ]);
    assert.equal(out.items[0].summary, '第一轮的回复');
    assert.equal(out.items[1].summary, '');
});

test('插话（steer）后的助手回复归属给插话项，不串给上一轮', () => {
    const out = buildSessionOutlineItems([
        {role: 'user', content: '第一轮'},
        {role: 'assistant', content: '第一轮回复'},
        {role: 'user', content: '插一句', steer: true},
        {role: 'assistant', content: '插话的回复'},
    ]);
    assert.deepEqual(out.items.map((item) => item.summary), ['第一轮回复', '插话的回复']);
});

test('summary 压空白并截断到 160 字符', () => {
    const long = '词 '.repeat(120);
    const out = buildSessionOutlineItems([
        {role: 'user', content: '问题'},
        {role: 'assistant', content: '第一行\n\n第二行\t结束'},
        {role: 'user', content: '问题2'},
        {role: 'assistant', content: long},
    ]);
    assert.equal(out.items[0].summary, '第一行 第二行 结束');
    assert.equal(out.items[1].summary.length, 161); // 160 字符 + 省略号
    assert.ok(out.items[1].summary.endsWith('…'));
});

test('assistantPreviewAfter 非法输入与边界不报错', () => {
    assert.equal(assistantPreviewAfter(null, 0), '');
    assert.equal(assistantPreviewAfter([], 0), '');
    assert.equal(assistantPreviewAfter([{role: 'assistant', content: 'x'}], -1), '');
    assert.equal(assistantPreviewAfter([{role: 'assistant', content: 'x'}], 0), ''); // 越界
});

test('截断后 summary 仍按原始 index 取值，不随 items 切片错配', () => {
    const messages = [];
    for (let i = 0; i < 5; i += 1) {
        messages.push({role: 'user', content: '第 ' + i + ' 轮'});
        messages.push({role: 'assistant', content: '回复 ' + i});
    }
    const out = buildSessionOutlineItems(messages, {max: 2});
    assert.deepEqual(out.items.map((item) => item.summary), ['回复 3', '回复 4']);
});

test('长会话滚动复用索引、按 DOM 顺序二分；重绘与切换后立即使用新索引', () => {
    const original = globalThis.requestAnimationFrame;
    let pending: FrameRequestCallback | undefined;
    globalThis.requestAnimationFrame = fn => {
        assert.equal(pending, undefined, '同一帧不得重复排队');
        pending = fn;
        return 1;
    };
    let reads = 0, probes = 0, active = -1;
    let id = 'a', scroll = 0;
    const records = Array.from({length: 400}, (_, index) => ({
        role: 'user', get content() { reads++; return '消息 ' + index; },
    }));
    const row = (idx: number, order: number) => ({
        dataset: {aiIdx: String(idx)},
        getBoundingClientRect() {
            probes++;
            return {height: 20, width: 10, bottom: (order + 1) * 20 - scroll};
        },
    });
    let rows = records.map((_, i) => row(i, i));
    const messages = {
        getBoundingClientRect: () => ({top: 0}),
        querySelectorAll: () => rows,
    } as unknown as HTMLElement;
    const ctl = createSessionOutlineController({
        el: {messages}, currentSession: () => ({id, messages: id === 'a' ? records : records.slice(0, 1)}),
        renderWindowState: () => ({start: 0, len: records.length}), renderWindows: new Map(),
        renderMessages() {}, onActiveChange: i => { active = i; },
    });
    function sync() {
        ctl.scheduleSync();
        ctl.scheduleSync();
        const fn = pending;
        pending = undefined;
        assert.ok(fn);
        fn(0);
    }
    try {
        ctl.snapshot();
        reads = 0;
        for (const index of [0, 1, 27, 290, 399]) {
            scroll = index * 20;
            probes = 0;
            sync();
            assert.equal(active, index);
            assert.ok(probes <= 9);
        }
        assert.equal(reads, 0, '滚动不应再次解析正文');
        scroll = 20;
        rows = [row(220, 0), row(82, 1), row(0, 2)];
        sync();
        assert.equal(active, 82, '重新挂载的非递增索引按 DOM 顺序判定');
        id = 'b';
        sync();
        assert.equal(active, 0, '只保留当前会话可定位的消息');
        assert.ok(reads > 0);
    } finally {
        ctl.dispose();
        if (original) globalThis.requestAnimationFrame = original;
        else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    }
});

test('跳到未挂载首轮后保持第 0 轮高亮；减少动态效果时直接居中，主动滚动即释放', () => {
    const raf = globalThis.requestAnimationFrame;
    const match = globalThis.matchMedia;
    let frame: FrameRequestCallback | undefined;
    globalThis.requestAnimationFrame = fn => {frame = fn; return 1;};
    globalThis.matchMedia = (query => ({matches: query.includes('prefers-reduced-motion')})) as typeof matchMedia;
    const host = new EventTarget();
    let active = -1, renders = 0;
    const state = {start: 5, len: 6};
    const target = {
        isConnected: true,
        getBoundingClientRect: () => ({top: 45, height: 10}),
        classList: {remove() {}, add() {}},
        scrollIntoView(args: ScrollIntoViewOptions) {
            assert.deepEqual(args, {behavior: 'instant', block: 'center'});
        },
    };
    const messages = Object.assign(host, {
        clientHeight: 100, getBoundingClientRect: () => ({top: 0}),
        querySelector: () => state.start === 0 ? target : null,
        querySelectorAll: () => [{dataset: {aiIdx: '2'}}],
    }) as unknown as HTMLElement;
    const ctl = createSessionOutlineController({
        el: {messages},
        currentSession: () => ({id: 'lazy', messages: Array(6).fill({role: 'user', content: '消息'})}),
        renderWindowState: () => state, renderWindows: new Map(),
        renderMessages() { renders++; }, onActiveChange(i) {active = i;},
    });
    try {
        ctl.snapshot();
        assert.equal(ctl.jumpTo(0), true);
        assert.equal(renders, 1);
        ctl.scheduleSync();
        frame?.(0);
        assert.equal(active, 0);
        host.dispatchEvent(new Event('wheel'));
        ctl.scheduleSync();
        frame?.(1);
        assert.equal(active, 2);
    } finally {
        ctl.dispose();
        if (raf) globalThis.requestAnimationFrame = raf;
        else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
        if (match) globalThis.matchMedia = match;
        else Reflect.deleteProperty(globalThis, 'matchMedia');
    }
});

test('长正文预览先压空白再截断，不能漏掉长空白后的字或误加省略号', () => {
    const gap = ' \t\n'.repeat(2400);
    for (const raw of [gap, '首词' + gap + '末词', '甲'.repeat(160) + gap, '甲'.repeat(160) + gap + '乙',
        '甲'.repeat(158) + gap + '末词', '开头 ' + '长文'.repeat(10000)]) {
        const normalized = raw.replace(/\s+/g, ' ').trim();
        const expected = normalized.length > 160 ? normalized.slice(0, 160) + '…' : normalized;
        assert.equal(assistantPreviewAfter([{role: 'user'}, {role: 'assistant', content: raw}], 0), expected);
    }
});
