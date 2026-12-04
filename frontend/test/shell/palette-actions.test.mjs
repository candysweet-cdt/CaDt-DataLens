// palette-actions.test.mjs：命令面板动作清单（shell/palette/palette-actions.ts）的契约。
// 从 main.ts 的 paletteActions 下沉；菜单展平走生产实现 flattenPaletteMenuActions，
// 这里锁住「菜单外动作的增减条件」与「宿主状态只经写入口」两件事。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createPaletteActions} from '../../src/shell/palette/palette-actions.ts';
import {MD_PREVIEW_WIDTH_OPTIONS} from '../../src/core/md-preview-width.ts';

function makeEnv(overrides = {}) {
    const calls = [];
    const menus = {
        file: [{label: '保存', shortcut: 'Ctrl+S', action: () => calls.push(['save'])}, {sep: true}, {label: '禁用', disabled: true, action: () => calls.push(['never'])}],
        view: [{label: '外观', submenu: [{label: '侧栏', action: () => calls.push(['sidebar'])}]}],
        help: null, // 抛错之外的另一种「拿不到」：按空菜单处理
    };
    const deps = {
        menuItems: (kind) => {
            if (kind === 'tools') throw new Error('菜单构造失败');
            return menus[kind] || [];
        },
        getAiPanel: () => null,
        toggleAIPanel: () => calls.push(['ai']),
        toggleBookmark: () => calls.push(['toggleBm']),
        getReadingMode: () => null,
        jumpBookmark: (delta) => calls.push(['jump', delta]),
        clearCurrentDocBookmarks: () => calls.push(['clearBm']),
        openJsonQuery: () => calls.push(['jsonQuery']),
        openDiffDialog: () => calls.push(['diff']),
        openSchemaValidation: () => calls.push(['schema']),
        setMdPreviewWidth: (value) => calls.push(['mdWidth', value]),
        getPluginCommands: () => [],
        pluginCommandEnv: () => ({}),
        runPluginCommand: (cmd) => calls.push(['plugin', cmd.label]),
        ...overrides,
    };
    return {calls, deps, paletteActions: createPaletteActions(deps)};
}

const byLabel = (actions, text) => actions.find((it) => it.label === text);

test('菜单展平：递归展开 submenu 并加分组前缀，分隔线 / 禁用项 / 构造失败的下拉不出现', () => {
    const {paletteActions, calls} = makeEnv();
    const actions = paletteActions();
    assert.equal(byLabel(actions, '文件： 保存').shortcut, 'Ctrl+S');
    assert.ok(byLabel(actions, '视图： 侧栏'), '子菜单项要被展平成可搜动作');
    assert.equal(byLabel(actions, '文件： 禁用'), undefined, '禁用项不进面板');
    assert.equal(actions.some((it) => it.sep), false);
    assert.equal(actions.filter((it) => String(it.label).startsWith('工具：')).length, 0, '某个下拉构造失败只让它缺席');
    byLabel(actions, '文件： 保存').action();
    byLabel(actions, '视图： 侧栏').action();
    assert.deepEqual(calls, [['save'], ['sidebar']]);
});

test('菜单外高频动作：AI 开关 / 书签三件 / 数据工具按固定标签出现，点击落到对应依赖', () => {
    const {paletteActions, calls} = makeEnv();
    const actions = paletteActions();
    byLabel(actions, 'AI： 打开 / 关闭助手面板').action();
    byLabel(actions, '书签： 切换当前行书签').action();
    byLabel(actions, '书签： 跳到下一个书签').action();
    byLabel(actions, '书签： 跳到上一个书签').action();
    byLabel(actions, '书签： 清除当前文档书签').action();
    byLabel(actions, '数据： JSONPath 查询…').action();
    byLabel(actions, '数据： 比较两个已打开的文件…').action();
    byLabel(actions, '数据： JSON Schema 校验…').action();
    assert.deepEqual(calls, [['ai'], ['toggleBm'], ['jump', 1], ['jump', -1], ['clearBm'], ['jsonQuery'], ['diff'], ['schema']]);
});

test('阅读动作只在阅读模式已初始化时出现', () => {
    const hidden = makeEnv().paletteActions();
    assert.equal(hidden.some((it) => String(it.label).startsWith('阅读：')), false, '没开过阅读模式就不该有阅读动作');
    const seen = [];
    const shown = makeEnv({getReadingMode: () => ({
        openBookshelf: () => seen.push('shelf'), addBookmark: () => seen.push('add'),
        openStatsDialog: () => seen.push('stats'), toggleFocus: () => seen.push('focus'),
    })}).paletteActions();
    for (const it of shown.filter((it) => String(it.label).startsWith('阅读：'))) it.action();
    assert.deepEqual(seen, ['shelf', 'add', 'stats', 'focus']);
});

test('Markdown 预览宽度：每个选项一条动作，经宿主写入口 setMdPreviewWidth 生效', () => {
    const {paletteActions, calls} = makeEnv();
    const actions = paletteActions();
    for (const [value, label] of MD_PREVIEW_WIDTH_OPTIONS) {
        byLabel(actions, '设置： Markdown 预览宽度 ' + label).action();
        assert.deepEqual(calls.at(-1), ['mdWidth', value]);
    }
});

test('插件命令：when 不满足 / 求值抛错的不出现，其余按「类别： 标签」进面板并带快捷键文字', () => {
    const names = ['格式化全部', '条件不满足', '坏条件', '无分类'];
    const cmds = [
        {label: names[0], category: 'edit', shortcut: {label: 'Ctrl+Alt+F'}, when: (env) => env.ready},
        {label: names[1], category: 'edit', when: () => false},
        {label: names[2], category: 'edit', when: () => { throw new Error('坏条件'); }},
        {label: names[3], when: null},
    ];
    const {paletteActions, calls} = makeEnv({
        getPluginCommands: () => cmds,
        pluginCommandEnv: () => ({ready: true}),
        runPluginCommand: (cmd) => calls.push(['plugin', cmd.label]),
    });
    const actions = paletteActions();
    const plugin = actions.filter((it) => names.some((name) => String(it.label).endsWith(name)));
    assert.deepEqual(plugin.map((it) => it.label), ['编辑： 格式化全部', '插件： 无分类'],
        'when 求值为假或抛错都不出现；没有分类的归「插件」');
    assert.equal(plugin[0].shortcut, 'Ctrl+Alt+F');
    assert.equal(plugin[1].shortcut, '', '没有快捷键时是空串而不是 undefined');
    plugin[0].action();
    assert.deepEqual(calls, [['plugin', '格式化全部']]);
});

test('AI 面板可追加自己的动作；面板追加失败或面板未初始化都不影响其余动作', () => {
    const panel = {paletteActions: () => [{label: 'AI： 自定义', action: () => {}}]};
    const withPanel = makeEnv({getAiPanel: () => panel}).paletteActions();
    assert.ok(byLabel(withPanel, 'AI： 自定义'), '面板动作要并进同一份清单');
    const broken = makeEnv({getAiPanel: () => ({paletteActions: () => { throw new Error('boom'); }})}).paletteActions();
    assert.ok(byLabel(broken, '书签： 切换当前行书签'), '面板追加失败不该让整个命令面板打不开');
});

test('模块不直接写 settings：预览宽度只经写入口，代码行里没有 settings 读写', () => {
    const src = readFileSync(new URL('../../src/shell/palette/palette-actions.ts', import.meta.url), 'utf8');
    const code = src.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /\bsettings\b/, '改设置必须经宿主 setter（deps 面「零写宿主状态」）');
});
