// core/logger.ts：前端诊断日志的唯一入口。
//
// 为什么要有这一层（不是把 console 换个名字）：
//  1) **诊断级别不许落 stdout**。node --test 的测试子进程把结果帧写在 stdout，console.log /
//     info / debug 的纯文本混进同一流会让父进程在帧头处错位解析（高并发下必现
//     "Unable to deserialize cloned data"，见 AGENTS.md「错误处理」）。分流见下。
//  2) 级别与 scope 先定好，调试控制台的按级过滤与「按模块捞」才成立。散着写的 console 调用
//     没有模块标识，出问题只能靠全仓搜字符串。
//  3) 用户可见错误**不是**日志——那是 flash / 状态栏的事。logger 只收诊断，不弹任何 UI。
//
// 分流（与 main.js 的 console 补丁分工，动这里前先读那段补丁）：
//  · debug / info → window.__debugConsole.push，保留 D / I 级（面板的级别过滤才有意义）。
//    面板还没建时（启动早期、纯 node 测试、终端独立窗）回落 console.warn——stderr，安全。
//  · warn / error  → console.warn / console.error：主窗口的 console 补丁会把它同时送进调试
//    控制台与 debug-console.jsonl（诊断日志文件）。这里**不自己 push**，否则面板记两条。
//  · 结论：四个级别都不碰 console.log / info / debug；新增级别前先确认它落 stderr 或面板。
//
// 用法：模块顶层 `const log = createLogger('plugins')`，消息里不要再带 `[plugins]` 前缀。

/** 日志级别。语义与调试控制台的四档一致（调试 / 信息 / 警告 / 错误）。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
    /** 诊断细节：只进调试控制台面板（debug 档），不写日志文件、不落 stdout。 */
    debug(message: unknown, ...extra: unknown[]): void;
    /** 诊断里程碑（加载完成、恢复运行一类）：同样只进面板（info 档）。 */
    info(message: unknown, ...extra: unknown[]): void;
    /** 单点失败但已兜住：进面板 + debug-console.jsonl，不打断用户。 */
    warn(message: unknown, ...extra: unknown[]): void;
    /** 真正该被翻日志的错误。用户可见的失败仍要走 flash，这里只留诊断痕迹。 */
    error(message: unknown, ...extra: unknown[]): void;
}

// 调试控制台实例由 main.js / shell/dev-window-modes.ts 挂在 window 上；core 不能 import 它们
// （反向分层），只能按运行时能力取——取不到就是本进程没有面板，走 stderr 兜底。
interface ConsoleSink {
    push(level: string, args: unknown[]): void;
}

function liveConsoleSink(): ConsoleSink | null {
    const g = globalThis as unknown as {__debugConsole?: ConsoleSink};
    const dc = g.__debugConsole;
    return dc && typeof dc.push === 'function' ? dc : null;
}

function write(level: LogLevel, scope: string, message: unknown, extra: unknown[]): void {
    const body = message == null ? '' : String(message);
    const text = scope ? '[' + scope + '] ' + body : body;
    if (level === 'warn' || level === 'error') {
        // 交给 console 补丁：面板条目与 jsonl 都由它落，自己再 push 会重复。
        if (level === 'error') console.error(text, ...extra);
        else console.warn(text, ...extra);
        return;
    }
    const sink = liveConsoleSink();
    if (sink) {
        // 原样透传附加参数：面板侧的 formatArg 认 Error / 对象，先拼成字符串会丢掉栈。
        sink.push(level, [text, ...extra]);
        return;
    }
    console.warn(text, ...extra);
}

/**
 * 建一个带 scope 的 logger。scope 是短模块名（'plugins' / 'wipeguard'），会渲染成
 * `[scope] 消息`；一个模块只建一次，放在模块顶层（构造本身无副作用）。
 */
export function createLogger(scope = ''): Logger {
    const at = (level: LogLevel) => (message: unknown, ...extra: unknown[]) => write(level, scope, message, extra);
    return {debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error')};
}
