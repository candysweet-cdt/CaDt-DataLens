// titlebar-branch-popover-position.test.ts：分支弹层定位的接线守卫。
// 标题栏入口（窗口顶部）维持底部优先；AI 面板空会话作用域行的 compact 入口锚点在窗口底部，
// 必须把 placement 交给 placePopover 的 'auto' 才能在下方放不下时翻到锚点上方——
// 否则固定 'bottom' 会被视口钳到窗口顶部，弹层悬在中间、不贴锚点（实测截图为证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

test('titlebar-popovers：positionToolbarPopover 支持 placement 覆盖并透传给 placePopover', () => {
    const src = read('shell/titlebar/titlebar-popovers.ts');
    assert.match(src, /function positionToolbarPopover\([^)]*placement[^)]*\)/, '要有可覆盖的 placement 参数');
    assert.match(src, /placePopover\(pop, anchor, \{placement, gap: 6\}\)/, 'placement 要透传给 placePopover');
});

test('titlebar-git-branch：compact 分支弹层用 auto 翻上方，标题栏入口维持 bottom', () => {
    const src = read('shell/titlebar/titlebar-git-branch.ts');
    assert.match(src, /gitBranchPopState\.compact \? 'auto' : 'bottom'/, 'compact 入口要走 auto');
    assert.ok(!src.includes('deps.positionToolbarPopover(deps.els.gitBranchPop, state.anchor);'),
        '渲染路径不得再硬编码两参定位（会丢掉 compact 的翻上判定）');
    assert.ok(!src.includes('deps.positionToolbarPopover(deps.els.gitBranchPop, anchor);'),
        'showBranchMenu 的初始定位也不得绕过 positionGitBranchPopover');
});
