// ai-element-attachment.ts：内置浏览器元素拾取结果 → AI 附件的归一化与序列化（纯函数）。
//
// 页面发来的东西一律不可信（站点脚本可以伪造 cadt-pick 消息），所以这里按白名单重建：
// 只留我们认识的字段、每个字段截断、picks 上限 8；形状不对的整条丢弃。
//
// 与其它附件的分工：文件 / 选区走 path + 行列引用，元素没有源码行列（源码在用户的项目里，
// 由模型按 selector / class / 文本 / component.file 自行检索），所以正文直接内联进 <attachment>。

export const ELEMENT_MAX_PICKS = 8;
/** 单条消息最多附加几组元素（一组最多 8 个元素）。 */
export const ELEMENT_MAX_ATTACHMENTS = 4;
const MAX_SELECTOR = 500;
const MAX_TEXT = 300;
const MAX_HTML = 600;
const MAX_CLS = 200;
const MAX_URL = 2000;
const MAX_TITLE = 200;

export type ElementRect = {x: number; y: number; w: number; h: number; pageX: number; pageY: number};

export type ElementStyles = {
    color?: string;
    background?: string;
    fontFamily?: string;
    fontSize?: string;
    lineHeight?: string;
    display?: string;
};

export type ElementFramework = {name?: string; file?: string; line?: number};

export type ElementPick = {
    selector: string;
    framePath?: string;
    shadowPath?: string[];
    tag?: string;
    id?: string;
    cls?: string;
    testid?: string;
    role?: string;
    ariaLabel?: string;
    rect?: ElementRect;
    styles?: ElementStyles;
    text?: string;
    html?: string;
    ancestors?: string[];
    framework?: ElementFramework;
    inputType?: string;
    placeholder?: string;
};

export type ElementPayload = {
    url: string;
    title: string;
    viewport?: {w: number; h: number};
    dpr?: number;
    picks: ElementPick[];
};

function textOf(value: unknown, max = 0): string {
    const text = value == null ? '' : String(value);
    if (!max) return text;
    return text.length > max ? text.slice(0, max) : text;
}

function numberOrZero(value: unknown): number {
    const num = Number(value);
    return Number.isFinite(num) ? Math.round(num) : 0;
}

function normalizeRect(raw: any): ElementRect | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const x = numberOrZero(raw.x);
    const y = numberOrZero(raw.y);
    const w = numberOrZero(raw.w);
    const h = numberOrZero(raw.h);
    if (!(w > 0) || !(h > 0)) return undefined;
    return {x, y, w, h, pageX: numberOrZero(raw.pageX), pageY: numberOrZero(raw.pageY)};
}

const STYLE_KEYS = ['color', 'background', 'fontFamily', 'fontSize', 'lineHeight', 'display'] as const;

function normalizeStyles(raw: any): ElementStyles | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const out: ElementStyles = {};
    for (const key of STYLE_KEYS) {
        const value = textOf((raw as Record<string, unknown>)[key], 160);
        if (value) out[key] = value;
    }
    return Object.keys(out).length ? out : undefined;
}

function normalizeFramework(raw: any): ElementFramework | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const name = textOf(raw.name, 120);
    const file = textOf(raw.file, 400);
    const line = numberOrZero(raw.line);
    if (!name && !file) return undefined;
    return {name, file, line};
}

function normalizePick(raw: any): ElementPick | null {
    if (!raw || typeof raw !== 'object') return null;
    const selector = textOf(raw.selector, MAX_SELECTOR).trim();
    if (!selector) return null;
    const pick: ElementPick = {selector};
    const framePath = textOf(raw.framePath, MAX_SELECTOR).trim();
    if (framePath) pick.framePath = framePath;
    if (Array.isArray(raw.shadowPath)) {
        const shadow = raw.shadowPath.map((v: unknown) => textOf(v, 120)).filter(Boolean).slice(0, 6);
        if (shadow.length) pick.shadowPath = shadow;
    }
    const tag = textOf(raw.tag, 40);
    if (tag) pick.tag = tag.toLowerCase();
    const id = textOf(raw.id, 120);
    if (id) pick.id = id;
    const cls = textOf(raw.cls, MAX_CLS).trim();
    if (cls) pick.cls = cls;
    const testid = textOf(raw.testid, 160);
    if (testid) pick.testid = testid;
    const role = textOf(raw.role, 60);
    if (role) pick.role = role;
    const ariaLabel = textOf(raw.ariaLabel, 160);
    if (ariaLabel) pick.ariaLabel = ariaLabel;
    const rect = normalizeRect(raw.rect);
    if (rect) pick.rect = rect;
    const styles = normalizeStyles(raw.styles);
    if (styles) pick.styles = styles;
    const text = textOf(raw.text, MAX_TEXT).replace(/\s+/g, ' ').trim();
    if (text) pick.text = text;
    const html = textOf(raw.html, MAX_HTML);
    if (html) pick.html = html;
    if (Array.isArray(raw.ancestors)) {
        const ancestors = raw.ancestors.map((v: unknown) => textOf(v, 120)).filter(Boolean).slice(0, 3);
        if (ancestors.length) pick.ancestors = ancestors;
    }
    const framework = normalizeFramework(raw.framework);
    if (framework) pick.framework = framework;
    const inputType = textOf(raw.inputType, 40);
    if (inputType) pick.inputType = inputType;
    const placeholder = textOf(raw.placeholder, 120);
    if (placeholder) pick.placeholder = placeholder;
    return pick;
}

