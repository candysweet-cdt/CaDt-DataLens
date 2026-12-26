// ai-browser-tools.ts：内嵌浏览器工具（AI）的纯函数层——注入脚本构造 + 入参归一。
// 只做字符串与参数处理，不碰 DOM、不调后端；执行与结果整形仍在 ai-panel 的 executeTool。
// 注入脚本一律走 BrowserEval（WebView2 ExecuteScript，CDP 通道已禁用），因此：
//   · 单次脚本不能 await（返回值是完成值，不是 Promise）；
//   · CSS :hover / :active 这类伪类不会因派发事件而改变，只能触发 JS 监听器。

// 工具入参 / 结果等动态对象，统一用 Dict 承载，逐字段收窄。
type Dict = Record<string, any>;

export const WAIT_DEFAULT_MS = 5000;
export const WAIT_MIN_MS = 200;
export const WAIT_MAX_MS = 60000;
export const WAIT_POLL_MS = 200;

// 等待超时归一：非法 / 缺省用 5000，夹在 200–60000。
export function clampWaitTimeout(value: unknown): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return WAIT_DEFAULT_MS;
    return Math.min(WAIT_MAX_MS, Math.max(WAIT_MIN_MS, Number.isFinite(n) ? n : WAIT_DEFAULT_MS));
}

// 等待条件的可读描述（错误信息与成功回执共用）；无任何条件返回空串。
export function describeWait(cond: unknown): string {
    const {selector, text, url} = (cond || {}) as Dict;
    const parts: string[] = [];
    if (selector) parts.push('元素 ' + selector + ' 出现');
    if (text) parts.push('页面出现文本「' + text + '」');
    if (url) parts.push('地址包含 ' + url);
    return parts.join('，且');
}

// 「读到空壳」的判据：正文压平空白后不足这么多字符。后台浏览器只读不滚，空壳多半意味着
// 需要滚动加载、登录态或人机验证——这时该升级到可见的标签浏览器，而不是让模型反复重试。
export const HIDDEN_READ_SHELL_CHARS = 80;
// 链接最多列这么多条（与 web_fetch 同口径）、单条只留前 300 字符：Go 侧最多返回 50 条且不限单条长度，
// 全列出来会让结果远超 maxChars 声明的上限。
export const HIDDEN_READ_LINKS_MAX = 20;
const HIDDEN_READ_LINK_CHARS = 300;
// maxChars 的上限（与 Go 侧 hiddenCharsMax 对齐，两份常量，改一处看另一处）。
const HIDDEN_READ_CHARS_MAX = 60000;

