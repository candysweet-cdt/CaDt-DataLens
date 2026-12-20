// humanize.js：给人看的「大小 / 时间 / 计数 / 色值」格式化唯一来源（零依赖，可放心被任意域 import）。
// 字节数与相对时间此前散落在 settings / ai / shell / app-pages 各域，口径已漂移
// （带不带空格、封顶到哪档、旧时间回退成什么），统一到这里。
// 需要给模型看的紧凑体积（如工具输出）用 formatBytes(n, {compact:true})；给模型看的计数保持数字原值，
// 千分位只在 UI 文案里用 formatCount。

/**
 * 字节数 → 人可读（1024 进制）。默认口径与设置·存储页一致：
 * B/KB/MB/GB/TB，≥100 的档位取整、其余保留 1 位小数、单位前带空格。
 * @param n 字节数
 * @param opts compact=无空格且去尾零（如 '9.2MB'、'5MB'）
 */
export function formatBytes(n: number, opts: {compact?: boolean} = {}): string {
    const value = Math.max(0, Number(n) || 0);
    if (value < 1024) return value + (opts.compact ? 'B' : ' B');
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
    }
    const num = opts.compact
        ? size.toFixed(1).replace(/\.0$/, '')
        : size.toFixed(size >= 100 ? 0 : 1);
    return num + (opts.compact ? '' : ' ') + units[index];
}

/** 把 0–255 的颜色通道钳制并取整；非数值按 0。 */
function colorChannel(v: number): number {
    return Math.min(255, Math.max(0, Math.round(Number(v) || 0)));
}

/**
 * 像素色值 → #RRGGBB（大写）。取色器（editor/tools/image-pick.ts）与截图放大镜
 * （capture 域）共用这一份：两个域互不 import，唯一实现只能放 core。
 * @param r 0–255
 * @param g 0–255
 * @param b 0–255
 */
export function formatColorHex(r: number, g: number, b: number): string {
    const to2 = (v: number): string => colorChannel(v).toString(16).padStart(2, '0').toUpperCase();
    return '#' + to2(r) + to2(g) + to2(b);
}

/** 像素色值 → rgb(r, g, b)（十进制），钳制口径同 formatColorHex。 */
export function formatColorRgb(r: number, g: number, b: number): string {
    return `rgb(${colorChannel(r)}, ${colorChannel(g)}, ${colorChannel(b)})`;
}

/**
 * 计数 → 带千分位的人可读数字（如 1234 → '1,234'）。用于 UI 文案；
 * 给模型看的数值字段不得经此函数，保持原始数字。
 * 非法 / 负数按 0 处理，小数向零截断（条数本就是整数）。
 * @param n 条数（数字或数字串）
 */
export function formatCount(n: number | string): string {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0'; // Infinity / NaN 按 0
    const truncated = Math.trunc(num); // 小数向零截断（条数是整数）
    // 截断后超出安全整数（科学计数法，如 1e21）不可能是真实条数，按 0 避免千分位正则产乱码。
    if (!Number.isSafeInteger(truncated)) return '0';
    const value = Math.max(0, truncated);
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 完整时间：YYYY-MM-DD HH:mm:ss。非法输入返回「—」。
 * @param ts 时间戳或 Date
 */
export function formatFullTime(ts: number | Date): string {
    const d = ts instanceof Date ? ts : new Date(Number(ts) || 0);
    if (isNaN(d.getTime())) return '—';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前（7 天内）/ 完整时间。
 * 未来时间与超过 7 天的旧时间回退成完整时间，避免「400 天前」这类无信息量文案。
 * @param ts epoch 毫秒
 */
export function relativeTime(ts: number): string {
    const t = Number(ts) || 0;
    if (!t) return '—';
    const diff = Date.now() - t;
    if (diff < 0) return formatFullTime(t);
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前';
    if (diff < 7 * 86_400_000) return Math.floor(diff / 86_400_000) + ' 天前';
    return formatFullTime(t);
}

// ── 时间戳解析 / 多格式输出（工具箱「时间戳转换」的引擎层，codec.js 负责行编排）──────
// 时间格式化与解析的唯一实现仍在本文件：新增格式进这里，不许在业务模块重写。

/**
 * ISO 8601（UTC，带毫秒与 Z 后缀）。非法输入返回「—」。
 * @param ts 时间戳或 Date
 */
export function formatIso8601(ts: number | Date): string {
    const d = ts instanceof Date ? ts : new Date(Number(ts) || 0);
    if (isNaN(d.getTime())) return '—';
    return d.toISOString();
}

/**
 * RFC 1123 / 2822 风格（UTC，如 'Wed, 29 Nov 2026 00:00:00 GMT'）。
 * @param ts 时间戳或 Date
 */
export function formatRfc2822(ts: number | Date): string {
    const d = ts instanceof Date ? ts : new Date(Number(ts) || 0);
    if (isNaN(d.getTime())) return '—';
    return d.toUTCString();
}

/**
 * epoch 字符串 → 毫秒。按位数判单位：10 位=秒、13 位=毫秒、16 位=微秒。
 * 允许负值与 0；其余位数 / 小数 / 非数字返回 null。
 * @param text epoch 字符串
 */
export function parseTimestamp(text: string): number | null {
    const trimmed = String(text ?? '').trim();
    if (trimmed === '0' || trimmed === '-0') return 0; // epoch 0 是合法时间点，但位数不在档位
    if (!/^-?\d{9,18}$/.test(trimmed)) return null;
    const value = Number(trimmed);
    if (!Number.isFinite(value)) return null;
    const digits = trimmed.replace('-', '').length;
    const scale = digits === 10 ? 1000 : digits === 13 ? 1 : digits === 16 ? 0.001 : 0;
    if (!scale) return null;
    const ms = value * scale;
    return Number.isFinite(ms) ? ms : null;
}

/**
 * 时间串 → Date。两种口径：
 *   · ISO 8601（带 T / Z / 时区偏移）——交给 Date 构造按其自带时区；
 * · 'YYYY-MM-DD HH:mm:ss' 本地串——手动拆字段按本地时区（避免 new Date('2024-01-02 03:04:05')
 *     在各引擎的解析口径差异）。
 * 其余形态返回 null。
 * @param text 时间串
 */
export function parseDateTimeString(text: string): Date | null {
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(raw)) {
        const d = new Date(raw.replace(' ', 'T'));
        return isNaN(d.getTime()) ? null : d;
    }
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
    if (!m) return null;
    // 显式范围校验：JS Date 对 2024-13-01 会静默滚位成 2025-01，必须在这里拒绝
    const [, y, mo, da, h, mi, s] = m.map(Number);
    if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59 || (s != null && s > 59)) return null;
    const d = new Date(y, mo - 1, da, h, mi, s || 0);
    return isNaN(d.getTime()) ? null : d;
}
