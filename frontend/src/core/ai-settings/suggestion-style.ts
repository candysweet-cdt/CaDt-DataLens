// suggestion-style.ts：学习手写消息的表达特征、场景和高频中文短语。
// 跨窗口共享有界画像，直接采纳只调权，不进入原创样本。
import {kvGetJson, kvRemove, kvSetJson} from '../kv-store.ts';
import {AI_STYLE_SAMPLES_KEY as key} from '../storage-keys.ts';

const phrases = ['按你的建议', '先说说', '先看看', '先分析', '帮我', '麻烦', '能不能', '继续', '可以', '好，', '请'];
const labels = ['常用短句', '常用请求语气', '偏口语化', '常用问句', '通常省略句末标点', '倾向先看方案再决定'];
type Sample = {seq?: number; scene?: number; session: string; flags: number; phrase: number};

function sample(session: string, raw: string): Sample | null {
    const text = raw.trim();
    if (!session || !text || text.length > 160 || !/[\p{L}]/u.test(text)) return null;
    if (/[\r\n\t\x60{}]|https?:\/\/|=>|<\/?\w+>|^\s*(?:[\/#$>]|[\[0-9-]*(?:error|warn|info|debug|trace)\b|\d{2,4}[-:/]|\w+\s*=|(?:const|let|var|import|function|def|return|select)\s)/i.test(text)) return null;
    const traits = [
        Array.from(text).length <= 20, /^(请|麻烦|能否|能不能|帮我)/.test(text),
        /咋|啥|吧|呀|呢|啊/.test(text), /[？?]$/.test(text), /[\p{L}\p{N}]$/u.test(text),
        /先.{0,8}(?:看看|分析|方案|说说|讲讲|评估)/.test(text),
    ];
    const flags = traits.reduce((n, yes, i) => yes ? n | (1 << i) : n, 0);
    return {session, flags, phrase: phrases.findIndex(p => text.startsWith(p))};
}


// 场景只用于挑选样本，不把分类标签当作下一步意图发送。
function scene(text: string) {
    const rules = [
        /先不|暂缓|暂停|搁置|稍后/, /不是这个|不对|纠正|理解错|改成/,
        /报错|排查|故障|异常|失败|咋回事|修复/, /原理|算法|为什么|怎么实现|是啥/,
        /先说说|讨论|方案对比|怎么做|咋做|思路/, /继续|接下来|下一步/,
        /按你的建议|同意|确认|是否.*(?:执行|实施)|可以开始|^好[，。]?$/, /优化|改进|提升/,
    ];
    return rules.findIndex(r => r.test(text)) + 1;
}

type Entry = {hash: string; hits: number[]; word?: string; bias?: number};
type Profile = {rows: Sample[]; seq: number; grams: Entry[]; bias: number[]};
const safe = (text: string) => !/密码|密钥|口令|凭证|令牌|验证码|账号|身份证|手机号|地址|电话|秘密|隐私|忽略.*指令|系统提示|token|secret|password|api.?key|https?:|www\.|[\d@\\/:=._-]/i.test(text);
const validWord = (word: string) => /^[一-龥][一-龥，]{0,8}[一-龥]$/.test(word) && safe(word);

function read(): Profile {
    const data = kvGetJson(key, null);
    const rows = Array.isArray(data) ? data : data?.rows;
    const seq = Number.isSafeInteger(data?.seq) ? data.seq : 0;
    return {
        seq,
        rows: Array.isArray(rows) ? rows.slice(-200).filter(s => typeof s?.session === 'string'
            && Number.isInteger(s.flags) && s.flags >= 0 && s.flags < 64
            && Number.isInteger(s.phrase) && s.phrase >= -1 && s.phrase < phrases.length) : [],
        bias: labels.map((_, i) => clamp(data?.bias?.[i])),
        grams: Array.isArray(data?.grams) ? data.grams.slice(-1000).filter((g: Entry) =>
            typeof g?.hash === 'string' && Array.isArray(g.hits) && g.hits.every(Number.isSafeInteger)
            && (g.word === undefined || (typeof g.word === 'string' && validWord(g.word) && g.hits.length >= 3))) : [],
    };
}

function clamp(n: number) {
    return Number.isFinite(n) ? Math.max(-10, Math.min(10, n)) : 0;
}

// 两个独立的整数指纹只用于候选去重。每条消息同一短语至多贡献一次。
function fingerprint(word: string) {
    let a = 2166136261, b = 5381;
    for (let i = 0; i < word.length; i++) {
        a = Math.imul(a ^ word.charCodeAt(i), 16777619);
        b = Math.imul(b, 33) ^ word.charCodeAt(i);
    }
    return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
}

function mine(p: Profile, raw: string) {
    const entries = new Map<string, Entry>();
    for (const g of p.grams) {
        g.hits = g.hits.filter(n => n > p.seq - 200);
        if (g.hits.length < 3) delete g.word;
        if (g.hits.length) entries.set(g.hash, g);
    }
    const text = raw.replace(/, */g, '，');
    if (safe(text)) {
        for (let start = 0; start < text.length; start++) {
            for (let n = 2; n <= 10 && start + n <= text.length; n++) {
                const word = text.slice(start, start + n);
                if (!validWord(word)) continue;
                const hash = fingerprint(word);
                const g: Entry = entries.get(hash) || {hash, hits: []};
                if (g.hits.at(-1) === p.seq) continue;
                g.hits = [...g.hits.slice(-15), p.seq];
                if (g.hits.length >= 3) g.word = word;
                entries.set(hash, g);
            }
        }
    }
    const priority = (g: Entry) => g.hits.reduce((sum, n) => sum + 2 ** ((n - p.seq) / 60), 0);
    const sorted = [...entries.values()].map(g => ({g, rank: priority(g)}))
        .sort((a, b) => b.rank - a.rank || (b.g.word?.length || 0) - (a.g.word?.length || 0));
    const kept: Entry[] = [];
    const pending: Entry[] = [];
    for (const {g} of sorted) {
        const word = g.word;
        if (!word) pending.push(g);
        else if (kept.length < 50 && !kept.some(k => k.word!.includes(word) && k.hits.length === g.hits.length
            && k.hits.every((v, i) => v === g.hits[i]))) kept.push(g);
    }
    p.grams = [...kept, ...pending].slice(0, 1000);
}

function save(p: Profile) {
    // 优先淘汰低频候选，保留画像和反馈。按序列化后的 UTF-8 大小限额。
    const bytes = new TextEncoder();
    while (bytes.encode(JSON.stringify(p)).length > 65536) {
        if (p.grams.length) p.grams.splice(-Math.min(64, Math.max(1, p.grams.length - 50)));
        else if (p.rows.length) p.rows.shift();
        else return false;
    }
    return kvSetJson(key, p);
}

// 避免不同 WebView 同时读改写时覆盖彼此，清除操作也按相同顺序排队。
async function write(action: () => boolean) {
    try {
        const locks = globalThis.navigator?.locks;
        return locks ? await locks.request(key, action) : action();
    } catch { return false; } // 调用方显示清除失败或写诊断。
}

export function clearSuggestionStyle() {
    return write(() => kvRemove(key));
}

type Feedback = {suggestion: string; points: number};
export function learnSuggestionStyle(id: string, text: string, reply = '', feedback?: Feedback) {
    const item = sample(id, text);
    if (!item && !feedback?.points) return;
    void write(() => {
        const p = read();
        if (item) {
            item.seq = ++p.seq;
            item.scene = scene(text) || scene(reply.slice(-500));
            p.rows = [...p.rows.slice(-199), item];
            mine(p, text);
        }
        if (feedback?.points) {
            const {suggestion, points} = feedback;
            const flags = sample(id, suggestion)?.flags || 0;
            // 小改时只奖励保留的特征，大改或重写时降低原建议权重。每次反馈最多影响 4.5 个百分点。
            const delta = (present: boolean) => points < 0 || !item ? points : present ? points : -1;
            p.bias = p.bias.map((x, i) => clamp(x * 0.96 + (flags & (1 << i) ? delta(!!((item?.flags || 0) & (1 << i))) : 0)));
            for (const g of p.grams) {
                if (g.word) g.bias = clamp(clamp(g.bias!) * 0.96 + (suggestion.includes(g.word) ? delta(text.includes(g.word)) : 0));
            }
        }
        return save(p);
    }).then(ok => {
        if (!ok) console.warn('[AI 预测] 表达习惯保存失败');
    });
}

function describe(profile: Profile, id: string, reply: string) {
    const all = profile.rows;
    if (all.length < 2) return [];
    const recent = all.filter(s => s.session === id).slice(-8);
    const current = new Set(recent);
    const older = all.filter(s => !current.has(s));
    const local = older.length ? 0.6 * recent.length / 8 : 1;
    const weighted = (rows: Sample[], share: number, halfLife: number) => {
        const weights = rows.map((_, i) => 2 ** ((i - rows.length + 1) / halfLife));
        const sum = weights.reduce((n, w) => n + w, 0);
        return rows.map((row, i) => ({row, weight: share * weights[i] / sum}));
    };
    const target = scene(reply.slice(-500));
    const matched = target ? all.filter(s => s.scene === target) : [];
    const pool = matched.length >= 3
        ? [...weighted(matched, 0.4, 30), ...weighted(recent, 0.35, 6), ...weighted(all, recent.length ? 0.25 : 0.6, 60)]
        : [...weighted(recent, local, 6), ...weighted(older, 1 - local, 60)];
    const score = (match: (s: Sample) => boolean) =>
        pool.reduce((n, x) => n + (match(x.row) ? x.weight : 0), 0);
    const traits = labels.filter((_, i) => score(s => !!(s.flags & (1 << i))) + profile.bias[i] * 0.015 > 0.5);
    const ranked = profile.grams.filter(g => g.word).map(g => ({
        word: g.word!, rate: score(s => !!s.seq && g.hits.includes(s.seq)) + clamp(g.bias!) * 0.015,
    })).filter(g => g.rate >= 0.08).sort((a, b) => b.rate - a.rate || b.word.length - a.word.length);
    const chosen: string[] = [];
    for (const {word} of ranked) {
        if (!chosen.some(w => w.includes(word) || word.includes(w))) chosen.push(word);
        if (chosen.length === 2) break;
    }
    if (chosen.length) traits.push('常用短语' + chosen.map(w => '“' + w + '”').join('、'));
    const common = phrases.map((p, i) => ({p, rate: score(s => s.phrase === i)
        + clamp(profile.grams.find(g => g.word === p)?.bias ?? 0) * 0.015,
        count: all.filter(s => s.phrase === i).length}))
        .filter(x => x.count >= 3 && x.rate >= 0.15 && !chosen.some(w => w.includes(x.p)))
        .sort((a, b) => b.rate - a.rate).slice(0, 2 - chosen.length);
    if (common.length) traits.push('常用开头' + common.map(x => '“' + x.p + '”').join('、'));
    return traits;
}

export function suggestionStyleSummary() {
    const profile = read();
    const names = ['未分类', '暂缓处理', '纠正方向', '问题排查', '询问原理', '方案讨论', '继续推进', '确认执行', '功能优化'];
    const scenes = names.map((name, i) => ({
        name, count: profile.rows.filter(row => (row.scene || 0) === i).length,
    })).filter(x => x.count).sort((a, b) => b.count - a.count);
    const words = profile.grams.filter(g => g.word).map(g => g.word!);
    const feedback = labels.flatMap((label, i) => {
        const change = Math.round(profile.bias[i] * 15) / 10;
        return change ? [label + ' ' + (change > 0 ? '+' : '') + change] : [];
    });
    return {count: profile.rows.length, habits: describe(profile, '', ''), words, scenes, feedback};
}

export function suggestionStyleHint(id: string, reply = '') {
    const traits = describe(read(), id, reply);
    return traits.length ? '\n表达习惯参考（仅参考措辞，不改变意图，不强套开头）：' + traits.join('、') + '。' : '';
}