// formatHiddenRead 把后台浏览器（hidden_browser_read）的结果排成给模型看的文本，并在读到空壳 /
// 没等到稳定时附上指引。page 是 Go 侧 BrowserReadHidden 的返回值：
// {title, url, text, links, truncated, settled, elapsedMs}（缺字段一律按空处理）。
// limits 是本次传给绑定的 waitMs / maxChars（0 = Go 侧默认）：已到上限的不再建议「加大重试」。
// 标题与正文是页面可控的不可信内容：标题压平空白、正文用分隔线包住，
// 页面里伪造的「提示：」「链接：」行混不进工具自己的框架行。
export function formatHiddenRead(page: unknown, requestedUrl: string, limits?: {waitMs?: number; maxChars?: number}): string {
    const p = (page || {}) as Dict;
    const title = String(p.title || '').replace(/\s+/g, ' ').trim();
    const url = String(p.url || '').replace(/\s+/g, ' ').trim() || requestedUrl;
    const text = String(p.text || '');
    const allLinks: string[] = Array.isArray(p.links) ? p.links.map((x: unknown) => String(x)) : [];
    const links = allLinks.slice(0, HIDDEN_READ_LINKS_MAX)
        .map((link) => (link.length > HIDDEN_READ_LINK_CHARS ? link.slice(0, HIDDEN_READ_LINK_CHARS) + '…' : link));
    const local = /^file:/i.test(url);
    const chars = text.replace(/\s+/g, '').length;
    const waitCapped = Number(limits && limits.waitMs) >= WAIT_MAX_MS;
    const charsCapped = Number(limits && limits.maxChars) >= HIDDEN_READ_CHARS_MAX;
    const lines: string[] = ['页面：' + (title || '（无标题）') + ' — ' + url];
    if (p.truncated) {
        lines.push(charsCapped ? '正文（已截断，maxChars 已是上限 60000）：' : '正文（已截断；可提高 maxChars 后重试，最大 60000）：');
    } else {
        lines.push('正文：');
    }
    lines.push('---', text || '（空）', '---');
    if (links.length) {
        lines.push('链接：');
        for (const link of links) lines.push('- ' + link);
        if (allLinks.length > links.length) lines.push('（共 ' + allLinks.length + ' 条，仅列前 ' + links.length + ' 条）');
    }
    if (!chars) {
        // 正文自始至终为空：Go 侧会等满 waitMs 才返回（settled=false），但这不是「还在变」——加大 waitMs 没用
        lines.push(local
            ? '提示：页面没有可读文本（图片等非文本文件请用对应工具，文本文件用 read_file）。'
            : '提示：页面没有渲染出可读文本，可能是图片 / PDF / 下载 / 空页，或需要登录态、人机验证——加大 waitMs 没有用；需要登录态请改用 browser_navigate + browser_snapshot。');
        return lines.join('\n');
    }
    if (p.settled === false) {
        lines.push('提示：等到 waitMs 上限页面文本仍在变化，可能还没渲染完——' +
            (waitCapped ? 'waitMs 已是上限（60000），以上为现状。' : '可加大 waitMs 重试一次（最大 60000）。'));
    }
    if (chars < HIDDEN_READ_SHELL_CHARS) {
        lines.push(local
            ? '提示：正文很少。文本 / 代码文件请直接用 read_file 读原文。'
            : '提示：读到的正文很少，可能是空壳、需要滚动加载、登录态或人机验证——请改用 browser_navigate + browser_snapshot；页面靠滚动加载时先 browser_scroll 再 browser_snapshot。');
    }
    return lines.join('\n');
}

// 轮询用探针脚本：返回 JSON 字符串 {"ok":true|false}，条件之间是「与」关系。
export function buildWaitProbe(cond: unknown): string {
    const {selector, text, url} = (cond || {}) as Dict;
    const checks: string[] = [];
    if (selector) checks.push('!!document.querySelector(' + JSON.stringify(selector) + ')');
    if (text) {
        checks.push('((document.body ? document.body.innerText : "").indexOf(' + JSON.stringify(text) + ') >= 0)');
    }
    if (url) checks.push('(location.href.indexOf(' + JSON.stringify(url) + ') >= 0)');
    if (!checks.length) throw new Error('至少给出 selector / text / url 之一');
    return 'JSON.stringify({ok: (' + checks.join(' && ') + ')})';
}

// 滚动脚本：selector（滚到元素）/ byPx（按像素）/ position（top|bottom）三选一。
export function buildScrollScript(opts: unknown): string {
    const {selector, byPx, position} = (opts || {}) as Dict;
    const sel = String(selector || '').trim();
    const hasBy = byPx !== undefined && byPx !== null && String(byPx).trim() !== '' && Number.isFinite(Number(byPx)) && Number(byPx) !== 0;
    const pos = String(position || '').trim().toLowerCase();
    const hasPos = pos === 'top' || pos === 'bottom';
    const modes = [!!sel, hasBy, hasPos].filter(Boolean).length;
    if (modes !== 1) {
        throw new Error('selector / byPx / position 必须三选一（position 只接受 top / bottom）');
    }
    const tail = 'return JSON.stringify({ok: true, scrollY: Math.round(window.scrollY), scrollHeight: Math.round((document.documentElement && document.documentElement.scrollHeight) || 0)});';
    if (sel) {
        return '(() => { const el = document.querySelector(' + JSON.stringify(sel) + ');' +
            ' if (!el) return JSON.stringify({ok: false, message: "未找到元素"});' +
            ' el.scrollIntoView({block: "center", inline: "nearest"}); ' + tail + ' })()';
    }
    if (hasBy) {
        return '(() => { window.scrollBy(0, ' + Math.round(Number(byPx)) + '); ' + tail + ' })()';
    }
    const expr = pos === 'top' ? '0' : '((document.documentElement && document.documentElement.scrollHeight) || 0)';
    return '(() => { window.scrollTo(0, ' + expr + '); ' + tail + ' })()';
}

