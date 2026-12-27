// test/ai/ai-model-editor-target.test.ts —— 模型账号编辑器「编辑目标」绑定守卫。
//
// 用户实测：在独立设置窗里对别的账号点「编辑」，弹层里却是列表第一个账号（Deepseek）。
// 根因：openModelEditor 编辑已有账号时顺手把窗口当前账号（config.activeProfileId）改成被编辑账号
// 并落盘，表单又经 activeProfile() 读窗口当前账号；另一个窗口（主窗口）收到广播后重载配置、
// 会话同步把 activeProfileId 回写成会话模型账号（或归一化找不到 id 时回落 profiles[0]），
// 打开着的编辑器刷新一下就跳成列表第一个账号。
//
// 口径：编辑器表单 / 字段绑定一律跟 modelEditorState（editingId / newId）；
// 打开「编辑已有账号」不写 activeProfileId 也不落盘；新建账号保存后仍成为当前账号。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const modelSettings = readFileSync(
    fileURLToPath(new URL('../../src/ai/settings/ai-model-settings.ts', import.meta.url)), 'utf8');
const dialogSrc = readFileSync(
    fileURLToPath(new URL('../../src/ai/settings/ai-settings-dialog.ts', import.meta.url)), 'utf8');

function between(src: string, startMark: string, endMark: string): string {
    const a = src.indexOf(startMark);
    assert.ok(a >= 0, '找不到起点：' + startMark);
    const b = src.indexOf(endMark, a + startMark.length);
    assert.ok(b >= 0, '找不到终点：' + endMark);
    return src.slice(a, b);
}

test('编辑器编辑目标取 modelEditorState（editingId / newId），不取窗口当前账号', () => {
    const fn = between(modelSettings, 'function editorTarget()', '// 「更多」菜单里的测试连接');
    assert.ok(fn.includes('modelEditorState'), '编辑目标必须来自 modelEditorState');
    assert.ok(fn.includes('state.isCreate ? state.newId : state.editingId'), '新建看 newId，编辑看 editingId');
    assert.ok(!fn.includes('activeProfileId'), '编辑目标不得读 config.activeProfileId');
    assert.ok(modelSettings.includes('editorOpen: () => !!modelEditorState'), '必须暴露 editorOpen 给设置页判断');
    assert.ok(modelSettings.includes('editorTarget,'), '必须导出 editorTarget');
});

test('打开「编辑已有账号」不改窗口当前账号、不落盘', () => {
    const open = between(modelSettings, 'function openModelEditor(', '    function switchEditorAccount(');
    const assign = open.indexOf('getConfig().activeProfileId = profile.id');
    assert.ok(assign >= 0, '新建分支仍要设当前账号');
    assert.ok(open.includes('if (modelEditorState.isCreate) {'), '设当前账号 / 落盘必须被 isCreate 包住');
    const beforeAssign = open.slice(0, assign);
    const guard = beforeAssign.lastIndexOf('if (modelEditorState.isCreate) {');
    assert.ok(guard >= 0 && assign - guard < 400, 'activeProfileId 赋值只能出现在 isCreate 分支内');
    const guardBlock = open.slice(guard, open.indexOf('}', guard) + 1);
    assert.ok(guardBlock.includes('saveAIConfig()'), '新建仍按旧口径立刻落盘（取消时撤回）');
    const outsideGuard = open.replace(guardBlock, '');
    assert.ok(!outsideGuard.includes('saveAIConfig()'), '编辑已有账号路径不得在打开时落盘');
    assert.ok(!outsideGuard.includes('activeProfileId ='), '编辑已有账号路径不得改写 activeProfileId');
    assert.ok(!outsideGuard.includes('activeGroupId ='), '编辑已有账号路径不得改写 activeGroupId');
});

