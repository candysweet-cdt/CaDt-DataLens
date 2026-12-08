// ESC 弹层栈护栏：全局 Esc 归 core/overlay-stack.js 的栈序分发——
// 一次 Esc 只退栈顶层；旧「main.js 手写优先级链 + AI 弹窗让路 + env 编辑器抢跑」全部退役。
// 历史根因（留档）：main.js 在 window 捕获阶段无条件 closeTopDialog()（只认设置对话框栈），
// 比 ai-panel.ts 冒泡阶段的 closeAIDialog() 先执行，导致设置窗里以 top 方式打开的 AI 二级
// 弹层被 Esc 连带误关。无法在 node 里派发真实键盘事件，按项目惯例用源码断言钉住接线。
import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

test('main.js：Esc 分支先走弹层栈分发，兜底只在栈真空时执行', () => {
    const main = readImpls(['main', 'global-keydown']);
    // 直接锚定 dispatchEscape 调用点：main.ts 里另有无关的 Escape 判断，
    // 按 "if (e.key === 'Escape')" 找会先撞上它。
    const dispatchAll = main.indexOf('overlayStack.dispatchEscape(e)');
    assert.ok(dispatchAll >= 0, '应有全局 ESC 分支');
    const block = main.slice(Math.max(0, dispatchAll - 400), dispatchAll + 400);
    const dispatchAt = block.indexOf('overlayStack.dispatchEscape(e)');
    const fallbackAt = block.indexOf('closeTopDialog()');
    assert.ok(fallbackAt > dispatchAt, 'closeTopDialog 只能是栈之后的兜底');
    assert.match(block.slice(dispatchAt, fallbackAt), /size\(\) === 0/,
        '兜底必须带 size 空栈守卫——栈让路（Shift+Esc / data-esc-local）时不能关设置窗');
    assert.ok(!block.includes('isAIDialogOpen'), '旧的 isAIDialogOpen 让路查询应已删除');
});

test('main.js：弹层栈监听先于一切弹层工厂安装', () => {
    const main = readImpls(['main', 'global-keydown']);
    const installAt = main.indexOf('overlayStack.install(window)');
    assert.ok(installAt >= 0, 'main.js 要安装弹层栈监听');
    // 关键约束：install 必须出现在第一个弹层工厂（createSettingsUI）之前，
    // 否则 window 捕获阶段按注册顺序执行时抢不到 stopImmediatePropagation。
    const firstFactoryAt = main.indexOf('createSettingsUI(');
    assert.ok(firstFactoryAt > installAt, 'install 必须先于第一个弹层工厂（createSettingsUI）');
});

test('ai-panel.ts：AI 弹窗经 openAIDialog 进栈，旧让路查询已移除', () => {
    const manage = read('ai/settings/ai-manage-dialogs.ts');
    // AI 弹窗改由 core/ui/modal-shell 装配（外壳内部注册 overlay-stack，modal 档）
    assert.match(manage, /createModal\(\{[\s\S]*?id: 'ai-dialog'/,
        'AI 弹窗要向 modal-shell 注册（外壳再进全局弹层栈）');
    assert.match(manage, /mask: 'auto'/, 'AI 弹窗是「容器即遮罩」形态');
    assert.match(manage, /onClose: \(\) => \{ closeAIDialog\(\); return true; \}/, 'Esc 收口到 closeAIDialog');
    const panel = stripTypes(read('ai/ai-panel.ts'));
    assert.ok(!panel.includes('isAIDialogOpen'), 'isAIDialogOpen 查询已随栈退役');
    // 面板自己的 Esc 监听只收面板内小浮层，不再关 AI 弹窗本体
    assert.ok(!/if \(e\.key === 'Escape'\)[\s\S]{0,200}closeAIDialog\(\)/.test(panel),
        'ai-panel 的 Esc 监听不得再直接关 AI 弹窗（归栈管）');
});

test('settings-dialogs.js：对话框族逐个进栈，遮罩作 underEl', () => {
    const dialogs = read('settings/runtime/settings-dialogs.ts');
    assert.match(dialogs, /overlayStack\.open\(\{[\s\S]*?id: 'settings-dialog'/,
        'openDialogEl 要把对话框注册进全局弹层栈');
    assert.match(dialogs, /underEl: deps\.elsDialogs\.mask/, '共享遮罩必须作 underEl 钉档位地板');
    assert.match(dialogs, /disposeFamilyHandlesExcept\(null\)/, 'closeDialogs 要把全族出栈');
});

test('旧跨层特判已退役：抢跑监听与 DOM 反查', () => {
    const envvars = read('settings/panes/settings-pane-envvars.ts');
    assert.ok(!/addEventListener\('keydown'[\s\S]{0,120}stopImmediatePropagation/.test(envvars),
        '环境变量编辑器的 window capture 抢跑监听应已删除（归栈）');
    const lightbox = read('core/ui/image-lightbox.ts');
    assert.ok(!lightbox.includes("querySelector('.ctx-menu"), '灯箱的右键菜单 DOM 反查应已删除（归栈）');
    const gitBranch = read('shell/titlebar/titlebar-git-branch.ts');
    assert.ok(!/isToolbarPopOpen\(deps\.els\.runConfigPop\) && e\.key === 'Escape'/.test(gitBranch),
        '标题栏三弹层的逐个点名 Esc 应已删除（归栈）');
});

test('栈模块契约：档位表与分发器存在', () => {
    const stack = read('core/ui/overlay-stack.ts');
    for (const tier of ['bar: 100', 'lightbox: 1100', 'dialog: 2100', 'modal: 3100', 'popover: 4100', 'menu: 5100']) {
        assert.ok(stack.includes(tier), `档位表缺 ${tier}`);
    }
    assert.match(stack, /dispatchEscape/, '要有 Esc 分发器');
    assert.match(stack, /stopImmediatePropagation/, '消费时要抢占旧监听');
});