/**
 * 归一化页面发来的拾取载荷。形状不对 / 没有可用元素时返回 null。
 * 注意：调用方还应在把载荷送进这里之前确认它是本会话的（docId 由事件通道保证）。
 */
export function normalizeElementPayload(raw: any): ElementPayload | null {
    if (!raw || typeof raw !== 'object') return null;
    const list = Array.isArray(raw.picks) ? raw.picks : [];
    const picks: ElementPick[] = [];
    for (const item of list) {
        const pick = normalizePick(item);
        if (pick) picks.push(pick);
        if (picks.length >= ELEMENT_MAX_PICKS) break;
    }
    if (!picks.length) return null;
    const viewport = raw.viewport && Number(raw.viewport.w) > 0 && Number(raw.viewport.h) > 0
        ? {w: Math.round(Number(raw.viewport.w)), h: Math.round(Number(raw.viewport.h))}
        : undefined;
    const dpr = Number(raw.dpr);
    return {
        url: textOf(raw.url, MAX_URL),
        title: textOf(raw.title, MAX_TITLE),
        viewport,
        dpr: Number.isFinite(dpr) && dpr > 0 ? Math.round(dpr * 100) / 100 : undefined,
        picks,
    };
}

/** 本地开发页面的判定：localhost / 回环 / 私有网段的常见开发后缀 / file://。 */
export function isLocalDevUrl(url: unknown): boolean {
    const raw = textOf(url).trim();
    if (!raw) return false;
    if (/^file:/i.test(raw)) return true;
    try {
        const host = new URL(raw).hostname.toLowerCase();
        if (!host) return false;
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0') {
            return true;
        }
        if (host.endsWith('.localhost') || host.endsWith('.local')) return true;
        if (/^127\./.test(host)) return true;
        if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
        if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
        return false;
    } catch (e) {
        return false;
    }
}

/** 附件卡标题：单元素给标签，多元素给数量。 */
export function elementChipLabel(payload: ElementPayload): string {
    const first = payload.picks[0];
    const name = first && (first.tag || '元素');
    const cls = first && first.cls ? '.' + first.cls.split(/\s+/)[0] : '';
    const base = (name || '元素') + cls;
    return payload.picks.length > 1 ? '元素 ×' + payload.picks.length + ' · ' + base : '元素 · ' + base;
}

function formatPick(pick: ElementPick, index: number, total: number): string {
    const head = total > 1 ? `### 元素 ${index + 1}\n` : '';
    const lines: string[] = [head.trim()].filter(Boolean) as string[];
    lines.push('- 选择器：`' + pick.selector + '`');
    if (pick.framePath) lines.push('- 所在 iframe：`' + pick.framePath + '`');
    if (pick.shadowPath && pick.shadowPath.length) lines.push('- Shadow 路径：' + pick.shadowPath.join(' > '));
    if (pick.rect) lines.push(`- 尺寸：${pick.rect.w}×${pick.rect.h}（视口坐标 ${pick.rect.x},${pick.rect.y}）`);
    if (pick.styles) {
        const parts: string[] = [];
        if (pick.styles.color) parts.push('颜色 ' + pick.styles.color);
        if (pick.styles.background && pick.styles.background !== 'rgba(0, 0, 0, 0)') parts.push('背景 ' + pick.styles.background);
        if (pick.styles.fontSize || pick.styles.fontFamily) {
            parts.push('字体 ' + [pick.styles.fontSize, pick.styles.fontFamily].filter(Boolean).join(' '));
        }
        if (pick.styles.display) parts.push('display ' + pick.styles.display);
        if (parts.length) lines.push('- 样式：' + parts.join('；'));
    }
    if (pick.framework) {
        const fw = pick.framework;
        const pieces: string[] = [];
        if (fw.name) pieces.push('组件 ' + fw.name);
        if (fw.file) pieces.push('源文件 `' + fw.file + (fw.line ? ':' + fw.line : '') + '`');
        if (pieces.length) lines.push('- 框架：' + pieces.join('，'));
    }
    if (pick.ancestors && pick.ancestors.length) lines.push('- 父级链：' + pick.ancestors.join(' < '));
    if (pick.text) lines.push('- 文本：' + pick.text);
    if (pick.inputType) {
        lines.push('- 输入框：type=' + pick.inputType
            + (pick.placeholder ? '，placeholder=' + pick.placeholder : '')
            + '（value 不采集）');
    }
    if (pick.html) lines.push('- HTML 片段：\n```html\n' + pick.html + '\n```');
    return lines.join('\n');
}

