// capture-wiring.test.ts：屏幕截图遮罩的接线对账（node:test，只读源码不跑 DOM）。
// 钉住跨文件的契约：独立入口登记、前端分区登记、事件登记、绑定税三处一致、图标注册、
// Esc 走弹层栈、capture 域的依赖方向、与 Go 的握手顺序、Go 侧的窗口形态与帧路由接线。
// 方案见 docs/unfinished-plans/screen-capture.md（实施完成后在 docs/finished-plans/）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = join(here, '..', '..');
const repo = join(frontend, '..');
const read = (rel: string): string => readFileSync(join(repo, rel), 'utf8');

const ENTRY = '/src/shell/windows/entries/capture-window.ts';
const BINDINGS = ['ScreenCaptureStart', 'ScreenCaptureProgress', 'ScreenCaptureRegionAt', 'ScreenCaptureFinish', 'ScreenCaptureDismiss', 'GetScreenCaptureSettings', 'ScreenCaptureClaim', 'ScreenCaptureRelease'];

test('独立入口：capture.html 只挂一个模块脚本，入口已登记进 Vite 的窗口入口表', () => {
    const html = read('frontend/capture.html');
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)];
    assert.equal(scripts.length, 1, '独立窗口脚本必须唯一');
    assert.match(scripts[0][1], /type="module"/);
    assert.match(scripts[0][1], new RegExp('src="' + ENTRY.replaceAll('/', '\\/') + '"'));
    assert.match(html, /<body class="capture-only">/);
    const vite = read('frontend/vite.config.js');
    assert.match(vite, /mode: 'capture', html: [^\n]*'\.\/capture\.html'/);
    assert.match(vite, new RegExp("entry: '" + ENTRY.replaceAll('/', '\\/') + "'"));
    assert.ok(existsSync(join(frontend, ENTRY)), '入口文件必须真实存在');
});

test('入口走只读窗口套件并装配遮罩；帧事件经窗口生命周期的事件桥订阅', () => {
    const entry = read('frontend/' + ENTRY.slice(1));
    assert.match(entry, /import \{launchReadOnlyWindow\} from '\.\/read-only\.ts';/);
    assert.match(entry, /import \{createCaptureOverlay\} from '\.\.\/\.\.\/\.\.\/capture\/capture-overlay\.ts';/);
    assert.match(entry, /styles\/windows\/capture\.css/);
    assert.match(entry, /lifetime\.appEvents\.onApp\('capture-frame'/);
    assert.match(entry, /lifetime\.appEvents\.onApp\('capture-owner'/, '选区持有权广播由入口桥接进遮罩页');
    assert.match(entry, /lifetime\.add\(overlay\.dispose\)/);
    assert.match(entry, /await overlay\.start\(\)/);
    // 入口不得把主窗口的组合根拉进独立窗口（guardWindowEntries 也会在构建期拦）。
    assert.doesNotMatch(entry, /\/main\.ts|bridge-ui|dom-refs|settings-ui|ai-panel/);
});

test('分区登记：capture 是 tier 2 分区，目录形状基线里有它且根文件数不超上限', () => {
    assert.match(read('frontend/arch-policy.mjs'), /\n\s+capture: \{tier: 2, role: '/);
    const baseline = read('frontend/test/core/fixtures/folder-shape-baseline.txt');
    const line = baseline.split(/\r?\n/).find((l) => /^capture\s+\d+/.test(l));
    assert.ok(line, '目录形状基线缺 capture 行');
    const limit = Number(line.trim().split(/\s+/)[1]);
    const files = readdirSync(join(frontend, 'src', 'capture')).filter((name) => /\.(ts|js|css)$/.test(name));
    assert.ok(files.length > 0 && files.length <= limit, `src/capture 根文件 ${files.length} 个，基线上限 ${limit}`);
});

test('capture 域只依赖 core、类型声明与自身：不 import 其它域（editor / shell / ai …）', () => {
    const dir = join(frontend, 'src', 'capture');
    const offenders: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
        const src = readFileSync(join(dir, name), 'utf8');
        for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;]*?from\s+['"]([^'"]+)['"]/g)) {
            // tier 0 的 core 与 types（纯类型声明）可以；其余域一律不行。
            if (!m[1].startsWith('../core/') && !m[1].startsWith('../types/') && !m[1].startsWith('./')) offenders.push(`${name} → ${m[1]}`);
        }
    }
    assert.deepEqual(offenders, [], '跨域 import 请改走 deps 注入或先把纯函数下沉 core');
});