// 悬停脚本：派发 mouseover / mouseenter / mousemove（不改变 CSS :hover 伪类）。
export function buildHoverScript(selector: unknown): string {
    const sel = String(selector || '').trim();
    if (!sel) throw new Error('selector 为空');
    return '(() => { const el = document.querySelector(' + JSON.stringify(sel) + ');' +
        ' if (!el) return JSON.stringify({ok: false, message: "未找到元素"});' +
        ' el.scrollIntoView({block: "center", inline: "nearest"});' +
        ' const r = el.getBoundingClientRect();' +
        ' const x = r.left + r.width / 2, y = r.top + r.height / 2;' +
        ' const base = {bubbles: true, cancelable: true, clientX: x, clientY: y, view: window};' +
        ' el.dispatchEvent(new MouseEvent("mouseover", base));' +
        ' el.dispatchEvent(new MouseEvent("mouseenter", {bubbles: false, cancelable: false, clientX: x, clientY: y, view: window}));' +
        ' el.dispatchEvent(new MouseEvent("mousemove", base));' +
        ' return JSON.stringify({ok: true, tag: el.tagName, text: String(el.innerText || "").trim().slice(0, 60)});' +
        ' })()';
}

// 原生下拉（select 元素）选中脚本：先按 value 精确匹配，再按可见文本（trim 相等 → 包含）匹配。
export function buildSelectScript(selector: unknown, opts: unknown): string {
    const sel = String(selector || '').trim();
    const {value, label} = (opts || {}) as Dict;
    const wantValue = value === undefined || value === null ? '' : String(value);
    const wantLabel = label === undefined || label === null ? '' : String(label);
    if (!sel) throw new Error('selector 为空');
    if (!wantValue && !wantLabel) throw new Error('value / label 至少给一个');
    return '(() => { const el = document.querySelector(' + JSON.stringify(sel) + ');' +
        ' if (!el) return JSON.stringify({ok: false, message: "未找到元素"});' +
        ' if (String(el.tagName).toUpperCase() !== "SELECT") return JSON.stringify({ok: false, message: "该元素不是原生下拉框（自定义下拉请用 browser_click 展开再点子项）"});' +
        ' const opts = [...el.options];' +
        ' const wantValue = ' + JSON.stringify(wantValue) + ', wantLabel = ' + JSON.stringify(wantLabel) + ';' +
        ' let hit = wantValue ? opts.find((o) => o.value === wantValue) : null;' +
        ' if (!hit && wantLabel) { const l = (o) => String(o.textContent || "").trim();' +
        '   hit = opts.find((o) => l(o) === wantLabel) || opts.find((o) => l(o).indexOf(wantLabel) >= 0); }' +
        ' if (!hit) return JSON.stringify({ok: false, message: "没有匹配的选项", options: opts.slice(0, 20).map((o) => ({value: o.value, label: String(o.textContent || "").trim()}))});' +
        ' el.value = hit.value;' +
        ' el.dispatchEvent(new Event("input", {bubbles: true}));' +
        ' el.dispatchEvent(new Event("change", {bubbles: true}));' +
        ' return JSON.stringify({ok: true, value: el.value, label: String(hit.textContent || "").trim(), count: opts.length});' +
        ' })()';
}

