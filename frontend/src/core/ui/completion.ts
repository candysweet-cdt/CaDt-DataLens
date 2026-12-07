// completion.js：补全候选的纯函数层——打分排序、词表/结构提取、设置归一化、Ace 挂载助手。
// 不 import Ace 模块、不在模块顶层碰 window；Ace 侧两个消费方：
//   文件编辑器 editor/editor-completion.js、SQL 控制台 db/db-completion.js（域模块互不 import，
//   共同的 Ace 选项挂载走本文件的 enableAceCompletion）。
// 打分口径：前缀 > CamelHumps（驼峰边界子序列）> 子串 > 中缀散点（fuzzy），同档短者/靠前者优先。
// 方案见 docs/unfinished-plans/editor-completion.md §4。

// ── 打分 ──

// 单个候选对一个前缀的匹配分；null 表示不匹配。prefix 为空时视为「全量平铺」。
export function scoreMatch(prefix: any, text: any) {
    const p = String(prefix || '').toLowerCase();
    const t = String(text || '');
    if (!t) return null;
    if (!p) return {score: 0, kind: 'any'};
    const tl = t.toLowerCase();
    if (tl.startsWith(p)) {
        // 前缀命中：越短越靠前
        return {score: 1000 - Math.min(t.length, 200), kind: 'prefix'};
    }
    const camel = camelScore(p, t);
    if (camel !== null) return {score: 800 - camel, kind: 'camel'};
    const idx = tl.indexOf(p);
    if (idx >= 0) {
        // 子串（含中缀）：命中点越靠前越好
        return {score: 600 - Math.min(idx * 2, 200), kind: 'substring'};
    }
    const fuzzy = fuzzyScore(p, tl);
    if (fuzzy !== null) return {score: 300 - fuzzy, kind: 'fuzzy'};
    return null;
}

// CamelHumps：p 的字符按序落在 t 的驼峰边界上（词首 / 大写切换 / 非字母数字后），gap 越小越好。
function camelScore(p: any, t: any) {
    let pi = 0;
    let gapSum = 0;
    let lastIdx = -1;
    for (let i = 0; i < t.length && pi < p.length; i++) {
        const ch = t[i];
        const prev = t[i - 1] || '';
        const isBoundary = i === 0
            || (/[^A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(ch))
            || (/[A-Z]/.test(ch) && !/[A-Z]/.test(prev) && /[a-z]/.test(prev));
        if (isBoundary && ch.toLowerCase() === p[pi]) {
            if (lastIdx >= 0) gapSum += i - lastIdx - 1;
            lastIdx = i;
            pi++;
        }
    }
    if (pi < p.length) return null;
    return gapSum + Math.max(0, t.length - lastIdx - 1);
}

// 中缀散点：p 的字符按序散落在 t 中（连续命中更优）。
function fuzzyScore(p: any, tl: any) {
    let pi = 0;
    let gap = 0;
    let total = 0;
    for (let i = 0; i < tl.length && pi < p.length; i++) {
        if (tl[i] === p[pi]) {
            total += gap;
            gap = 0;
            pi++;
        } else {
            gap++;
        }
    }
    if (pi < p.length) return null;
    return total;
}

// 过滤 + 排序：items 为 [{caption, value, meta, ...}]，命中项带上 score，按分排序（稳定）。
export function matchFilter(prefix: any, items: any, limit: any = 60) {
    const cap = Math.max(0, Number.isFinite(limit) ? limit : 60);
    const scored: any[] = [];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || it.caption == null) continue;
        const m = scoreMatch(prefix, it.caption);
        if (m) scored.push({item: it, score: m.score, order: i});
    }
    scored.sort((a: any, b: any) => (b.score - a.score) || (a.order - b.order));
    const out = scored.slice(0, cap).map((s: any) => Object.assign({}, s.item, {score: s.score}));
    return out;
}

// ── 词表 / 结构提取（词法兜底与数据格式结构感知的候选来源）──

