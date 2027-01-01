// 模型选择器布局守卫 + 纯逻辑单测（筛选、折叠吸顶、原始 ID 行、收藏/最近使用、思考滑块与额度条）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../../_helpers/css.ts';
import {
    effortBarModel, effortPositionRatio, loadFavoriteKeys, loadRecentKeys, modelRefKey,
    nearestEffortIndex, normalizeModelKeys, pushRecentKey, quotaMeterModel, recordRecentKey,
    rowEffortBadge, saveFavoriteKeys, toggleFavoriteKey,
} from '../../../src/ai/settings/ai-model-picker-state.ts';
import {AI_MODEL_FAVORITES_KEY, AI_MODEL_RECENT_KEY} from '../../../src/core/storage-keys.ts';

const js = readFileSync(new URL('../../../src/ai/settings/ai-model-picker.ts', import.meta.url), 'utf8');
const css = readAllStyles();

test('设置齿轮挂在 topRow 上，与 searchWrap 平级而非塞在搜索框内', () => {
    assert.match(js, /topRow\.append\(searchWrap, settingsBtn\)/, '齿轮应与搜索框并排在 topRow');
    assert.match(js, /searchWrap\.append\(searchIco, search\)/, 'searchWrap 里只能有放大镜 + 输入框');
    assert.doesNotMatch(js, /searchWrap\.append\([^)]*settingsBtn/, '齿轮不能再塞回 searchWrap');
    assert.match(js, /picker\.append\(topRow, filterRow, listBox, limitRow\)/, '弹层结构为 搜索行 / 筛选行 / 列表 / 底部思考强度');
});

test('齿轮按钮有独立描边尺寸，与搜索框视觉分层', () => {
    const block = css.match(/\.ai-model-picker-settings \{([^}]*)\}/s);
    assert.ok(block, '缺少 .ai-model-picker-settings 规则');
    assert.match(block[1], /border:\s*1px solid var\(--border\)/, '齿轮要有独立描边');
    assert.match(block[1], /width:\s*32px/, '与搜索框同高的独立按钮');
    assert.match(css, /\.ai-model-picker-toprow \{[^}]*display:\s*flex/s, '搜索行是 flex 并排容器');
});

test('筛选行：全部 / 收藏 / 最近使用 分段控件 + 右侧计数，平铺视图带供应商副标题', () => {
    assert.match(js, /const filterRow = document\.createElement\('div'\);/, '有独立筛选行');
    assert.match(js, /value: 'all', label: '全部'/, '全部选项');
    assert.match(js, /value: 'fav', label: '收藏'/, '收藏选项');
    assert.match(js, /value: 'recent', label: '最近使用'/, '最近使用选项');
    assert.match(js, /ariaLabel: '模型筛选'/, '筛选分段有无障碍名称');
    assert.match(js, /if \(activeTab === 'fav' \|\| activeTab === 'recent'\)/, '只有收藏 / 最近使用走平铺分支');
    assert.match(js, /appendEntryRows\(listBox, hit\.account, \[hit\.entry\], true\)/, '平铺行开启 flat 模式');
    assert.match(js, /sub\.className = 'ai-model-picker-sub';/, '平铺行渲染供应商名副标题节点');
    assert.match(css, /\.ai-model-picker-filterrow \{[^}]*display:\s*flex/s, '筛选行横向布局');
});

