// 「过程步骤样式」（aiToolChainStyle: card / quote）的接线护栏。
//
// 除活动摘要、状态和脱敏标题的行为测试，还要钉住设置接线：设置默认值 / 存量归一 / 设置页控件 /
// 面板级 class / 分组容器 / 压平豁免名单，掉任何一处都表现为「切了没反应」或「审批卡被压扁」。
// 行为面（分组与链内挂卡）由 ai-transcript-blocks / ai-transcript-incremental 的测试覆盖，
// 以下同时测试流式、回放共用的摘要投影。
import test from 'node:test';
import {hasSensitiveStepArgs, quoteStepOutcome, quoteStepPrimary, quoteStepSummary} from '../../../src/ai/chat/ai-step-trace.ts';
import {aiThinkTickerText} from '../../../src/ai/panel/pure-format.ts';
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
    assert.match(read('src/ai/settings/ai-chat-display-bindings.ts'), /select\(opt\.toolChainStyle,/, '缺写入');
});

// ---- 面板级 class：样式唯一入口 ----

test('面板级 class：applyPanelSettings 按设置切 ai-tool-chain-quote', () => {
    const panel = read('src/ai/ai-panel.ts');
    assert.match(panel, /createAISettingsDisplay\(\{/);
    assert.match(read('src/ai/settings/ai-settings-display.ts'), /classList\.toggle\('ai-tool-chain-quote', settings\.aiToolChainStyle === 'quote'\)/,
        '面板未按设置切引用块 class（样式会全部失效）');
    assert.match(panel, /view:\s*\{isOpen, renderMessages, saveSettings, applyPanelSettings\}/,
        '菜单域拿不到 applyPanelSettings，菜单里切换不会立即生效');
});

// ---- 菜单入口：二级菜单两项 + 真的写设置并落地 ----

test('更多菜单：显示方式 → 过程步骤样式，两项都绑 checked', () => {
    const menus = read('src/ai/settings/ai-settings-menus.ts');
    assert.match(menus, /label:\s*'过程步骤样式',\s*icon:\s*'list',\s*submenu:/, '缺少「过程步骤样式」二级菜单');
    assert.match(menus, /label:\s*'胶囊卡片',\s*checked:\s*settings\.aiToolChainStyle !== 'quote'/,
        '胶囊项 checked 未绑定当前值');
    assert.match(menus, /label:\s*'引用块',\s*checked:\s*settings\.aiToolChainStyle === 'quote'/,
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
    // 思考也是一步：与工具行同款去壳 + 详情缩进（作者 2026-12-12 反馈：思考不能还是胶囊）
    assert.match(css, /\.ai-tool-chain-quote \.ai-think \{[\s\S]{0,140}border: 0;[\s\S]{0,120}background: none;/,
        '引用块未去掉思考块的壳');
    assert.match(css, /\.ai-tool-chain-quote \.ai-think-body \{[\s\S]{0,80}margin: 2px 0 6px 14px/,
        '思考详情未缩进挂到行下');
    // 链内的助手项只是思考的宿主：信息行与空正文容器都不该占位
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-msg\.assistant > \.ai-msg-meta \{ display: none; \}/,
        '链内助手项的信息行未隐藏（竖线里会多出一行「甜澄 模型 时间」）');
});

// ---- 豁免名单：带交互 / 缩略图的卡保持胶囊 ----

test('豁免：只有待处理审批 / Env + 子代理 / 生成卡不带 chain-row', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    // 已处理的写 / 改 / 删卡必须压平：approval 对象在执行后仍在消息上，
    // 按「有 approval 就不压平」判会让每一次写文件都永远是一张胶囊卡。
    assert.match(cards,
        /if \(!approvalPending && !envPending && message\.name !== 'spawn_agent' && !message\.gen\) card\.classList\.add\('chain-row'\)/,
        'chain-row 的豁免条件被改动：待处理审批 / 子代理 / 生成卡会被压平成一行');
    assert.match(cards, /const approvalPending = !!\(approval && approval\.state === 'pending'\);/,
        '待处理审批的判定缺失：已执行的写卡会留在胶囊外观里');
    assert.match(cards, /const envPending = !!\(envAsk && envAsk\.state === 'pending'\);/,
        'Env 询问的判定缺失');
});

test('行内细节：箭头只在悬停时出现且跟在文字后，成功行不印状态字', () => {
    const css = read('src/styles/ai.css');
    // 箭头：默认隐藏 + order 挪到文本之后（visibility 保留占位，悬停时行内文字不左右跳）
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row \.ai-tool-chev,\s*\n?\s*\.ai-tool-chain-quote \.ai-chain \.ai-think-chev \{ order: 9; visibility: hidden; \}/,
        '箭头未改成「悬停才出现 + 排在文字之后」');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row \.ai-tool-head:hover \.ai-tool-chev,/, '工具行悬停时箭头未显出');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-think-head:hover \.ai-think-chev \{ visibility: visible; \}/, '思考行悬停时箭头未显出');
    // 状态字：成功收尾的行不显示（完成 / 已应用 / 0.48 s 已执行），但中断行必须保留（结果未知要看得见）
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row\.done:not\(\.interrupted\) \.ai-tool-state,/,
        '成功行未隐藏状态字');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row\.done:not\(\.interrupted\) \.ai-tool-stat\.duration \{ display: none; \}/,
        '成功行未隐藏耗时徽标');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row \.ai-tool-state \{ order: 10; \}/,
        '状态字未固定在最右（非成功行的箭头会被挤到状态字之后）');
});

