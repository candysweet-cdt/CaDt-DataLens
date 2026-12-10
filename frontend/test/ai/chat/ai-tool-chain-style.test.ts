// 「过程步骤样式」（aiToolChainStyle: card / quote）的接线护栏。
//
// 这个开关没有任何判定逻辑，全部价值都在**接线齐全**上：设置默认值 / 存量归一 / 设置页控件 /
// 面板级 class / 分组容器 / 压平豁免名单，掉任何一处都表现为「切了没反应」或「审批卡被压扁」。
// 行为面（分组与链内挂卡）由 ai-transcript-blocks / ai-transcript-incremental 的测试覆盖，
// 这里只钉接线与样式入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ---- 设置项：默认值 + 存量归一 ----

test('设置项：默认胶囊（不改变既有观感）+ 白名单归一', () => {
    const defaults = read('src/core/format-settings.ts');
    const normalize = read('src/settings/runtime/settings-normalize.ts');
    assert.match(defaults, /aiToolChainStyle:\s*'card'/, '默认值必须是胶囊卡片');
    assert.match(normalize, /s\.aiToolChainStyle = s\.aiToolChainStyle === 'quote' \? 'quote' : 'card'/,
        '缺少存量归一：白名单外的值必须回落 card');
});

// ---- 设置页：DOM / 节点表 / 回填 / 写入 四处齐全 ----

test('设置页：控件、节点表、回填、写入四处齐全', () => {
    const html = read('index.html');
    const refs = read('src/ai/panel/ai-dom-refs.ts');
    const dialog = read('src/ai/settings/ai-settings-dialog.ts');
    assert.match(html, /id="ai-opt-tool-chain-style"/, '设置页缺少样式下拉');
    assert.match(html, /<option value="quote">/, '下拉缺少「引用块」选项');
    assert.match(refs, /toolChainStyle:\s*document\.getElementById\('ai-opt-tool-chain-style'\)/, 'opt 表缺条目');
    assert.match(dialog, /opt\.toolChainStyle\.value = settings\.aiToolChainStyle === 'quote' \? 'quote' : 'card'/, '缺回填');
    assert.match(dialog, /opt\.toolChainStyle\.addEventListener\('change'/, '缺写入');
});

// ---- 面板级 class：样式唯一入口 ----

test('面板级 class：applyPanelSettings 按设置切 ai-tool-chain-quote', () => {
    const panel = read('src/ai/ai-panel.ts');
    assert.match(panel, /classList\.toggle\('ai-tool-chain-quote', settings\.aiToolChainStyle === 'quote'\)/,
        '面板未按设置切引用块 class（样式会全部失效）');
    assert.match(panel, /view:\s*\{isOpen, renderMessages, saveSettings, applyPanelSettings\}/,
        '菜单域拿不到 applyPanelSettings，菜单里切换不会立即生效');
});

// ---- 菜单入口：二级菜单两项 + 真的写设置并落地 ----

test('更多菜单：显示方式 → 过程步骤样式，两项都绑 checked', () => {
    const menus = read('src/ai/settings/ai-settings-menus.ts');
    assert.match(menus, /label:\s*'过程步骤样式',\s*icon:\s*'list',\s*submenu:/, '缺少「过程步骤样式」二级菜单');
    assert.match(menus, /label:\s*'胶囊卡片（每步一张）',\s*checked:\s*settings\.aiToolChainStyle !== 'quote'/,
        '胶囊项 checked 未绑定当前值');
    assert.match(menus, /label:\s*'引用块（一行一步）',\s*checked:\s*settings\.aiToolChainStyle === 'quote'/,
        '引用块项 checked 未绑定当前值');
    assert.match(menus, /function setToolChainStyle\(style: string\)[\s\S]{0,200}saveSettings\(\)[\s\S]{0,80}deps\.view\.applyPanelSettings\(\)/,
        '菜单切换未保存或未落地面板 class');
});

// ---- 样式：分组容器 + 压平规则 + 豁免 ----

test('样式：.ai-chain 基础分组 + 引用块的竖线与无壳行', () => {
    const css = read('src/styles/ai.css');
    // 胶囊样式下分组容器必须保持 8px 行距（与分组前的 body gap 一致，视觉零变化）
    assert.match(css, /\.ai-chain \{ display: flex; flex-direction: column; gap: 8px; min-width: 0; \}/,
        '缺少 .ai-chain 基础分组（胶囊样式行距会变）');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \{[\s\S]{0,120}border-left: 2px solid var\(--ai-card-line\)/,
        '引用块缺少左侧竖线');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row \{[\s\S]{0,140}border: 0;[\s\S]{0,60}background: none;/,
        '引用块未去掉行卡片的壳（且必须限定在链内，链外的工具卡不压平）');
    // 展开详情要缩进挂到行下，而不是继续当卡片正文
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row \.ai-tool-body \{[\s\S]{0,80}margin: 2px 0 6px 14px/,
        '展开详情未缩进到行下');
});

// ---- 豁免名单：带交互 / 缩略图的卡保持胶囊 ----

test('豁免：审批 / Env / 子代理 / 生成卡不带 chain-row', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards,
        /if \(!approval && !envAsk && message\.name !== 'spawn_agent' && !message\.gen\) card\.classList\.add\('chain-row'\)/,
        'chain-row 的豁免条件被改动：审批 / Env / 子代理 / 生成卡会被压平成一行');
});

// ---- 分组口径：提问卡不进链 ----

test('分组：连续工具消息进 .ai-chain，提问卡与中间回复留在链外', () => {
    const blocks = read('src/ai/chat/ai-transcript-blocks.ts');
    assert.match(blocks, /const chainable = item\.message\.role === 'tool' && !item\.message\.ask;/,
        '分组口径被改动：提问卡会被裹进竖线');
    assert.match(blocks, /chain\.className = 'ai-chain';/, '缺少步骤链容器');
});
