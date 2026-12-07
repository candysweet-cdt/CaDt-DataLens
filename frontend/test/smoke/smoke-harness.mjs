// test/smoke/smoke-harness.mjs：真实浏览器 smoke 的运行底座。
//
// 做什么：起一个真的 Vite dev server（mock 后端由 vite 的 DEV 分支加载，见 src/main.js 的
// `import.meta.env.DEV` 分支），再起一个真的 Chromium（本机 Edge / Chrome），经 DevTools
// 协议（CDP）驱动页面并读 DOM——这是本仓库唯一的「真跑一遍」测试，其余都是静态对账。
//
// 为什么不引 Playwright / Puppeteer：体积是第一约束（AGENTS.md），而这两样都要额外
// 下载几百 MB 的浏览器二进制。本机（Windows）已有 Edge，Node 22+ 自带 WebSocket，
// CDP 本身只是一组 JSON 消息——底座因此是**零新增依赖**的。
//
// 约束：本文件被 node --test 覆盖，诊断输出一律走 console.warn（stderr），
// 不许写 console.log（会污染测试子进程的 stdout 帧，见 AGENTS.md「错误处理」）。

import {spawn} from 'node:child_process';
import {existsSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
/** frontend/ 根（本文件在 frontend/test/smoke/ 下）。 */
export const FRONTEND_ROOT = resolve(HERE, '..', '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== 端口 =====
/** 拿一个空闲端口（先 bind 0 再关掉；与真正监听之间有极小的竞争窗口，够用）。 */
export function freePort() {
    return new Promise((res, rej) => {
        const srv = createServer();
        srv.unref();
        srv.on('error', rej);
        srv.listen(0, '127.0.0.1', () => {
            const {port} = srv.address();
            srv.close(() => res(port));
        });
    });
}

// ===== Vite dev server =====
async function waitForHttp(url, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < deadline) {
        try {
            const res = await fetch(url, {signal: AbortSignal.timeout(3000)});
            if (res.ok) return;
            lastError = 'HTTP ' + res.status;
        } catch (e) {
            lastError = String(e && e.message || e);
        }
        await sleep(300);
    }
    throw new Error(`${timeoutMs}ms 内没等到 ${url} 起来（最后一次：${lastError}）`);
}

/**
 * 起 Vite dev server（它就是 `npm run dev` 的主体；dist 与 go:embed 都不参与）。
 * @param {{cwd?: string, timeoutMs?: number}} [opts]
 */
export async function startDevServer(opts = {}) {
    const cwd = opts.cwd || FRONTEND_ROOT;
    const timeoutMs = opts.timeoutMs || 180000;
    const viteBin = join(cwd, 'node_modules', 'vite', 'bin', 'vite.js');
    if (!existsSync(viteBin)) {
        throw new Error(`没找到 vite（${viteBin}）：先在 frontend/ 跑过 npm install`);
    }
    const port = await freePort();
    const child = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const url = `http://127.0.0.1:${port}/`;
    const stop = () => new Promise((res) => {
        if (child.exitCode !== null) return res();
        child.once('exit', () => res());
        child.kill();
        setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} res(); }, 5000).unref();
    });
    try {
        await waitForHttp(url, timeoutMs);
    } catch (e) {
        await stop();
        throw new Error(`${e.message}\n--- vite 输出 ---\n${output.slice(-4000)}`);
    }
    return {url, port, stop, output: () => output};
}

