// 「过程步骤样式」（aiToolChainStyle: card / quote）的接线护栏。
//
// 除活动摘要、状态和脱敏标题的行为测试，还要钉住设置接线：设置默认值 / 存量归一 / 设置页控件 /
// 面板级 class / 分组容器 / 压平豁免名单，掉任何一处都表现为「切了没反应」或「审批卡被压扁」。
// 行为面（分组与链内挂卡）由 ai-transcript-blocks / ai-transcript-incremental 的测试覆盖，
// 以下同时测试流式、回放共用的摘要投影。
import test from 'node:test';
import {hasSensitiveStepArgs, quoteStepOutcome, quoteStepPrimary, quoteStepSummary} from '../../../src/ai/chat/ai-step-trace.ts';
import {aiThinkTickerAppend, aiThinkTickerFlat, aiThinkTickerTrim} from '../../../src/ai/panel/pure-format.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ---- 设置项：默认值 + 存量归一 ----

test('设置项：默认引用块 + 白名单归一', () => {
    const defaults = read('src/core/format-settings.ts');
    const normalize = read('src/settings/runtime/settings-normalize.ts');
    assert.match(defaults, /aiToolChainStyle:\s*'quote'/, '默认值必须是引用块');
    assert.match(normalize, /s\.aiToolChainStyle = s\.aiToolChainStyle === 'card' \? 'card' : 'quote'/,
        '缺少存量归一：白名单外的值必须回落 quote');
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

test('右键菜单：过程步骤样式二级菜单（胶囊卡片 / 引用块），与更多菜单同一写入', () => {
    const factory = read('src/ai/compose/chat-factory.ts');
    assert.match(factory, /label:\s*'过程步骤样式',\s*icon:\s*'list',\s*submenu:/, '消息区右键缺少「过程步骤样式」二级菜单');
    assert.match(factory, /label:\s*'胶囊卡片',\s*checked:\s*ports\.settings\.aiToolChainStyle !== 'quote'/,
        '右键胶囊项 checked 未绑定当前值');
    assert.match(factory, /label:\s*'引用块',\s*checked:\s*ports\.settings\.aiToolChainStyle === 'quote'/,
        '右键引用块项 checked 未绑定当前值');
    assert.match(factory, /setToolChainStyle:\s*\(style:\s*string\)\s*=>\s*void;/, 'ChatPorts.host 缺 setToolChainStyle 端口');
    const menus = read('src/ai/settings/ai-settings-menus.ts');
    assert.match(menus, /\n\s*setToolChainStyle,\n\s*\};/, '菜单域未导出 setToolChainStyle（右键入口拿不到写入）');
    const panel = read('src/ai/ai-panel.ts');
    assert.match(panel, /setToolChainStyle:\s*\(style:\s*string\)\s*=>\s*menusMod\.setToolChainStyle\(style\)/,
        'ai-panel 未把 setToolChainStyle 注入 chat 域（右键切换不会生效）');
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
    // 引用块里悬停不铺底色：只靠文字提亮 + 箭头显出作反馈（铺底色像浮起的胶囊）
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-chain \.ai-tool-card\.chain-row \.ai-tool-head:hover \{ background: none; color: var\(--text\); \}/,
        '引用块工具行悬停不应铺底色');
    assert.match(css, /\.ai-tool-chain-quote \.ai-think-head:hover \{ background: none; color: var\(--text\); \}/,
        '引用块思考行悬停不应铺底色');
    assert.doesNotMatch(css, /\.ai-tool-chain-quote \.ai-tool-head:focus-within,\s*\n?\s*\.ai-tool-chain-quote \.ai-agent-view-body \.ai-agv-tool-head:hover/,
        '引用块行的聚焦 / 子代理视图悬停不应再铺底色');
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

test('引用块：应用消息收入竖线当一步（一行合并、只留箭头、不显示来源提示）', () => {
    const css = read('src/styles/ai.css');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-chain \.ai-msg\.user\.ai-app-msg \{[\s\S]{0,140}background: none;/,
        '应用消息在引用块里未入链去壳');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-card \{[\s\S]{0,200}border: 0;[\s\S]{0,60}border-radius: 0;[\s\S]{0,40}background: none;/,
        '应用消息卡未压平成行内步骤');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-time \{ margin-left: 0; \}/,
        '应用消息时间仍钉最右');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-toggle \{ margin-left: 0; \}/,
        '查看指令开关仍钉最右');
    // 一行合并：卡片本身 flex 换行，头与脚 display:contents 拆平到同一行；正文整行挂在下一行
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-card \{[\s\S]{0,120}display: flex;[\s\S]{0,80}flex-wrap: wrap;/,
        '应用消息行未压成单行（头 / 脚未合并）');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-head,\s*\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-foot \{ display: contents; \}/,
        '头 / 脚未拆平进同一行');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-body \{[\s\S]{0,80}flex: 0 0 100%;[\s\S]{0,80}padding-left: 14px;/,
        '展开正文未整行缩进挂在行下');
    // 来源提示不显示（只限 foot 内，图片 / 视频卡直接挂的 hint 保留）
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-foot \.ai-app-msg-hint \{ display: none; \}/,
        '引用块下仍显示「由应用自动注入…」来源提示');
    assert.equal(/\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-hint\s*\{[^}]*display:\s*none/.test(css), false,
        '不能整类隐藏 ai-app-msg-hint（会连图片 / 视频来源说明一起藏掉）');
    // 开关只留箭头：文字视觉隐藏但保留无障碍名称；默认隐藏，悬停整行 / 键盘聚焦 / 展开常显
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-toggle > span:not\(\.ai-app-msg-chev\) \{[\s\S]{0,180}clip-path: inset\(50%\);/,
        '开关文字未视觉隐藏（仍显示「查看指令」）');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-chev \{ visibility: hidden; \}/,
        '应用消息箭头未默认隐藏');
    assert.match(css, /\.ai-tool-chain-quote \.ai-chain \.ai-app-msg-card:hover \.ai-app-msg-chev,[\s\S]{0,120}\.ai-app-msg-toggle:focus-visible \.ai-app-msg-chev,[\s\S]{0,120}\.ai-app-msg-toggle\.expanded \.ai-app-msg-chev \{ visibility: visible; \}/,
        '应用消息箭头未按「悬停整行 / 键盘聚焦 / 展开常显」显示');
});

