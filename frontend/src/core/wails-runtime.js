// @ts-check
// wails-runtime.js：Wails v3 运行时适配层。
//
// v2 用全局 window.runtime + window.go.main.App；v3 提供 ES module /wails/runtime.js，
// 且不再注入全局绑定对象。这里做三件事，让 main.js 与各域模块保持既有调用形式：
//   1. 动态加载 /wails/runtime.js（@vite-ignore：这是运行期由 app 资产服务器提供的 URL，
//      不能在 Vite 构建期解析；浏览器直开 mock 调试时 404 → 返回 null，调用方走 mock 分支）；
//   2. 把 v3 的 Events/Window/Application/Browser 映射成 v2 runtime 的同名方法；
//   3. 用 Call.ByName 生成 backend Proxy（main.App.<Method>），951 处 backend.XXX 零改动。
//
// 类型口径（frontend-typescript.md P0）：v3 runtime 模块与 Call 是运行期加载的外部边界，
// 本层只声明实际用到的成员、返回值一律 unknown；backend 的签名真源是生成器产物
// src/types/backend.d.ts（不要手改），createBackendProxy 以它作返回类型——方法名拼错、
// 参数个数 / 类型不匹配会在已开启 @ts-check 的调用点上变成编译错误。

/**
 * v3 的 WailsEvent：本层只读 data 字段；事件对象本身会透传给 v2 回调的第二参。
 * @typedef {{data?: unknown} | null | undefined} WailsEventLike
 */

/**
 * v2 兼容面（window.runtime 的方法形状）。v3 与 v2 的两处语义差异在本层收口：
 * EventsOn 回调直接收 payload；WindowGetSize 把 v3 的多返回值形状收敛成 {w, h}
 * （新增双返回值绑定的适配都在这一层做掉）。
 * @typedef {Object} WailsV2Runtime
 * @property {(name: string, cb: (data: unknown, ev: WailsEventLike) => void) => unknown} EventsOn
 * @property {(name: string) => void} EventsOff
 * @property {(name: string, data?: unknown) => unknown} EventsEmit
 * @property {(url: string) => unknown} BrowserOpenURL
 * @property {(width: number, height: number) => unknown} WindowSetSize
 * @property {(width: number, height: number) => unknown} WindowSetMinSize
 * @property {() => Promise<{w: number, h: number}>} WindowGetSize
 * @property {() => unknown} WindowIsFullscreen
 * @property {() => unknown} WindowFullscreen
 * @property {() => unknown} WindowUnfullscreen
 * @property {() => unknown} WindowClose
 * @property {() => unknown} WindowMinimise
 * @property {() => unknown} WindowToggleMaximise
 * @property {() => unknown} WindowIsMaximised
 * @property {(title: string) => unknown} WindowSetTitle
 * @property {(onTop: boolean) => unknown} WindowSetAlwaysOnTop
 * @property {() => unknown} Quit
 */

/**
 * v3 runtime 命名空间的最小形状：动态加载的外部边界，只声明本层用到的成员，
 * 返回值一律 unknown（真实签名以 v3 runtime 为准，包装层不猜）。
 * @typedef {Object} WailsRuntimeNS
 * @property {{On: (name: string, cb: (ev: WailsEventLike) => void) => unknown, Off: (name: string) => void, Emit: (name: string, data?: unknown) => unknown}} Events
 * @property {{SetSize: (width: number, height: number) => unknown, SetMinSize: (width: number, height: number) => unknown, Size: () => unknown, IsFullscreen: () => unknown, Fullscreen: () => unknown, Unfullscreen: () => unknown, Close: () => unknown, Minimise: () => unknown, ToggleMaximise: () => unknown, IsMaximised: () => unknown, SetTitle: (title: string) => unknown, SetAlwaysOnTop: (onTop: boolean) => unknown}} Window
 * @property {{Quit: () => void}} Application
 * @property {{OpenURL: (url: string) => unknown}} Browser
 */

/**
 * v3 runtime 的 Call 命名空间最小形状：按全限定名动态调用绑定。
 * 真实签名由生成器产出的 Backend 接口声明（backend.d.ts），本层不断言。
 * @typedef {Object} WailsCallNS
 * @property {(name: string, ...args: unknown[]) => Promise<unknown>} ByName
 */

/** @type {Promise<WailsRuntimeNS | null> | null} */
let runtimePromise = null;

// runtimeURL 用变量包一层：Rollup 对字符串字面量的动态 import 仍会尝试解析，
// 改成变量 + @vite-ignore 才会原样保留到运行期（/wails/runtime.js 由 app 提供）。
// 标注 string 是不让 tsc 把它当构建期模块路径解析——这是运行期 URL。
/** @type {string} */
const runtimeURL = '/wails/runtime.js';