// ===== Chromium 可执行文件 =====
const BROWSER_CANDIDATES = [
    {name: 'Edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'},
    {name: 'Edge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'},
    {name: 'Chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'},
    {name: 'Chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'},
    {name: 'Chromium', path: 'C:\\Program Files\\Chromium\\Application\\chrome.exe'},
    {name: 'Chromium', path: '/usr/bin/chromium'},
    {name: 'Chromium', path: '/usr/bin/google-chrome'},
    {name: 'Chromium', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'},
];

/**
 * 找一个本机的 Chromium 系浏览器。可用 CADT_SMOKE_BROWSER 指定绝对路径。
 * @returns {{name: string, path: string} | null}
 */
export function findBrowserExecutable() {
    const custom = process.env.CADT_SMOKE_BROWSER;
    if (custom) return existsSync(custom) ? {name: 'CADT_SMOKE_BROWSER', path: custom} : null;
    for (const candidate of BROWSER_CANDIDATES) {
        if (existsSync(candidate.path)) return candidate;
    }
    return null;
}

// ===== 浏览器进程 =====
/**
 * 经 browser 级 CDP 让整个浏览器退出（`Browser.close`）。
 *
 * 为什么不 `child.kill()`：Windows 上 Edge/Chrome 的 `msedge.exe` 会 relaunch 出真正的
 * browser 主进程，spawn 拿到的 child 只是启动器——它比测试活得短，`child.exitCode` 早已非 null，
 * kill 打不到真正的主进程树。实测每跑一次 smoke 就残留一组 ~8 个 headless 进程
 * （见 .cadt/memory/smoke-test-headless-edge-leak.md）。
 *
 * @returns {Promise<boolean>} 是否成功把关闭指令发出去（浏览器是否真退出由调用方轮询端口确认）
 */
async function closeBrowserViaCdp(debugPort) {
    try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`, {signal: AbortSignal.timeout(2000)});
        if (!res.ok) return false;
        const info = await res.json();
        const wsUrl = info && info.webSocketDebuggerUrl;
        if (!wsUrl) return false;
        const socket = new WebSocket(wsUrl);
        await new Promise((res2, rej2) => {
            socket.addEventListener('open', res2, {once: true});
            socket.addEventListener('error', () => rej2(new Error('连不上 browser 级 DevTools：' + wsUrl)), {once: true});
        });
        // Browser.close 会连带退出整棵进程树，连接随之断开：不等回包，也不主动 close（避免帧没发出去）
        socket.send(JSON.stringify({id: 1, method: 'Browser.close', params: {}}));
        const timer = setTimeout(() => { try { socket.close(); } catch (e) { /* 已断开，忽略 */ } }, 3000);
        timer.unref();
        return true;
    } catch (e) {
        // 尽力而为的收尾：浏览器可能已经退出、端口没起来或 CDP 不可用，由调用方兜底
        return false;
    }
}

/** 轮询等待调试端口不再应答（= 浏览器进程真的没了）。 */
async function waitDebugPortGone(debugPort, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            await fetch(`http://127.0.0.1:${debugPort}/json/version`, {signal: AbortSignal.timeout(500)});
        } catch (e) {
            return true;
        }
        await sleep(100);
    }
    return false;
}

async function listTargets(debugPort) {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {signal: AbortSignal.timeout(3000)});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
}

async function waitForPageTarget(debugPort, urlPrefix, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < deadline) {
        try {
            const targets = await listTargets(debugPort);
            const page = targets.find((t) => t.type === 'page' && String(t.url).startsWith(urlPrefix));
            if (page) return page;
            const blank = targets.find((t) => t.type === 'page');
            if (blank) return blank; // 首屏可能还在 about:blank，交给调用方 navigate
        } catch (e) {
            lastError = String(e && e.message || e);
        }
        await sleep(200);
    }
    throw new Error(`${timeoutMs}ms 内没拿到浏览器页面目标（最后一次：${lastError}）`);
}

/**
 * 启动无头 Chromium 并等到页面目标出现。
 * @param {{exe: string, url: string, profileDir: string, timeoutMs?: number}} opts
 */