test('引用块：流式最终回答的「正在思考…」也画进引用块（同款竖线与缩进）', () => {
    const css = read('src/styles/ai.css');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-msg\.assistant:not\(\.ai-chain > \.assistant\) > \.ai-think \{[\s\S]{0,140}border-left: 2px solid var\(--ai-card-line\)/,
        '最终回答的流式思考没有画进引用块（还在竖线外）');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-process \+ \.ai-msg\.assistant:has\(> \.ai-think\) \{\s*margin-top: -12px;/,
        '流式最终回答与折叠体之间未收掉 12px 间距，竖线会断成两截');
    // 中间回复是叙述：留在链外把引用块切开；它的思考经 ensureBody 拆出来留在所属引用块里。
    assert.equal(/\.ai-tool-chain-quote \.ai-process-body[^{]*\.ai-think \{[^}]*border: 0;/.test(css), false,
        '过程思考行不得被去掉竖线（思考是引用块里的一步）');
});

test('引用块之间独立可折叠（对齐 ZCode 连续摘要组）：独立摘要头 + 默认收起 + 竖线在组内', () => {
    const css = read('src/styles/ai.css');
    assert.match(css, /\.ai-step-block, \.ai-step-block-body \{ display: contents; \}/,
        '胶囊样式下步骤组 wrapper 必须透明（不能改动原有排版）');
    assert.match(css, /\.ai-step-block-head \{ display: none; \}/, '胶囊样式下步骤组摘要头必须隐藏');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-step-block-head \{[\s\S]{0,600}display: flex;[\s\S]{0,600}cursor: pointer;/,
        '引用块样式的步骤组缺少独立可点的摘要头');
    assert.match(css, /\.ai-tool-chain-quote \.ai-step-block\.collapsed \.ai-step-block-body \{ display: none; \}/,
        '步骤组收起时必须隐藏组内竖线内容');
    assert.match(css, /\.ai-tool-chain-quote \.ai-step-block\.collapsed \.ai-step-block-chev \{ transform: rotate\(-90deg\); \}/,
        '步骤组收起时摘要头箭头应转向');
});

test('引用块滚动：组体有高度上限与内部滚动，边缘按 scroll-mask 淡出', () => {
    const css = read('src/styles/ai.css');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-step-block-body \{[\s\S]{0,400}max-height: calc\(16lh \+ 120px\);[\s\S]{0,200}overflow-y: auto;/,
        '引用块组体必须有高度上限并内部滚动（对齐 ZCode 连续摘要组）');
    assert.match(css, /\.ai-tool-chain-quote \.ai-step-block-body \{[\s\S]{0,400}overscroll-behavior: contain;/,
        '组内滚动到边界不应带动整条消息滚动');
    for (const mode of ['top', 'bottom', 'both']) {
        assert.match(css,
            new RegExp(`\\.ai-tool-chain-quote \\.ai-step-block-body\\[data-scroll-mask="${mode}"\\] \\{\\s*-webkit-mask-image: linear-gradient\\(to bottom,[^;]+;\\s*mask-image: linear-gradient\\(to bottom,[^;]+;`),
            `缺少滚动淡出遮罩 ${mode}`);
    }
});

// ---- 引用块流式思考：等待占位不进引用块 + 单行跑马灯 ----

test('等待模型响应占位：未收到思考 token 时在引用块下隐藏（交给底部流式状态条）', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards, /think\.classList\.toggle\('ai-step-waiting', !message\.reasoning\)/,
        '等待占位判定没覆盖所有无思考的流式占位（引用块里会露出一行「等待模型响应…」）');
    const css = read('src/styles/ai.css');
    assert.match(css, /\.ai-tool-chain-quote \.ai-think\.ai-step-waiting,/, '引用块下未隐藏等待占位行');
});