// ---- 引用块流式思考：等待占位不进引用块 + 单行跑马灯 ----

test('等待模型响应占位：未收到思考 token 时在引用块下隐藏（交给底部流式状态条）', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards, /think\.classList\.toggle\('ai-step-waiting', !message\.reasoning\)/,
        '等待占位判定没覆盖所有无思考的流式占位（引用块里会露出一行「等待模型响应…」）');
    const css = read('src/styles/ai.css');
    assert.match(css, /\.ai-tool-chain-quote \.ai-think\.ai-step-waiting,/, '引用块下未隐藏等待占位行');
});

test('引用块流式思考：只占一行，思考文本在行内向右滚（跑马灯），点击才展开', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards, /ticker\.className = 'ai-think-ticker'/, '思考行缺少跑马灯容器');
    assert.match(cards, /track\.className = 'ai-think-ticker-track'/, '思考行缺少跑马灯轨道');
    assert.match(cards, /aiThinkTickerText\(message\.reasoning\)/, '跑马灯文本未按思考内容更新');
    const css = read('src/styles/ai.css');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-think\.thinking:not\(\.ai-step-answered\) \.ai-think-ticker \{ display: block; \}/,
        '跑马灯应在引用块流式思考时显示（默认收起才看得见）');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-think\.thinking:not\(\.ai-step-answered\):not\(\.collapsed\) \.ai-think-ticker \{ display: none; \}/,
        '点开看正文后跑马灯应隐藏');
    // 折叠体外的最终回答思考不画独立竖线（否则引用块下方多出第三截断线）
    assert.match(css, /\.ai-tool-chain-quote \.ai-msg\.assistant:not\(\.ai-chain > \.assistant\) > \.ai-think \{\s*padding: 0;\s*margin: 0 0 0 9px;\s*border: 0;\s*\}/,
        '最终回答的思考卡仍画独立竖线，引用块会断裂');
    assert.match(css, /@keyframes ai-think-ticker-run \{\s*from \{ transform: translateX\(-50%\); \}\s*to \{ transform: translateX\(0\); \}/,
        '跑马灯应向右滚（作者口径：一直右滚）');
    assert.match(css, /\.ai-quote-summary, \.ai-step-quote-only, \.ai-quote-think-label, \.ai-think-ticker \{ display: none; \}/,
        '跑马灯默认隐藏（胶囊样式不出现）');
});

test('跑马灯文本：压成单行，只保留最新一截', () => {
    assert.equal(aiThinkTickerText(''), '');
    assert.equal(aiThinkTickerText(undefined), '');
    assert.equal(aiThinkTickerText('  a\nb\t c  '), 'a b c');
    const out = aiThinkTickerText('x'.repeat(300) + '尾部');
    assert.equal(out.startsWith('…'), true);
    assert.equal(out.endsWith('尾部'), true);
    assert.equal(out.length <= 181, true);
});

// ---- 分组口径：步骤进链，叙述与提问卡不进 ----

