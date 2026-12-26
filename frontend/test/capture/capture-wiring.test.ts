// capture-wiring.test.ts：屏幕截图的接线对账（node:test，只读源码不跑 DOM）。
// 钉住跨文件的契约：独立入口登记、前端分区登记、事件登记、绑定税三处一致、图标注册、
// Esc 走弹层栈、capture 域的依赖方向、与 Go 的握手顺序、Go 侧的窗口形态与帧路由接线、
// 工具条二级菜单与标注选框的接线、钉在桌面的贴图窗。
// 方案见 docs/unfinished-plans/screen-capture.md（实施完成后在 docs/finished-plans/）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync, statSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = join(here, '..', '..');
const repo = join(frontend, '..');
const read = (rel: string): string => readFileSync(join(repo, rel), 'utf8');

const ENTRY = '/src/shell/windows/entries/capture-window.ts';
const PIN_ENTRY = '/src/shell/windows/entries/pin-window.ts';
const OCR_ENTRY = '/src/shell/windows/entries/ocr-window.ts';
const OVERLAY = 'frontend/src/capture/capture-overlay.ts';
const TOOLBAR = 'frontend/src/capture/toolbar/capture-toolbar.ts';
const POPOVER = 'frontend/src/capture/toolbar/capture-popover.ts';
const FLYOUT = 'frontend/src/capture/toolbar/capture-flyout.ts';
const PIN = 'frontend/src/capture/pin/capture-pin.ts';
const POINTER = 'frontend/src/capture/gesture/capture-pointer.ts';
const OCR_RESULT = 'frontend/src/capture/ocr/capture-ocr-result.ts';
const BINDINGS = ['ScreenCaptureStart', 'ScreenCaptureProgress', 'ScreenCaptureRegionAt', 'ScreenCaptureFinish', 'ScreenCaptureDismiss',
    'GetScreenCaptureSettings', 'ScreenCaptureClaim', 'ScreenCaptureRelease',
    'ScreenCapturePin', 'ScreenCapturePinReady', 'ScreenCapturePinZoom', 'ScreenCapturePinCopy', 'ScreenCapturePinSave',
    'ScreenCaptureOCR', 'ScreenCaptureOCRText', 'ScreenCaptureRememberSelection', 'ScreenCaptureDelay',
    'ScreenCaptureToAI', 'ScreenCaptureOpenInApp', 'ScreenCaptureReleaseImage'];

/** capture 域下的全部源码（含子目录，递归）。 */
function captureSources(dir = join(frontend, 'src', 'capture')): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) out.push(...captureSources(full));
        else if (/\.(ts|js|css)$/.test(name)) out.push(full);
    }
    return out;
}

test('独立入口：capture.html / pin.html / ocr.html 各只挂一个模块脚本，入口已登记进 Vite 的窗口入口表', () => {
    for (const [htmlName, entry, bodyClass] of [['capture.html', ENTRY, 'capture-only'], ['pin.html', PIN_ENTRY, 'pin-only'], ['ocr.html', OCR_ENTRY, 'ocr-only']]) {
        const html = read('frontend/' + htmlName);
        const scripts = [...html.matchAll(/<script\b([^>]*)>/g)];
        assert.equal(scripts.length, 1, htmlName + ' 的独立窗口脚本必须唯一');
        assert.match(scripts[0][1], /type="module"/);
        assert.match(scripts[0][1], new RegExp('src="' + entry.replaceAll('/', '\\/') + '"'));
        assert.match(html, new RegExp('<body class="' + bodyClass + '">'));
        assert.match(html, /<!-- shared-theme -->/, '主题引导脚本在构建期注入到这个占位上');
        assert.ok(existsSync(join(frontend, entry)), '入口文件必须真实存在：' + entry);
    }
    const vite = read('frontend/vite.config.js');
    assert.match(vite, /mode: 'capture', html: [^\n]*'\.\/capture\.html'/);
    assert.match(vite, new RegExp("entry: '" + ENTRY.replaceAll('/', '\\/') + "'"));
    assert.match(vite, /mode: 'pin', html: [^\n]*'\.\/pin\.html'/);
    assert.match(vite, new RegExp("entry: '" + PIN_ENTRY.replaceAll('/', '\\/') + "'"));
    assert.match(vite, /mode: 'ocr', html: [^\n]*'\.\/ocr\.html'/);
    assert.match(vite, new RegExp("entry: '" + OCR_ENTRY.replaceAll('/', '\\/') + "'"));
});

