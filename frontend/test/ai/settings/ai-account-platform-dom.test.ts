// ai-account-platform-dom.test.ts：独立设置窗账号编辑「模型平台」下拉（真 DOM）。
//
// 复用主窗口同款 #dlg-model-editor 模板的最小骨架；断言字段可见、只列当前表键 + 通用、
// 旧账号默认通用、旧值不在表内保留提示、选中后保存落盘、新建账号默认通用。
import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const MODULES = ['./test/ai/settings/ai-account-platform-fixture.ts'];
const STRICT = {strict: true};

function modalEditorFixture(): string {
    const modalities = ['text', 'image', 'video', 'audio']
        .map(m => '<label><input type="checkbox" data-modality="' + m + '">' + m + '</label>').join('');
    return ''
        + '<div id="dlg-model-editor-mask" class="ai-model-editor-mask hidden"></div>'
        + '<div id="dlg-model-editor" class="dialog ai-model-editor hidden" role="dialog" aria-label="模型账号配置">'
        + '<div class="dialog-head"><div class="me-head-left"><span class="dialog-title" id="dlg-model-title">新建模型账号</span>'
        + '<div id="ai-model-view-seg-host"></div></div>'
        + '<button type="button" id="ai-model-editor-close">x</button></div>'
        + '<div class="dialog-body ai-model-editor-body">'
        + '<div id="me-account-view" hidden>'
        + '<span id="ai-opt-account-count">0</span><div id="ai-account-search-host"></div>'
        + '<div id="ai-opt-supplier-list"></div><div id="ai-account-new-host"></div><div id="ai-goto-models-host"></div>'
        + '<div id="ai-opt-account-fields">'
        + '<input id="ai-opt-name" class="mcfg-input">'
        + '<select id="ai-opt-provider" class="mcfg-select"><option value="openai">openai</option><option value="anthropic">anthropic</option><option value="responses">responses</option></select>'
        + '<input type="range" id="ai-opt-temp" min="0" max="2" step="0.1" value="0.7"><span id="ai-opt-temp-val"></span>'
        + '<span id="ai-opt-temp-na" hidden></span>'
        + '<input id="ai-opt-baseurl" class="mcfg-input"><button type="button" id="ai-opt-baseurl-tip"></button>'
        + '<input type="checkbox" id="ai-opt-fullurl">'
        + '<input id="ai-opt-apikey" type="password" class="mcfg-input"><div id="ai-key-copy-host"></div>'
        + '<button type="button" id="ai-opt-key-toggle">显示</button>'
        + '<button type="button" id="ai-opt-test">测试连接</button><div id="ai-opt-models-acct-host"></div><span id="ai-opt-status">未测试</span>'
        + '<select id="ai-opt-proxy" class="mcfg-select"><option value="system">system</option><option value="direct">direct</option><option value="custom">custom</option></select>'
        + '<input id="ai-opt-proxy-url" class="mcfg-input">'
        + '<textarea id="ai-opt-headers" class="mcfg-input mcfg-textarea"></textarea>'
        + '<textarea id="ai-opt-extrabody" class="mcfg-input mcfg-textarea"></textarea>'
        + '<div id="ai-opt-sysinject-host"></div>'
        + '</div></div>'
        + '<div id="me-models-view">'
        + '<span id="ai-opt-model-count">1</span>'
        + '<div id="ai-opt-models-toolbar"><button type="button" id="ai-opt-models">拉取模型列表</button>'
        + '<button type="button" id="ai-opt-entry-add">新增模型</button></div>'
        + '<div id="ai-opt-group-toolbar-note" hidden>只读</div>'
        + '<div id="ai-model-search-host"></div><div id="ai-opt-entries" class="me-list"></div>'
        + '<div id="ai-opt-group-note" hidden>模型清单由账号分组 <strong id="ai-opt-group-name"></strong> 维护</div>'
        + '<span id="ai-opt-detail-default-tag" hidden>默认</span><span id="ai-opt-detail-sub"></span><div id="ai-opt-detail-actions-host"></div>'
        + '<fieldset id="ai-opt-model-fields-fs"><section id="ai-opt-model-card" class="mcfg-card">'
        + '<input id="ai-opt-model" class="mcfg-input">'
        + '<button type="button" id="ai-opt-catalog-fill" class="hidden"></button>'
        + '<input id="ai-opt-context" class="mcfg-input mcfg-input-sm"><span id="ai-opt-context-human"></span>'
        + '<input id="ai-opt-maxtokens" class="mcfg-input mcfg-input-sm"><span id="ai-opt-maxtokens-human"></span>'
        + '<input id="ai-opt-rpm" class="mcfg-input mcfg-input-sm">'
        + '<div id="ai-opt-modalities">' + modalities + '</div>'
        + '<div id="ai-opt-reasoning-group" hidden><span id="ai-opt-effort-meta"></span><div id="ai-opt-effort-seg-host"></div>'
        + '<div id="ai-opt-reasoning-select-wrap"><select id="ai-opt-reasoning" class="mcfg-select"><option value="">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></div></div>'
        + '<div id="ai-opt-mode-note-grid"><div id="ai-opt-reasoning-mode-group" hidden><div id="ai-opt-reasoning-mode-host"></div></div>'
        + '<div id="ai-opt-note-cell"><input id="ai-opt-note" class="mcfg-input"></div></div>'
        + '<div id="ai-opt-reasoning-custom-group" class="hidden"><div id="ai-opt-reasoning-custom-host"></div><span id="ai-opt-reasoning-custom-hint"></span></div>'
        + '<div id="ai-opt-thinking-group" hidden><span id="ai-opt-thinking-label"></span><input type="checkbox" id="ai-opt-thinking"><span id="ai-opt-budget-note"></span><input type="number" id="ai-opt-budget"><span id="ai-opt-budget-unit"></span><span id="ai-opt-thinking-hint"></span></div>'
        + '</section></fieldset></div>'
        + '<div id="ai-opt-dir" hidden></div>'
        + '</div>'
        + '<div class="dialog-footer"><div id="ai-dir-open-host"></div><button type="button" id="ai-model-editor-cancel">取消</button>'
        + '<button type="button" id="ai-model-editor-save">保存</button></div>'
        + '</div>';
}

test('独立设置窗账号编辑：模型平台下拉可见、只列表键 + 通用、默认通用、旧值保留提示、保存落盘', t => {
    inBrowser(t, MODULES, async ({verifyStandalonePlatformField}, check) => {
        await verifyStandalonePlatformField(check);
    }, '', modalEditorFixture(), STRICT);
});

test('独立设置窗账号编辑：系统提示词注入回填、保存落盘、清空保存即清掉', t => {
    inBrowser(t, MODULES, async ({verifyStandaloneSystemInjectField}, check) => {
        await verifyStandaloneSystemInjectField(check);
    }, '', modalEditorFixture(), STRICT);
});
