// settings-normalize.test.ts：设置初始化「旧键迁移 + 归一化」的行为契约。
//
// 为什么需要它：这段逻辑原先在 main.ts 的模块顶层（883–1073），只能整体跑、
// 无法单测。它做的全是「把坏配置修好」的静默修正，出错的表现是「某个设置
// 莫名其妙回到默认」而不是报错——没有断言就等于没有保护。
//
// 两个最要紧的契约：
//   1. 幂等：对已归一化的结果再归一化一次，必须逐字段相同。否则每次启动都在
//      悄悄改用户配置（历史上 fontDefaults15Migrated 这类一次性迁移最容易踩）。
//   2. 迁移只搬不盖：用户已写新键时不能被旧键覆盖，旧键迁移后必须删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {normalizeSettings} from '../../src/settings/runtime/settings-normalize.ts';
import {createDefaultSettings} from '../../src/core/format-settings.ts';
import {COMPOSER_ENTITY_SPECS,COMPOSER_INLINE_OPTIONS,composerDisplayPolicy} from '../../src/core/ai-settings/composer-display.ts';
import {voiceInputPreferences} from '../../src/settings/panes/voice-input-settings.ts';
import {SETTINGS_WINDOW_MODE_KEY, useSeparateSettingsWindow} from '../../src/settings/runtime/settings-window-mode.ts';

test('使用独立设置窗口开关：默认开（独立设置窗），显式 false 才走主窗口内置弹窗', () => {
    assert.equal(useSeparateSettingsWindow(undefined), true);
    assert.equal(useSeparateSettingsWindow({}), true);
    assert.equal(useSeparateSettingsWindow({[SETTINGS_WINDOW_MODE_KEY]: true}), true);
    assert.equal(useSeparateSettingsWindow({[SETTINGS_WINDOW_MODE_KEY]: false}), false);
    assert.equal(useSeparateSettingsWindow({[SETTINGS_WINDOW_MODE_KEY]: 'false'}), true, '只认严格布尔 false 才关');

    // openSettings 与 openSettingsAtRow 共用的 routeToSettingsWindow 必须受该开关控制
    const readSrc = (rel: string) => readFileSync(new URL('../../src/' + rel, import.meta.url), 'utf8');
    const ui = readSrc('settings/settings-ui.ts');
    const at = ui.indexOf('function routeToSettingsWindow(');
    assert.ok(at >= 0);
    const body = ui.slice(at, ui.indexOf('function openSettings(', at));
    assert.match(body, /!useSeparateSettingsWindow\(deps\.settings\.value\)/,
        'routeToSettingsWindow 在开关关闭时必须返回 false 走主窗口内置弹窗');

    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    const rowAt = html.indexOf('id="settings-window-mode-control"');
    assert.ok(rowAt >= 0, '常规设置页应有开关挂载宿主');
    const rowHtml = html.slice(html.lastIndexOf('<div class="set-row"', rowAt), rowAt + 'id="settings-window-mode-control"></div>'.length);
    assert.ok(!rowHtml.includes('<input'), '开关由 createSwitch 工厂挂载，静态 HTML 行内不应放裸 input');
});

test('使用独立设置窗口：旧版过渡期默认落盘的 false 一次性迁回新默认 true', () => {
    const {deps} = makeDeps({
        defaults: {
            formatSettings: {}, newFileMenu: {items: [], hidden: []}, theme: 'dark', codeStyle: 'dark',
            useSeparateSettingsWindow: true,
        },
        stored: {useSeparateSettingsWindow: false},
    });
    const first = normalizeSettings(deps);
    assert.equal(first.useSeparateSettingsWindow, true);
    assert.equal(first.settingsWindowDefaultMigrated, true);
    // 迁移只跑一次：用户之后显式关掉不再被干预
    const second = normalizeSettings({...deps, stored: {...first, useSeparateSettingsWindow: false}});
    assert.equal(second.useSeparateSettingsWindow, false);
});

test('语音输入对旧版设置使用离线默认值，保留用户关闭的选项', () => {
    assert.deepEqual(voiceInputPreferences(undefined), {
        enabled: true, source: 'offline', mcpTool: '', waveform: true, chinesePunctuation: true, holdToRecord: true,
    });
    assert.deepEqual(voiceInputPreferences({
        enabled: false, source: 'mcp', mcpTool: ' mcp__asr__asr ', waveform: false, chinesePunctuation: false, holdToRecord: false,
    }), {
        enabled: false, source: 'mcp', mcpTool: 'mcp__asr__asr', waveform: false, chinesePunctuation: false, holdToRecord: false,
    });
    assert.equal(voiceInputPreferences({source: 'invalid', mcpTool: 42}).source, 'offline');
    assert.equal(voiceInputPreferences({source: 'provider'}).source, 'provider');
});

