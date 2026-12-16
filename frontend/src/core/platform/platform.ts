// platform.ts：运行平台判定的单一来源（macOS / Linux 移植的第一块基建）。
//
// 桌面端（Wails WebView）与浏览器都只有 navigator 的字符串可读：先读
// navigator.userAgentData.platform（Chromium 的现代字段，WebView2 有），
// 再退到 navigator.platform，最后用 userAgent 兜底。纯函数 detectPlatform
// 把字符串收成四种平台 id，测试可以直接注入字符串，不依赖全局 navigator。
//
// 约定：**只在 platform.ts 判定平台**——其他模块一律读 PLATFORM / IS_MAC，
// 不要在业务代码里再写 navigator.platform 判断（移植时逐文件抄错是必然的）。

export type PlatformId = 'windows' | 'mac' | 'linux' | 'unknown';

/** 从平台串与 UA 判定平台（纯函数）。iOS（iPad / iPhone）不算桌面 macOS。 */
export function detectPlatform(platform: string | null | undefined = '', userAgent: string | null | undefined = ''): PlatformId {
    const text = (String(platform || '') + ' ' + String(userAgent || '')).toLowerCase();
    if (!text.trim()) return 'unknown';
    // iOS 的 UA 也带 "Mac OS"：排除，否则 iPad 会被误判成 mac。
    if (/\b(iphone|ipad|ipod)\b|\bandroid\b/.test(text)) return 'unknown';
    if (/macintosh|mac os x|macintel|\bmac\b/.test(text)) return 'mac';
    if (/\bwin/.test(text)) return 'windows';
    if (/\blinux\b|x11|wayland/.test(text)) return 'linux';
    return 'unknown';
}

/** 读取当前运行时的平台（Node 测试环境没有 navigator → unknown，按非 mac 处理）。 */
function runtimePlatform(): PlatformId {
    try {
        if (typeof navigator === 'undefined') return 'unknown';
        const nav = navigator as Navigator & {userAgentData?: {platform?: string}};
        const hinted = nav.userAgentData && nav.userAgentData.platform ? nav.userAgentData.platform : '';
        return detectPlatform(String(hinted || nav.platform || ''), String(nav.userAgent || ''));
    } catch {
        return 'unknown';
    }
}

/** 当前运行平台（模块加载时求值一次；平台不会在进程内变化）。 */
export const PLATFORM: PlatformId = runtimePlatform();

/** 是否 macOS（快捷键主修饰键、字体回落等按它切换）。 */
export const IS_MAC: boolean = PLATFORM === 'mac';

/** 是否 Windows（现有主平台）。 */
export const IS_WINDOWS: boolean = PLATFORM === 'windows';
