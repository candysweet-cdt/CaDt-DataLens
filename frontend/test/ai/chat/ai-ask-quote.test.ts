// ai-ask-quote.test.ts：引用块样式下已结算「AI 提问」收成一步的投影 + 渲染接线 + CSS 护栏。
//
// 纯函数（尾部摘要）直接测行为；renderAskCard 用极简 DOM 桩真的跑一遍（默认收起 / 点开 /
// 记住了 / pending 整卡不折）；CSS 与源码钉关键规则，防止退回「整卡常显」或误伤胶囊样式。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {askQuoteFirstQuestion, askQuoteTail, askQuoteTitle} from '../../../src/ai/chat/ai-ask-quote.ts';
import {createAIToolCards} from '../../../src/ai/tools/ai-tool-cards.ts';

const root = new URL('../../../', import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), 'utf8');
const cardsSrc = read('src/ai/tools/ai-tool-cards.ts');
const css = read('src/styles/ai.css');

// ── 纯函数：收起行投影 ─────────────────────────────────────────────────────────

const singleAsk = (state: string, answers: any[] = [], extra: any = {}) => ({
    questions: [{id: 'q1', question: '发布怎么补救?', options: [{label: '重写 v0.2.0'}], multiSelect: false, allowCustom: true}],
    answers,
    state,
    source: '',
    ...extra,
});

test('askQuoteTitle / askQuoteFirstQuestion：单题与多题', () => {
    assert.equal(askQuoteTitle(singleAsk('answered')), 'AI 提问');
    assert.equal(askQuoteTitle({questions: [{id: 'a', question: 'A?'}, {id: 'b', question: 'B?'}, {id: 'c', question: 'C?'}]}), 'AI 提问 · 3 个问题');
    assert.equal(askQuoteTitle(null), 'AI 提问');
    assert.equal(askQuoteFirstQuestion(singleAsk('answered')), '发布怎么补救?');
    assert.equal(askQuoteFirstQuestion({questions: [{id: 'a', question: '  '}, {id: 'b', question: 'B?'}]}), '  ');
    assert.equal(askQuoteFirstQuestion(null), '');
});

test('askQuoteTail：已答单题给出「选择：」/「补充：」，标签与值分开', () => {
    assert.deepEqual(askQuoteTail(singleAsk('answered', [{id: 'q1', selected: ['重写 v0.2.0'], custom: ''}])),
        {prefix: '选择：', value: '重写 v0.2.0', tone: 'answer'});
    assert.deepEqual(askQuoteTail(singleAsk('answered', [{id: 'q1', selected: [], custom: ' 先发 rc 再补 '}])),
        {prefix: '补充：', value: '先发 rc 再补', tone: 'answer'});
    assert.deepEqual(askQuoteTail(singleAsk('answered', [{id: 'q1', selected: ['A', 'B'], custom: '另写说明'}])),
        {prefix: '选择：', value: 'A、B；补充：另写说明', tone: 'answer'});
    // 已答但一条答案都没有（历史 / 异常数据）：收成中性状态，不伪装成答案
    assert.deepEqual(askQuoteTail(singleAsk('answered', [{id: 'q1', selected: [], custom: ''}])),
        {prefix: '', value: '未回答', tone: 'state'});
    assert.deepEqual(askQuoteTail(singleAsk('answered', [])),
        {prefix: '', value: '未回答', tone: 'state'});
});

test('askQuoteTail：多题只报已答题数（全部答完说 N 题已答，部分答完说 M/N）', () => {
    const questions = [{id: 'q1', question: '一?'}, {id: 'q2', question: '二?'}, {id: 'q3', question: '三?'}];
    const all = [
        {id: 'q1', selected: ['A'], custom: ''},
        {id: 'q2', selected: [], custom: '自己写'},
        {id: 'q3', selected: ['B'], custom: ''},
    ];
    assert.deepEqual(askQuoteTail({questions, answers: all, state: 'answered'}),
        {prefix: '', value: '3 题已答', tone: 'state'});
    assert.deepEqual(askQuoteTail({questions, answers: all.slice(0, 2), state: 'answered'}),
        {prefix: '', value: '已答 2/3 题', tone: 'state'});
});

