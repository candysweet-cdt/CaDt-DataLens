// 禁用配图（聊天会话的禁用档）的渲染接线：应用能保证的部分在渲染层，这里钉住两段接线。
//
//   ① ai-tool-cards 的主回答渲染：visualDisabled(session) → renderMarkdown 的 opts.visualOff；
//      归属键里带 visual，切换档位后消息必须重画（否则内容没变会被跳过，卡片 ↔ 源码不切换）。
//   ② shell/ai-panel-deps 的包装：opts.visualOff → aiWidgets=false（不生成可视化占位），
//      但表格复制按钮照常——思考链用的 widgets=false 会连表格复制一起关，两者不是一回事。
//
// ② 的工厂要 DOM（取 #ai-panel 节点），node 里构造不出来，故按仓库惯例做源码切片断言；
// ① 的行为由 test/ai/tools/ai-tool-cards.test.ts 的真实 DOM 用例覆盖，这里只钉归属键那一段。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = (rel: string) => readFileSync(new URL('../../../' + rel, import.meta.url), 'utf8');

test('禁用配图的渲染接线：visualOff 译成「不出卡片」，表格复制不受影响', () => {
    const deps = read('src/shell/ai-panel-deps.ts');
    assert.match(deps, /aiWidgets: \(opts && \(opts\.widgets === false \|\| opts\.visualOff === true\)\) \? false : host\.settings\.aiInlineWidgets !== false/,
        'visualOff 与思考链的 widgets=false 走同一个「不出卡片」开关');
    assert.match(deps, /aiTableCopy: !\(opts && opts\.widgets === false\)/,
        '表格复制只跟思考链走：禁用配图不该顺手把表格复制按钮也关掉');
});

test('禁用配图的渲染接线：归属键带 visual，主回答渲染三个分支都透传 visualOff', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    const ownerAt = cards.indexOf('function answerOwner(message: any, options: any) {');
    assert.ok(ownerAt >= 0, '找不到 answerOwner（改名了？同步本测试）');
    const owner = cards.slice(ownerAt, cards.indexOf('function updateAssistantElement', ownerAt));
    assert.match(owner, /visual: !visualDisabled\(session\)/, '归属键要带 visual：切换档位后消息才会重画');

    const updateAt = cards.indexOf('function updateAssistantElement(');
    assert.ok(updateAt >= 0);
    // 切到下一个同级函数为止（函数很长，固定长度切不到渲染那一段）
    const update = cards.slice(updateAt, cards.indexOf('\n    function ', updateAt + 10));
    assert.match(update, /const visualOff = visualDisabled\(options\?\.session \|\| currentSession\?\.\(\)\);/,
        '按正在渲染的这条消息所属的会话判定');
    for (const branch of ['withVisual({deferCodeHighlight: true})', 'withVisual({highlightCache})', 'visualOff ? {visualOff: true} : undefined']) {
        assert.ok(update.includes(branch), '主回答渲染有分支漏传 visualOff：' + branch);
    }
});