test('供应商标题：单行吸顶可折叠 + 右侧额度进度条 / 余额文案', () => {
    assert.match(js, /className: 'ai-model-picker-group-head ai-model-picker-provider-head'/, '散账号头用吸顶供应商头样式');
    assert.match(js, /collapsedAccounts\.has\(account\.id\)/, '折叠状态由 collapsedAccounts 驱动');
    assert.match(js, /!search\.value\.trim\(\) && collapsedAccounts\.has\(account\.id\)/, '搜索时强制展开命中项');
    assert.match(js, /createProgressBar\(\{\s*className: 'ai-model-picker-usagebar'/, '百分比额度用统一进度条组件');
    const block = css.match(/\.ai-model-picker-provider-head \{([^}]*)\}/s);
    assert.ok(block, '缺少 .ai-model-picker-provider-head 规则');
    assert.match(block[1], /position:\s*sticky/, '供应商标题吸顶');
    assert.match(block[1], /background:\s*var\(--panel2\)/, '吸顶标题背景不透明以遮住滚过的行');
    assert.match(css, /\.ai-model-picker-usagebar \{[^}]*height:\s*4px/s, '额度条是横向细条');
    assert.match(css, /\.ai-model-picker-usage \{[^}]*display:\s*inline-flex/s, '额度块单行横排');
});

test('模型行：直接展示原始 ID（mono）、默认自动不出徽标、星标切换收藏且冒泡被拦', () => {
    assert.match(js, /name\.textContent = entry\.model \|\| '（未填写模型 ID）';/, '主标题直接是原始模型 ID');
    assert.match(js, /const badge = rowEffortBadge\(info\);/, '思考徽标经 rowEffortBadge 过滤');
    assert.match(css, /\.ai-model-picker-name \{[^}]*font-family:\s*var\(--font-mono\)/s, '模型 ID 用等宽字体');
    assert.doesNotMatch(css, /\.ai-model-picker-effort::before/, '思考徽标不再画前置圆点');
    assert.match(js, /icon: 'star'/, '收藏按钮用注册 star 图标');
    assert.match(js, /favorites = toggleFavoriteKey\(favorites, favKey\);[\s\S]*?saveFavoriteKeys\(favorites\);[\s\S]*?renderList\(\);/, '点星标更新收藏并落盘重画');
    assert.match(js, /recordRecentKey\(favKey\);[\s\S]*?switchModel\(account\.id, entry\.id\);/, '选中模型记录最近使用并切换');
    assert.match(css, /\.ai-model-picker-fav\.on \{[^}]*color:\s*var\(--warn\)/s, '已收藏星标高亮');
});

test('备注：进搜索 + 有备注才渲染行内小字节点', () => {
    assert.match(js, /entry\.note \|\| ''/, '搜索 haystack 要拼上 entry.note');
    assert.match(js, /if \(noteText\) \{[\s\S]*?note\.className = 'ai-model-picker-note'/, '有备注才插 note 小字');
    assert.match(css, /\.ai-model-picker-note \{[^}]*font-size:\s*var\(--fs-11\)/s, '备注是小字档');
});

test('打开选择器时按节流补查额度并重画（陈旧错误快照自愈）', () => {
    assert.match(js, /const quota = usageQuota \? usageQuota\(\) : null;/, '打开时取额度管线');
    assert.match(js, /typeof quota\.sweep === 'function'/, '管线支持 sweep 才调用');
    assert.match(js, /p\.usage && p\.usage\.enabled === true/, '只补查开启额度查询的账号');
    assert.match(js, /if \(modelPickerEl\) renderList\(\)/, '补查完成且弹层仍开着时重画');
    assert.match(js, /if \(onUsageQuotaUpdated\) onUsageQuotaUpdated\(\)/, '补查完成通知宿主刷新胶囊');
    assert.match(js, /onUsageQuotaUpdated\?: \(\) => void;/, 'deps 暴露可选回调');
});

test('底部思考强度：自动/手动分段 + 连续滑杆松手吸附，不随拖动重建控件', () => {
    assert.match(js, /createSlider\(\{/, '底部滑块走 form-controls 的 createSlider，不手写裸 range input');
    assert.match(js, /label\.textContent = '思考强度'/, '底部带思考强度标签');
    assert.match(js, /slider\.control\.setAttribute\('aria-label', '思考强度'\)/, '滑块 aria-label 是思考强度');
    assert.match(js, /ariaLabel: '思考模式'/, '自动/手动分段控件有无障碍名称');
    assert.match(js, /value: 'manual', label: '手动'/, '分段控件提供手动模式');
    assert.match(js, /if \(model\.canAuto\) \{/, '仅支持 auto 的模型才出自动/手动分段');
    assert.match(js, /applyLevel\('auto'\)/, '切到自动段时写回自动哨兵值');
    assert.match(js, /step: 0\.001/, '滑杆用微步长连续跟手，不被原生 step=1 分段锁住');
    assert.match(js, /onInput: \(v: number\) => \{[\s\S]*?paintPreview\(v\);/, 'input 只更新视觉预览');
    assert.match(js, /onChange: \(v: number\) => \{[\s\S]*?commitPosition\(v\);/, 'change 时才提交吸附档位');
    assert.match(js, /slider\.control\.addEventListener\('pointerup'/, '松手兜底提交连续位置');
    assert.match(js, /setReasoningLevelFor\(activeProfile, activeEntry, level\)/, '滑块写回当前模型思考档位');
    assert.match(js, /icon: 'refresh'/, '带跟随模型设置（清除覆盖）按钮');
    const applyBlock = js.slice(js.indexOf('function applyLevel(level: string)'), js.indexOf('function paintStop('));
    assert.doesNotMatch(applyBlock, /renderLimits\(\)/, '提交档位只原地更新视觉与列表，不重建滑杆中断吸附动画');
    assert.match(js, /headRight\.appendChild\(resetBtn\)/, '重置按钮挂在首行右侧动作组，与自动/手动分段并列');
    assert.match(js, /accessibleName: '跟随模型设置'/, '重置按钮语义为清除会话覆盖、跟随模型设置');
    assert.match(js, /setReasoningLevelFor\(activeProfile, activeEntry, ''\)/, '重置按钮清掉本会话覆盖');
    assert.match(js, /resetBtn\.hidden = !session\.reasoningOverride/, '仅会话带覆盖时露出重置按钮');
    assert.doesNotMatch(js, /resetBtn\.hidden = autoMode/, '自动态不再无条件隐藏重置按钮');
    assert.doesNotMatch(js, /tip: '恢复默认档位/, '旧「恢复默认档位」文案已移除');
    assert.match(js, /className: 'ai-model-picker-effort-clear'/, '无档位模型带旧覆盖时用紧凑清除入口');
    assert.match(css, /\.ai-model-picker-effort-clear \{[^}]*align-self:\s*flex-start/s, '清除入口不拉通栏');
    assert.doesNotMatch(js, /ai-model-picker-effort-hero/, '去掉首行与滑杆之间的大号重复读数区');
    assert.doesNotMatch(css, /\.ai-model-picker-effort-hero\b/, '旧大号读数 hero 样式已清理');
    assert.match(js, /headLeft\.append\(label, valueLabel\)/, '当前档位小读数紧贴「思考强度」右侧');
    assert.match(js, /valueLabel\.textContent = autoMode \? model\.autoLabel : model\.stops\[idx\]\.label/, '首行读数在自动态显示自动/不设文案，手动显示档位文案');
    assert.doesNotMatch(js, /ai-model-picker-effort-cap/, '不再用 cap 方块补左端，避免与 fill 圆角拼接出凹口');
    assert.doesNotMatch(css, /\.ai-model-picker-effort-cap\b/, '旧 cap 方块样式已清理');
    assert.match(css, /\.ai-model-picker-effort-track \{[^}]*left:\s*28px;\s*right:\s*28px/s, '背景轨道两端与滑块行程对齐');
    assert.match(css, /\.ai-model-picker-effort-dots > span:first-child,\s*\.ai-model-picker-effort-dots > span:last-child\s*\{\s*visibility:\s*hidden;/s,
        '首尾圆点不绘制，防止各有半颗圆点露在圆角端点外');
    assert.match(css, /\.ai-model-picker-effort-rail \{[^}]*left:\s*28px;\s*right:\s*28px/s, '滑块保留原来内缩 28px 的行程');
    assert.match(css, /\.ai-model-picker-effort-fill \{[^}]*left:\s*0;/s, '填充从轨道起点开始');
    assert.match(js, /trackEl\.appendChild\(fillEl\)/, '填充的宽度以背景轨道为基准');
    assert.equal((js.match(/fillEl\.style\.width = pct;/g) || []).length, 2, '拖动预览和松手落档都用同一填充比例');
    assert.match(css, /\.ai-model-picker-effort-ticks \{[^}]*margin:\s*0 28px/s, '刻度行程与圆钮行程对齐');
    assert.match(css, /\.ai-model-picker-slider \.ai-model-picker-range \{[^}]*padding:\s*0 14px/s, '原生 range 左右 padding 14px 与内缩行程对齐');
    assert.match(css, /\.ai-model-picker-effort-thumb \{[^}]*width:\s*28px/s, 'Codex 风格大圆钮');
    assert.match(css, /\.ai-model-picker-slider-wrap\.is-snapping \.ai-model-picker-effort-thumb \{[^}]*transition:\s*left var\(--dur-3\)/s, '松手吸附有过渡动画');
    assert.doesNotMatch(css, /\.ai-model-picker-auto\b/, '旧自动开关胶囊样式已清理');
    assert.doesNotMatch(js, /effort\.addEventListener\('click'/, '行内强度徽标只做展示');
    // 上下文胶囊保留：仍在行内展开会话上下文档位
    assert.match(js, /ai-model-picker-ctx/, '上下文徽标保留');
    assert.match(js, /toggleContextQuickBar/, '点击上下文胶囊展开/收起档位条');
    assert.match(js, /ariaLabel: '上下文上限'/, '上下文档位条的语义标签');
    assert.match(js, /applyCtxLimit\(Number\(value\) \|\| 0\)/, '选档写回会话上下文上限');
});

test('纯逻辑：modelRefKey / normalizeModelKeys / 收藏切换 / 最近使用顺序与上限', () => {
    assert.equal(modelRefKey('acc1', 'e2'), 'acc1|e2');
    assert.deepEqual(normalizeModelKeys(['a|1', '', '|', 'a|1', 42, 'b|2'], 5), ['a|1', 'b|2']);
    const base = ['p|1', 'p|2'];
    const added = toggleFavoriteKey(base, 'p|3');
    assert.deepEqual(added, ['p|3', 'p|1', 'p|2']);
    assert.deepEqual(base, ['p|1', 'p|2'], '切换收藏不原地改入参数组');
    assert.deepEqual(toggleFavoriteKey(added, 'p|1'), ['p|3', 'p|2'], '取消已有收藏移除该项');
    const recent = pushRecentKey(['a|1', 'b|2', 'c|3'], 'c|3');
    assert.deepEqual(recent, ['c|3', 'a|1', 'b|2'], '最近使用置顶并去重');
    assert.equal(pushRecentKey(recent, 'n|9', 3).length, 3, '最近使用不超过上限');
});

test('纯逻辑：localStorage 读写往返（键名走 storage-keys 登记处）', () => {
    const data = new Map<string, string>();
    const stub = {
        getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
        setItem: (k: string, v: string) => { data.set(k, String(v)); },
        removeItem: (k: string) => { data.delete(k); },
    };
    const prev = (globalThis as {localStorage?: unknown}).localStorage;
    Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: stub});
    try {
        saveFavoriteKeys(['acc|m1', 'acc|m2', 'acc|m1']);
        assert.ok(data.has(AI_MODEL_FAVORITES_KEY), '收藏写入登记键');
        assert.deepEqual(loadFavoriteKeys(), ['acc|m1', 'acc|m2']);
        recordRecentKey('acc|m2');
        recordRecentKey('acc|m1');
        assert.ok(data.has(AI_MODEL_RECENT_KEY), '最近使用写入登记键');
        assert.deepEqual(loadRecentKeys(), ['acc|m1', 'acc|m2']);
    } finally {
        if (prev === undefined) delete (globalThis as {localStorage?: unknown}).localStorage;
        else Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: prev});
    }
});

test('纯逻辑：effortBarModel 把自动移出滑块、保留手动参考位与默认档，无自动模型不出分段', () => {
    const hybrid = effortBarModel({
        value: 'auto',
        label: '自动',
        options: [['auto', '自动'], ['none', '关'], ['low', '低'], ['high', '高'], ['max', '最大']],
    });
    assert.deepEqual(hybrid.stops.map((s) => s.label), ['关', '低', '高', '最大'], '滑块只排强度档位');
    assert.equal(hybrid.canAuto, true);
    assert.equal(hybrid.isAuto, true);
    assert.equal(hybrid.index, 1, '自动态默认参考位置停在中间档');
    assert.equal(hybrid.defaultIndex, 1, '重置默认档取中间档');
    assert.equal(hybrid.currentLabel, '自动');
    const remembered = effortBarModel({value: 'auto', label: '自动', options: [['auto', '自动'], ['none', '关'], ['low', '低'], ['high', '高'], ['max', '最大']]}, 3);
    assert.equal(remembered.index, 3, '自动态记住上次手动参考档位');
    assert.equal(remembered.defaultIndex, 1, '默认档不受上次手动参考位影响');
    assert.equal(effortBarModel({value: 'auto', label: '自动', options: [['auto', '自动'], ['low', '低'], ['high', '高']]}, 4).index, 1, '从大档模型切到小档模型时记忆位置正确钳制不越界');

    const unset = effortBarModel({value: 'auto', label: '不设', options: [['auto', '不设'], ['low', '低'], ['high', '高']]});
    assert.equal(unset.autoLabel, '不设', 'OpenAI 预设保留「不设」文案');
    assert.equal(unset.currentLabel, '不设');

    const picked = effortBarModel({
        value: 'high',
        label: '高',
        options: [['auto', '自动'], ['none', '关'], ['low', '低'], ['high', '高'], ['max', '最大']],
    });
    assert.equal(picked.isAuto, false);
    assert.equal(picked.index, 2);
    assert.equal(picked.currentLabel, '高');

    const anthropic = effortBarModel({
        value: 'off',
        label: '关',
        options: [['off', '关'], ['low', '低'], ['medium', '中'], ['high', '高']],
    });
    assert.equal(anthropic.canAuto, false, 'Anthropic 无自动档，不出自动/手动分段');
    assert.deepEqual(anthropic.stops.map((s) => s.label), ['关', '低', '中', '高']);

    const forced = effortBarModel({value: 'on', label: '开', options: [['on', '开']]});
    assert.equal(forced.stops.length, 1, '强制思考开关只剩一档可用');
});

test('纯逻辑：连续滑杆位置映射（松手四舍五入到最近档 + 轨道比例连续钳制）', () => {
    assert.equal(nearestEffortIndex(1.49, 4), 1, '未过半仍吸附左档');
    assert.equal(nearestEffortIndex(1.5, 4), 2, '过中点吸附右档');
    assert.equal(nearestEffortIndex(-2, 4), 0);
    assert.equal(nearestEffortIndex(99, 4), 3);
    assert.equal(nearestEffortIndex(Number.NaN, 4), 0);
    assert.equal(nearestEffortIndex(2, 0), 0, '空档位安全返回 0');
    assert.equal(effortPositionRatio(1.5, 4), 0.5, '1.5 档位置正好在轨道 50%');
    assert.equal(effortPositionRatio(99, 4), 1);
    assert.equal(effortPositionRatio(0, 1), 0.5, '单档位参考圆钮居中');
    assert.equal(effortPositionRatio(0, 0), 0);
});

test('纯逻辑：rowEffortBadge 隐藏自动/不设，保留非自动覆盖档', () => {
    assert.equal(rowEffortBadge({value: 'auto', label: '自动', tone: 'auto'}), null);
    assert.equal(rowEffortBadge({value: 'auto', label: '不设', tone: 'auto'}), null, 'OpenAI 模式的不设同样不外显');
    assert.equal(rowEffortBadge(null), null);
    assert.deepEqual(rowEffortBadge({value: 'none', label: '关', tone: 'auto'}), {label: '关', tone: 'auto'});
    assert.deepEqual(rowEffortBadge({value: 'high', label: '高', tone: 'high'}), {label: '高', tone: 'high'});
});

test('纯逻辑：quotaMeterModel 窗口百分比给进度条，币种余额纯文字，错误给归类文案', () => {
    assert.equal(quotaMeterModel(null), null);
    assert.equal(quotaMeterModel({state: 'ok', items: []}), null);

    const bal = quotaMeterModel({state: 'ok', items: [{label: '总额余额（CNY）', value: '25.61'}]});
    assert.ok(bal && bal.kind === 'balance');
    if (bal && bal.kind === 'balance') {
        assert.equal(bal.value, '¥25.61');
        assert.equal(bal.label, '余额');
    }

    const used = quotaMeterModel({state: 'ok', items: [{unit: '%', used: 23, planName: '7 天'}]});
    assert.ok(used && used.kind === 'percent');
    if (used && used.kind === 'percent') {
        assert.equal(used.label, '7d');
        assert.equal(used.pct, 23);
        assert.equal(used.value, '23%');
        assert.equal(used.tone, 'normal');
    }

    const tightLow = quotaMeterModel({state: 'ok', items: [{remaining: 10, total: 100, planName: '每周'}]});
    assert.ok(tightLow && tightLow.kind === 'percent');
    if (tightLow && tightLow.kind === 'percent') {
        assert.equal(tightLow.tone, 'warning', '剩余低于 20% 走告警色');
        assert.equal(tightLow.pct, 10);
    }

    const err = quotaMeterModel({state: 'error', error: 'HTTP 401 Unauthorized'});
    assert.ok(err && err.kind === 'error');
    if (err) assert.equal(err.value, '认证失败');
});