export async function launchBrowser(opts) {
    const {exe, url, profileDir} = opts;
    // 传进对象（典型是把 tempProfileDir() 的返回值整个传进来）会被模板插值成 "[object Object]"，
    // Edge 会拿它当目录名去建，起不来并弹原生「无法创建数据目录」框——在拼参数前挡掉。
    if (typeof profileDir !== 'string' || !profileDir) {
        throw new Error('launchBrowser: profileDir 必须是路径字符串，收到 '
            + Object.prototype.toString.call(profileDir) + '；请传 tempProfileDir(...).path');
    }
    const timeoutMs = opts.timeoutMs || 60000;
    const debugPort = await freePort();
    const child = spawn(exe, [
        '--headless=new',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--mute-audio',
        '--window-size=1280,900',
        url,
    ], {stdio: 'ignore', windowsHide: true});
    const stop = async () => {
        // 先走 CDP 关整棵浏览器进程树（child.kill 打不到真正的 browser 主进程，见 closeBrowserViaCdp 注释）
        await closeBrowserViaCdp(debugPort);
        if (await waitDebugPortGone(debugPort, 6000)) return;
        // 兜底：CDP 不可用（浏览器没起来 / 已经崩）时退回杀 spawn 到的句柄，再确认一次
        if (child.exitCode === null) {
            try { child.kill(); } catch (e) { /* 进程已退出，忽略 */ }
        }
        if (!(await waitDebugPortGone(debugPort, 3000))) {
            console.warn(`[smoke] 浏览器未在超时内退出（debugPort=${debugPort}）：可能有 headless 进程残留，`
                + '用 --user-data-dir 反查清理');
        }
    };
    // after() 钩子在 Ctrl+C / 强杀时不执行：信号路径上也尽力关掉浏览器，别把进程留给用户
    const onSignal = () => { closeBrowserViaCdp(debugPort).catch(() => {}); };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    const offSignal = () => {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
    };
    try {
        const target = await waitForPageTarget(debugPort, url, timeoutMs);
        return {debugPort, target, stop, offSignal, process: child};
    } catch (e) {
        offSignal();
        await stop();
        throw e;
    }
}

// ===== CDP =====
class CdpSession {
    constructor(socket) {
        this.socket = socket;
        this.seq = 0;
        this.pending = new Map();
        socket.addEventListener('message', (ev) => {
            let msg;
            try {
                msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
            } catch (e) {
                return; // 非 JSON 帧（CDP 里不该出现），忽略
            }
            const slot = msg.id ? this.pending.get(msg.id) : null;
            if (!slot) return; // 事件帧（Runtime.consoleAPICalled 等）本底座不订阅
            this.pending.delete(msg.id);
            if (msg.error) slot.reject(new Error(`${slot.method} 失败：${msg.error.message || JSON.stringify(msg.error)}`));
            else slot.resolve(msg.result);
        });
        socket.addEventListener('close', () => {
            for (const slot of this.pending.values()) slot.reject(new Error(`${slot.method} 失败：CDP 连接已关闭`));
            this.pending.clear();
        });
    }

    static async connect(wsUrl) {
        const socket = new WebSocket(wsUrl);
        await new Promise((res, rej) => {
            socket.addEventListener('open', res, {once: true});
            socket.addEventListener('error', () => rej(new Error('连不上 DevTools：' + wsUrl)), {once: true});
        });
        return new CdpSession(socket);
    }

    send(method, params = {}, timeoutMs = 30000) {
        const id = ++this.seq;
        return new Promise((resolve0, reject0) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject0(new Error(`${method} 超时（${timeoutMs}ms）`));
            }, timeoutMs);
            this.pending.set(id, {
                method,
                resolve: (v) => { clearTimeout(timer); resolve0(v); },
                reject: (e) => { clearTimeout(timer); reject0(e); },
            });
            this.socket.send(JSON.stringify({id, method, params}));
        });
    }

    close() {
        try { this.socket.close(); } catch (e) {}
    }
}

/** CDP 的报错里挑出页面侧异常描述（比 "Runtime.evaluate 失败" 有用得多）。 */
function describeException(details) {
    const ex = details && details.exception;
    return String((ex && (ex.description || ex.value)) || (details && details.text) || '页面内脚本异常');
}

/**
 * 连上一个页面并包出「像用户一样操作」的方法。
 * @param {{webSocketDebuggerUrl: string}} target
 */