// loadWailsRuntime 加载 app 内置运行时；非 Wails 环境（浏览器 mock 调试）返回 null。
/** @returns {Promise<WailsRuntimeNS | null> | null} */
export function loadWailsRuntime() {
    if (!runtimePromise) {
        runtimePromise = import(/* @vite-ignore */ runtimeURL).catch(() => null);
    }
    return runtimePromise;
}

/**
 * createRuntimeAdapter 把 v3 runtime 命名空间包装成 v2 兼容面（rt.* 的调用点不动）。
 * @param {WailsRuntimeNS | null} runtime
 * @returns {WailsV2Runtime | null}
 */
export function createRuntimeAdapter(runtime) {
    if (!runtime) return null;
    const {Events, Window, Application, Browser} = runtime;
    return {
        // v2 的 EventsOn 回调直接收 payload；v3 给 WailsEvent{name,data,sender}。
        EventsOn(name, cb) {
            return Events.On(name, (ev) => cb(ev ? ev.data : undefined, ev));
        },
        EventsOff(name) {
            Events.Off(name);
        },
        EventsEmit(name, data) {
            return Events.Emit(name, data);
        },
        BrowserOpenURL(url) {
            return Browser.OpenURL(url);
        },
        WindowSetSize(width, height) {
            return Window.SetSize(width, height);
        },
        WindowSetMinSize(width, height) {
            return Window.SetMinSize(width, height);
        },
        // v3 的多返回值绑定经 Call.ByName 会打包成数组（bindings.go nonErrorOutputs），
        // 这里收敛成 v2 的 {w, h} 形状；新增双返回值绑定的适配都要在这一层做掉。
        WindowGetSize() {
            return /** @type {Promise<{w: number, h: number}>} */ (
                Promise.resolve(Window.Size()).then((size) => (
                    Array.isArray(size) ? {w: size[0], h: size[1]} : size
                ))
            );
        },
        WindowIsFullscreen() {
            return Window.IsFullscreen();
        },
        WindowFullscreen() {
            return Window.Fullscreen();
        },
        WindowUnfullscreen() {
            return Window.Unfullscreen();
        },
        WindowClose() {
            return Window.Close();
        },
        WindowMinimise() {
            return Window.Minimise();
        },
        WindowToggleMaximise() {
            return Window.ToggleMaximise();
        },
        WindowIsMaximised() {
            return Window.IsMaximised();
        },
        WindowSetTitle(title) {
            return Window.SetTitle(title);
        },
        WindowSetAlwaysOnTop(onTop) {
            return Window.SetAlwaysOnTop(!!onTop);
        },
        Quit() {
            return Application.Quit();
        },
        // 文件拖放：v3 的 drop 只回调 Go 侧监听（不发回 JS 事件），由 Go 转成
        // app-file-drop 窗口事件（window_factory.go），前端经事件桥按窗口过滤消费。
    };
}

/**
 * createBackendProxy 把 v3 绑定调用包装成 v2 的 backend 对象形状。
 * FQN 规则见 v3 bindings.go：<packagePath>.<TypeName>.<MethodName>，
 * 根包 App 即 main.App.<Method>。返回类型取生成器产出的绑定面接口
 * （src/types/backend.d.ts）——方法名与参数校验只在已开启 @ts-check 的调用点生效，
 * 未检查文件里依旧只是运行期 reject。
 * @param {WailsCallNS | null | undefined} Call v3 runtime 的 Call 命名空间
 * @param {string} [packagePrefix='main.App'] 绑定 FQN 前缀
 * @returns {import('../types/backend').Backend | null} Call 无效时为 null（浏览器 mock 分支）
 */
export function createBackendProxy(Call, packagePrefix = 'main.App') {
    if (!Call || typeof Call.ByName !== 'function') return null;
    return /** @type {import('../types/backend').Backend} */ (new Proxy({}, {
        get(_target, prop) {
            if (typeof prop !== 'string') return undefined;
            // 防止 Promise 链/JSON 序列化把 Proxy 当 thenable 或普通对象展开。
            if (prop === 'then' || prop === 'toJSON' || prop === 'constructor' || prop === 'inspect') return undefined;
            // 注意语义差异（与 v2 生成绑定不同）：对任意方法名都返回函数，因此
            // `if (backend.X)` 式的存在性检测恒为真——方法名拼错或前后端版本错配
            // 时会变成每次调用 reject，调用点需要自带 catch。
            return /** @type {(...args: unknown[]) => Promise<unknown>} */ (
                (...args) => Call.ByName(`${packagePrefix}.${prop}`, ...args)
            );
        },
    }));
}