test('入口走只读窗口套件并装配遮罩；帧事件经窗口生命周期的事件桥订阅；入口不再压窗口背景色', () => {
    const entry = read('frontend/' + ENTRY.slice(1));
    assert.match(entry, /import \{launchReadOnlyWindow\} from '\.\/read-only\.ts';/);
    assert.match(entry, /import \{createCaptureOverlay\} from '\.\.\/\.\.\/\.\.\/capture\/capture-overlay\.ts';/);
    assert.match(entry, /styles\/windows\/capture\.css/);
    assert.match(entry, /styles\/components\/inputs\.css/, '二级菜单的滑杆是 createSlider，要带它的底子');
    assert.match(entry, /lifetime\.appEvents\.onApp\('capture-frame'/);
    assert.match(entry, /lifetime\.appEvents\.onApp\('capture-owner'/, '选区持有权广播由入口桥接进遮罩页');
    assert.match(entry, /lifetime\.add\(overlay\.dispose\)/);
    assert.match(entry, /await overlay\.start\(\)/);
    // 遮罩窗是透明窗口：背景色一律不设（设了就会在首帧前露出一整块颜色）。
    assert.doesNotMatch(entry, /SetWindowBg/);
    // 入口不得把主窗口的组合根拉进独立窗口（guardWindowEntries 也会在构建期拦）。
    assert.doesNotMatch(entry, /\/main\.ts|bridge-ui|dom-refs|settings-ui|ai-panel/);

    const pin = read('frontend/' + PIN_ENTRY.slice(1));
    assert.match(pin, /import \{launchReadOnlyWindow\} from '\.\/read-only\.ts';/);
    assert.match(pin, /import \{createCapturePin\} from '\.\.\/\.\.\/\.\.\/capture\/pin\/capture-pin\.ts';/);
    assert.match(pin, /pinTokenFromSearch\(location\.search\)/, '贴图 token 只从本窗的 URL 查询串来');
    assert.match(pin, /lifetime\.add\(pin\.dispose\)/);
    assert.doesNotMatch(pin, /\/main\.ts|bridge-ui|dom-refs|settings-ui|ai-panel/);

    const ocr = read('frontend/' + OCR_ENTRY.slice(1));
    assert.match(ocr, /import \{launchReadOnlyWindow\} from '\.\/read-only\.ts';/);
    assert.match(ocr, /import \{createCaptureOcrResult\} from '\.\.\/\.\.\/\.\.\/capture\/ocr\/capture-ocr-result\.ts';/);
    assert.match(ocr, /ocrTokenFromSearch\(location\.search\)/, '识别结果 token 只从本窗的 URL 查询串来');
    assert.match(ocr, /lifetime\.add\(result\.dispose\)/);
    assert.doesNotMatch(ocr, /\/main\.ts|bridge-ui|dom-refs|settings-ui|ai-panel/);
});

test('分区登记：capture 是 tier 2 分区，根目录文件数不超基线；新模块进子目录', () => {
    assert.match(read('frontend/arch-policy.mjs'), /\n\s+capture: \{tier: 2, role: '/);
    const baseline = read('frontend/test/core/fixtures/folder-shape-baseline.txt');
    const line = baseline.split(/\r?\n/).find((l) => /^capture\s+\d+/.test(l));
    assert.ok(line, '目录形状基线缺 capture 行');
    const limit = Number(line.trim().split(/\s+/)[1]);
    const files = readdirSync(join(frontend, 'src', 'capture')).filter((name) => /\.(ts|js|css)$/.test(name));
    assert.ok(files.length > 0 && files.length <= limit, `src/capture 根文件 ${files.length} 个，基线上限 ${limit}`);
    for (const sub of ['toolbar', 'pin', 'gesture', 'ocr']) assert.ok(statSync(join(frontend, 'src', 'capture', sub)).isDirectory(), 'capture/' + sub + ' 应是子目录');
});

test('capture 域（含子目录）只依赖 core、类型声明与自身：不 import 其它域（editor / shell / ai …）', () => {
    const offenders: string[] = [];
    const srcRoot = join(frontend, 'src');
    for (const full of captureSources()) {
        const name = full.slice(join(frontend, 'src', 'capture').length + 1).replaceAll('\\', '/');
        const src = readFileSync(full, 'utf8');
        for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;]*?from\s+['"]([^'"]+)['"]/g)) {
            // 按解析后的落点判（子目录里的模块写的是 ../../core）：只许 core、types 的类型声明与 capture 自己，其余域一律不行。
            const target = resolve(dirname(full), m[1]).replaceAll('\\', '/').slice(srcRoot.length + 1);
            const inside = (zone: string): boolean => target === zone || target.startsWith(zone + '/');
            if (!inside('core') && !inside('capture') && target !== 'types/backend.d.ts') offenders.push(`${name} → ${m[1]}`);
        }
    }
    assert.deepEqual(offenders, [], '跨域 import 请改走 deps 注入或先把纯函数下沉 core');
});

test('capture 域不自挂外点与全局 Esc 监听：外点与 Esc 都交给弹层栈', () => {
    for (const name of [OVERLAY, TOOLBAR, POPOVER, PIN]) {
        const src = read(name);
        assert.doesNotMatch(src, /addEventListener\('(?:pointerdown|mousedown)'.*(?:close|Dismiss)/, name + ' 不许自己监听外点关闭');
        assert.doesNotMatch(src, /key === 'Esc'/, name + ' 不许自挂 Esc 判定（唯一的例外是文字输入框的元素级语义，带 data-esc-local）');
    }
    assert.match(read(OVERLAY), /'data-esc-local': ''/);
});

test("事件登记：capture-frame 在 EVENT_SCOPES 的 app 档（只读窗口套件的事件桥不按 sender 过滤）", () => {
    assert.match(read('frontend/src/core/event-scope.ts'), /'capture-frame': 'app'/);
    assert.match(read(OVERLAY), /parseCaptureFrame\(payload\)/, '载荷必须先过契约解析再认领');
    assert.match(read(OVERLAY), /parsed\.target === myName/, '页面只认发给自己的那一条');
    assert.match(read('frontend/src/core/event-scope.ts'), /'capture-owner': 'app'/);
    assert.match(read(OVERLAY), /parseCaptureOwner\(payload\)/, '持有权广播同样先过契约解析');
    assert.match(read(OVERLAY), /parsed\.sessionId !== sessionId/, '只认本轮会话的持有权广播');
    assert.match(read('app_core.go'), /emitAppEvent\("capture-owner", info\)/);
});

test('全局只允许一个选区（先起手屏锁定）：起手认领、清空让出、其它屏转被动', () => {
    const overlay = read(OVERLAY);
    // 起手：从「本页没有选区」开始时向 Go 认领；已有选区（重选）不重复认领（判定在 gesture/capture-pointer.ts）。
    assert.match(overlay, /if \(pressed\.claims\) claimSelection\(\);/);
    assert.match(read(POINTER), /return same\(beginSelection\(st, p, ctx\.hovered\), \{claims: true\}\);/, '没有选区时起手要认领');
    assert.match(read(POINTER), /return same\(beginSelection\(st, p, ctx\.hovered\), \{claims: !sel\}\);/, '有选区时在选区外重选不重复认领');
    assert.match(overlay, /backend\.ScreenCaptureClaim\(\)/);
    // 认领失败（别的屏已起手）→ applyOwner 丢弃本地抢先画出的选区并转被动；不是持有者时不抢占。
    assert.match(overlay, /function applyOwner\(owner: string\): void \{/);
    assert.match(overlay, /if \(state\.selection\) dropLocalSelection\(\);/);
    // 选区清回无选区（取消 / 撤销到底）时让出持有权。
    assert.match(overlay, /function syncOwnership\(\): void \{/);
    assert.match(overlay, /if \(disposed \|\| !sessionId \|\| claimPending \|\| !ownsSelection \|\| state\.selection\) return;/);
    assert.match(overlay, /backend\.ScreenCaptureRelease\(\)/);
    // 隐藏 / 恢复走 loadFrame / resetPage：新一轮重置持有态、按 sessionId 过滤旧广播。
    assert.match(overlay, /sessionId = payload\.sessionId;\n\s+lockedByOther = false;\n\s+ownsSelection = false;/);
    assert.match(overlay, /sessionId = '';\n\s+lockedByOther = false;/);
    // 被动屏：指针 / 键盘 / 右键全不响应，压暗整屏、不亮悬停框与放大镜。
    for (const fn of ['onSecondary', 'onPointerDown', 'onPointerMove', 'onPointerUp', 'onKeyDown']) {
        const at = overlay.indexOf('function ' + fn + '(');
        assert.ok(at >= 0, '找不到 ' + fn);
        const head = overlay.slice(at + fn.length + 4, at + fn.length + 160);
        assert.match(head, /\blockedByOther\b/, fn + ' 必须首先挡住被动的其它屏');
    }
    assert.match(overlay, /lockedByOther \? null : hover/);
    assert.match(overlay, /root\.style\.cursor = lockedByOther \? 'default' : cursorNow\(\);/);
    assert.match(overlay, /const live = !lockedByOther && !!frame/);
    assert.match(overlay, /if \(!disposed && !lockedByOther && probeable\(\)\) fireProbe\(pointer as Point\);/);
});

test('绑定税三处一致：绑定基线 ↔ dev mock ↔ 生成的类型声明', () => {
    const baseline = read('testdata/app_bindings_baseline.txt').split(/\r?\n/).map((l) => l.trim());
    const mock = read('frontend/src/dev/mock-backend.ts');
    const types = read('frontend/src/types/backend.d.ts');
    for (const name of BINDINGS) {
        assert.ok(baseline.includes(name), `绑定基线缺 ${name}`);
        assert.match(mock, new RegExp(`^ {4}async ${name}\\(`, 'm'), `dev mock 缺 ${name}`);
        assert.match(types, new RegExp(`^\\s+${name}\\(`, 'm'), `backend.d.ts 缺 ${name}`);
    }
    // 遮罩页与贴图页调用的绑定，签名与 Go 侧一致（ctx 由 Go 侧注入，不出现在前端类型里）。
    assert.match(types, /ScreenCaptureProgress\(stage: string\): Promise<string>;/);
    assert.match(types, /ScreenCaptureRegionAt\(x: number, y: number\): Promise<CaptureRegion \| null>;/);
    assert.match(types, /ScreenCaptureFinish\(dataURL: string, action: string, hint: string\): Promise<CaptureFinishResult \| null>;/);
    assert.match(types, /ScreenCaptureDismiss\(\): Promise<void>;/);
    assert.match(types, /ScreenCapturePin\(dataURL: string, x: number, y: number, width: number, height: number\): Promise<void>;/);
    assert.match(types, /ScreenCapturePinZoom\(factor: number\): Promise<void>;/);
    assert.match(types, /ScreenCapturePinSave\(\): Promise<CaptureFinishResult \| null>;/);
    // 文字识别：受理即返回（不等结果），结果窗按 token 取文本。
    assert.match(types, /ScreenCaptureOCR\(dataURL: string\): Promise<void>;/);
    assert.match(types, /ScreenCaptureOCRText\(token: string\): Promise<string>;/);
    // 记住上次选区：页面每截走一块就报上来（本屏本地的物理像素），下一轮随帧下发 restore。
    assert.match(types, /ScreenCaptureRememberSelection\(x: number, y: number, width: number, height: number\): Promise<void>;/);
    assert.match(types, /ScreenCaptureDelay\(seconds: number\): Promise<void>;/);
    assert.match(types, /ScreenCaptureToAI\(dataURL: string\): Promise<void>;/);
    assert.match(types, /ScreenCaptureOpenInApp\(dataURL: string\): Promise<void>;/);
    assert.match(types, /ScreenCaptureReleaseImage\(token: string\): Promise<void>;/);
    assert.match(types, /export interface CaptureSettingsView \{[^}]*ocrBackend: string;/, '设置视图带 OCR 后端名：工具条据此决定出不出「文字识别」');
    assert.match(types, /export interface CaptureRegion \{/);
    assert.match(types, /export interface CaptureFinishResult \{/);
});

test('图标注册：工具条用到的图标都已在注册表，截图各模块不内联 SVG、不用字符当图标', () => {
    const icons = read('frontend/src/core/icons.ts');
    for (const name of ['cursor', 'square', 'circle', 'line', 'square-fill', 'circle-fill', 'arrow-up-right', 'pen', 'highlight', 'number', 'text', 'mosaic',
        'eraser', 'scan-text', 'trash', 'chevron-down', 'undo', 'redo', 'download', 'copy', 'close', 'pin', 'grip']) {
        assert.match(icons, new RegExp(`'${name}': '<`), `图标未注册：${name}`);
    }
    for (const name of [OVERLAY, TOOLBAR, FLYOUT, POINTER]) {
        assert.doesNotMatch(read(name), /<svg|textContent = ['"][>+v▸•▲▼]/, name + '：图标一律走 createIconButton / iconSvg');
    }
    assert.match(read(TOOLBAR), /import \{iconSvg\} from '\.\.\/\.\.\/core\/icons\.ts';/);
    // 工具条的数据模型只认图标名，形状 / 画笔工具的按钮显示当前档位。
    assert.match(read(FLYOUT), /export function toolIcon\(tool: Tool, shapeKind: ShapeKind, penKind: PenKind = 'pen'\): string \{/);
    // 数据模型里登记的每个图标名都要在注册表里（拼错的图标名会渲染成空，不报错）。
    const flyout = read(FLYOUT);
    for (const [, icon] of flyout.matchAll(/icon: '([a-z-]+)'/g)) assert.match(icons, new RegExp(`'${icon}': '<`), 'FLYOUT 用到的图标未注册：' + icon);
});

test('Esc 走弹层栈：遮罩面与贴图都经 public.ts 的 attachDismissibleLayer 登记，core/ui 只从门面导入', () => {
    const overlay = read(OVERLAY);
    assert.match(overlay, /attachDismissibleLayer\(\{\s*id: 'capture-overlay'/);
    assert.match(overlay, /import \{attachDismissibleLayer, createTextarea\} from '\.\.\/core\/ui\/public\.ts';/);
    for (const name of [OVERLAY, TOOLBAR, POPOVER, PIN]) {
        assert.doesNotMatch(read(name), /from '\.\.\/(?:\.\.\/)?core\/ui\/(?!public\.ts')/, name + '：core/ui 只能从 public.ts 门面导入');
    }
    assert.doesNotMatch(overlay, /dispatchEscape/, '页面级 Esc 统一交给弹层栈');
    // 唯一一处 Esc 判定是文字输入框的元素级语义：打了 data-esc-local 让弹层栈让路，不关整张遮罩。
    assert.match(overlay, /e\.key === 'Escape'/);
    assert.doesNotMatch(overlay, /window\.addEventListener\('keydown'[\s\S]{0,120}Escape/, '不能自挂 window 级 Esc 监听');
    assert.match(read(PIN), /attachDismissibleLayer\(\{id: 'capture-pin', kind: 'popover', element: root, close: deps\.close\}/);
    // Go 侧发射点写字面量：前端 event-contract-guard 按字面量与 event-scope 的登记对账。
    assert.match(read('app_core.go'), /emitWindowEventTo\(st\.Window\(\), "capture-frame", info\)/);
});

test('与 Go 的握手顺序：先订阅再报 booted 换窗口名；帧解码上屏后才报带 sessionId 的 painted', () => {
    const overlay = read(OVERLAY);
    const subscribe = overlay.indexOf('deps.onFrame(onFrameEvent)');
    const booted = overlay.indexOf("ScreenCaptureProgress('booted')");
    const painted = overlay.indexOf('ScreenCaptureProgress(paintedStage(payload.sessionId))');
    assert.ok(subscribe >= 0 && booted > subscribe, '订阅必须早于 booted：Go 会在处理 booted 时投帧');
    assert.ok(painted > overlay.indexOf('await frameEl.decode()'), 'painted 必须在冻结帧解码之后');
    assert.ok(painted >= 0, 'painted 必须带 sessionId（防上一轮迟到回报误标新一轮）');
    // 重试后仍失败要立即上报 failed，不能静默 return 让用户干等看护超时。
    assert.ok(overlay.indexOf('ScreenCaptureProgress(failedStage(payload.sessionId))') > painted, '失败分支要上报 failedStage');
    // 隐藏窗口里 requestAnimationFrame 不触发：上屏握手不能依赖它。
    assert.doesNotMatch(overlay, /requestAnimationFrame/);
    // 完成 / 收起 / 钉在桌面走绑定；Esc 与右键都收口到 dismiss。
    assert.match(overlay, /backend\.ScreenCaptureFinish\(dataURL, action, hint\)/);
    assert.match(overlay, /backend\.ScreenCaptureDismiss\(\)/);
    assert.match(overlay, /backend\.ScreenCaptureRegionAt\(/);
    assert.match(overlay, /backend\.ScreenCapturePin\(dataURL, monitor\.x \+ plan\.selection\.x, monitor\.y \+ plan\.selection\.y, plan\.selection\.w, plan\.selection\.h\)/,
        '钉在桌面落在选区的原位：虚拟桌面物理坐标 = 本屏原点 + 选区');
    // 贴图页：图 decode 之后才报就绪，宿主据此显示窗口。
    const pin = read(PIN);
    assert.ok(pin.indexOf('ScreenCapturePinReady()') > pin.indexOf('await image.decode()'), '贴图页必须先把图 decode 再报就绪');
    // 缩放只有一个出口：滚轮、操作条的放大 / 缩小、还原实际大小都走 zoom()。
    assert.match(pin, /function zoom\(factor: number\): void \{\n\s+void deps\.backend\.ScreenCapturePinZoom\(factor\)\.catch\(warn\('贴图缩放失败'\)\);\n\s+\}/);
    assert.match(pin, /else zoom\(zoomFactor\(event\.deltaY\)\);/);
});

test('色值格式化唯一实现在 core/humanize：取色器转调，截图放大镜直接用', () => {
    assert.match(read('frontend/src/core/humanize.ts'), /export function formatColorHex\(/);
    assert.match(read('frontend/src/core/humanize.ts'), /export function formatColorRgb\(/);
    const pick = read('frontend/src/editor/tools/image-pick.ts');
    assert.match(pick, /export \{formatColorHex, formatColorRgb\} from '\.\.\/\.\.\/core\/humanize\.ts';/);
    assert.doesNotMatch(pick, /export function formatColor/);
    assert.match(read(OVERLAY), /import \{formatColorHex, formatColorRgb\} from '\.\.\/core\/humanize\.ts';/, '放大镜同时显示 HEX 与 RGB');
    assert.equal(existsSync(join(frontend, 'src', 'core', 'color-format.ts')), false, '不要另起一份色值格式化');
});

test('Go 侧窗口形态：截图遮罩与贴图登记为 capture / pin，不自动显示、不记几何、不计入退出判定', () => {
    const registry = read('internal/windowreg/windowreg.go');
    assert.match(registry, /ModeCapture\s+Mode = "capture"/);
    assert.match(registry, /ModePin\s+Mode = "pin"/);
    assert.match(registry, /PinImage string/, '贴图窗的启动上下文带图像 token');
    assert.match(registry, /func \(r \*Registry\[W\]\) CountExcept\(/);
    const policy = read('internal/windowreg/mode_policy.go');
    assert.match(policy, /case ModeCapture:\n[^\n]*\n[^\n]*ManualShow: true/);
    assert.match(policy, /case ModePin:\n[^\n]*\n[^\n]*\n[^\n]*ManualShow: true/, '贴图窗同样由宿主掌握显示时机');
    const keys = read('internal/windowgeom/keys.go');
    assert.ok((keys.match(/case "capture"(?:, "pin")?:/g) || []).length >= 2, 'RestoreKey 与 PersistKey 都要把截图类窗口排除出几何记忆');
    assert.ok((keys.match(/case "capture", "pin":/g) || []).length >= 2, '贴图窗不记几何');
    const factory = read('window_factory.go');
    assert.match(factory, /case windowreg\.ModeCapture:\n\s+opts\.URL = "\/capture\.html"/);
    assert.match(factory, /case windowreg\.ModePin:\n[\s\S]{0,200}opts\.URL = "\/pin\.html\?t=" \+ url\.QueryEscape\(/, '贴图页从 URL 查询串拿 token');
    assert.ok((factory.match(/ManualShow/g) || []).length >= 3, '建窗选项、windowReady、8 秒兜底强显三处都要认 ManualShow');
    assert.match(factory, /spec\.Mode == windowreg\.ModeCapture && a\.screenCap != nil/);
    assert.match(factory, /a\.screenCap\.DetachPin\(st\.Name\(\)\)/, '贴图窗关掉要放图');
    assert.match(read('window_close.go'), /CountExcept\(windowreg\.ModeCapture\) <= 1/);
    // 截图类窗口不是用户可切换的窗口：快速切换列表与按名聚焦都要跳过它，显示器布局看护也不拿 DIP 去摆它。
    const aux = read('window_aux.go');
    assert.match(aux, /func isDesktopOverlay\(st \*windowState\) bool \{\n\s+switch st\.Startup\(\)\.Mode \{\n\s+case windowreg\.ModeCapture, windowreg\.ModePin:/);
    assert.match(read('app_window.go'), /st\.SettingsHidden\(\) \|\| isDesktopOverlay\(st\) \{\n\t\t\tcontinue/);
    assert.match(read('app_window.go'), /st\.SettingsHidden\(\) \|\| isDesktopOverlay\(st\) \{\n\t\treturn false, nil/);
    assert.match(read('window_geometry.go'), /if isDesktopOverlay\(st\) \{\n\t\t\tcontinue/);
});

test('全屏先黑：截图类窗口用透明背景，页面底色透明，首帧之前什么都不画', () => {
    const factory = read('window_factory.go');
    assert.match(factory, /if spec\.Mode == windowreg\.ModeCapture \|\| spec\.Mode == windowreg\.ModePin \{\n[\s\S]{0,600}opts\.BackgroundType = application\.BackgroundTypeTransparent/);
    // 主题同步会给每扇窗 SetWindowBg：透明窗口下它是空操作，所以页面不能再靠「压成黑色」当底。
    assert.match(read('frontend/src/styles/windows/capture.css'), /html, body\.capture-only \{[^}]*background: transparent;/);
    assert.match(read('frontend/src/styles/windows/pin.css'), /html, body\.pin-only \{[^}]*background: transparent;/);
    assert.doesNotMatch(read(OVERLAY), /SetWindowBg/);
    assert.doesNotMatch(read('frontend/src/capture/pin/capture-pin.ts'), /SetWindowBg/);
});

test('Go 侧帧路由与贴屏：帧路由裹在静态资源服务器上；贴屏走 SetPhysicalBounds（混合 DPI 的关键）', () => {
    const main = read('main.go');
    const start = main.indexOf('Assets: application.AssetOptions{');
    const block = main.slice(start, start + 1600);
    // 帧路由裹在静态资源服务器本身上；中间件链原文被 TestRuntimeGuardWired 钉死，不能再往里包一层。
    assert.match(block, /Handler: app\.screenCap\.Middleware\(application\.BundledAssetFileServer\(assets\)\)/);
    assert.match(block, /runtimeguard\.New\(/);
    assert.match(block, /\(previewassets\.Middleware\(next\)\)/);
    assert.doesNotMatch(block, /previewassets\.Middleware\(app\.screenCap/);
    // 混合 DPI：贴屏必须走 Wails 的 SetPhysicalBounds——它抑制 WM_DPICHANGED 的「保持逻辑尺寸」
    // 二次缩放；原生 SetWindowPos 或 SetPosition / SetSize（DIP）都会让遮罩盖不满另一块屏。
    const factory = read('window_factory.go');
    assert.match(factory, /func showCaptureOverlay\(/);
    assert.match(factory, /w\.SetPhysicalBounds\(application\.Rect\{/);
    const aux = read('window_aux.go');
    assert.match(aux, /showCaptureOverlay\(st\.Window\(\), ov\.Monitor\.X, ov\.Monitor\.Y, ov\.Monitor\.Width, ov\.Monitor\.Height\)/);
    // 多屏：先全部贴屏显示，最后才聚焦光标所在屏的那一扇。Show 本身会激活窗口——循环里边显示
    // 边聚焦的话，后显示的遮罩会把前台抢走，键盘落到没有选区的另一屏页面上。
    assert.match(aux, /if focus != nil \{\n\t\tfocus\.Window\(\)\.Focus\(\)/);
    // 遮罩被最小化（Win+D）= 取消截图：否则屏幕已解冻而引擎还以为在进行中，工具窗又找不回来。
    assert.match(factory, /win\.RegisterHook\(events\.Windows\.WindowMinimise, func\(\*application\.WindowEvent\) \{\n\t\t\tgo func\(\) \{ _ = a\.screenCap\.Dismiss\(\) \}\(\)/);
    assert.doesNotMatch(read('platform_windows.go'), /SetWindowPos/, '不要绕过 Wails 自己贴屏');
    assert.doesNotMatch(read('internal/winutil/winutil_windows.go'), /PlaceOverlayWindow/);
    // 新 internal 包已在引擎登记表里（TestGoArchPolicy 的要求）。
    assert.match(read('arch_policy_test.go'), /"screencap":\s+true/);
});

test('钉在桌面：宿主侧建窗 / 显示 / 看护 / 缩放与引擎的贴图仓接线', () => {
    const engine = read('internal/screencap/screencap.go');
    const pins = read('internal/screencap/pins.go');
    const aux = read('window_aux.go');
    // 贴图与帧共用 /__capture/<token>.png：token 带前缀的查贴图仓。两侧的前缀形状要对上。
    assert.match(pins, /PinTokenPrefix = "pin"/);
    assert.match(read('frontend/src/capture/capture-frame.ts'), /const PIN_TOKEN = \/\^pin\[0-9a-f\]\+\$\//);
    assert.match(engine, /if data, ok := e\.pinData\(token\); ok \{\n\s+servePNG\(w, r, data\)\n\s+return/);
    // 引擎不认识窗口：建窗 / 显示 / 缩放都经 New(Deps) 注入回根壳。
    assert.match(engine, /PinImage func\(ctx context\.Context, token string, pngData \[\]byte, x, y, width, height int\) error/);
    assert.match(read('app_core.go'), /PinImage: a\.pinCaptureImage,\n\s+PinShown: a\.pinShown,\n\s+PinZoom:  a\.zoomPin,/);
    assert.match(aux, /a\.createWindow\(windowSpec\{Name: name, Mode: windowreg\.ModePin, PinImage: token\}\)/);
    assert.match(aux, /a\.screenCap\.AttachPin\(token, name\)/, '建窗后登记窗口名 → token，页面才认得出自己是哪张贴图');
    assert.match(aux, /time\.AfterFunc\(pinShowWait, func\(\) \{ a\.closeUnreadyPin\(name, win\) \}\)/, '页面迟迟不报就绪要关掉那扇看不见的窗');
    assert.match(aux, /screencap\.PinZoomed\(screencap\.Rect\{X: bounds\.X, Y: bounds\.Y, Width: bounds\.Width, Height: bounds\.Height\}, cursorX, cursorY, factor\)/);
    // 窗口几何留在宿主：贴图页只铺图，拖动走 Wails 的原生窗口拖动。
    assert.match(read('frontend/src/styles/windows/pin.css'), /--wails-draggable: drag;/);
    assert.doesNotMatch(read(PIN), /WindowSetPosition|WindowSetSize|setPosition/, '页面不自己算窗口坐标');
});

test('文字识别：入口只在配置了 OCR 外部工具时出现；点一下就是授权，图只发给 ocr 能力槽里的后端；受理即收起遮罩', () => {
    const overlay = read(OVERLAY);
    const toolbar = read(TOOLBAR);
    const engine = read('internal/screencap/screencap.go');
    const ocrGo = read('internal/screencap/ocr.go');
    const runner = read('internal/capability/capability.go');
    const aux = read('window_aux.go');
    // 入口显隐：读一次设置里的后端名，没配置就不出按钮；提示里写明发往哪家。
    assert.match(overlay, /backend\.GetScreenCaptureSettings\(\)[\s\S]{0,400}ocrInfo = label \? \{available: true, label\} : null;/);
    assert.match(toolbar, /const ocr = next\.ocr && next\.ocr\.available \? next\.ocr : null;\n\s+ocrButton\.hidden = !ocr;/, '没配置 OCR 外部工具就不出现按钮');
    assert.match(toolbar, /'文字识别：发给 ' \+ ocr\.label/, '按钮提示写明图发往哪家');
    assert.match(toolbar, /ocrButton\.disabled = !ocr \|\| !next\.canExport \|\| next\.ocrBusy;/);
    // 点一下：合成选区图 → 受理（绑定立即返回，识别在后台）→ 先把遮罩收起，不让屏幕冻着等结果。
    assert.match(overlay, /await backend\.ScreenCaptureOCR\(dataURL\);\n\s+ocrBusy = false;\n\s+await dismiss\(\);/);
    assert.match(engine, /func \(s \*Service\) ScreenCaptureOCR\(dataURL string\) error \{\n\s+return s\.engine\.OCR\(dataURL\)\n\}/);
    assert.match(engine, /func \(s \*Service\) ScreenCaptureOCRText\(token string\) \(string, error\) \{/);
    assert.match(ocrGo, /go e\.runOCR\(context\.Background\(\), token, pngData\)\n\treturn nil/, '受理后立即返回，识别在后台');
    assert.match(ocrGo, /e\.deps\.OCRFailed\(err\)/, '失败通知宿主（遮罩已收起，页内提示没人看得见）');
    // 图落临时文件交给后端（OCR 契约的入参是本地路径），用完立刻删——截图里可能有隐私。
    assert.match(aux, /os\.CreateTemp\("", "cadt-ocr-\*\.png"\)[\s\S]{0,200}defer os\.Remove\(path\)/);
    assert.match(aux, /a\.capability\.Run\(ctx, "ocr", map\[string\]any\{"path": path, "purpose": "text_recognition"\}\)/);
    // 直调器只认槽里配置的后端（tools.json 的 capabilities.ocr），不经 AI 会话与审批卡。
    assert.match(runner, /cfg\.BackendsOf\(capability\)/);
    assert.match(runner, /if !slot\.AutoFallback \{\n\t\t\tbreak\n\t\t\}/, '单选模式只用第一个后端；回退模式才沿列表往后切');
    assert.match(read('app_core.go'), /a\.capability = capability\.New\(capability\.Deps\{/);
    assert.match(read('app_core.go'), /OCR:\s+a\.captureOCR,\n\s+OCRLabel:\s+a\.captureOCRLabel,\n\s+OCRReady:\s+a\.captureOCRReady,\n\s+OCRFailed:\s+a\.captureOCRFailed,/);
    assert.match(aux, /result, err := a\.MCPCallTool\(publicName, string\(args\), timeoutMs\)/);
    // 结果窗：引擎存文本，宿主开窗，页面按 token 经绑定取。
    assert.match(aux, /a\.createWindow\(windowSpec\{Name: name, Mode: windowreg\.ModeOcr, OcrToken: token\}\)/);
    assert.match(read('internal/windowreg/windowreg.go'), /ModeOcr\s+Mode = "ocr"/);
    assert.match(read('window_factory.go'), /case windowreg\.ModeOcr:\n\s+\/\/[^\n]*\n\s+opts\.URL = "\/ocr\.html\?t=" \+ url\.QueryEscape\(strings\.TrimSpace\(spec\.OcrToken\)\)/);
    const result = read(OCR_RESULT);
    assert.match(result, /await backend\.ScreenCaptureOCRText\(deps\.token\)/);
    assert.match(result, /attachDismissibleLayer\(\{id: 'capture-ocr', kind: 'popover', element: root, close: deps\.close\}/, 'Esc 关窗走弹层栈');
    assert.match(result, /await backend\.ShowSaveFileDialog\('保存识别结果', ocrFileName\(now\), '\*\.txt'\)[\s\S]{0,120}await backend\.SaveFile\(path, text, 'LF', false, 'utf-8'\)/, '保存：路径只来自原生对话框');
    assert.doesNotMatch(result, /WindowSetPosition|setPosition/, '页面不自己算窗口坐标');
});

test('指针事件挂在独立的面层上：工具条自己处理点击；手势半途取消有兜底', () => {
    const overlay = read(OVERLAY);
    // 监听不能挂在 root 上：工具条按钮的按下会冒泡上来被抓指针捕获、起拖选，click 于是派发到
    // 两者的共同祖先 root——工具条的按钮一个都点不动。
    assert.match(overlay, /const surface = el\('div', 'capture-surface'\);/);
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
        assert.match(overlay, new RegExp("on\\(surface, '" + type + "'"), `指针监听 ${type} 必须挂在面层上`);
    }
    assert.doesNotMatch(overlay, /on\(root, 'pointer/, '根节点上不许挂指针监听');
    assert.match(overlay, /if \(gestureInProgress\(state\)\) capturePointer\(e\);/, '起了手势才抓指针捕获');
    assert.match(overlay, /on\(surface, 'lostpointercapture', cancelGesture\)/, '指针捕获丢失要取消手势');
    assert.match(overlay, /on\(surface, 'pointercancel', cancelGesture\)/, 'pointercancel 不能当成松手处理');
    assert.match(overlay, /if \(gestureInProgress\(state\) && e\.buttons === 0\) \{\n\t\t\tcancelGesture\(\)/, '没按键了还在拖：按取消处理');
    // 单击选窗口：按下时的识别区域要在清掉之前交给状态机（此前先清后传，这条分支永远走不到）。
    assert.match(overlay, /const hovered = hover;\n\t\thover = null;/);
    // 遮罩页只做坐标换算：起哪种手势、拖动、松手的判定全在纯函数模块里（行为见 capture-pointer.test.ts）。
    assert.match(overlay, /import \{dragTo, nudgeSelectionBy, pressAt, releaseAt, undoFirstPress\} from '\.\/gesture\/capture-pointer\.ts';/);
    assert.match(overlay, /const pressed = pressAt\(state, p, \{scale, hovered\}\);\n\t\tif \(pressed\.claims\) claimSelection\(\);\n\t\tstate = pressed\.state;/, '按下时的识别区域要在清掉之后交给手势判定');
    assert.match(overlay, /if \(probeable\(\)\) probe\(\);\n\t\telse \{\n\s+\/\/[^\n]*\n\s+if \(hover\) hover = null;\n\t\t\tstate = dragTo\(state, p, dpr\(\)\);/);
    assert.match(overlay, /state = releaseAt\(state, p\);/, '松手位置交给状态机判定「只是点击」');
    const pointer = read(POINTER);
    assert.match(pointer, /case 'dragging': return endSelection\(st, p\);/, '松手位置交给状态机判定「只是点击」');
    // 拖动 / 缩放标注 / 擦除也走同一套手势：松手与半途取消都有收口。
    assert.match(pointer, /case 'shapemove': return endShapeMove\(st\);\n\t\tcase 'shaperesize': return endShapeResize\(st\);\n\t\tcase 'erasing': return endErase\(st\);/);
    assert.match(read('frontend/src/capture/capture-state.ts'), /case 'erasing': return \{\.\.\.st, phase: 'selected', shapes: st\.eraseFrom \?\? st\.shapes, eraseFrom: null\};/, '擦除半途取消：还原到按下之前');
    assert.match(read('frontend/src/styles/windows/capture.css'), /\.capture-surface \{\n\s+position: absolute;\n\s+inset: 0;/);
});

test('选区与放大镜的像素对齐：框线用 outline 画（不占布局），画布不被边框挤偏', () => {
    const css = read('frontend/src/styles/windows/capture.css');
    // border + border-box 会把标注画布挤进内侧 1 CSS px，预览比导出结果偏右下。
    assert.match(css, /\.capture-hover,\n\.capture-selection \{[^}]*outline: 1px solid var\(--accent\);\n\s+outline-offset: -1px;/);
    assert.doesNotMatch(css, /\.capture-selection \{[^}]*border: 1px/, '选区框不许用 border');
    // 放大镜画布的 border 会把内容区挤成 87px，位图被非整数缩放。
    assert.match(css, /\.capture-magnifier-canvas \{[^}]*outline: 1px solid var\(--border\);/);
    assert.doesNotMatch(css, /\.capture-magnifier-canvas \{[^}]*border: 1px/);
    const overlay = read(OVERLAY);
    assert.match(overlay, /samplePixel\(pickerCtx, frame, pointer\)/, '色值直接取自冻结帧，不读画了红框的放大镜画布');
    assert.doesNotMatch(overlay, /sampleCenter/);
    // 放大镜按整体实测尺寸定位：只按画布算的话贴屏底时色值条被裁掉。
    assert.match(overlay, /magnifierAnchor\(toCss\(pointer, scale\), \{w: magEl\.offsetWidth, h: magEl\.offsetHeight\}, vw, vh\)/);
    // 标注画的是底图 + 标注：遮罩的暂存画布复用同一张（每次重绘都要用）；改已有文字时原文不画（由输入框显示）。
    assert.match(overlay, /const editing = state\.phase === 'typing' \? state\.editText : null;\n\s+state\.shapes\.forEach\(\(s, index\) => \{\n\s+if \(index !== editing\) drawShape\(ctx, s, scale, scratch\);/);
});

test('宽高标签贴在选区右上角：不再放右下（那里被工具条压住）', () => {
    const overlay = read(OVERLAY);
    const at = overlay.indexOf('sizeEl.textContent = sel.w + \' × \' + sel.h;');
    assert.ok(at >= 0, '找不到宽高标签的文案');
    assert.match(overlay.slice(at, at + 400), /const at = sizeLabelAnchor\(sel, scale, \{w: sizeW, h: sizeH\}, vw, vh\);\n\s+place\(sizeEl, at\.x, at\.y, sizeW, sizeH\);/,
        '宽高标签的位置由 sizeLabelAnchor 给出（右上角外侧，贴顶翻内侧）');
});

test('标注可点选：选框 + 八个手柄叠在画布上；点选 / 拖动 / 缩放 / 删除都走状态机', () => {
    const overlay = read(OVERLAY);
    assert.match(overlay, /const shapeBox = el\('div', 'capture-shape-box'\);/);
    assert.match(overlay, /for \(const name of HANDLES\) \{\n\t\tconst node = el\('div', 'capture-handle'\);\n\t\tselEl\.appendChild\(node\);\n\t\thandles\.set\(name, node\);/, '选区手柄');
    assert.match(overlay, /shapeHandles\.set\(name, node\);/, '标注选框也有八个手柄');
    // 命中优先级：选区手柄 → 标注选框手柄 → 压在标注上 → 选区内部 → 选区之外（判定在 gesture/capture-pointer.ts，
    // 行为由 capture-pointer.test.ts 走完整条链；这里只钉「先后不能乱」）。
    const press = read(POINTER);
    const pressAt = press.indexOf('export function pressAt(');
    const body = press.slice(pressAt, press.indexOf('\n}\n', pressAt));
    const order = ['if (selHandle) return same(beginResize(st, selHandle, p));', 'if (shapeHandle) return same(beginShapeResize(st, shapeHandle, p, scale));',
        'const hit = shapeAtPoint(st, p, scale);', 'if (st.tool === \'move\') return same(beginMove(selectShape(st, null), p));',
        'if (st.phase === \'idle\') return same(beginSelection(st, p, ctx.hovered), {claims: true});']
        .map((needle) => body.indexOf(needle));
    assert.ok(order.every((at) => at >= 0), 'pressAt 里五类命中都要在：' + JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order, '命中优先级的先后不能乱');
    assert.match(body, /const editText = !!target && target\.type === 'text' && st\.tool === 'text';/,
        '选区里双击是复制，不再兼作「改文字」的入口（改文字走文字工具）');
    assert.match(body, /if \(target && \(st\.tool === 'move' \|\| hit === st\.selected\)\) return same\(beginShapeMove\(selectShape\(st, hit\), p\)\);/,
        '选择工具下压在任何标注上都是拖它；画图工具下只有已选中的那个能拖（不然每一笔都会被旧标注抢走）');
    // 选框只在选区落定与拖动 / 缩放中显示；文字编辑时不叠。
    assert.match(overlay, /const boxShown = !!box && \(state\.phase === 'selected' \|\| state\.phase === 'shapemove' \|\| state\.phase === 'shaperesize'\);/);
    assert.match(overlay, /step\(deleteSelectedShape\(state\)\)/, 'Delete 删掉选中的标注');
    assert.match(overlay, /step\(nudgeSelectionBy\(state, key, e\.shiftKey \? 10 : 1, false\)\)/, '方向键微移选中的标注');
    assert.match(overlay, /step\(nudgeSelectionBy\(state, key, e\.shiftKey \? 10 : 1, e\.altKey\)\);/, '没有选中标注时：方向键挪选区、Alt + 方向键改尺寸');
    assert.match(overlay, /step\(duplicateSelectedShape\(state, dpr\(\)\)\)/, 'Ctrl+D 复制选中的标注');
    assert.match(overlay, /if \(state\.phase === 'selected' && state\.selected !== null\) \{\n\t\t\tstep\(selectShape\(state, null\)\);\n\t\t\treturn;/, '右键逐级回退：先取消选中');
    assert.match(read('frontend/src/styles/windows/capture.css'), /\.capture-shape-box \{\n\s+position: absolute;\n\s+left: 0;\n\s+top: 0;\n\s+outline: 1px dashed var\(--accent\);\n\s+pointer-events: none;/);
});

test('选区里双击 = 复制：pointerdown 不带连击计数，双击靠「自己量」', () => {
    const overlay = read(OVERLAY);
    // Chromium 里 pointerdown.detail 恒为 0（同一下的 mousedown.detail 才是 2；2026-12-26 实测）：
    // 拿 e.detail >= 2 判双击从来没成立过，「选择工具下双击选区复制」因此一直没反应。
    assert.doesNotMatch(overlay, /[(|]e\.detail/, '不许再拿 pointerdown 的 detail 判连击（代码里不许出现，注释里提一下无妨）');
    const down = overlay.indexOf('function onPointerDown(');
    const body = overlay.slice(down, overlay.indexOf('\n\t}\n', down));
    const doubleAt = body.indexOf('if (press && isDoublePress(press, p, win.performance.now(), scale)) {');
    assert.ok(doubleAt >= 0, '找不到双击判定');
    // 第二下按下直接复制；第一下要是提交了东西（画笔点了一下 / 橡皮擦擦掉了一个 / 手抖挪了选区）先撤掉——
    // 撤销的判定在 undoFirstPress（行为见 capture-pointer.test.ts）。
    assert.match(body.slice(doubleAt, doubleAt + 700), /lastPress = null;\n\s+\/\/[^\n]*\n\s+\/\/[^\n]*\n\s+state = undoFirstPress\(state, press\.past\);\n\s+void finish\('copy'\);\n\s+return;/);
    // 双击判定在命中判定之前：双击落在标注上也照样复制，不会被「拖动标注」抢走。
    assert.ok(doubleAt < body.indexOf('pressAt(state, p, '), '双击判定要先于命中判定');
    assert.match(body, /lastPress = \{at: win\.performance\.now\(\), p, past: state\.past\.length, released: false\};/, '选区里每按一下记一笔');
    // 上一下得是一次「点击」：松开时没拖出多远才把它记成可接双击。
    assert.match(overlay, /if \(lastPress && !lastPress\.released\) lastPress\.released = withinCss\(p, lastPress\.p, CLICK_SLOP_CSS, dpr\(\)\);/);
    // 手势被打断、右键插在中间、新一轮截图：连击作废。
    const cancelAt = overlay.indexOf('function cancelGesture(): void {');
    assert.match(overlay.slice(cancelAt, cancelAt + 400), /state = cancelOperation\(state\);[\s\S]*?lastPress = null;/);
    assert.match(overlay, /if \(e\.button === 2\) \{\n\s+\/\/[^\n]*\n\s+lastPress = null;\n\s+onSecondary\(\);/);
    assert.match(overlay, /toolbar\.hideFlyout\(\);\n\s+lastPress = null;\n\s+render\(\);/, '新一轮截图不接上一轮的点击');
    // 兜底：自己量的间隔没认出来（系统双击速度调得慢），浏览器按系统设置判成双击时，选择工具下照样复制。
    assert.match(overlay, /on\(surface, 'dblclick', \(e\) => \{[\s\S]{0,500}state\.tool !== 'move'\) return;\n\s+if \(state\.phase !== 'selected' \|\| !state\.selection \|\| !pointInRect\(p, state\.selection\)\) return;\n\s+lastPress = null;\n\s+void finish\('copy'\);/);
    assert.match(read(TOOLBAR), /'复制 \(Enter \/ 选区内双击\)'/, '复制按钮的提示里写明双击');
});

test('文字工具：起手那一下挡掉默认行为，输入框的焦点才不会被同一次按下拿走', () => {
    const overlay = read(OVERLAY);
    // 以前在 pointerdown 里 focus() 之后，浏览器处理 mousedown 的默认行为会把焦点拿走 → 输入框一 blur
    // 就被当成提交 → 空文字被丢弃，看起来就是「点了没反应」。
    assert.match(overlay, /if \(pressed\.startTextEdit\) e\.preventDefault\(\);\n\t\tif \(gestureInProgress\(state\)\) capturePointer\(e\);\n\t\trender\(\);\n\t\tif \(pressed\.startTextEdit\) beginTextEdit\(\);/);
    assert.match(overlay, /claim\(\);\n\s+win\.setTimeout\(claim, 0\);/, '这次事件派发完再补一次焦点');
    assert.match(read(TOOLBAR), /actions\.setTool\(tool\);\n\s+\/\/[^\n]*\n\s+renderFlyout\(\);/, '点当前工具时状态机不变、宿主不重绘：二级菜单的展开 / 收起得由工具条自己落地');
    // 多行文字：输入框是 textarea（走表单控件工厂），回车换行、Ctrl + 回车提交、Esc 取消。
    assert.match(overlay, /const built = createTextarea\(\{\n\s+className: 'capture-text-input'/);
    assert.match(overlay, /if \(e\.key === 'Enter' && \(e\.ctrlKey \|\| e\.metaKey\)\) \{\n\s+e\.preventDefault\(\);\n\s+commitTextEdit\(\);/);
    assert.doesNotMatch(overlay, /createInput\(/, '文字输入框不再用单行 input');
    assert.match(overlay, /if \(popovers\.menuClosedRecently\(300\)\) return;/, '右键逐级回退：调色板刚被外点关掉就只认这一件事，别一路退到收起截图');
    assert.match(overlay, /win\.setTimeout\(\(\) => \{\n\s+if \(textEdit && textEdit\.input === input && doc\.activeElement !== input\) commitTextEdit\(\);\n\s+\}, 0\);/,
        '失焦提交晚一拍再判：焦点要是马上还回来了就不算失焦');
    assert.match(overlay, /if \(e\.isComposing \|\| e\.keyCode === 229\) return;/, '输入法组字中的回车不是提交');
    assert.match(overlay, /e\.stopPropagation\(\);\n\s+if \(e\.isComposing/, '打字时不触发工具单键');
    assert.match(read('frontend/src/styles/windows/capture.css'), /\.capture-text-input \{[^}]*pointer-events: auto;/, '输入框自己接事件，点进去能挪光标');
});

test('工具条：粗细 / 大小 / 颜色只在二级菜单里；工具条可拖动；只写 transform 定位', () => {
    const toolbar = read(TOOLBAR);
    const flyout = read(FLYOUT);
    const overlay = read(OVERLAY);
    const css = read('frontend/src/styles/windows/capture.css');
    // CSS 层：nowrap + 子项 flex:none（flex-wrap: wrap 遇到 1px 宽度误差就会把最后的关闭按钮挤到下一行）。
    assert.match(css, /\.capture-toolbar \{[^}]*flex-wrap: nowrap;/);
    assert.doesNotMatch(css, /\.capture-toolbar \{[^}]*flex-wrap: wrap/);
    assert.match(css, /\.capture-tool \{[^}]*flex: none;/);
    assert.match(css, /\.capture-toolbar-sep \{[^}]*flex: none;/);
    assert.match(css, /\.capture-tool\.capture-tool-primary \{[^}]*color: var\(--on-accent-fill\); background: var\(--accent-fill\);/);
    // 工具条上只有工具与动作按钮：粗细 / 大小 / 颜色 / 线型 / 头数 / 画笔档位都不在条上，全在二级菜单的数据模型里。
    // 选择与橡皮擦没有自己的选项；选择工具下点中标注时出的是那个标注的选项。
    assert.match(flyout, /export function hasFlyout\(tool: Tool\): boolean \{\n\s+return tool !== 'move' && tool !== 'eraser';/);
    assert.match(flyout, /export function flyoutWanted\(st: CaptureState\): boolean \{[\s\S]{0,200}return st\.tool === 'move' && !!selectedShape\(st\);/);
    assert.match(flyout, /slider: \{label: '大小', \.\.\.FONT_RANGE, value: st\.fontSizeCss\}/);
    assert.match(flyout, /case 'shape':\n\s+return \{\.\.\.base, kinds: true, lineStyle: true, slider: stroke, color: true\};/);
    assert.match(flyout, /case 'arrow':\n\s+return \{\.\.\.base, lineStyle: true, heads: true, slider: stroke, color: true\};/);
    assert.match(flyout, /label: st\.maskStyle === 'blur' \? '强度' : '像素'/);
    // 选中即出选项：菜单内容跟着选中的标注走；与当前工具不是一类时首行出类型图标，末尾出删除 / 复制。
    assert.match(flyout, /const tool = pickedShape \? toolOfShape\(pickedShape\) : st\.tool;/);
    assert.match(flyout, /picked: !!pickedShape && tool !== st\.tool,\n\s+actions: !!pickedShape,/);
    assert.match(toolbar, /ui\.pick = flyoutIcon\(row, shapeTypeIcon\(picked\), '切到' \+ label,/);
    assert.match(toolbar, /ui\.del = flyoutIcon\(options, 'trash', '删除标注 \(Delete\)', \(\) => actions\.deleteSelected\(\)\);/);
    assert.match(toolbar, /ui\.dup = flyoutIcon\(options, 'copy', '复制标注 \(Ctrl\+D\)', \(\) => actions\.duplicateSelected\(\)\);/);
    assert.match(overlay, /pickBox/, '选中标注的选框交给工具条当选项条的锚点');
    assert.doesNotMatch(toolbar, /capture-size-trigger|openSizePopover/, '粗细不再占工具条的一个按钮');
    // 滑杆走 core 的 createSlider（表单控件硬规范：不写裸 input）。
    assert.match(toolbar, /const built = createSlider\(\{\n\s+min: spec\.min, max: spec\.max, step: 1, value: spec\.value, className: 'capture-slider',/);
    // 二级菜单是常驻的附属条，不进弹层栈：Esc 按一次直接退出截图（不会被它拦下，和 QQ / 微信一样）；
    // 带外点关闭的菜单（调色板、贴图右键菜单）才登记进栈。
    assert.match(toolbar, /flyout = host\.openFlyout\('capture-flyout', \(\) => \{\}\)/);
    const popover = read(POPOVER);
    assert.match(popover, /attachDismissibleLayer\(\{id, kind: 'menu', element: node, anchor, outside: true, close: handle\.close\}, abort\.signal\);/);
    const mountAt = popover.indexOf('function mountMenu('), flyoutAt = popover.indexOf('openFlyout(className, build) {');
    assert.ok(mountAt >= 0 && flyoutAt > mountAt, '弹层骨架里菜单与二级菜单的建法都要在');
    assert.doesNotMatch(popover.slice(flyoutAt), /attachDismissibleLayer/, '二级菜单不进弹层栈');
    // 收起二级菜单：移除节点并忘掉它，下次展开重建。
    assert.match(toolbar, /function hideFlyoutElement\(\): void \{\n\s+if \(!flyout\) return;\n\s+flyout\.close\(\);\n\s+flyout = null;/);
    // 只量自然尺寸、只写 transform 定位：不把四舍五入成整数的 offsetWidth 写回内联 width
    // （实测自然宽 588.x 被写成 588 时，内容盒会差零点几个像素把最后的关闭按钮挤折行）。
    const at = toolbar.indexOf('function layout(');
    assert.ok(at >= 0, '找不到 layout');
    const body = toolbar.slice(at, toolbar.indexOf('\n\t}\n', at));
    const measure = body.indexOf('toolbar.offsetWidth');
    assert.ok(measure >= 0, '找不到工具条测量');
    const guard = body.lastIndexOf('toolbar.hidden = !anchor;', measure);
    assert.ok(guard >= 0, '量工具条尺寸前必须先过可见闸门（display:none 下量出 0）');
    const block = body.slice(guard, measure);
    assert.match(block, /toolbar\.style\.width = ''/);
    assert.match(block, /toolbar\.style\.height = ''/);
    assert.match(body, /toolbarPlacement\(anchor, 1, box\.h, th\)/, '三态落位：下方 / 上方 / 选区内侧');
    // 摆位只写 transform（applyPosition 是工具条与拖动共用的唯一出口）。
    assert.match(toolbar, /function applyPosition\(next: Point\): void \{\n\s+position = clampOrigin\(next, \{w: toolbar\.offsetWidth, h: toolbar\.offsetHeight\}, viewport\.w, viewport\.h\);\n\s+toolbar\.style\.transform = 'translate\(/);
    assert.doesNotMatch(body, /toolbar\.style\.width = \w/, '不能再写死工具条内联宽高');
    assert.doesNotMatch(toolbar, /toolbarAbove/);
    // 工具条可拖：空白处按下即拖，记下相对默认位置的偏移；双击空白处回到默认位置。
    assert.match(toolbar, /if \(event\.button !== 0 \|\| target\.closest\('button, input, a'\)\) return;\n\s+event\.preventDefault\(\);\n\s+drag = \{id: event\.pointerId, grabX: event\.clientX - position\.x, grabY: event\.clientY - position\.y\};/);
    assert.match(toolbar, /offset = \{x: next\.x - origin\.x, y: next\.y - origin\.y\};/);
    assert.match(toolbar, /applyPosition\(offset \? \{x: origin\.x \+ offset\.x, y: origin\.y \+ offset\.y\} : origin\)/, '选区移动 / 缩放时工具条按偏移跟着走');
    assert.match(css, /\.capture-toolbar \{[^}]*cursor: grab;/);
    assert.match(css, /\.capture-toolbar \{[^}]*touch-action: none;/);
    assert.match(overlay, /toolbar\.resetOffset\(\);\n\s+toolbar\.hideFlyout\(\);/, '新一轮截图回到默认位置、收起二级菜单');
});

test('完成与收起的失败路径：收起失败不清页面（Esc 可重试），进度上报不让 rejection 漏出去', () => {
    const overlay = read(OVERLAY);
    const at = overlay.indexOf('async function dismiss(): Promise<void> {');
    assert.ok(at >= 0);
    const body = overlay.slice(at, overlay.indexOf('\n\t}\n', at));
    const tryAt = body.indexOf('try {'), catchAt = body.indexOf('} catch (err) {'), resetAt = body.indexOf('resetPage()');
    assert.ok(tryAt >= 0 && catchAt > tryAt, '收起要有失败分支');
    assert.ok(resetAt > tryAt && resetAt < catchAt, '只有收起成功才清页面：帧一清，Esc / 右键全被「没有帧」挡住');
    // 收起 IPC 在途时若开了新一轮，迟到的回复不能把新帧清掉。
    assert.match(overlay, /if \(frameSeq === epoch\) resetPage\(\);/);
    assert.match(overlay, /try \{\n\s+await backend\.ScreenCaptureProgress\(paintedStage\(payload\.sessionId\)\);\n\s+\} catch/, 'painted 上报要兜住 rejection');
    // 保存后提示停留片刻再收起：遮罩一收起窗口就被隐藏，立刻收起的话「存到哪儿了」没人看得见。
    assert.match(overlay, /if \(action !== 'copy'\) \{\n\s+showToast\(result\.message \|\| '已保存', toastMs\);\n\s+await pause\(toastMs\);/);
    // JS→Go 的调用通道一次最多收 64 MiB：超大的导出先在页面挡下并说人话，不把通道的英文错误抛给用户。
    assert.match(overlay, /if \(dataURL\.length > MAX_EXPORT_CHARS\) throw new Error\(/);
});

test('帧元数据契约：Go 的 CaptureFrameInfo json 标签 ↔ 前端 CaptureFramePayload 字段逐个对上', () => {
    // 两侧没有共享的类型，标签拼错只有运行时才暴露（事件载荷不经过生成的类型声明）。
    const go = read('internal/screencap/screencap.go');
    const goStart = go.indexOf('type CaptureFrameInfo struct');
    assert.ok(goStart >= 0, 'screencap.go 里找不到 CaptureFrameInfo');
    // omitempty 的键也算数：没有上次选区时 Go 不发 restore，页面按 null 处理。
    const goKeys = [...go.slice(goStart, go.indexOf('\n}', goStart)).matchAll(/json:"([A-Za-z]+)(?:,omitempty)?"/g)].map((m) => m[1]).sort();
    const ts = read('frontend/src/capture/capture-frame.ts');
    const tsStart = ts.indexOf('export interface CaptureFramePayload {');
    const tsKeys = [...ts.slice(tsStart, ts.indexOf('\n}', tsStart)).matchAll(/^\s*([A-Za-z]+): /gm)].map((m) => m[1]).sort();
    assert.deepEqual(goKeys, ['height', 'restore', 'scale', 'sessionId', 'target', 'url', 'width', 'x', 'y']);
    assert.deepEqual(tsKeys, goKeys, '前端字段名要与 Go 的 json 标签一致');
});

test('截图入口都接到同一条链路：菜单 / 命令面板 / 托盘 / --screenshot / 热键，没有哪个入口绕开引擎闸', () => {
    // 根壳只有一个入口函数：ScreenCaptureStart（绑定）→ startScreenCapture（热键、托盘、转发、冷启动共用）。
    const aux = read('window_aux.go');
    const startAt = aux.indexOf('func (a *App) ScreenCaptureStart() error {');
    assert.ok(startAt >= 0, '找不到 ScreenCaptureStart');
    assert.match(aux.slice(startAt, aux.indexOf('\n}\n', startAt)), /a\.startScreenCapture\(\)/, '绑定只转调内部入口');
    // 主窗口：app-actions 封装绑定调用，菜单项与组合根都只认这一个函数（不各自调 backend）。
    const app = read('frontend/src/shell/actions/app-actions.ts');
    assert.match(app, /await deps\.backend\.ScreenCaptureStart\(\)/);
    assert.match(read('frontend/src/shell/titlebar/menu-items.ts'), /label: '屏幕截图',\n\s+icon: 'crop',\n\s+action: \(\) => void deps\.appActions\(\)\.startScreenCapture\(\),/);
    assert.match(read('frontend/src/main.ts'), /appActions: \(\) => appActions,/, '组合根把菜单 deps 接到 app-actions');
    // 命令面板不另登记：paletteActions 递归展开菜单 submenu，进了「工具」菜单就能搜到。
    assert.match(read('frontend/src/shell/palette/palette-actions.ts'), /for \(const action of flattenPaletteMenuActions\(prefix, items\)\) actions\.push\(action\);/);
    assert.match(read('frontend/src/dev/mock-backend.ts'), /async ScreenCaptureStart\(\) \{\}/, 'dev mock 要有同名桩');
    // 全局热键：与 AI 浮窗等共用动作表，截图动作直接就是同一个入口。
    assert.match(read('app_core.go'), /hotkeys\.ActionCapture:\s+a\.startScreenCapture,/);
    // 托盘右键：平台不支持截图时不给回调，菜单里就不出这一项。
    const tray = read('internal/tray/tray.go');
    assert.match(tray, /OnCapture func\(\)/);
    assert.match(read('window_close.go'), /if actionAvailable\(hotkeys\.ActionCapture\) \{\n\s+options\.OnCapture = func\(\) \{[\s\S]{0,160}a\.startScreenCapture\(\)/);
    // --screenshot：运行实例按 secondinstance 的 capture 计划转发；冷启动后台起来后延迟触发。
    const plan = read('internal/secondinstance/secondinstance.go');
    assert.match(plan, /case launchargs\.HasFlag\(args, "--screenshot"\):\n\s+\/\/[^\n]*\n\s+return Plan\{Kind: "capture"\}/);
    assert.match(read('app_core.go'), /case "capture":\n\s+\/\/[^\n]*\n\s+\/\/[^\n]*\n\s+if err := a\.ScreenCaptureStart\(\); err != nil \{/);
    const main = read('main.go');
    assert.match(main, /screenshotLaunch = launchargs\.HasFlag\(topArgs, "--screenshot"\)/);
    assert.match(main, /primary\.StartHidden = \(launchargs\.HasFlag\(topArgs, "--tray"\) \|\| screenshotLaunch\) && traySupported\(\)/, '冷启动不闪主窗口');
    assert.match(main, /time\.AfterFunc\(1500\*time\.Millisecond, func\(\) \{[\s\S]{0,200}app\.ScreenCaptureStart\(\)/);
    // 开关必须单独使用：与文件参数、其它形态开关混用都在解析期拒绝。
    const launch = read('internal/launchargs/launchargs.go');
    assert.match(launch, /"--screenshot"/);
    assert.match(launch, /"--screenshot 必须单独使用"/);
});

test('延迟截图：同一链路上「等一等」——原生气泡不抢焦点，数完才开一轮；再触发一次立刻截', () => {
    const aux = read('window_aux.go');
    // 气泡数完：先忘掉它，应用已在退出就不再抓屏，否则走与热键同一个入口。
    assert.match(aux, /opts\.OnEnd = func\(\) \{\n\s+a\.forgetCaptureDelay\(\)\n\s+if a\.teardownDone\.Load\(\) \{\n\s+return[^\n]*\n\s+\}\n\s+a\.startScreenCapture\(\)\n\t\}/);
    // 等不及：倒计时期间又触发了截图（热键 / 菜单）→ 先收掉气泡，立刻开始这一轮。
    assert.match(aux, /func \(a \*App\) startScreenCapture\(\) \{\n\s+if a\.screenCap == nil \{\n\s+return\n\s+\}\n\s+\/\/[^\n]*\n\s+a\.closeCaptureDelay\(\)/);
    // 气泡弹不出来也不能让延迟截图失效：退回纯计时。
    assert.match(aux, /a\.capture\.delayTimer = time\.AfterFunc\(time\.Duration\(seconds\)\*time\.Second, opts\.OnEnd\)/);
    assert.match(aux, /seconds, err := captureDelaySeconds\(seconds\)\n\s+if err != nil \{\n\s+return err\n\t\}/, '秒数先过范围校验');
    // 气泡挂在鼠标所在屏的正中，按那块屏的缩放比放大。
    assert.match(aux, /opts\.X, opts\.Y, opts\.Scale = m\.X\+m\.Width\/2, m\.Y\+m\.Height\/2, m\.Scale/);
    // 气泡是纯 Win32 小窗，不走 Wails 建窗管线（WebView2 冷启动常常一秒以上，三五秒的倒计时等不起）：
    // 置顶 + 不激活，显示时也不激活；鼠标点上去只取消、不抢焦点。
    const bubble = read('internal/winutil/bubble_windows.go');
    assert.match(bubble, /wsExTopmost\|wsExToolWindow\|wsExLayered\|wsExNoActivate,/);
    assert.match(bubble, /swpNoMove\|swpNoSize\|swpNoActivate\|swpShowWindow\)/);
    assert.match(bubble, /case wmMouseActivate:\n\s+return maNoActivate/);
    assert.match(bubble, /case wmLButtonDown, wmRButtonDown:\n\s+if st := bubbleGet\(hwnd\); st != nil \{\n\s+finishBubble\(hwnd, st, false\)/, '点一下取消');
    // 数完先把窗口收掉、等合成器出帧，再让调用方去抓屏：气泡不会出现在截图里。
    assert.match(bubble, /procBubbleDestroyWindow\.Call\(hwnd\)\n\s+if !natural \{/);
    assert.match(bubble, /time\.Sleep\(bubbleFade\)\n\s+if st\.opts\.OnEnd != nil \{/);
    assert.doesNotMatch(bubble, /wailsapp|application\./, '气泡不依赖 Wails');
    assert.match(bubble, /time\.Sleep\(bubbleFade\)/, '等合成器的间隔是常量，有测试钉住三个 Win32 结构体的尺寸');
    assert.match(read('internal/winutil/bubble_windows_test.go'), /func TestWin32StructLayout\(t \*testing\.T\)/);
    assert.match(read('window_close.go'), /a\.closeCaptureDelay\(\)[^\n]*\n\s+a\.stopTray\(\)/, '应用退出时收掉气泡');
    // 前端入口：「工具 → 延迟截图」子菜单给三档；命令面板展开子菜单，子项名自带上位词。
    assert.match(read('frontend/src/shell/titlebar/menu-items.ts'),
        /label: '延迟截图',\n\s+icon: 'clock',\n\s+submenu: \[3, 5, 10\]\.map\(\(seconds\) => \(\{\n\s+label: '延迟 ' \+ seconds \+ ' 秒截图',\n\s+action: \(\) => void deps\.appActions\(\)\.startScreenCaptureDelayed\(seconds\),/);
    assert.match(read('frontend/src/shell/actions/app-actions.ts'), /await deps\.backend\.ScreenCaptureDelay\(seconds\)/);
    assert.match(read('frontend/src/main.ts'), /appActions: \(\) => appActions,/);
    assert.match(read('frontend/src/dev/mock-backend.ts'), /async ScreenCaptureDelay\(seconds: any\) \{/);
});

test('记住上次选区：截走一块就记一块（按屏 + 物理像素，落在 config.json 的 capture 段），下一轮随帧下发、页面直接框出并认领', () => {
    const overlay = read(OVERLAY);
    const engine = read('internal/screencap/screencap.go');
    // 上报只有一个出口：所有导出路径都经过 composePlan。尽力而为，不阻塞截图。
    assert.match(overlay, /rememberSelection\(plan\.selection\);\n\s+return dataURL;/);
    assert.match(overlay, /backend\.ScreenCaptureRememberSelection\(sel\.x, sel\.y, sel\.w, sel\.h\)\n\t\t\t\.catch\(/);
    // 引擎按调用方的遮罩窗找到它那块屏；开关关着或宿主没给存储时静默。
    assert.match(engine, /func \(s \*Service\) ScreenCaptureRememberSelection\(ctx context\.Context, x, y, width, height int\) error \{\n\s+return s\.engine\.RememberSelection\(ctx, x, y, width, height\)\n\}/);
    assert.match(engine, /if e\.deps\.SaveLastSelection == nil \|\| !e\.deps\.LoadSettings\(\)\.RememberSelection \{\n\t\treturn nil\n\t\}/);
    assert.match(engine, /Restore: restoreFor\(m, settings\),/, '开新一轮时按屏附带要恢复的选区');
    assert.match(engine, /if !s\.RememberSelection \|\| last == nil \|\| last\.Device != m\.Device \{/);
    assert.match(read('app_core.go'), /SaveLastSelection: saveCaptureSelection,/);
    assert.match(read('window_aux.go'), /func saveCaptureSelection\(sel screencap\.CaptureSelection\) error \{\n\s+return appconfig\.Update\(/);
    // 磁盘形状归 appconfig，键名由 parity 测试钉住；根壳读回来交给引擎。
    assert.match(read('internal/appconfig/appconfig.go'), /LastSelection \*CaptureSelection `json:"lastSelection,omitempty"`/);
    assert.match(read('window_aux.go'), /raw\.LastSelection = &screencap\.CaptureSelection\{/);
    // 页面：帧元数据里的 restore 先过契约解析（只认帧内的整数矩形），恢复后认领持有权——别的屏先起手就丢掉它。
    assert.match(overlay, /const restore = payload\.restore;\n\s+if \(restore\) state = restoreSelection\(state, \{x: restore\.x, y: restore\.y, w: restore\.width, h: restore\.height\}\);/);
    assert.match(overlay, /render\(\);\n\t\t\tif \(state\.selection\) claimSelection\(\);/, '恢复出的选区也要认领全局持有权');
    assert.match(read('frontend/src/capture/capture-frame.ts'), /restore: parseRestore\(p\.restore, width, height\),/);
    // 恢复了上次选区之后，「换一个窗口」得还点得动：有选区时指针在选区外也做自动识别，在那里点一下就换过去。
    assert.match(read(POINTER), /if \(st\.phase === 'selected'\) return same\(beginSelection\(st, p, ctx\.hovered\), \{claims: !sel\}\);/,
        '有选区时在选区外起手也要带上识别区域（点击 = 换成那个窗口），且不重复认领');
    assert.match(overlay, /return !!pointer && \(state\.phase === 'idle' \|\| offSelection\(pointer\)\);/);
    assert.match(overlay, /if \(probeable\(\)\) probe\(\);\n\t\telse \{\n\s+\/\/[^\n]*\n\s+if \(hover\) hover = null;/);
    assert.match(overlay, /hoverEl\.classList\.toggle\('is-faint', faint\);/);
    assert.match(read('frontend/src/styles/windows/capture.css'), /\.capture-hover\.is-faint \{\n\s+outline-color: color-mix\(in srgb, var\(--accent\) 50%, transparent\);/);
});

test('钉在桌面：悬停浮出操作条；不透明度只在页面上做，不碰窗口的合成方式；实际大小把图还原成 1:1', () => {
    const pin = read(PIN);
    const css = read('frontend/src/styles/windows/pin.css');
    // 操作条：指针在贴图上才浮出；它不跟着贴图变透明（四成的图上面也看得清、点得着）。
    assert.match(pin, /const bar = el\('div', 'pin-bar'\);\n\s+bar\.setAttribute\('role', 'toolbar'\);/);
    assert.match(css, /\.pin-host:hover \.pin-bar \{ opacity: 1; pointer-events: auto; \}/);
    assert.match(css, /\.pin-bar \{[^}]*--wails-draggable: no-drag;/, '操作条上按下是点按钮，不是拖窗口');
    assert.match(pin, /root\.style\.opacity = String\(opacity\);/, '不透明度作用在贴图本身上，操作条在外');
    // 不透明度在页面上做：不改窗口样式、不调宿主（贴图窗靠 NOREDIRECTIONBITMAP 透明合成，运行时改成
    // 分层窗口会不会黑块没法保证；鼠标穿透同理没做）。
    assert.doesNotMatch(pin, /SetIgnoreMouseEvents|SetOpacity|SetWindowBg/);
    // 三条调法共用同一个出口：按钮循环档位、Ctrl + 滚轮每格一成；提示里报当前取值。
    assert.match(pin, /onClick: \(\) => setOpacity\(nextOpacityPreset\(opacity\)\)/);
    assert.match(pin, /if \(event\.ctrlKey\) setOpacity\(opacity - Math\.sign\(event\.deltaY\) \* OPACITY_STEP\);/);
    assert.match(pin, /opacityButton\.dataset\.tip = label \+ '（Ctrl \+ 滚轮微调）';/);
    // 实际大小：按图像原宽 ÷ 窗口物理宽度算倍率，复用缩放绑定（按下的位置就是锚点）。
    assert.match(pin, /barButton\('size-actual', '实际大小（1:1）', \(\) => zoom\(actualSizeFactor\(image\.naturalWidth, win\.innerWidth, win\.devicePixelRatio\)\)\)/);
    // 缩放范围两侧一致：Go 侧 screencap.PinZoomMin / Max 与页面模型的 PIN_ZOOM_MIN / MAX。
    assert.match(read('internal/screencap/pins.go'), /PinZoomMin = 0\.2/);
    assert.match(read('internal/screencap/pins.go'), /PinZoomMax = 5/);
    assert.match(read('frontend/src/capture/pin/capture-pin-model.ts'), /export const PIN_ZOOM_MIN = 0\.2;\nexport const PIN_ZOOM_MAX = 5;/);
    // 浮条上的图标都在注册表里（拼错的名字会渲染成空，不报错）。
    const icons = read('frontend/src/core/icons.ts');
    for (const name of ['opacity', 'size-actual', 'minus', 'plus', 'copy', 'download', 'close']) {
        assert.match(icons, new RegExp(`'${name}': '<`), '图标未注册：' + name);
    }
});

test('鼠标指针入图：设置开着才画，画在抓屏的同一次 GDI 会话里；取不到指针不影响抓帧', () => {
    const win = read('internal/screencap/capture_windows.go');
    const engine = read('internal/screencap/screencap.go');
    // 引擎只认一个可选能力：平台实现了 GrabWithCursor 且设置开着才走它，别的平台照常抓帧。
    assert.match(engine, /type CursorGrabber interface \{\n\s+GrabWithCursor\(m Monitor, buf \[\]byte\) \(Frame, error\)\n\}/);
    assert.match(engine, /if e\.deps\.LoadSettings\(\)\.IncludeCursor \{\n\s+if cg, ok := e\.platform\.\(CursorGrabber\); ok \{\n\s+return cg\.GrabWithCursor\(m, buf\)/);
    assert.match(engine, /f, err := e\.grab\(m, buf\)/, 'Begin 抓帧一律经引擎的 grab');
    // Win32：BitBlt 之后、GetDIBits 之前，画在还选着位图的内存 DC 上；任何一步取不到就直接返回。
    const grab = win.slice(win.indexOf('func grab(m Monitor, buf []byte, withCursor bool)'));
    assert.ok(grab.indexOf('procScBitBlt.Call(') < grab.indexOf('if withCursor {\n\t\tscDrawCursor(mem, m)'), '指针要画在抓屏之后');
    assert.ok(grab.indexOf('scDrawCursor(mem, m)') < grab.indexOf('procScGetDIBits.Call('), '指针要画在读像素之前');
    const draw = win.slice(win.indexOf('func scDrawCursor('));
    assert.match(draw.slice(0, 900), /procScGetCursorInfo\.Call\(uintptr\(unsafe\.Pointer\(&ci\)\)\); r == 0 \|\| ci\.Flags&scCURSOR_SHOWING == 0 \|\| ci\.Cursor == 0 \{\n\s+return/, '指针正被隐藏就不画');
    assert.match(draw, /defer procScDeleteObject\.Call\(ii\.Mask\)/, 'GetIconInfo 给出的掩码位图是本调用方该释放的副本');
    assert.match(draw, /defer procScDeleteObject\.Call\(ii\.Color\)/);
    assert.doesNotMatch(draw, /DestroyCursor|DestroyIcon/, '光标句柄是系统的共享句柄，不能销毁');
    assert.match(draw, /procScDrawIconEx\.Call\(mem, uintptr\(int32\(x\)\), uintptr\(int32\(y\)\), ci\.Cursor, 0, 0, 0, 0, scDI_NORMAL\)/, '按光标自己的像素尺寸画');
    // 编码时第 4 字节强制不透明：画进来的光标带着 alpha，不能让它把底下的画面抠成透明。
    assert.match(read('internal/screencap/png.go'), /dst\[s\], dst\[s\+1\], dst\[s\+2\], dst\[s\+3\] = src\[s\+2\], src\[s\+1\], src\[s\], 255/);
    // 设置页的开关落盘到同一个键（SaveScreenCaptureSettings 的 includeCursor）。
    assert.match(read('window_aux.go'), /raw\.IncludeCursor = c\.IncludeCursor/);
});

test('发给 AI / 在应用内打开：图只存内存仓、经同一条路由取；主窗口收定向事件；图片标签页关掉才释放', () => {
    const overlay = read(OVERLAY);
    const toolbar = read(TOOLBAR);
    const engine = read('internal/screencap/screencap.go');
    const share = read('internal/screencap/share.go');
    const aux = read('window_aux.go');
    // 工具条的两个动作与钉在桌面同组；受理即收起遮罩，失败把原因留在遮罩上（这一轮截图还在）。
    assert.match(toolbar, /actionButton\('sparkles', '发给 AI', \(\) => actions\.toAI\(\)\);/);
    assert.match(toolbar, /actionButton\('image', '在应用内打开', \(\) => actions\.openInApp\(\)\);/);
    assert.match(overlay, /if \(kind === 'toAI'\) await backend\.ScreenCaptureToAI\(dataURL\);\n\s+else await backend\.ScreenCaptureOpenInApp\(dataURL\);\n\s+await dismiss\(\);/);
    // 内存仓：与贴图共用一张表，靠 token 前缀分流；取图地址就是 token 本身；宿主拒收就还回去；到点兜底释放。不落盘。
    assert.match(share, /AITokenPrefix = "ai"/);
    assert.match(share, /ImageTokenPrefix = "img"/);
    assert.match(share, /URL: FramePrefix \+ token \+ "\.png", Width: width, Height: height,/);
    assert.match(share, /if err := deliver\(image, pngData\); err != nil \{\n\s+e\.releaseShared\(token\)\n\s+return err/);
    assert.match(share, /time\.AfterFunc\(shareKeep, func\(\) \{ e\.releaseShared\(token\) \}\)/);
    assert.doesNotMatch(share, /os\./, '图不落盘');
    assert.match(read('internal/screencap/pins.go'), /!strings\.HasPrefix\(token, PinTokenPrefix\) && !strings\.HasPrefix\(token, AITokenPrefix\) && !strings\.HasPrefix\(token, ImageTokenPrefix\)/,
        '帧路由认得共享图的 token');
    assert.match(engine, /func \(s \*Service\) ScreenCaptureToAI\(dataURL string\) error \{\n\s+return s\.engine\.ToAI\(dataURL\)\n\}/);
    // 宿主：只投给主窗口（AI 输入区与内容区标签页都只在那儿）；图字节不进事件；遮罩收起后把主窗口带到前面。
    assert.match(aux, /emitWindowEventTo\(st\.Window\(\), "capture-to-ai", image\)/);
    assert.match(aux, /emitWindowEventTo\(st\.Window\(\), "capture-open-image", image\)/);
    assert.match(aux, /a\.capture\.shareFocus\.Store\(true\)/);
    assert.match(aux, /a\.armCaptureIdle\(\)\n\s+a\.revealSharedTarget\(\)/, '遮罩盖在最上层时主窗口抢不到前台：等它收起');
    assert.match(read('app_core.go'), /SendToAI:\s+a\.captureToAI,\n\s+OpenImage:\s+a\.captureOpenImage,/);
    // 事件登记：定向给主窗口（window 档）。
    assert.match(read('frontend/src/core/event-scope.ts'), /'capture-to-ai': 'window',\n\s+'capture-open-image': 'window',/);
    const commands = read('frontend/src/shell/windows/window-events.ts');
    assert.match(commands, /appEvents\.onWindow\('capture-to-ai', payload => deps\.receiveCaptureToAI\?\.\(payload\)\);\n\s+appEvents\.onWindow\('capture-open-image', payload => deps\.receiveCaptureImage\?\.\(payload\)\);/);
    assert.match(read('frontend/src/main.ts'), /\.\.\.captureShareHandlers\(\{backend, flash, attachToAI: attachCaptureToAI,/);
    // 主窗口接收端：载荷过形状校验（token 与 URL 必须对得上）；发给 AI 的取完就释放，图片标签页的由标签页自己释放。
    const shareTs = read('frontend/src/shell/windows/capture-share.ts');
    assert.match(shareTs, /if \(p\.url !== '\/__capture\/' \+ p\.token \+ '\.png'\) return null;/);
    assert.match(shareTs, /\} finally \{\n\s+release\(deps\.backend, image\.token\);/);
    assert.match(shareTs, /if \(!image \|\| !image\.token\.startsWith\('img'\)\) return;\n\s+if \(!deps\.openImageTab\(image\)\) deps\.flash\(/);
    // 进 AI 输入区走面板已有的图片附件口（没有元素卡时是独立图片附件，不自动发送）。
    assert.match(read('frontend/src/shell/ai-panel-host.ts'), /function attachCaptureToAI\(name: string, dataUrl: string\): boolean \{[\s\S]{0,420}void panel\.attachImageDataUrl\(name, dataUrl\);\n\s+return true;/);
    // 图片标签页：一类视图型虚拟标签页（单一来源 TAB_KINDS），创建点与视图都在 bridge 域，关标签时释放。
    assert.match(read('frontend/src/core/tab-kinds.ts'), /\{marker: 'captureImage', kind: 'captureImage', icon: 'image', label: '截图',/);
    const view = read('frontend/src/bridge/views/bridge-capture-image-view.ts');
    assert.match(view, /marker: 'captureImage',\n\s+key: image\.token,/);
    assert.match(view, /doc\.tabUnmount = \(\) => \{\n\s+unmount\(\);\n\s+doc\.tabUnmount = null;/);
    assert.match(view, /backend\?\.ScreenCaptureReleaseImage\(spec\.token\)/);
    assert.match(read('frontend/src/bridge/bridge-ui.ts'), /const captureImageMod = createBridgeCaptureImageView\(deps\);/);
    assert.match(read('frontend/src/editor/editor-groups.ts'), /captureImage: \(doc: any\) => deps\.createCaptureImageView\(doc\),/);
    // 截图只活在内存里：命名会话快照不收它（重启后恢复不出来）。
    assert.match(read('frontend/src/shell/sessions/tab-session-codec.ts'), /case 'captureImage':[\s\S]{0,200}return null;/);
});

test('方案文档在位（未实施完在 unfinished-plans，收口后移入 finished-plans）', () => {
    const ok = existsSync(join(repo, 'docs', 'unfinished-plans', 'screen-capture.md'))
        || existsSync(join(repo, 'docs', 'finished-plans', 'screen-capture.md'));
    assert.ok(ok, '找不到 screen-capture.md');
});
