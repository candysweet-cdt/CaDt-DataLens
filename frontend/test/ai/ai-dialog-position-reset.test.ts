// 守卫：模型账号编辑器 / 环境变量编辑器靠 .dialog 的 translate(-50%,-50%) 居中，
// 而 createDialogDrag 拖头部会写内联 transform:none + left/top 像素值。打开时若不清，
// ui-dialog-in 入场动画结束后会回落到残留的内联定位，弹窗先偏一下再跳回（开合闪现）。
// 2026-12-08 起这两处都走 core/ui/modal-shell，清残留随之外壳内化（方案 §八），
// 守卫改成：外壳的复用路径必须清，且两个入口不得再各写一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');
const shellSrc = read('core/ui/modal-shell.ts');
const modelSrc = read('ai/settings/ai-model-settings.ts');
const envSrc = read('settings/panes/settings-pane-envvars.ts');

test('modal-shell 的复用路径清掉拖拽残留的内联定位', () => {
    // 只认「复用 + 有 style」的那段（动态外壳一次性，没有残留问题）
    assert.match(shellSrc, /if \(reuse && els\.card\.style\)/,
        '清残留必须限定在复用路径（动态外壳每次新建，不需要）');
    const at = shellSrc.indexOf('if (reuse && els.card.style)');
    const block = shellSrc.slice(at, at + 320);
    for (const prop of ['left', 'top', 'right', 'bottom', 'transform']) {
        assert.match(block, new RegExp(`els\\.card\\.style\\.${prop}\\s*=\\s*''`),
            `复用打开前必须清空内联 style.${prop}（防拖拽残留导致入场跳位）`);
    }
});

test('两个静态编辑器走 modal-shell，不再各自清一遍 style', () => {
    assert.match(modelSrc, /ensureModelEditorShell\(\)/, '模型编辑器应经外壳打开');
    assert.match(envSrc, /ensureEnvEditorShell\(\)/, '环境变量编辑器应经外壳打开');
    for (const [src, label] of [[modelSrc, 'openModelEditor'], [envSrc, 'openEnvVarEditor']]) {
        assert.doesNotMatch(src, /\.style\.left\s*=\s*''/,
            `${label} 不应再手写 style.left（清残留已收口到 modal-shell）`);
    }
});