// 全文档词表（词法兜底）：≥minLen 的标识符词，去重、限量；大文本只扫光标附近窗口。
export function extractWords(text: any, opts: any = {}) {
    const minLen = Math.max(1, opts.minLen || 3);
    const maxWords = opts.maxWords || 8000;
    const maxBytes = opts.maxBytes || 2 * 1024 * 1024;
    let src = String(text || '');
    const row = Number.isFinite(opts.cursorRow) ? opts.cursorRow : -1;
    if (src.length > maxBytes) {
        const lines = src.split('\n');
        if (row >= 0 && row < lines.length) {
            const half = Math.max(200, Math.floor((opts.windowLines || 1000) / 2));
            const from = Math.max(0, row - half);
            const to = Math.min(lines.length, row + half + 1);
            src = lines.slice(from, to).join('\n');
        } else {
            src = src.slice(0, maxBytes);
        }
    }
    const out = new Set();
    const re = new RegExp('[A-Za-z_$][A-Za-z0-9_$]{' + (minLen - 1) + ',}', 'g');
    let m;
    while ((m = re.exec(src)) !== null) {
        out.add(m[0]);
        if (out.size >= maxWords) break;
        re.lastIndex = m.index + m[0].length;
    }
    return Array.from(out);
}

// JSON / JSONL 的 key 候选：`"key":` 形态（容错，不要求整文档可解析）。
export function extractJsonKeys(text: any, opts: any = {}) {
    const maxBytes = opts.maxBytes || 1024 * 1024;
    const src = String(text || '').slice(0, maxBytes);
    const out = new Set();
    const re = /"((?:[^"\\\n]|\\.)+)"\s*:/g;
    let m;
    while ((m = re.exec(src)) !== null) {
        const raw = m[1];
        let key = raw;
        if (raw.indexOf('\\') >= 0) {
            try { key = JSON.parse('"' + raw + '"'); } catch (e) { continue; }
        }
        if (key) out.add(key);
    }
    return Array.from(out);
}

// YAML 的 key 候选：行首（可带 - ）到冒号后跟空白/行尾；http:// 这类 URL 不算。
export function extractYamlKeys(text: any) {
    const out = new Set();
    for (const line of String(text || '').split('\n')) {
        if (/^\s*#/.test(line)) continue;
        const m = line.match(/^\s*(?:-\s+)?["']?([^\s:#"'[\]{}][^:#]*?)["']?\s*:(?:\s|$)/);
        if (m && m[1].trim()) out.add(m[1].trim());
    }
    return Array.from(out);
}

// INI / TOML / Properties 的段名与键候选。
export function extractIniSections(text: any) {
    const out = new Set();
    const re = /^\s*\[([^\]]+)\]/gm;
    const src = String(text || '');
    let m;
    while ((m = re.exec(src)) !== null) out.add(m[1].trim());
    return Array.from(out);
}