test('askQuoteTail：跳过 / 取消 / 过期走中性结局；超时系列用警示语气写去向', () => {
    assert.deepEqual(askQuoteTail(singleAsk('skipped')), {prefix: '', value: '已跳过', tone: 'state'});
    assert.deepEqual(askQuoteTail(singleAsk('cancelled')), {prefix: '', value: '已取消', tone: 'state'});
    assert.deepEqual(askQuoteTail(singleAsk('expired')), {prefix: '', value: '已过期', tone: 'state'});
    assert.deepEqual(askQuoteTail(singleAsk('timeout', [], {source: 'timeout_recommended'})),
        {prefix: '', value: '已超时 · 自动采用推荐项', tone: 'warn'});
    assert.deepEqual(askQuoteTail(singleAsk('timeout', [], {source: 'timeout_ai'})),
        {prefix: '', value: '已超时 · 交给 AI 决定', tone: 'warn'});
    assert.deepEqual(askQuoteTail(singleAsk('timeout_abort')),
        {prefix: '', value: '已超时 · 已停止本轮', tone: 'warn'});
    assert.deepEqual(askQuoteTail(singleAsk('pending')), {prefix: '', value: '', tone: 'state'});
    assert.deepEqual(askQuoteTail(null), {prefix: '', value: '', tone: 'state'});
});

// ── 渲染：DOM 桩真跑 renderAskCard ─────────────────────────────────────────────

/** 只够 renderAskCard 用的 DOM 桩（classList / 属性 / 事件 / 子节点查找）。 */
function makeEl(tag: string) {
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(e?: any) => void>>();
    const attrs: Record<string, string> = {};
    const el: any = {
        tagName: String(tag || '').toUpperCase(),
        type: '',
        innerHTML: '',
        textContent: '',
        children: [] as any[],
        get className() { return [...classes].join(' '); },
        set className(value: string) {
            classes.clear();
            for (const c of String(value || '').split(/\s+/)) if (c) classes.add(c);
        },
        classList: {
            add(...list: string[]) { for (const c of list) classes.add(c); },
            remove(...list: string[]) { for (const c of list) classes.delete(c); },
            contains(c: string) { return classes.has(c); },
            toggle(c: string, force?: boolean) {
                const on = force === undefined ? !classes.has(c) : !!force;
                if (on) classes.add(c); else classes.delete(c);
                return on;
            },
        },
        setAttribute(name: string, value: unknown) { attrs[name] = String(value); },
        getAttribute(name: string) { return attrs[name]; },
        addEventListener(type: string, fn: (e?: any) => void) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type)!.push(fn);
        },
        append(...kids: any[]) { for (const kid of kids) el.children.push(kid); },
        appendChild(kid: any) { el.children.push(kid); return kid; },
        click() { for (const fn of listeners.get('click') || []) fn({}); },
        find(cls: string) {
            const stack = [...el.children];
            while (stack.length) {
                const cur = stack.shift();
                if (cur && typeof cur.className === 'string' && cur.className.split(/\s+/).includes(cls)) return cur;
                if (cur && Array.isArray(cur.children)) stack.push(...cur.children);
            }
            return null;
        },
    };
    return el;
}

(globalThis as any).document = {createElement: (tag: string) => makeEl(tag)};

/** 每个用例一份新的卡渲染模块（askFoldState 是模块内 Map，互不串味）。 */
function makeCards() {
    const ctx: any = {settings: {aiToolChainStyle: 'quote'}};
    return createAIToolCards(ctx);
}

const askMessage = (ask: any, toolCallId = 'call_ask_1') => ({
    role: 'tool', name: 'ask_user', toolCallId, status: 'done', ask,
});

const ANSWERED = singleAsk('answered', [{id: 'q1', selected: ['重写 v0.2.0'], custom: ''}]);

test('renderAskCard：已答提问默认收起成一行（问题 + 选择：…），且整卡正文原样留在 .ai-ask-body', () => {
    const mod = makeCards();
    const host = makeEl('div');
    mod.renderAskCard(host, askMessage(ANSWERED));
    const card = host.children[0];
    assert.match(card.className, /ai-ask-card answered/);
    assert.equal(card.classList.contains('quote-collapsed'), true, '已结算提问默认应收起');
    const row = card.find('ai-ask-quote-head');
    assert.ok(row, '缺少收起行');
    assert.equal(row.tagName, 'BUTTON', '整行应是原生 button（键盘 Enter / 空格可达）');
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    assert.equal(card.find('ai-ask-quote-label').textContent, 'AI 提问');
    assert.equal(card.find('ai-ask-quote-q').textContent, '发布怎么补救?');
    const tail = card.find('ai-ask-quote-tail');
    assert.equal(tail.find('k').textContent, '选择：');
    assert.equal(tail.find('v').textContent, '重写 v0.2.0');
    assert.equal(tail.classList.contains('is-state'), false);
    assert.equal(tail.classList.contains('is-warn'), false);
    // 原卡片正文包进 .ai-ask-body（胶囊样式下照旧显示；引用块样式下作展开详情）
    const body = card.find('ai-ask-body');
    assert.ok(body, '缺少 .ai-ask-body 包裹');
    assert.equal(body.find('ai-ask-question').textContent, '发布怎么补救?');
    assert.equal(body.find('ai-ask-answer').textContent, '选择：重写 v0.2.0');
    assert.ok(card.find('ai-ask-head'), '原卡头仍保留（胶囊样式用）');
});