test('分组：工具与思考进 .ai-chain，中间回复与提问卡留在链外', () => {
    const blocks = read('src/ai/chat/ai-transcript-blocks.ts');
    assert.match(blocks, /export function processItemKind\(message: any\)/, '缺少过程项分类纯函数');
    assert.match(blocks, /if \(kind === 'prose'\) chain = null;/, '分组口径被改动：叙述 / 提问卡不再切断链条');
    assert.match(blocks, /kind === 'step' \? ensureChain\(\) : processBody/, '步骤未落进步骤链');
    // 最终回答的思考也算一步，必须挂进链里
    assert.match(blocks, /ensureChain\(\)\.appendChild\(deps\.blocks\.thinking\(/,
        '最终回答的思考块没挂进步骤链（会在竖线旁留一张孤卡）');
});

test('引用块状态：传输结束并不等于执行成功；审批、取消、后台、退出码分别呈现', () => {
    const state = (extra) => quoteStepOutcome({status: 'done', ...extra}, '完成');
    assert.deepEqual(state({}), {tone: 'done', label: '完成'});
    assert.deepEqual(state({approval: {state: 'denied'}}), {tone: 'attention', label: '已拒绝'});
    assert.equal(state({approval: {state: 'pending'}}).label, '等待审批');
    assert.equal(state({envAsk: {state: 'pending'}}).label, '等待确认');
    assert.equal(state({approval: {state: 'cancelled'}}).label, '已取消');
    assert.equal(state({activityStatus: 'denied'}).label, '已拒绝');
    assert.equal(state({agent: {state: 'running'}}).tone, 'running');
    assert.equal(state({gen: {status: 'failed'}}).tone, 'error');
    assert.equal(state({bg: {state: 'exited', code: 0}}).tone, 'done');
    assert.equal(state({bg: {state: 'exited', code: 1}}).label, '退出码 1');
    assert.equal(state({bg: {state: 'exited', code: 'opaque'}}).label, '异常退出');
    assert.equal(state({interrupted: true, approval: {state: 'approved'}}).label, '中断 · 结果未知');
});

test('引用块摘要：按工具记录计数；跳过提问和模型消息，失败优先，不读取正文与参数', () => {
    const item = (name, props = {}) => ({message: {name, role: 'tool', ...props,
        get arguments() { throw new Error('不应访问原始参数'); },
        get content() { throw new Error('不应访问内容'); },
    }});
    const messages = [item('reader', {role: 'assistant'}), item('ask_user', {ask: {}})];
    assert.equal(quoteStepSummary(messages), '');
    messages.push(item('read_file'), item('list_dir'), item('browser_batch'));
    assert.equal(quoteStepSummary(messages), '查看 2 次 · 浏览器 1 次');
    assert.equal(quoteStepSummary([...messages, item('plugin__custom')]), '4 次工具调用');
    assert.equal(quoteStepSummary([...messages, item('run_command', {status: 'error'}),
        item('write_file', {approval: {state: 'denied'}})]), '5 次调用 · 1 次失败 · 1 次拒绝');
});

test('引用块缩略标题：不复述脚本、提示词、输入内容、网址参数和未知工具原始参数', () => {
    assert.equal(hasSensitiveStepArgs('npm run build'), false);
    assert.equal(hasSensitiveStepArgs('git status --short'), false);
    assert.equal(hasSensitiveStepArgs('git log https://user:pw@example.com'), true);
    assert.equal(hasSensitiveStepArgs('test --api-key "a b"'), true);
    assert.equal(hasSensitiveStepArgs('Authorization: Basic abc'), true);
    assert.equal(quoteStepPrimary('run_command', 'npm run test --token=private'), 'npm run test');
    assert.equal(quoteStepPrimary('background_command', 'git status -s'), 'git status');
    assert.equal(quoteStepPrimary('run_command', 'unknownapp private'), '终端命令');
    assert.equal(quoteStepPrimary('web_fetch', 'https://a:b@example.com/private?token=1'), 'example.com');
    assert.equal(quoteStepPrimary('web_fetch', 'file://'), '');
    assert.equal(quoteStepPrimary('read_file', 'theme.ts'), 'theme.ts');
    assert.equal(quoteStepPrimary('search_text', 'password=private'), '');
    for (const name of ['browser_type', 'browser_evaluate', 'generate_image', 'plugin__demo', 'mcp__x', 'custom']) {
        assert.equal(quoteStepPrimary(name, 'private'), '');
    }
});