test('引用块流式思考：只占一行，追加式环形缓冲轨道（新内容从右推入、旧内容从左回收），点击才展开', () => {
    const cards = read('src/ai/tools/ai-tool-cards.ts');
    assert.match(cards, /ticker\.className = 'ai-think-ticker'/, '思考行缺少跑马灯容器');
    assert.match(cards, /track\.className = 'ai-think-ticker-track'/, '思考行缺少跑马灯轨道');
    assert.equal(/for \(let i = 0; i < 2; i\+\+\)/.test(cards), false, '追加式轨道不应再复制两份同文本循环');
    assert.match(cards, /seg\.className = 'ai-think-ticker-seg'/, '思考行缺少单份追加缓冲段');
    assert.match(cards, /syncThinkTickerScroll\(ticker, message\.reasoning\)/, '跑马灯未按思考内容追加增量');
    assert.match(cards, /aiThinkTickerAppend\(state\.consumed, flat\)/, '缺少增量追加判定');
    assert.match(cards, /aiThinkTickerTrim\(/, '缺少环形缓冲回收');
    assert.match(cards, /document\.createRange\(\)/, '回收缺少实测文本宽度');
    assert.match(cards, /requestAnimationFrame\(tickThinkTickers\)/, '追加式轨道缺少 rAF 平滑推进');
    assert.match(cards, /track\.style\.transform = 'translateX\(' \+ \(-state\.offset\)\.toFixed\(1\) \+ 'px\)'/,
        '轨道位移未按累计缓冲偏移设置');
    const css = read('src/styles/ai.css');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-think\.thinking:not\(\.ai-step-answered\) \.ai-think-ticker \{ display: block; \}/,
        '跑马灯应在引用块流式思考时显示（默认收起才看得见）');
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-think\.thinking:not\(\.ai-step-answered\):not\(\.collapsed\) \.ai-think-ticker \{ display: none; \}/,
        '点开看正文后跑马灯应隐藏');
    // 折叠体外的最终回答思考也画进引用块（作者 2026-12-19：竖线不再把它晾在外面）
    assert.match(css,
        /\.ai-tool-chain-quote \.ai-msg\.assistant:not\(\.ai-chain > \.assistant\) > \.ai-think \{\s*padding: 0 0 0 8px;\s*margin: 0 0 0 6px;\s*border: 0;\s*border-left: 2px solid var\(--ai-card-line\);/,
        '最终回答的流式思考没画进引用块（竖线 / 缩进与 .ai-chain 不一致）');
    assert.match(css, /\.ai-think-ticker-track \{ display: inline-flex; width: max-content; will-change: transform; \}/,
        '追加式轨道缺少 max-content 布局或 transform 合成提示');
    assert.match(css, /\.ai-think-ticker-seg \{ flex: none; padding-inline-end: 1em; \}/,
        '追加式缓冲段缺少右侧尾部留白');
    assert.equal(/ai-think-ticker-run|--ai-ticker-shift|transition: transform var\(--dur-1\) linear|@keyframes ai-think-ticker-run/.test(css), false,
        '不应再保留双份循环动画或逐帧 shift + transition 的顿挫实现');
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.ai-think-ticker-track \{ will-change: auto; \}/,
        '减少动态偏好下应关闭轨道的合成提示（JS 直接对齐最新尾部不滚动）');
    // 单行护栏：标签不许被轨道挤扁换行（auto 基准会把「正在思考…」压成一字一行）
    assert.match(css, /\.ai-think-ticker \{[\s\S]{0,40}flex: 1 1 0;/,
        '跑马灯轨道必须以 0 为弹性基准，否则标签被挤扁换行');
    assert.match(css, /\.ai-tool-chain-quote \.ai-think-head > :is\(\.ai-think-label, \.ai-quote-think-label\) \{[\s\S]{0,60}flex: none;[\s\S]{0,40}white-space: nowrap;/,
        '思考行标签必须不收缩且不换行（跑马灯整行只占一行）');
    assert.match(css, /\.ai-quote-summary, \.ai-step-quote-only, \.ai-quote-think-label, \.ai-think-ticker \{ display: none; \}/,
        '跑马灯默认隐藏（胶囊样式不出现）');
    assert.equal(/\.ai-tool-chain-quote \.ai-quote-summary\s*\{[^}]*display:\s*block/.test(css), false,
        '引用块折叠头不应再显示 `| 文件操作 N 次…` 统计摘要');
});

test('跑马灯文本：压成单行 + 增量追加 + 环形缓冲回收（不再按 180 字截断）', () => {
    assert.equal(aiThinkTickerFlat(''), '');
    assert.equal(aiThinkTickerFlat(undefined), '');
    assert.equal(aiThinkTickerFlat('  a\nb\t c  '), 'a b c');
    const long = 'x'.repeat(300) + '尾部';
    assert.equal(aiThinkTickerFlat(long), long, '不再按字符数截断正文');
    let consumed = '';
    let buf = '';
    for (const chunk of ['x'.repeat(120), 'x'.repeat(180), '尾部']) {
        const delta = aiThinkTickerAppend(consumed, consumed + chunk);
        assert.notEqual(delta, null);
        consumed += chunk;
        buf += delta || '';
    }
    assert.equal(buf, long, '逐 token 追加应拼出完整最新文本');
    assert.equal(aiThinkTickerAppend('abc', 'abc'), '');
    assert.equal(aiThinkTickerAppend('abc', 'ab'), null, '回退 / 重置应重建轨道');
    assert.equal(aiThinkTickerAppend('abc', 'xyz'), null, '换会话应重建轨道');
    assert.deepEqual(aiThinkTickerTrim('abcdef', 3, 210, 90), {buf: 'def', offsetPx: 120, dropped: 3});
    assert.equal(aiThinkTickerTrim('ab', 99, 10, 0).buf, 'b', '回收至少保留 1 个字符');
});

// ---- 分组口径：步骤进链，叙述与提问卡不进 ----

test('分组：工具与思考进独立引用块，中间回复留在链外并切开引用块（对齐 ZCode）', () => {
    const blocks = read('src/ai/chat/ai-transcript-blocks.ts');
    assert.match(blocks, /export function processItemKind\(message: any\)/, '缺少过程项分类纯函数');
    assert.match(blocks, /return aiTextOf\(message\.content\)\.trim\(\) \? 'prose' : 'step';/,
        '中间回复必须判成 prose（留在引用块外，切开独立引用块）');
    assert.match(blocks, /if \(kind === 'prose'\) \{/, 'prose 必须切开步骤块');
    assert.match(blocks, /renderStepBlock\(pendingRun\)/, '连续步骤未渲染成独立折叠块');
    assert.match(blocks, /const blockExpanded = storedBlock !== undefined \? storedBlock : false;/,
        '引用块应默认收起（点摘要头展开，与 ZCode 摘要组同口径）');
    assert.match(blocks, /quoteStepSummary\(run\)/, '引用块摘要头未按本组步骤统计');
    // 中间回复的思考拆出来留在所属引用块（正文渲染时 hideThinking 避免重复）
    assert.match(blocks, /thinkOnly: true/, '中间回复的思考未拆进步骤块');
    assert.match(blocks, /hideThinking: true/, '中间回复正文渲染时未跳过思考（会重复一行）');
    // 最终回答的思考也算一步，必须挂进链里
    assert.match(blocks, /deps\.blocks\.thinking\(finalItem\.message, finalItem\.index, session\)/,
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
    assert.equal(quoteStepSummary(messages), '已查阅 2 项，其他操作 1 次');
    assert.equal(quoteStepSummary([...messages, item('plugin__custom')]), '已查阅 2 项，其他操作 2 次');
    assert.equal(quoteStepSummary([...messages, item('run_command', {status: 'error'}),
        item('write_file', {approval: {state: 'denied'}})]),
        '已查阅 2 项，已执行 1 命令，已修改 1 文件，其他操作 1 次，1 次失败，1 次拒绝');
    // ZCode 摘要组口径：中文逗号分隔，不用中点
    assert.equal(quoteStepSummary([item('run_command'), item('run_command'), item('read_file')]),
        '已查阅 1 项，已执行 2 命令');
});

test('引用块缩略标题：不复述脚本、提示词、输入内容、网址参数和未知工具原始参数', () => {
    assert.equal(hasSensitiveStepArgs('npm run build'), false);
    assert.equal(hasSensitiveStepArgs('git status --short'), false);
    assert.equal(hasSensitiveStepArgs('git log https://user:pw@example.com'), true);
    assert.equal(hasSensitiveStepArgs('test --api-key "a b"'), true);
    assert.equal(hasSensitiveStepArgs('Authorization: Basic abc'), true);
    assert.equal(quoteStepPrimary('run_command', 'npm run test --token=private'), 'npm run test');
    assert.equal(quoteStepPrimary('background_command', 'git status -s'), 'git status');
    // 白名单外的程序也显示（不再退回「终端」一行空白）：压缩空白、限 64 字
    assert.equal(quoteStepPrimary('run_command', 'unknownapp private'), 'unknownapp private');
    assert.equal(quoteStepPrimary('run_command', '  unknownapp \n  private  '), 'unknownapp private');
    assert.equal(quoteStepPrimary('run_command', 'unknownapp ' + 'x'.repeat(200)).length, 65, '超长命令截到 64 字 + 省略号');
    // 但整条命令含疑似凭据时整段隐去（正文卡走「参数已隐藏」）
    assert.equal(quoteStepPrimary('run_command', 'unknownapp --token=abc'), '', '凭据值不能进引用块摘要');
    assert.equal(quoteStepPrimary('run_command', 'unknownapp https://u:p@host/x'), '', '带凭据 URL 整段隐去');
    // 白名单扩充：常用开发工具 + 常见子命令，仍只认前三词，敏感值不进摘要
    assert.equal(quoteStepPrimary('run_command', 'npx vitest run'), 'npx vitest run');
    assert.equal(quoteStepPrimary('run_command', 'npm.cmd run build'), 'npm.cmd run build');
    assert.equal(quoteStepPrimary('run_command', './gradlew build'), './gradlew build');
    assert.equal(quoteStepPrimary('run_command', 'pip install -r requirements.txt'), 'pip install');
    assert.equal(quoteStepPrimary('run_command', 'docker compose up -d'), 'docker compose');
    assert.equal(quoteStepPrimary('run_command', 'git commit -m "secret"'), 'git commit');
    assert.equal(quoteStepPrimary('run_command', 'C:\\private\\tool.exe x'), 'C:\\private\\tool.exe x',
        '带路径的白名单外程序也照实显示');
    assert.equal(quoteStepPrimary('web_fetch', 'https://a:b@example.com/private?token=1'), 'example.com');
    assert.equal(quoteStepPrimary('web_fetch', 'file://'), '');
    assert.equal(quoteStepPrimary('read_file', 'theme.ts'), 'theme.ts');
    assert.equal(quoteStepPrimary('search_text', 'password=private'), '');
    for (const name of ['browser_type', 'browser_evaluate', 'generate_image', 'plugin__demo', 'mcp__x', 'custom']) {
        assert.equal(quoteStepPrimary(name, 'private'), '');
    }
});