test('renderAskCard：点行开合；手动展开 / 收起按 toolCallId 记住，重渲染不回弹', () => {
    const mod = makeCards();
    const host = makeEl('div');
    mod.renderAskCard(host, askMessage(ANSWERED));
    const row = host.children[0].find('ai-ask-quote-head');
    row.click();
    assert.equal(host.children[0].classList.contains('quote-collapsed'), false);
    assert.equal(row.getAttribute('aria-expanded'), 'true');
    // 同一 toolCallId 重渲染：仍展开
    const again = makeEl('div');
    mod.renderAskCard(again, askMessage(ANSWERED));
    const card2 = again.children[0];
    assert.equal(card2.classList.contains('quote-collapsed'), false, '手动展开应在重渲染后保留');
    assert.equal(card2.find('ai-ask-quote-head').getAttribute('aria-expanded'), 'true');
    // 再点收起 → 之后重渲染也保持收起
    card2.find('ai-ask-quote-head').click();
    assert.equal(card2.classList.contains('quote-collapsed'), true);
    const third = makeEl('div');
    mod.renderAskCard(third, askMessage(ANSWERED));
    assert.equal(third.children[0].classList.contains('quote-collapsed'), true, '手动收起同样记住');
    // 另一条提问（不同 toolCallId）仍是默认收起，不被上一条的记忆带跑
    const other = makeEl('div');
    mod.renderAskCard(other, askMessage(ANSWERED, 'call_ask_2'));
    assert.equal(other.children[0].classList.contains('quote-collapsed'), true);
});

test('renderAskCard：待回答保持整卡，不生成收起行、不折', () => {
    const mod = makeCards();
    const host = makeEl('div');
    mod.renderAskCard(host, askMessage(singleAsk('pending', [{id: 'q1', selected: [], custom: ''}])));
    const card = host.children[0];
    assert.match(card.className, /ai-ask-card pending/);
    assert.equal(card.classList.contains('quote-collapsed'), false);
    assert.equal(card.find('ai-ask-quote-head'), null, '待回答不该有收起行');
    assert.equal(card.children.length, 2, '只有卡头 + 等待占位');
    assert.equal(card.children[1].textContent, '等待在底部输入框回答…');
});

test('renderAskCard：多题 / 跳过 / 超时尾部摘要与语气类', () => {
    const mod = makeCards();
    const questions = [{id: 'q1', question: '一?'}, {id: 'q2', question: '二?'}];
    const multi = {questions, answers: [
        {id: 'q1', selected: ['A'], custom: ''},
        {id: 'q2', selected: ['B'], custom: ''},
    ], state: 'answered'};
    const host = makeEl('div');
    mod.renderAskCard(host, askMessage(multi, 'call_multi'));
    const multiTail = host.children[0].find('ai-ask-quote-tail');
    assert.equal(multiTail.find('v').textContent, '2 题已答');
    assert.equal(multiTail.classList.contains('is-state'), true);
    assert.equal(host.children[0].find('ai-ask-quote-label').textContent, 'AI 提问 · 2 个问题');

    const skipped = makeEl('div');
    mod.renderAskCard(skipped, askMessage(singleAsk('skipped'), 'call_skip'));
    assert.equal(skipped.children[0].find('ai-ask-quote-tail').find('v').textContent, '已跳过');

    const timeout = makeEl('div');
    mod.renderAskCard(timeout, askMessage(singleAsk('timeout', [], {source: 'timeout_recommended'}), 'call_timeout'));
    const warnTail = timeout.children[0].find('ai-ask-quote-tail');
    assert.equal(warnTail.find('v').textContent, '已超时 · 自动采用推荐项');
    assert.equal(warnTail.classList.contains('is-warn'), true);
});

// ── 源码 / CSS 护栏 ───────────────────────────────────────────────────────────

test('源码：已结算才建收起行（pending 提前返回），默认收起 + 按 toolCallId 记忆 + aria-expanded', () => {
    const pendingIdx = cardsSrc.indexOf("if (ask.state === 'pending') {");
    const headIdx = cardsSrc.indexOf("className: 'ai-ask-quote-head'");
    assert.ok(pendingIdx > 0 && headIdx > pendingIdx, 'pending 分支必须在收起行之前提前返回（待回答保持整卡）');
    assert.match(cardsSrc, /const quoteHead = createButton\(\{label: askQuoteTitle\(ask\), appearance: 'plain', className: 'ai-ask-quote-head'\}\);/,
        '收起行应是原生 button（走 core/ui/public.ts 的 createButton，别手搓裸 button）');
    assert.match(cardsSrc, /card\.classList\.toggle\('quote-collapsed', storedFold !== undefined \? storedFold : true\);/,
        '收起行默认应收起，并尊重手动记忆');
    assert.match(cardsSrc, /if \(foldKey\) askFoldState\.set\(foldKey, card\.classList\.contains\('quote-collapsed'\)\);/,
        '手动开合未按 toolCallId 记住');
    assert.match(cardsSrc, /quoteHead\.setAttribute\('aria-expanded', String\(!card\.classList\.contains\('quote-collapsed'\)\)\);/,
        '缺少 aria-expanded 同步');
    assert.match(cardsSrc, /const askFoldState = new Map\(\);/, '缺少提问卡开合记忆表');
});