/** 最小依赖集：字体表 + 跨区归一化 + 键位副作用 + 视口宽度。 */
function makeDeps(overrides = {}) {
    const keyStyleCalls = [];
    const deps = {
        defaults: {
            formatSettings: {},
            newFileMenu: {items: [], hidden: []},
            theme: 'dark',
            codeStyle: 'dark',
        },
        stored: {},
        uiFonts: [{id: 'inter'}, {id: 'system'}],
        editorFonts: [{id: 'jetbrains'}, {id: 'fira'}],
        cjkFonts: [{id: 'auto'}, {id: 'simsun'}],
        normalizeNewFileMenu: (v) => (v && Array.isArray(v.items) ? v : {items: [], hidden: []}),
        setKeyStyle: (id) => keyStyleCalls.push(id),
        viewportWidth: 1920,
        ...overrides,
    };
    return {deps, keyStyleCalls};
}

test('幂等：归一化两次与一次逐字段相同', () => {
    const {deps} = makeDeps({
        stored: {
            preCommands: [{id: 'a'}],
            preCommandsEnabled: true,
            editorLineHeight: 99,
            closeAction: 'bogus',
            sidebarView: 'nope',
            theme: 'darcula',
            codeStyle: 'darcula',
            openMode: 'window',
            aiInjectContext: false,
            fontDefaults15Migrated: undefined,
        },
    });
    const once = normalizeSettings(deps);
    const twice = normalizeSettings({...deps, stored: JSON.parse(JSON.stringify(once))});
    assert.deepEqual(twice, once, '第二次归一化改动了字段：每次启动都在悄悄改用户配置');
});

test('旧键迁移：preCommands → lifecycleHooks，旧键删除且不覆盖新键', () => {
    const {deps} = makeDeps({stored: {preCommands: [{id: 'old'}], preCommandsEnabled: true}});
    const s = normalizeSettings(deps);
    assert.deepEqual(s.lifecycleHooks, [{id: 'old'}]);
    assert.equal(s.lifecycleHooksEnabled, true);
    assert.ok(!('preCommands' in s), '旧键必须删除，否则两套字段长期并存');
    assert.ok(!('preCommandsEnabled' in s));

    // 已写新键时不覆盖
    const {deps: deps2} = makeDeps({stored: {preCommands: [{id: 'old'}], lifecycleHooks: [{id: 'new'}]}});
    assert.deepEqual(normalizeSettings(deps2).lifecycleHooks, [{id: 'new'}]);
});

test('新聊天默认配图：默认较多，合法档原样保留，脏值回落较多', () => {
    assert.equal(createDefaultSettings({defaultNewFileMenu: () => ({})}).aiChatVisualMode, 'rich', '出厂默认较多');
    assert.equal(normalizeSettings(makeDeps().deps).aiChatVisualMode, 'rich', '旧配置缺该键 → 较多');
    for (const mode of ['rich', 'normal', 'sparse', 'off']) {
        const {deps} = makeDeps({stored: {aiChatVisualMode: mode}});
        assert.equal(normalizeSettings(deps).aiChatVisualMode, mode);
    }
    // 脏值不静默禁用配图，也不抛错
    const {deps} = makeDeps({stored: {aiChatVisualMode: 'lots'}});
    assert.equal(normalizeSettings(deps).aiChatVisualMode, 'rich');
});

test('输入框：静态清单保留旧元组，默认值与缺键归一化一致，所有开关独立生效', () => {
    const defaults=createDefaultSettings({defaultNewFileMenu:()=>({})});
    const legacy=normalizeSettings(makeDeps().deps);
    assert.deepEqual(COMPOSER_INLINE_OPTIONS.map(([kind,key])=>[kind,key]),[
        ['file','aiInlineFile'],['paste','aiInlinePaste'],['reference','aiInlineReference'],
        ['selection_reference','aiInlineSelectionReference'],['message_quote','aiInlineQuote'],
        ['skill','aiInlineSkill'],['session','aiInlineSession'],
    ]);
    const forms={
        atom:'image video file paste reference selection_reference message_quote element skill',
        text:'session url path directory location markdown internal commit issue block plugin patch plan git agent term job browser',
        preview:'mediaPreview webPreview', decoration:'color timestamp regexp',
    };
    for(const [form,kinds] of Object.entries(forms)) {
        assert.deepEqual(COMPOSER_ENTITY_SPECS.filter(s=>s.form===form).map(s=>s.kind).sort(),kinds.split(' ').sort());
    }
    assert.equal(new Set(COMPOSER_ENTITY_SPECS.map(s=>s.key)).size,COMPOSER_ENTITY_SPECS.length);
    const policy=composerDisplayPolicy();
    assert.equal(policy.enabled('unknown'),false);
    for(const {kind,key,form} of COMPOSER_ENTITY_SPECS) {
        const on=kind!=='plugin';
        assert.equal(defaults[key],kind==='image'?'thumbnail':on,key);
        assert.equal(legacy[key],defaults[key],key);
        assert.equal(policy.enabled(kind),on,kind);
        const stored={[key]:kind==='image'?'tray':!on};
        const next=composerDisplayPolicy(normalizeSettings(makeDeps({stored}).deps));
        assert.equal(next.enabled(kind),!on,kind);
        assert.notEqual(next.signature,policy.signature,key);
        assert.equal((on?policy:next).inline({kind}),form==='atom'||form==='text',kind);
        assert.equal(next.inline({kind:'file',source:'paste'}),kind!=='paste');
        for(const other of COMPOSER_ENTITY_SPECS) if(other.kind!==kind) {
            assert.equal(next.enabled(other.kind),policy.enabled(other.kind),key+' 不影响 '+other.key);
        }
    }
});

