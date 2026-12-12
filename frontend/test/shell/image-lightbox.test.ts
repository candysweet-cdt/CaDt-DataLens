// 图片灯箱交互护栏：锁住「点空白可关闭 / 放大不漂移」两处修复，
// 防止后续改动把 setPointerCapture 提前、或把缩放锚点退回 stage 可视区硬算。
// 灯箱是 DOM 密集组件，这里用源码断言钉住关键契约（与 overlay-esc-guard 同风格）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = readFileSync(join(ROOT, 'src', 'core', 'ui', 'image-lightbox.ts'), 'utf8');

test('单击不捕获指针：setPointerCapture 只在真正拖动后才调用', () => {
    const down = SRC.match(/stage!\.addEventListener\('pointerdown'[\s\S]*?\n        \}\);/);
    assert.ok(down, '应存在 stage 的 pointerdown 监听');
    assert.ok(!/setPointerCapture/.test(down[0]), 'pointerdown 里不得直接 setPointerCapture——会改写 click.target 让关闭判定失真');

    const move = SRC.match(/stage!\.addEventListener\('pointermove'[\s\S]*?\n        \}\);/);
    assert.ok(move, '应存在 stage 的 pointermove 监听');
    assert.ok(/dragMoved/.test(move[0]) && /setPointerCapture/.test(move[0]),
        'setPointerCapture 应放在 dragMoved 判定之后的拖动分支里');
});

test('点空白关闭用 pointerdown 记下的原始 target，且 dragMoved 判断后即清', () => {
    assert.ok(/downTarget\s*=\s*e\.target/.test(SRC), 'pointerdown 应记录原始 target');
    const click = SRC.match(/root!\.addEventListener\('click'[\s\S]*?\n        \}\);/);
    assert.ok(click, '应存在 root 的 click 关闭监听');
    assert.ok(/downTarget/.test(click[0]), 'click 关闭判定应基于 downTarget，而非被捕获改写的 e.target');
    assert.ok(/dragMoved\s*=\s*false/.test(click[0]), 'click 处理后应清 dragMoved，避免残留标志让后续单击关不掉');
});

test('从图片预览对话框点图进全屏前先关对话框，避免 modal 盖住灯箱', () => {
    // 预览对话框是 modal 档（z 3100），灯箱是 lightbox 档（z 1100）：两者同时开着时
    // 对话框会盖在灯箱上挡住大图。点图进全屏必须先 closeAIDialog 再 showImageFullscreen。
    // AP-17e：预览对话框/灯箱已下沉 chat/ai-image-preview.ts，断言不变、只换读取文件
    const PREVIEW = readFileSync(join(ROOT, 'src', 'ai', 'chat', 'ai-image-preview.ts'), 'utf8');
    const click = PREVIEW.match(/img\.addEventListener\('click', \(\) => \{[\s\S]{0,300}?closeAIDialog\(\);[\s\S]{0,300}?showImageFullscreen\(image\);/);
    assert.ok(click, '预览图 click 应先 closeAIDialog() 再 showImageFullscreen(image)');
});

test('缩放锚点基于图片实际渲染框（getBoundingClientRect），不拿 stage 可视区硬算', () => {
    const zoom = SRC.match(/function zoomAt\([\s\S]*?\n    \}/);
    assert.ok(zoom, '应存在 zoomAt');
    assert.ok(/img!\.getBoundingClientRect\(\)/.test(zoom[0]), '缩放前后应取图片实际渲染框算锚点比例');
    assert.ok(/stage!\.scrollLeft\s*\+=/.test(zoom[0]) && /stage!\.scrollTop\s*\+=/.test(zoom[0]),
        '应把缩放后的锚点位移补进 scroll，而不是旧式 scrollLeft = contentX * ratio 覆盖');
});

test('宿主整段重建后灯箱能重搭 DOM，且全局监听不重复注册', () => {
    const built = SRC.match(/function ensureBuilt\([\s\S]*?\n    \}/);
    assert.ok(built, '应存在 ensureBuilt');
    assert.ok(/root!?\.isConnected/.test(built[0]),
        '应按 isConnected 判活：宿主 textContent=\'\' 重建后旧引用仍在、但节点已脱离文档');
    assert.ok(/root\s*=\s*null/.test(built[0]), '失联时应丢弃旧 root 引用以便重搭 DOM');
    assert.ok(!/addEventListener\('resize'/.test(built[0]) && !/MutationObserver/.test(built[0]),
        '全局监听不得放在 ensureBuilt 内，否则每次重建都会重复注册');
});

test('全屏灯箱提供缩小、放大、适应窗口，并在宿主尺寸变化时保持适配', () => {
    assert.match(SRC, /makeBtn\('minus', '缩小'/);
    assert.match(SRC, /makeBtn\('plus', '放大'/);
    assert.match(SRC, /makeBtn\('expand-diagonal', '适应窗口'/);
    assert.match(SRC, /zoomInBtn!\.addEventListener\('click', \(\) => zoomAt\(null, null, 1\.18\)\)/);
    assert.match(SRC, /zoomOutBtn!\.addEventListener\('click', \(\) => zoomAt\(null, null, 1 \/ 1\.18\)\)/);
    assert.match(SRC, /fitBtn!\.addEventListener\('click'[\s\S]*?computeFit\(\)/);
    assert.match(SRC, /new ResizeObserver\(resizeToFit\)/, '宿主面板尺寸变化必须触发重算');
    assert.match(SRC, /resizeObserver\.observe\(stage!\)/, '观察的是实际可视区域 stage');
    assert.match(SRC, /if \(resizeObserver\) resizeObserver\.disconnect\(\)/, '关闭时断开观察器');
});
