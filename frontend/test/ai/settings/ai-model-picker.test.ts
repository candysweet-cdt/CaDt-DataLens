// 模型选择器布局护栏：设置齿轮必须是搜索框「外面」的独立按钮，不是框内图标。
// 用户反馈：齿轮放在搜索框里会被误读成搜索选项，应作为独立动作入口与搜索框并排。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../../_helpers/css.ts';

const js = readFileSync(new URL('../../../src/ai/settings/ai-model-picker.ts', import.meta.url), 'utf8');
const css = readAllStyles();

test('设置齿轮挂在 topRow 上，与 searchWrap 平级而非塞在搜索框内', () => {
    assert.match(js, /topRow\.append\(searchWrap, settingsBtn\)/, '齿轮应与搜索框并排在 topRow');
    assert.match(js, /searchWrap\.append\(searchIco, search\)/, 'searchWrap 里只能有放大镜 + 输入框');
    assert.doesNotMatch(js, /searchWrap\.append\([^)]*settingsBtn/, '齿轮不能再塞回 searchWrap');
    assert.match(js, /picker\.append\(topRow, listBox, limitRow\)/);
});

test('齿轮按钮有独立描边尺寸，与搜索框视觉分层', () => {
    const block = css.match(/\.ai-model-picker-settings \{([^}]*)\}/s);
    assert.ok(block, '缺少 .ai-model-picker-settings 规则');
    assert.match(block[1], /border:\s*1px solid var\(--border\)/, '齿轮要有独立描边');
    assert.match(block[1], /width:\s*32px/, '与搜索框同高的独立按钮');
    assert.match(css, /\.ai-model-picker-toprow \{[^}]*display:\s*flex/s, '搜索行是 flex 并排容器');
});

test('备注：进搜索 + 有备注才渲染行内小字节点', () => {
    // 备注进搜索 haystack（用户可用记号搜模型）
    assert.match(js, /entry\.note \|\| ''/, '搜索 haystack 要拼上 entry.note');
    // 有备注才 append note 节点，没有就保持原四件套（name/effort/win/check）
    assert.match(js, /note \? \[name, note, effort, win, check\] : \[name, effort, win, check\]/,
        '有备注才在模型名后插 note 小字');
    assert.match(css, /\.ai-model-picker-note \{[^}]*font-size:\s*var\(--fs-11\)/s, '备注是小字档');
});

test('上下文胶囊展开段落选会话上下文；底部常驻段落改思考强度', () => {
    // 行内上下文徽标是可点胶囊，点击展开上下文档位条
    assert.match(js, /ai-model-picker-ctx/, '上下文徽标应是可点胶囊');
    assert.match(js, /toggleContextQuickBar/, '点击上下文胶囊展开/收起档位条');
    assert.match(js, /ariaLabel: '上下文上限'/, '上下文档位条的语义标签');
    assert.match(js, /applyCtxLimit\(Number\(value\) \|\| 0\)/, '选档写回会话上下文上限');
    // 底部原上下文滑杆位置改为「思考强度」分段
    assert.doesNotMatch(js, /type: 'range'/, '底部不再使用滑杆');
    assert.match(js, /ariaLabel: '思考强度'/, '底部分段是思考强度');
    assert.match(js, /label\.textContent = '思考强度'/, '底部带思考强度标签');
    assert.match(js, /setReasoningLevelFor\(profile, entry, value\)/, '底部分段写回当前模型思考档位');
    // 思考强度徽标不再是点击入口（段位条已专用于上下文）
    assert.doesNotMatch(js, /effort\.addEventListener\('click'/, '强度徽标只做展示');
});