test('输入框：总开关不重置子项，图片三档与插件显式开启可持久化', () => {
    const dirty=normalizeSettings(makeDeps({stored:{aiInlinePlugin:'true',aiComposerImageMode:'bad'}}).deps);
    assert.equal(dirty.aiInlinePlugin,false);
    assert.equal(dirty.aiComposerImageMode,'thumbnail');
    const signatures=new Set<string>();
    for(const mode of ['chip','tray','thumbnail']) {
        const stored={aiRichComposer:false,aiComposerImageMode:mode,aiInlinePlugin:true,aiInlineFile:false,aiInlineUrl:false};
        const saved=JSON.parse(JSON.stringify(normalizeSettings(makeDeps({stored}).deps)));
        const restored=normalizeSettings(makeDeps({stored:saved}).deps);
        const off=composerDisplayPolicy(restored);
        assert.equal(off.mode,mode);
        assert.ok(COMPOSER_ENTITY_SPECS.every(({kind})=>!off.enabled(kind) && !off.inline({kind})));
        const on=composerDisplayPolicy({...restored,aiRichComposer:true});
        assert.notEqual(off.signature,on.signature);
        assert.equal(on.enabled('image'),mode!=='tray');
        assert.equal(on.enabled('plugin'),true);
        assert.equal(on.enabled('url'),false);
        assert.equal(on.enabled('file'),false);
        assert.equal(on.inline({kind:'file',source:'paste'}),true);
        signatures.add(on.signature);
    }
    assert.equal(signatures.size,3);
});

test('数值夹取：editorLineHeight 超出 1.2–2 被夹回', () => {
    const {deps} = makeDeps({stored: {editorLineHeight: 99}});
    assert.equal(normalizeSettings(deps).editorLineHeight, 2);
    const {deps: d2} = makeDeps({stored: {editorLineHeight: -5}});
    assert.equal(normalizeSettings(d2).editorLineHeight, 1.2);
    const {deps: d3} = makeDeps({stored: {editorLineHeight: 'x'}});
    assert.equal(normalizeSettings(d3).editorLineHeight, 1.5, '非数字回落 1.5');
});

test('白名单回落：closeAction / sidebarView / openMode', () => {
    const {deps} = makeDeps({stored: {closeAction: 'bogus', sidebarView: 'nope', openMode: 'window'}});
    const s = normalizeSettings(deps);
    assert.equal(s.closeAction, 'exit', '未知关闭行为回落退出（藏窗口是不可见的坑）');
    assert.equal(s.sidebarView, 'files');
    assert.equal(s.openMode, 'tab', 'openMode 只支持 tab');
});

test('主题迁移：旧 9 套主题 → 新 UI 主题 + 代码主题', () => {
    const {deps} = makeDeps({stored: {theme: 'darcula', codeStyle: 'darcula'}});
    const s = normalizeSettings(deps);
    assert.equal(s.theme, 'dark', 'darcula 必须迁移到 dark');
    assert.equal(s.codeStyle, 'darcula');
});

test('细粒度注入开关：aiInjectContext=false 且无细粒度键时全部置 false', () => {
    const {deps} = makeDeps({stored: {aiInjectContext: false}});
    const s = normalizeSettings(deps);
    assert.equal(s.aiInjectRoot, false);
    assert.equal(s.aiInjectActiveFile, false);
    assert.equal(s.aiInjectTimeContext, true, '时间快照是后加的开关，不进旧总开关迁移：存量用户保持开启');

    // 用户已显式设置过细粒度键 → 不覆盖
    const {deps: d2} = makeDeps({stored: {aiInjectContext: false, aiInjectRoot: true}});
    assert.equal(normalizeSettings(d2).aiInjectRoot, true, '用户显式值不得被迁移覆盖');
});