test('CSS：胶囊样式不受影响（收起行默认隐藏），引用块样式去壳成竖线一步', () => {
    assert.match(css, /\.ai-ask-quote-head \{ display: none; \}/, '收起行在胶囊样式下必须隐藏');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-ask-card:not\(\.pending\) \{[\s\S]{0,220}border: 0;[\s\S]{0,80}border-left: 2px solid var\(--ai-card-line\);[\s\S]{0,80}background: none;/,
        '引用块样式下已结算提问卡未去壳成竖线一步（且必须排除 .pending 整卡）');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-ask-card:not\(\.pending\) > \.ai-ask-quote-head \{[\s\S]{0,260}display: flex;[\s\S]{0,260}min-height: 27px;[\s\S]{0,120}padding: 3px 6px;[\s\S]{0,260}font-size: var\(--fs-12\);/,
        '收起行未对齐工具行 / 思考行几何（27px、3px 6px、12px 字）');
    assert.match(css, /\.ai-tool-chain-quote \.ai-ask-card:not\(\.pending\) > \.ai-ask-head \{ display: none; \}/,
        '引用块样式下原整卡头部未隐藏');
    assert.match(css, /\.ai-ask-quote-head:hover \{ color: var\(--text\); \}/, '悬停应只提亮文字');
    assert.doesNotMatch(css, /\.ai-ask-quote-head:hover \{[^}]*background/, '引用块行悬停不应铺底色');
});

test('CSS：箭头悬停 / 展开才显、展开藏尾部摘要、详情同款缩进浅底块', () => {
    assert.match(css, /\.ai-ask-quote-chev \{[\s\S]{0,220}visibility: hidden;[\s\S]{0,120}transform: rotate\(-90deg\);/, '收起时箭头应隐藏并指向右');
    assert.match(css, /\.ai-ask-quote-head:hover \.ai-ask-quote-chev,\s*\n?\s*\.ai-ask-quote-head:focus-visible \.ai-ask-quote-chev,/, '悬停 / 聚焦应显出箭头');
    assert.match(css, /\.ai-ask-card:not\(\.quote-collapsed\) > \.ai-ask-quote-head \.ai-ask-quote-chev \{ visibility: visible; \}/, '展开时箭头应常显');
    assert.match(css, /\.ai-ask-card:not\(\.quote-collapsed\) > \.ai-ask-quote-head \.ai-ask-quote-chev \{ transform: none; \}/, '展开时箭头应朝下');
    assert.match(css, /\.ai-ask-card:not\(\.quote-collapsed\) > \.ai-ask-quote-head \.ai-ask-quote-tail \{ display: none; \}/, '展开时尾部摘要应让位');
    assert.match(css, /\.ai-tool-chain-quote \.ai-ask-card\.quote-collapsed > \.ai-ask-body \{ display: none; \}/, '收起时应隐藏正文');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-ask-card:not\(\.pending\) > \.ai-ask-body \{[\s\S]{0,180}margin: 2px 6px 4px 14px;[\s\S]{0,80}padding: 7px 10px;[\s\S]{0,60}border-radius: var\(--r-sm\);[\s\S]{0,120}background: color-mix\(in srgb, var\(--muted\) 7%, transparent\);/,
        '展开详情未对齐工具行 / 思考行详情块（14px 缩进、7px 10px、浅底、6px 圆角）');
    assert.match(css, /\.ai-ask-quote-tail\.is-warn,\s*\n?\s*\.ai-ask-quote-tail\.is-warn \.v \{ color: var\(--warn\); \}/, '超时去向应使用警示色');
    assert.match(css, /\.ai-ask-quote-tail\.is-state \.v \{ color: inherit; \}/, '中性结局应跟随行灰字');
    assert.match(css, /\.ai-ask-quote-tail \{[\s\S]{0,140}flex: 0 0 auto;[\s\S]{0,80}max-width: 50%;/, '答案摘要不应被问题挤扁（定宽基准 + 上限 50%）');
    assert.match(css, /\.ai-ask-quote-q \{[\s\S]{0,120}flex: 0 1 auto;[\s\S]{0,160}text-overflow: ellipsis;/, '问题应单行截断让位');
});