// 用户可见的拾取摘要（与 formatElementContext 的模型口径分开）：不带「用户在应用内置浏览器里
// 指出的页面元素」这类对模型说的话、不带模型行为指令、也不带整段 HTML——那些是给模型的上下文，
// 用户点开卡片或悬浮时想看的是「我到底指了哪个元素」。
export function formatElementPreview(payload: ElementPayload): string {
    const lines: string[] = [];
    const page = [payload.title, payload.url].filter(Boolean).join(' — ');
    if (page) { lines.push('页面：' + page); lines.push(''); }
    payload.picks.forEach((pick, index) => {
        if (payload.picks.length > 1) lines.push('元素 ' + (index + 1));
        lines.push('选择器：' + pick.selector);
        if (pick.rect) lines.push('尺寸：' + pick.rect.w + '×' + pick.rect.h);
        if (pick.styles) {
            const parts: string[] = [];
            if (pick.styles.color) parts.push('颜色 ' + pick.styles.color);
            if (pick.styles.background && pick.styles.background !== 'rgba(0, 0, 0, 0)') parts.push('背景 ' + pick.styles.background);
            if (pick.styles.fontSize || pick.styles.fontFamily) {
                parts.push('字体 ' + [pick.styles.fontSize, pick.styles.fontFamily].filter(Boolean).join(' '));
            }
            if (pick.styles.display) parts.push('display ' + pick.styles.display);
            if (parts.length) lines.push('样式：' + parts.join('；'));
        }
        if (pick.framework && (pick.framework.name || pick.framework.file)) {
            const pieces: string[] = [];
            if (pick.framework.name) pieces.push(pick.framework.name);
            if (pick.framework.file) pieces.push(pick.framework.file + (pick.framework.line ? ':' + pick.framework.line : ''));
            lines.push('组件：' + pieces.join(' — '));
        }
        if (pick.ancestors && pick.ancestors.length) lines.push('父级：' + pick.ancestors.join(' < '));
        if (pick.text) lines.push('文本：' + pick.text);
        if (pick.inputType) {
            lines.push('输入框：type=' + pick.inputType + (pick.placeholder ? '，placeholder=' + pick.placeholder : ''));
        }
        if (index < payload.picks.length - 1) lines.push('');
    });
    return lines.join('\n').trim();
}

/** 生成给模型的正文（附件 content）。 */
export function formatElementContext(payload: ElementPayload): string {
    const lines: string[] = [];
    lines.push('用户在应用内置浏览器里指出的页面元素。');
    if (payload.title) lines.push('- 页面标题：' + payload.title);
    if (payload.url) lines.push('- 页面地址：' + payload.url);
    if (payload.viewport) lines.push(`- 视口：${payload.viewport.w}×${payload.viewport.h}${payload.dpr ? '（DPR ' + payload.dpr + '）' : ''}`);
    lines.push('');
    payload.picks.forEach((pick, index) => {
        lines.push(formatPick(pick, index, payload.picks.length));
        lines.push('');
    });
    if (isLocalDevUrl(payload.url)) {
        lines.push('这是**本地开发页面**：请先在当前工作区按 selector / class / 文本 / 组件源文件检索到对应源码，再动手修改；不要凭猜测重写整页。');
    } else {
        lines.push('这是**外部站点**：只能解释或给出修改建议，不要声称你能直接改它的源码。');
    }
    return lines.join('\n');
}

/**
 * 构造 composer 附件。kind=element：不占 path（没有本地源码路径），正文自解释。
 */
export function elementAttachmentOf(payload: ElementPayload): {
    kind: 'element';
    label: string;
    content: string;
    /** 用户可见摘要（悬浮气泡 / 点开的只读文档用；content 只给模型）。 */
    preview: string;
    url: string;
    picks: ElementPick[];
} {
    return {
        kind: 'element',
        label: elementChipLabel(payload),
        content: formatElementContext(payload),
        preview: formatElementPreview(payload),
        url: payload.url,
        picks: payload.picks,
    };
}

/** 附件去重键：同页面同选择器算重复（多选里允许不同元素）。 */
export function elementDedupKeys(item: {url?: string; picks?: ElementPick[]}): string[] {
    const url = textOf(item && item.url);
    return (item && Array.isArray(item.picks) ? item.picks : []).map((pick) => url + '|' + pick.selector);
}