// 按选择器点击：在匹配元素里筛出可见且可用的唯一目标。
// 不能要求「DOM 里只匹配到一个」——同一交互区常有一组按钮、未激活那组藏在 hidden
// 容器里（按钮自身不带 hidden 属性），按 DOM 匹配数判死会把本来唯一可见的按钮拒掉
//（实测：selector `#entry button.btn-primary:not([hidden])` 命中可见按钮 + hidden 容器里的按钮）。
// 失败文案附匹配数与可用数，模型才改得动选择器。
export function buildSelectorClickScript(selector: unknown): string {
    const sel = String(selector || '').trim();
    if (!sel) throw new Error('selector 为空');
    return '(() => { const sel = ' + JSON.stringify(sel) + ';' +
        ' const all = [...document.querySelectorAll(sel)];' +
        ' const usable = all.filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden" && !el.matches(":disabled,[aria-disabled=true]"));' +
        ' if (usable.length !== 1) return JSON.stringify({ok: false, message: all.length === 0 ? "没有匹配该选择器的元素" : ("匹配 " + all.length + " 个元素，其中可见且可用 " + usable.length + " 个，需要唯一目标")});' +
        ' const el = usable[0];' +
        ' el.scrollIntoView({block: "center"});' +
        ' el.click();' +
        ' return JSON.stringify({ok: true, tag: el.tagName, text: String(el.innerText || "").slice(0, 60)});' +
        ' })()';
}

// 按可见文本点击：找文本相等或包含目标的最小可见可点击元素。
export function buildTextClickScript(text: unknown): string {
    const want = String(text || '').trim();
    if (!want) throw new Error('text 为空');
    return '(() => { const want = ' + JSON.stringify(want) + ';' +
        ' const all = [...document.querySelectorAll("a,button,[role=button],input[type=submit],input[type=button],summary,label,li,td,span,div")];' +
        ' const textOf = (el) => String(el.innerText || el.value || "").trim();' +
        ' const cands = all.filter((el) => { const t = textOf(el);' +
        '   if (!t || (t !== want && t.indexOf(want) < 0)) return false;' +
        '   const r = el.getBoundingClientRect();' +
        '   return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; });' +
        ' if (!cands.length) return JSON.stringify({ok: false, message: "未找到包含该文本的可见可点击元素"});' +
        ' cands.sort((a, b) => textOf(a).length - textOf(b).length || a.children.length - b.children.length);' +
        ' const el = cands[0];' +
        ' if (cands.some(other => other!==el && textOf(other).length===textOf(el).length && !other.contains(el) && !el.contains(other))) return JSON.stringify({ok:false,message:"有多个同名目标，请改用唯一选择器"});' +
        ' if (el.matches(":disabled,[aria-disabled=true]")) return JSON.stringify({ok:false,message:"元素不可用"});' +
        ' el.scrollIntoView({block: "center", inline: "nearest"});' +
        ' el.click();' +
        ' return JSON.stringify({ok: true, tag: el.tagName, text: textOf(el).slice(0, 60)});' +
        ' })()';
}

// 修饰符别名 → KeyboardEvent 的布尔字段。未识别的别名忽略（不报错，避免为了少一个词就失败）。
export const KEY_MODIFIER_PROPS: Record<string, string> = Object.freeze({
    ctrl: 'ctrlKey', control: 'ctrlKey',
    shift: 'shiftKey',
    alt: 'altKey', option: 'altKey',
    meta: 'metaKey', cmd: 'metaKey', command: 'metaKey', win: 'metaKey',
});

export function keyEventInit(key: unknown, modifiers: unknown): Dict {
    const init: Dict = {key: String(key || '').trim() || 'Enter', bubbles: true, cancelable: true};
    for (const raw of Array.isArray(modifiers) ? modifiers : []) {
        const prop = KEY_MODIFIER_PROPS[String(raw || '').trim().toLowerCase()];
        if (prop) init[prop] = true;
    }
    return init;
}

// 组合键的可读文案（回执用），如 Ctrl+Shift+K。
export function describeKeyCombo(key: unknown, modifiers: unknown): string {
    const names: string[] = [];
    for (const raw of Array.isArray(modifiers) ? modifiers : []) {
        const prop = KEY_MODIFIER_PROPS[String(raw || '').trim().toLowerCase()];
        const label = ({ctrlKey: 'Ctrl', shiftKey: 'Shift', altKey: 'Alt', metaKey: 'Meta'} as Dict)[prop];
        if (label && !names.includes(label)) names.push(label);
    }
    return names.concat([String(key || '').trim() || 'Enter']).join('+');
}