test("事件登记：capture-frame 在 EVENT_SCOPES 的 app 档（只读窗口套件的事件桥不按 sender 过滤）", () => {
    assert.match(read('frontend/src/core/event-scope.ts'), /'capture-frame': 'app'/);
    assert.match(read('frontend/src/capture/capture-overlay.ts'), /parseCaptureFrame\(payload\)/, '载荷必须先过契约解析再认领');
    assert.match(read('frontend/src/capture/capture-overlay.ts'), /parsed\.target === myName/, '页面只认发给自己的那一条');
    assert.match(read('frontend/src/core/event-scope.ts'), /'capture-owner': 'app'/);
    assert.match(read('frontend/src/capture/capture-overlay.ts'), /parseCaptureOwner\(payload\)/, '持有权广播同样先过契约解析');
    assert.match(read('frontend/src/capture/capture-overlay.ts'), /parsed\.sessionId !== sessionId/, '只认本轮会话的持有权广播');
    assert.match(read('app_core.go'), /emitAppEvent\("capture-owner", info\)/);
});

test('全局只允许一个选区（先起手屏锁定）：起手认领、清空让出、其它屏转被动', () => {
    const overlay = read('frontend/src/capture/capture-overlay.ts');
    // 起手：从「本页没有选区」开始时向 Go 认领；已有选区（重选）不重复认领。
    assert.match(overlay, /const needsClaim = !state\.selection;/);
    assert.match(overlay, /if \(needsClaim\) claimSelection\(\);/);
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
    assert.match(overlay, /if \(!disposed && !lockedByOther && pointer && state\.phase === 'idle'\) fireProbe\(pointer\);/);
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
    // 遮罩页调用的四条绑定，签名与 Go 侧一致（ctx 由 Go 侧注入，不出现在前端类型里）。
    assert.match(types, /ScreenCaptureProgress\(stage: string\): Promise<string>;/);
    assert.match(types, /ScreenCaptureRegionAt\(x: number, y: number\): Promise<CaptureRegion \| null>;/);
    assert.match(types, /ScreenCaptureFinish\(dataURL: string, action: string, hint: string\): Promise<CaptureFinishResult \| null>;/);
    assert.match(types, /ScreenCaptureDismiss\(\): Promise<void>;/);
    assert.match(types, /export interface CaptureRegion \{/);
    assert.match(types, /export interface CaptureFinishResult \{/);
});

test('图标注册：工具条用到的图标都已在注册表，遮罩页不内联 SVG、不用字符当图标', () => {
    const icons = read('frontend/src/core/icons.ts');
    for (const name of ['cursor', 'square', 'circle', 'arrow-up-right', 'pen', 'text', 'mosaic', 'chevron-down',
        'undo', 'redo', 'download', 'copy', 'close']) {
        assert.match(icons, new RegExp(`'${name}': '<`), `图标未注册：${name}`);
    }
    const overlay = read('frontend/src/capture/capture-overlay.ts');
    assert.doesNotMatch(overlay, /<svg|innerHTML|textContent = ['"][>+v▸•▲▼]/, '图标一律走 createIconButton / iconSvg');
    assert.match(overlay, /import \{iconSvg\} from '\.\.\/core\/icons\.ts';/);
});

test('Esc 走弹层栈：遮罩面经 public.ts 的 attachDismissibleLayer 登记，不自挂 Esc 监听、不深引 core/ui', () => {
    const overlay = read('frontend/src/capture/capture-overlay.ts');
    assert.match(overlay, /attachDismissibleLayer\(\{\s*id: 'capture-overlay'/);
    assert.match(overlay, /import \{attachDismissibleLayer, createIconButton, createInput, createMarkerButton\} from '\.\.\/core\/ui\/public\.ts';/);
    assert.doesNotMatch(overlay, /from '\.\.\/core\/ui\/(?!public\.ts')/, 'core/ui 只能从 public.ts 门面导入（ui-scan 的 deep-import 口径）');
    assert.doesNotMatch(overlay, /dispatchEscape|key === 'Esc'/, '页面级 Esc 统一交给弹层栈');
    // 唯一一处 Esc 判定是文字输入框的元素级语义：打了 data-esc-local 让弹层栈让路，不关整张遮罩。
    assert.match(overlay, /'data-esc-local': ''/);
    assert.doesNotMatch(overlay, /window\.addEventListener\('keydown'[\s\S]{0,120}Escape/, '不能自挂 window 级 Esc 监听');
    // Go 侧发射点写字面量：前端 event-contract-guard 按字面量与 event-scope 的登记对账。
    assert.match(read('app_core.go'), /emitWindowEventTo\(st\.Window\(\), "capture-frame", info\)/);
});

test('与 Go 的握手顺序：先订阅再报 booted 换窗口名；帧解码上屏后才报带 sessionId 的 painted', () => {
    const overlay = read('frontend/src/capture/capture-overlay.ts');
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
    // 完成 / 收起走绑定；Esc 与右键都收口到 dismiss。
    assert.match(overlay, /backend\.ScreenCaptureFinish\(dataURL, action, hint\)/);
    assert.match(overlay, /backend\.ScreenCaptureDismiss\(\)/);
    assert.match(overlay, /backend\.ScreenCaptureRegionAt\(/);
});

test('色值格式化唯一实现在 core/humanize：取色器转调，截图放大镜直接用', () => {
    assert.match(read('frontend/src/core/humanize.ts'), /export function formatColorHex\(/);
    assert.match(read('frontend/src/core/humanize.ts'), /export function formatColorRgb\(/);
    const pick = read('frontend/src/editor/tools/image-pick.ts');
    assert.match(pick, /export \{formatColorHex, formatColorRgb\} from '\.\.\/\.\.\/core\/humanize\.ts';/);
    assert.doesNotMatch(pick, /export function formatColor/);
    assert.match(read('frontend/src/capture/capture-overlay.ts'), /import \{formatColorHex\} from '\.\.\/core\/humanize\.ts'/);
    assert.equal(existsSync(join(frontend, 'src', 'core', 'color-format.ts')), false, '不要另起一份色值格式化');
});

test('Go 侧窗口形态：截图遮罩登记为 capture，不自动显示、不记几何、不计入退出判定', () => {
    assert.match(read('internal/windowreg/windowreg.go'), /ModeCapture\s+Mode = "capture"/);
    assert.match(read('internal/windowreg/windowreg.go'), /func \(r \*Registry\[W\]\) CountExcept\(/);
    const policy = read('internal/windowreg/mode_policy.go');
    assert.match(policy, /case ModeCapture:\n[^\n]*\n[^\n]*ManualShow: true/);
    const keys = read('internal/windowgeom/keys.go');
    assert.ok((keys.match(/case "capture":/g) || []).length >= 2, 'RestoreKey 与 PersistKey 都要把 capture 排除出几何记忆');
    const factory = read('window_factory.go');
    assert.match(factory, /case windowreg\.ModeCapture:\n\s+opts\.URL = "\/capture\.html"/);
    assert.ok((factory.match(/ManualShow/g) || []).length >= 3, '建窗选项、windowReady、8 秒兜底强显三处都要认 ManualShow');
    assert.match(factory, /spec\.Mode == windowreg\.ModeCapture \&\& a\.screenCap != nil/);
    assert.match(read('window_close.go'), /CountExcept\(windowreg\.ModeCapture\) <= 1/);
    // 保活的遮罩不是用户可切换的窗口：快速切换列表与按名聚焦都要跳过它，显示器布局看护也不拿 DIP 去摆它。
    const windows = read('app_window.go');
    assert.match(windows, /st\.SettingsHidden\(\) \|\| st\.Startup\(\)\.Mode == windowreg\.ModeCapture/);
    assert.match(windows, /st\.SettingsHidden\(\) \|\| st\.Startup\(\)\.Mode == windowreg\.ModeCapture \{\n\t\treturn false, nil/);
    assert.match(read('window_geometry.go'), /st\.Startup\(\)\.Mode == windowreg\.ModeCapture \{\n\t\t\tcontinue/);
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

test('指针事件挂在独立的面层上：工具条自己处理点击；手势半途取消有兜底', () => {
    const overlay = read('frontend/src/capture/capture-overlay.ts');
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
    assert.match(overlay, /startSelection\(p, hovered\)/);
    assert.match(overlay, /state = endSelection\(state, p\);/, '松手位置交给状态机判定「只是点击」');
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
    const overlay = read('frontend/src/capture/capture-overlay.ts');
    assert.match(overlay, /samplePixel\(pickerCtx, frame, pointer\)/, '色值直接取自冻结帧，不读画了红框的放大镜画布');
    assert.doesNotMatch(overlay, /sampleCenter/);
    // 放大镜按整体实测尺寸定位：只按画布算的话贴底时色值条被裁掉。
    assert.match(overlay, /magnifierAnchor\(toCss\(pointer, scale\), \{w: magEl\.offsetWidth, h: magEl\.offsetHeight\}, vw, vh\)/);
    // 工具条三态落位：整屏选区时贴选区内侧，不落到屏幕外。
    assert.match(overlay, /toolbarPlacement\(sel, scale, vh, th\)/);
    assert.doesNotMatch(overlay, /toolbarAbove/);
});

test('完成与收起的失败路径：收起失败不清页面（Esc 可重试），进度上报不让 rejection 漏出去', () => {
    const overlay = read('frontend/src/capture/capture-overlay.ts');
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
    // 保活期间主题变更会把窗口背景改回主题色：每轮帧画好后压回黑色。
    assert.match(overlay, /void backend\.SetWindowBg\(0, 0, 0\)/);
    // JS→Go 的调用通道一次最多收 64 MiB：超大的导出先在页面挡下并说人话，不把通道的英文错误抛给用户。
    assert.match(overlay, /if \(dataURL\.length > MAX_EXPORT_CHARS\) throw new Error\(/);
});

test('帧元数据契约：Go 的 CaptureFrameInfo json 标签 ↔ 前端 CaptureFramePayload 字段逐个对上', () => {
    // 两侧没有共享的类型，标签拼错只有运行时才暴露（事件载荷不经过生成的类型声明）。
    const go = read('internal/screencap/screencap.go');
    const goStart = go.indexOf('type CaptureFrameInfo struct');
    assert.ok(goStart >= 0, 'screencap.go 里找不到 CaptureFrameInfo');
    const goKeys = [...go.slice(goStart, go.indexOf('\n}', goStart)).matchAll(/json:"([A-Za-z]+)"/g)].map((m) => m[1]).sort();
    const ts = read('frontend/src/capture/capture-frame.ts');
    const tsStart = ts.indexOf('export interface CaptureFramePayload {');
    const tsKeys = [...ts.slice(tsStart, ts.indexOf('\n}', tsStart)).matchAll(/^\s*([A-Za-z]+): /gm)].map((m) => m[1]).sort();
    assert.deepEqual(goKeys, ['height', 'scale', 'sessionId', 'target', 'url', 'width', 'x', 'y']);
    assert.deepEqual(tsKeys, goKeys, '前端字段名要与 Go 的 json 标签一致');
});

test('工具条单行不折行：显示时才量自然宽、只写 transform 定位，不把四舍五入的整数宽写回', () => {
    const overlay = read('frontend/src/capture/capture-overlay.ts');
    const css = read('frontend/src/styles/windows/capture.css');
    // CSS 层：nowrap + 子项 flex:none（flex-wrap: wrap 遇到 1px 宽度误差就会把最后的关闭按钮挤到下一行）。
    assert.match(css, /\.capture-toolbar \{[^}]*flex-wrap: nowrap;/);
    assert.doesNotMatch(css, /\.capture-toolbar \{[^}]*flex-wrap: wrap/);
    assert.match(css, /\.capture-tool \{[^}]*flex: none;/);
    assert.match(css, /\.capture-toolbar-sep \{[^}]*flex: none;/);
    assert.match(css, /\.capture-tool\.capture-tool-primary \{[^}]*color: var\(--on-accent-fill\); background: var\(--accent-fill\);/);

    // 前提顺序：render 先定 toolbar.hidden，再把 sel 交给 renderSelection。
    assert.match(overlay, /toolbar\.hidden = !sel \|\| state\.phase === 'dragging';\n\s+if \(sel\) renderSelection\(sel, scale, vw, vh\);/);
    const at = overlay.indexOf('function renderSelection(');
    assert.ok(at >= 0, '找不到 renderSelection');
    const body = overlay.slice(at, overlay.indexOf('\n\t}\n', at));
    const measure = body.indexOf('toolbar.getBoundingClientRect()');
    assert.ok(measure >= 0, '找不到工具条测量');
    // 量之前必须已过「可见」闸门，且先清掉上一轮写死的内联宽高。
    const guard = body.lastIndexOf('if (!toolbar.hidden) {', measure);
    assert.ok(guard >= 0, '量工具条尺寸前必须确认 toolbar 没被 hidden（display:none 下量出 0）');
    const block = body.slice(guard, measure);
    assert.match(block, /toolbar\.style\.width = ''/);
    assert.match(block, /toolbar\.style\.height = ''/);
    const placeBlock = body.slice(guard, body.indexOf('\n\t\t}', guard));
    assert.doesNotMatch(placeBlock, /place\(toolbar|toolbar\.style\.width = \w/, '不能再写死工具条内联宽高（offsetWidth 整数化会缩掉零点几个像素导致折行）');
    assert.match(placeBlock, /toolbar\.style\.transform = 'translate\(/);
});

test('方案文档在位（未实施完在 unfinished-plans，收口后移入 finished-plans）', () => {
    const ok = existsSync(join(repo, 'docs', 'unfinished-plans', 'screen-capture.md'))
        || existsSync(join(repo, 'docs', 'finished-plans', 'screen-capture.md'));
    assert.ok(ok, '找不到 screen-capture.md');
});
