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
    const click = PREVIEW.match(/img\.addEventListener\('click', \(\) => \{[\s\S]{0,300}?closeAIDialog\(\);[\s\S]{0,300}?showImageFullscreen\(image(?:,\s*\w+)?\);/);
    assert.ok(click, '预览图 click 应先 closeAIDialog() 再 showImageFullscreen(image)');
    assert.ok(/showImageFullscreen\(image,\s*img\)/.test(PREVIEW), '点预览图进全屏要把来源 img 传给灯箱做原位展开');
    assert.ok(/open\(image,\s*src,[^\n]+,\s*\{origin:\s*img\}\)/.test(PREVIEW), '正文 Markdown 图点击也要传来源 img');
});

test('原位展开 / 缩回飞行：来源缩略图从 openOptions.origin 取，关闭先飞回再收尾', () => {
    assert.match(SRC, /import \{createLightboxFlight\} from '\.\/image-lightbox-flight\.ts';/);
    assert.match(SRC, /openOptions && openOptions\.origin instanceof HTMLImageElement/);
    assert.match(SRC, /flight = createLightboxFlight\(root!\)/, 'ensureBuilt 时重建飞行层');
    const open = SRC.slice(SRC.indexOf('function open('), SRC.indexOf('function startOpenFlight'));
    assert.ok(open.includes('startOpenFlight()'), '图加载完成后从来源缩略图展开');
    const close = SRC.slice(SRC.indexOf('function close('), SRC.indexOf('return {open, close'));
    assert.ok(close.includes('flight.play(') && close.includes('out: true'), '关闭走缩回飞行');
    assert.ok(close.includes('onDone: () => {') && close.includes('finalizeClose()'), '飞行结束才真正收尾');
    assert.ok(close.includes('if (!opened || closing) return;'), '关闭中重复触发不重复播放');
    assert.ok(close.includes('origin.isConnected'), '来源已脱离 DOM 时不飞回');
});

test('飞行模块：宿主矩形内裁剪、减弱动效跳过、超时兜底与清理', () => {
    const FLIGHT = readFileSync(join(ROOT, 'src', 'core', 'ui', 'image-lightbox-flight.ts'), 'utf8');
    assert.ok(FLIGHT.includes('photoGeometry(request.origin, view)'), '来源几何按灯箱宿主矩形裁剪');
    assert.ok(FLIGHT.includes('photoMask(from, box)') && FLIGHT.includes('photoTransform(from, box, clone)'), '复用几何模块的 mask/transform');
    assert.ok(FLIGHT.includes("matchMedia('(prefers-reduced-motion: reduce)')") && FLIGHT.includes('request.onDone()'), '减弱动效直接收尾');
    assert.ok(FLIGHT.includes('timer = window.setTimeout(done, duration + 80)'), 'WebView 后台/丢帧时超时兜底');
    assert.ok(FLIGHT.includes('.finished.then(done, done)'), '动画结束或取消都收尾');
    assert.ok(FLIGHT.includes('layer.hidden = true') && FLIGHT.includes("clone.removeAttribute('src')"), 'clear 收回克隆层');
    assert.ok(FLIGHT.includes("hiddenImg.style.visibility = ''"), '被隐藏的灯箱图在收尾恢复');
    assert.ok(FLIGHT.includes('if (token !== generation) return;'), '过期飞行回调不得收尾新的飞行');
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