// 派发按键：带上修饰符，在 document.activeElement 上 fired（事件冒泡到 document）。
export function buildPressKeyScript(key: unknown, modifiers: unknown): string {
    const init = JSON.stringify(keyEventInit(key, modifiers));
    return '(() => { const el = document.activeElement || document.body; const init = ' + init + ';' +
        ' el.dispatchEvent(new KeyboardEvent("keydown", init));' +
        ' el.dispatchEvent(new KeyboardEvent("keyup", init));' +
        ' return JSON.stringify({ok: true, key: init.key}); })()';
}

// app_control 的浏览器标签动作与 browser_* 工具共享会话标签页身份。
//
// 背景（高频 bug）：AI 可能用 app_control open_browser_tab 打开网页，
// 而不是 browser_navigate。若这里不把标签页 id 登记到会话，随后 browser_screenshot /
// browser_snapshot / browser_navigate 走 ensureBrowserTab 时看不到 id，就会另开一个
// about:blank「新标签页」并截到白图——正是「打开网页后标签栏多出空标签、截图为空」的根因。
//
// 返回应写入 session.browserTabId 的新值；值与当前相同则调用方无需落盘。
//   · open_browser_tab / adopt_browser_tab 成功返回 {browserTab:{id,...}} → 登记该 id；
//   · close_browser_tab 关掉当前标签页（params.id === current）→ 清空；
//   · 其它动作 / 异常返回 → 保持原值。
export function resolveSessionBrowserTabId(action: unknown, params: unknown, result: unknown, currentId: unknown): string {
    const current = typeof currentId === 'string' ? currentId : '';
    if (action === 'open_browser_tab' || action === 'adopt_browser_tab') {
        const id = (result as Dict | null)?.browserTab?.id;
        return typeof id === 'string' && id ? id : current;
    }
    if (action === 'close_browser_tab') {
        const closedId = (params as Dict | null)?.id;
        return typeof closedId === 'string' && closedId && closedId === current ? '' : current;
    }
    return current;
}

// 持久化标记（session.browserTabPersist）：模型显式 persist=true 创建的浏览器不占名额、
// 不被自动回收；接管 / 关闭 / 普通新建一律回到非持久。
//   · open_browser_tab 成功返回有效 id → params.persist === true；
//   · adopt_browser_tab / close_browser_tab → false；
//   · 其它动作 / 失败 → 保持原值。
export function resolveBrowserTabPersist(action: unknown, params: unknown, result: unknown, currentPersist: unknown): boolean {
    if (action === 'open_browser_tab') {
        const id = (result as Dict | null)?.browserTab?.id;
        if (typeof id !== 'string' || !id) return currentPersist === true;
        return (params as Dict | null)?.persist === true;
    }
    if (action === 'adopt_browser_tab' || action === 'close_browser_tab') return false;
    return currentPersist === true;
}

// 接管态（session.browserTabAdopted）归一：区分「用户交给 AI 的标签」与「会话自建标签」。
// 接管态的标签禁止 AI 关闭（browser_close / close_browser_tab 双路径拦截），且随会话落盘。
//   · adopt_browser_tab 拿到有效 id → true；
//   · open_browser_tab / close_browser_tab → false（新建 / 关闭后不再是接管标签）；
//   · 其它动作 / 无 id → 保持原值。
export function resolveBrowserTabAdoption(action: unknown, result: unknown, currentAdopted: unknown): boolean {
    const current = currentAdopted === true;
    if (action === 'adopt_browser_tab') {
        const id = (result as Dict | null)?.browserTab?.id;
        return typeof id === 'string' && id ? true : current;
    }
    if (action === 'open_browser_tab' || action === 'close_browser_tab') return false;
    return current;
}