test('时间快照注入开关：缺键补默认开，显式 false 保留', () => {
    const {deps} = makeDeps({stored: {}});
    assert.equal(normalizeSettings(deps).aiInjectTimeContext, true, '缺键时应补为开启（与其它注入开关同口径）');
    const {deps: d2} = makeDeps({stored: {aiInjectTimeContext: false}});
    assert.equal(normalizeSettings(d2).aiInjectTimeContext, false, '用户显式关闭必须保留');
});

test('界面字体出厂默认迁移：inter → system 只跑一次，之后用户选回 Inter 不被覆盖', () => {
    const {deps} = makeDeps({stored: {uiFont: 'inter'}});
    const s = normalizeSettings(deps);
    assert.equal(s.uiFont, 'system', '停在旧出厂值 inter 的配置应跟到新默认 Segoe UI');
    assert.equal(s.uiFontSegoeDefaultMigrated, true);

    // 迁移过的配置里用户显式选回 Inter：不得再被翻回 system
    const again = normalizeSettings({...deps, stored: {...s, uiFont: 'inter'}});
    assert.equal(again.uiFont, 'inter', '迁移只一次，用户显式选择必须保留');

    // 非法值回落新默认
    const {deps: d2} = makeDeps({stored: {uiFont: 'not-a-font'}});
    assert.equal(normalizeSettings(d2).uiFont, 'system');
});

test('AI 面板字号出厂默认迁移：14 → 15 只跑一次，显式选别的值不动', () => {
    const {deps} = makeDeps({stored: {aiChatFont: 14}});
    const s = normalizeSettings(deps);
    assert.equal(s.aiChatFont, 15, '停在旧出厂值 14 的配置应跟到新默认 15');
    assert.equal(s.aiChatFont15Migrated, true);

    const {deps: d2} = makeDeps({stored: {aiChatFont: 18}});
    assert.equal(normalizeSettings(d2).aiChatFont, 18, '用户显式选过的字号必须保留');

    // 迁移过的配置里用户显式选回 14：不得再被翻回 15
    const again = normalizeSettings({...deps, stored: {...s, aiChatFont: 14}});
    assert.equal(again.aiChatFont, 14, '迁移只一次，用户显式选择必须保留');

    // 缺键回落新默认
    const {deps: d3} = makeDeps({stored: {}});
    assert.equal(normalizeSettings(d3).aiChatFont, 15);
});

test('AI 面板停靠侧：出厂默认左侧，存量 right 迁一次，之后手动选右不被覆盖', () => {
    assert.equal(createDefaultSettings({defaultNewFileMenu: () => ({})}).aiPanelSide, 'left', '出厂默认左侧');
    assert.equal(normalizeSettings(makeDeps().deps).aiPanelSide, 'left', '旧配置缺该键 → 左侧');

    // 停在旧出厂值 right 的存量配置跟一次
    const {deps} = makeDeps({stored: {aiPanelSide: 'right'}});
    const s = normalizeSettings(deps);
    assert.equal(s.aiPanelSide, 'left', '停在旧默认 right 的配置应跟到新默认 left');
    assert.equal(s.aiPanelSideLeftDefaultMigrated, true);

    // 迁移过的配置里用户显式选回 right：不得再被翻回 left
    const again = normalizeSettings({...deps, stored: {...s, aiPanelSide: 'right'}});
    assert.equal(again.aiPanelSide, 'right', '迁移只一次，用户显式选择必须保留');

    // 脏值回落新默认
    const {deps: d2} = makeDeps({stored: {aiPanelSide: 'bogus'}});
    assert.equal(normalizeSettings(d2).aiPanelSide, 'left');
});

test('formatSettings：保留用户自定义并补齐每个格式的默认键', () => {
    const {deps} = makeDeps({stored: {formatSettings: {csv: {view: 'text'}}}});
    const s = normalizeSettings(deps);
    assert.equal(s.formatSettings.csv.view, 'table', 'csv view 白名单只有 table/tree/text，历史迁移到 table');
    assert.ok(s.formatSettings.json, 'json 默认键必须补齐');
});

test('键位副作用：生效风格被推给 keymap，非法值回落默认', () => {
    const {deps, keyStyleCalls} = makeDeps({stored: {keyStyle: 'not-a-style'}});
    const s = normalizeSettings(deps);
    assert.equal(keyStyleCalls.length, 1, 'setKeyStyle 必须调用且只调用一次');
    assert.equal(keyStyleCalls[0], s.keyStyle);
});

test('不修改入参：stored 对象保持原样', () => {
    const stored = {preCommands: [{id: 'a'}], editorLineHeight: 99};
    const snapshot = JSON.parse(JSON.stringify(stored));
    const {deps} = makeDeps({stored});
    normalizeSettings(deps);
    assert.deepEqual(stored, snapshot, '归一化会就地改写调用方的配置对象');
});