export async function attachPage(target) {
    const cdp = await CdpSession.connect(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    /** 在页面里求值（支持 await Promise）。 */
    async function evaluate(expression) {
        const res = await cdp.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
            userGesture: true,
        });
        if (res.exceptionDetails) throw new Error(describeException(res.exceptionDetails) + '\n表达式：' + expression);
        return res.result ? res.result.value : undefined;
    }

    /**
     * 注册一段**页面脚本执行前**运行的初始化脚本（CDP addScriptToEvaluateOnNewDocument）。
     *
     * 为什么需要它：有些状态必须在应用模块求值之前就位，事后用 evaluate 设置来不及——
     * 应用的启动流程会在那之前把它覆盖掉。典型是 localStorage 里的 AI 配置：
     * ai-panel 用 loadAIConfig() 同步读 localStorage，随后后端配置加载会把它改回去，
     * 所以「先 evaluate 设值再导航」永远读不到注入值。
     *
     * 注意：只对**之后**的导航生效；已经加载的页面需要再导航一次。
     * @returns {{dispose: () => Promise<void>}} 用于撤销注入
     */
    async function addInitScript(source) {
        const {identifier} = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source});
        return {
            dispose: async () => {
                try {
                    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier});
                } catch {
                    // 页面已关或 CDP 已断开：尽力而为的清理，忽略
                }
            },
        };
    }

    /** 轮询求值直到为真；超时抛错并带上最后一次的值。 */
    async function waitFor(expression, opts2 = {}) {
        const timeoutMs = opts2.timeoutMs || 20000;
        const intervalMs = opts2.intervalMs || 100;
        const deadline = Date.now() + timeoutMs;
        let last;
        while (Date.now() < deadline) {
            try {
                last = await evaluate(expression);
                if (last) return last;
            } catch (e) {
                last = String(e && e.message || e);
            }
            await sleep(intervalMs);
        }
        throw new Error(`${timeoutMs}ms 内条件没成立：${expression}\n最后一次结果：${JSON.stringify(last)}`);
    }

    /** 读元素文本（不存在返回 null）。 */
    const textOf = (selector) =>
        evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent.trim() : null; })()`);

    /** 点击（真实 click 事件，走应用自己的监听）。 */
    async function click(selector) {
        const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false; el.click(); return true; })()`);
        if (!ok) throw new Error('点不到元素：' + selector);
    }

    /** 按 data-tip 点工具栏按钮（视图切换器等只有 tip 没有 id）。 */
    async function clickByTip(tip) {
        const ok = await evaluate(`(() => {
            const el = [...document.querySelectorAll('[data-tip]')].find((n) => n.dataset.tip === ${JSON.stringify(tip)});
            if (!el) return false; el.click(); return true; })()`);
        if (!ok) throw new Error('点不到 data-tip="' + tip + '" 的元素');
    }

    /** 发一次受信任的按键（走浏览器输入管线，不是页面内合成事件）。 */
    async function pressKey(key, opts2 = {}) {
        const modifiers = opts2.modifiers || 0; // 2 = Ctrl, 8 = Shift
        const code = opts2.code || key;
        const vk = opts2.virtualKeyCode || key.toUpperCase().charCodeAt(0);
        const base = {modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk};
        await cdp.send('Input.dispatchKeyEvent', {...base, type: 'rawKeyDown'});
        await cdp.send('Input.dispatchKeyEvent', {...base, type: 'keyUp'});
    }

    /** 在当前焦点里插入文本（触发 input 事件）。 */
    async function insertText(text) {
        await cdp.send('Input.insertText', {text});
    }

    /** 整页导航并等 load 完成。 */
    async function navigate(url) {
        await cdp.send('Page.navigate', {url});
        await waitFor('document.readyState === "complete"', {timeoutMs: 30000});
    }

    return {cdp, evaluate, addInitScript, waitFor, textOf, click, clickByTip, pressKey, insertText, navigate, close: () => cdp.close()};
}

/** 临时 profile 目录（放系统 tmp，避免污染仓库）。 */
export function tempProfileDir(prefix) {
    const base = process.env.TEMP || process.env.TMPDIR || '/tmp';
    const dir = join(base, `${prefix}-${process.pid}-${Date.now()}`);
    return {
        path: dir,
        cleanup() {
            try { rmSync(dir, {recursive: true, force: true, maxRetries: 3, retryDelay: 200}); } catch (e) { /* 浏览器进程可能还没完全退出，下次系统会清 */ }
        },
    };
}