export function extractIniKeys(text: any) {
    const out = new Set();
    const re = /^\s*([^#[;\s=][^=\n]*?)\s*=/gm;
    const src = String(text || '');
    let m;
    while ((m = re.exec(src)) !== null) out.add(m[1].trim());
    return Array.from(out);
}

// XML / SVG 的标签名与属性名候选。
export function extractXmlTags(text: any) {
    const out = new Set();
    const re = /<\/?\s*([A-Za-z_][\w.:-]*)/g;
    const src = String(text || '');
    let m;
    while ((m = re.exec(src)) !== null) out.add(m[1]);
    return Array.from(out);
}

export function extractXmlAttrs(text: any) {
    const out = new Set();
    const re = /\s([A-Za-z_][\w.:-]*)\s*=/g;
    const src = String(text || '');
    let m;
    while ((m = re.exec(src)) !== null) out.add(m[1]);
    return Array.from(out);
}

// ── 设置归一化（settings.completion 缺省 / 损坏回默认，不 throw）──

export function normalizeCompletionSettings(raw: any) {
    const src = raw && typeof raw === 'object' && raw.completion && typeof raw.completion === 'object'
        ? raw.completion
        : {};
    return {
        files: src.files !== false,
        sql: src.sql !== false,
        live: src.live === true, // 默认关：vendored bundle 的 live afterExec 路径实测不可靠（§15.2）
    };
}

// ── 注释上下文（写注释时不弹补全）──
// 判定走 Ace 自己的分词结果：token 类型里带 comment（comment / comment.doc /
// comment.line.semicolon.ini / comment.toml …）。这是唯一不维护「各语言注释符表」的做法——
// 40+ mode、多行块注释、字符串里的 // 与 # 都由各自的 mode 规则负责判定，字符串内不算注释。
//
// 拦截点选 Autocomplete.prototype.updateCompletions：手动 Ctrl+Space、live 输入即弹、弹层已
// 开后的按键按旧候选集重过滤（changeTimer 路径）全部经过它，一处拦住即全部拦住。之所以不在
// completer 里返回空候选：弹层候选是**所有** completer（插件行内建议、jsoneditor schema 建议）
// 的合并结果，单个 completer 返回空拦不住别的来源。

export function isCommentToken(token: any) {
    const type = token && token.type;
    return typeof type === 'string' && type.indexOf('comment') >= 0;
}

// 会话内某光标位置是否落在注释 token 上；缺 getTokenAt（桩 / 降级形态）按「不是注释」处理。
export function isCommentAt(session: any, pos: any) {
    if (!session || typeof session.getTokenAt !== 'function') return false;
    const row = pos && pos.row;
    const column = pos && pos.column;
    if (!Number.isFinite(row) || !Number.isFinite(column)) return false;
    try {
        return isCommentToken(session.getTokenAt(row, column));
    } catch (e) {
        return false; // 分词器异常按「不是注释」：补全照常，只是注释里仍可能弹
    }
}

export function editorInComment(editor: any) {
    if (!editor || typeof editor.getCursorPosition !== 'function') return false;
    try {
        return isCommentAt(editor.session, editor.getCursorPosition());
    } catch (e) {
        return false; // 编辑器未就绪（detach 阶段）按「不在注释」放行
    }
}

// 安装注释守卫（幂等，进程内一次）：返回是否已生效。ace 缺省取 window.ace（由
// jsoneditor.min.js 挂全局）；bundle 结构变动时返回 false——补全照常，只是注释里仍会弹。
export function guardAutocompleteInComments(ace?: any) {
    const lib = ace === undefined ? (typeof window !== 'undefined' ? window.ace : null) : ace;
    try {
        if (!lib || typeof lib.require !== 'function') return false;
        const mod = lib.require('ace/autocomplete');
        const proto = mod && mod.Autocomplete && mod.Autocomplete.prototype;
        if (!proto || typeof proto.updateCompletions !== 'function') return false;
        if ((proto.updateCompletions as any).__cadtCommentGuard) return true;
        const orig = proto.updateCompletions;
        const updateCompletions = function (this: any, ...args: any[]) {
            if (editorInComment(this.editor)) {
                try { this.detach(); } catch (e) {} // 失败也无妨：下一次按键仍会回到这里
                return;
            }
            return orig.apply(this, args);
        };
        (updateCompletions as any).__cadtCommentGuard = true;
        proto.updateCompletions = updateCompletions;
        return true;
    } catch (e) {
        return false; // bundle 改形：尽力而为路径，补全功能本身不受影响
    }
}

// ── Ace 挂载助手（editor / db 两域共用）──

// vendored Ace（jsoneditor.min.js 内置）是否带补全引擎：能力探测，失败即静默降级。
export function isAceCompletionCapable(ace: any) {
    try {
        return !!(ace && typeof ace.require === 'function' && ace.require('ace/ext/language_tools'));
    } catch (e) {
        return false;
    }
}

// 为一个 Ace 编辑器实例挂补全：completers 数组会替换默认 completer 集，live 为输入即弹。
// 尽力而为路径：bundle 结构变化时静默放弃（无补全，不报错不打扰用户）。
// 注释守卫同期安装：两个域（文件编辑器 / SQL 控制台）都从这里挂载，全局只装一次。
export function enableAceCompletion(aceEditor: any, completers: any, live: any) {
    guardAutocompleteInComments();
    try {
        aceEditor.setOption('enableBasicAutocompletion', completers);
        aceEditor.setOption('enableLiveAutocompletion', !!live);
        return true;
    } catch (e) {
        return false;
    }
}
