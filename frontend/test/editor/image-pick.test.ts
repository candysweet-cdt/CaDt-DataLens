// image-pick.test.ts：取色器纯函数（core/image-pick.js）+ 图片信息/取色接线对账（node:test，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {imagePickPoint, formatColorHex, formatColorRgb} from '../../src/editor/tools/image-pick.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

// ── 坐标逆变换 ───────────────────────────────────────────────────────────

test('imagePickPoint：显示坐标按比例映射到原图像素', () => {
    const rect = {left: 100, top: 50, width: 400, height: 200};
    // 2×2 图：左上角像素
    assert.deepEqual(imagePickPoint(100, 50, rect, 2, 2), {x: 0, y: 0, inside: true});
    // 左上象限内一点
    assert.deepEqual(imagePickPoint(299.9, 50.1, rect, 2, 2), {x: 0, y: 0, inside: true});
    // 右下象限：fx=0.5→x=1，fy=0.5→y=1
    assert.deepEqual(imagePickPoint(300, 150, rect, 2, 2), {x: 1, y: 1, inside: true});
    assert.deepEqual(imagePickPoint(400, 250, rect, 8, 4).inside, false); // 恰好越界（右/下边）
});

test('imagePickPoint：图外悬停返回 inside=false（放大镜隐藏的判据）', () => {
    const rect = {left: 0, top: 0, width: 100, height: 100};
    assert.equal(imagePickPoint(-5, 50, rect, 10, 10).inside, false);
    assert.equal(imagePickPoint(50, 150, rect, 10, 10).inside, false);
});

test('imagePickPoint：0 尺寸矩形不除零（防御性钳制）', () => {
    const out = imagePickPoint(10, 10, {left: 0, top: 0, width: 0, height: 0}, 5, 5);
    assert.equal(out.inside, false);
});

// ── 色值格式化 ───────────────────────────────────────────────────────────

test('formatColorHex：大写 #RRGGBB，钳制 0–255', () => {
    assert.equal(formatColorHex(0, 128, 255), '#0080FF');
    assert.equal(formatColorHex(255, 255, 255), '#FFFFFF');
    assert.equal(formatColorHex(300, -5, 10.4), '#FF000A'); // 越界钳制 + 四舍五入
    assert.equal(formatColorHex(undefined, 1, 2), '#000102'); // 非数值按 0
});

test('formatColorRgb：十进制口径', () => {
    assert.equal(formatColorRgb(12, 34, 56), 'rgb(12, 34, 56)');
    assert.equal(formatColorRgb(400, 0, 0), 'rgb(255, 0, 0)');
});

// ── 接线对账 ─────────────────────────────────────────────────────────────

test('图片视图接线：工具条两开关 + 平移短路 + Esc 元素级监听', () => {
    const sp = read('src/editor/views/editor-split-preview.ts');
    // 工具条与开关
    assert.match(sp, /image-preview-toolbar/);
    assert.match(sp, /iconSvg\('info'\)/);
    assert.match(sp, /iconSvg\('eyedropper'\)/);
    assert.match(sp, /toggleImageInfo\(doc\)/);
    assert.match(sp, /toggleImagePick\(doc\)/);
    // 取色模式平移短路（image-tools.md §3.4）
    assert.match(sp, /if \(doc\.imagePickMode\) return; \/\/ 取色模式下平移短路/);
    // 离屏 canvas 生命周期：开启时创建、退出即释放、不缓存全图 ImageData（单点 getImageData）
    assert.match(sp, /doc\.imagePickCanvas = canvas;/);
    assert.match(sp, /doc\.imagePickCanvas = null; \/\/ 离屏 canvas 退出即释放/);
    assert.match(sp, /getImageData\(x, y, 1, 1\)/);
    // Esc 走元素级监听，不挂 document 级（overlay-esc-guard 口径）
    assert.match(sp, /lens\.addEventListener\('keydown', onKey\);/);
    assert.doesNotMatch(sp, /document\.addEventListener\('?(keydown|pointerdown)/);
    // 跨域污染兜底（非空 catch，明示原因）
    assert.match(sp, /该图源不支持取色/);
    assert.match(sp, /取色失败：/);
    // 迟到的信息结果不碰已关闭的面板
    assert.match(sp, /doc\.imageInfoEl !== panel\) return;/);
});

test('信息面板口径：无 EXIF 明示、GPS 只给度分摘要、Orientation 不做二次旋转', () => {
    const sp = read('src/editor/views/editor-split-preview.ts');
    assert.match(sp, /add\('EXIF', '无'\)/);
    assert.match(sp, /info\.hasGps \? '有 · '/);
    assert.match(sp, /ORIENTATION_LABELS(?:\s+as\s+Record<number, string>)?\)?\[info\.orientation\]/);
    assert.doesNotMatch(sp, /rotate|transform: rotate/); // 只报告不旋转
});

test('接线链完整：split-preview → editor-groups → main → 右键菜单', () => {
    // split-preview return
    const sp = read('src/editor/views/editor-split-preview.ts');
    assert.match(sp, /toggleImageInfo,\n\s*applyImageZoom,/);
    // editor-groups 转发（函数 + return 清单 + menusDeps）
    const groups = read('src/editor/editor-groups.ts');
    assert.match(groups, /const toggleImageInfo = \(\.\.\.a: Parameters<typeof splitPreview\.toggleImageInfo>\) => splitPreview\.toggleImageInfo\(\.\.\.a\);/);
    assert.match(groups, /menusDeps\.toggleImageInfo = \(\.\.\.a: Parameters<typeof splitPreview\.toggleImageInfo>\) => splitPreview\.toggleImageInfo\(\.\.\.a\);/);
    assert.match(groups, /showImageMenu, toggleImageInfo,/);
    // main.js 解构 + editorMenus deps
    const main = read('src/main.ts');
    assert.match(main, /get toggleImageInfo\(\) \{ return toggleImageInfo; \},/);
    // 右键菜单入口
    const menus = read('src/editor/menus/editor-export-menus.ts');
    assert.match(menus, /label: '图片信息', icon: 'info'/);
    assert.match(menus, /deps\.toggleImageInfo && deps\.toggleImageInfo\(doc\)/);
});

test('图标与 mock：eyedropper 已注册、ReadImageInfo mock 同名、绑定基线含 ReadImageInfo', () => {
    assert.match(read('src/core/icons.ts'), /'eyedropper':/);
    assert.match(read('src/dev/mock-backend.ts'), /async ReadImageInfo\(path: any\)/);
    assert.match(read('../testdata/app_bindings_baseline.txt'), /^ReadImageInfo$/m);
});