test('保存 / 取消：编辑已有账号不恢复 / 不改写窗口当前账号，新建才动；取消回滚多账号会话', () => {
    const close = between(modelSettings, 'function closeModelEditor(', '    // 左侧常驻模型列表');
    assert.ok(close.includes('const profile = editorTarget() || activeProfile();'), '保存目标取编辑目标');
    const saveBranch = close.slice(0, close.indexOf('const activeAccount'));
    assert.ok(saveBranch.includes('if (state.isCreate && profile) {'), '保存时只有新建账号才设当前账号 / 所属组');
    const saveGuard = saveBranch.slice(saveBranch.indexOf('if (state.isCreate && profile) {'));
    const saveGuardBlock = saveGuard.slice(0, saveGuard.indexOf('}') + 1);
    assert.ok(saveGuardBlock.includes('activeProfileId = profile.id'), '新建保存后成为当前账号');
    assert.ok(!saveBranch.replace(saveGuardBlock, '').includes('activeProfileId ='), '编辑已有账号保存不改窗口当前账号');
    assert.ok(!saveBranch.replace(saveGuardBlock, '').includes('activeGroupId ='), '编辑已有账号保存不改外部选中组');
    const cancel = close.slice(close.indexOf('// 取消：'));
    assert.ok(cancel.includes('state.snapshots'), '取消应恢复所有访问过的已有账号快照');
    assert.ok(cancel.includes('!createdSet.has(item.id)'), '取消应剔除会话内全部新建账号');
    assert.ok(cancel.includes('getConfig().activeProfileId = state.previousActiveId'), '取消恢复窗口原选中账号');
});

test('左侧点模型行只切选中条目，星标 / 设为默认才改默认模型；账号页也有拉取入口', () => {
    const rows = between(modelSettings, '    function renderModelEntries(', '\n// ===== 条目增删改');
    assert.ok(rows.includes('onSelect: (id: string) => {'));
    const onSelectBody = rows.slice(rows.indexOf('onSelect: (id: string) => {'), rows.indexOf('onSetDefault:'));
    assert.ok(onSelectBody.includes('modelEditorState.entryId = id'), '点行更新右侧选中条目');
    assert.ok(!onSelectBody.includes('saveAIConfig()') && !onSelectBody.includes('activeModelId ='), '点行不改默认模型也不落盘');
    const setDefault = between(modelSettings, 'function setDefaultEditorEntry(', '    function addEditorEntry(');
    assert.ok(setDefault.includes('rememberEffectiveModelId('), '星标 / 设为默认走默认模型记忆');
    assert.ok(dialogSrc.includes('pullModelsForEditor') && dialogSrc.includes('editorAcctModelsBtn'), '账号页拉取按钮与模型页共用拉取逻辑');
});

test('表单条目操作走编辑目标；设置页表单在编辑器打开时取编辑目标', () => {
    for (const name of ['renderModelEntries', 'addEditorEntry', 'deleteEditorEntry']) {
        const at = modelSettings.indexOf('function ' + name + '(');
        assert.ok(at >= 0, '找不到函数：' + name);
        const next = modelSettings.indexOf('\n    function ', at + 10);
        const fn = modelSettings.slice(at, next < 0 ? undefined : next);
        assert.ok(fn.includes('const profile = editorTarget() || activeProfile();'), name + ' 必须走编辑目标');
    }
    const wrapper = between(dialogSrc, 'const windowActiveProfile = ctx.activeProfile;', 'const appControlOn = ctx.appControlOn;');
    assert.ok(wrapper.includes('function activeProfile()'), '设置页 activeProfile 要包一层');
    assert.ok(wrapper.includes('editorOpenOf && editorOpenOf()'), '编辑器打开时切换取编辑目标');
    assert.ok(wrapper.includes('return windowActiveProfile();'), '编辑器关闭时仍取窗口当前账号');
    assert.ok(dialogSrc.includes('editorTargetOf = () => modelMod.editorTarget();'), '构造完成后晚绑定编辑目标');
});
