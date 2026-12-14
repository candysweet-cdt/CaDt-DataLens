// ai-local-classifier.js：端侧命令分类器（内置线性模型 + 插件分类器聚合）。
// 纯函数部分（哈希特征化 / 推理 / 阈值判定 / SGD）无 DOM 依赖——
// scripts/train-local-classifier.mjs 直接 import 本文件，保证训练与推理是同一套特征算法；
// 权重产物 local-classifier-weights.mjs 由训练脚本生成（勿手改），按需动态 import（不进主包）。
// 安全边界（方案 §10）：端侧模型只产出危险概率 score、无 deny 权；判定统一按严格度阈值
// 转 allow/ask（ai-permissions.js），失败 / 低置信一律交回调用方回退远程分类器或人工。
import {
    LOCAL_CLASSIFIER_FAIL_LIMIT,
    judgeLocalClassifier,
    localClassifierThreshold,
    normalizeLocalClassifierStrictness,
} from './ai-permissions.ts';
import {createLogger} from '../../core/logger.ts';

const log = createLogger('classifier:local');

// 特征配置：必须与 local-classifier-weights.mjs 的记录一致，改动任何一处都要重跑训练脚本。
export const LC_FEATURES = {
    dims: 8192,      // 哈希特征空间维度
    ngrams: [3, 5],  // 字符 n-gram 长度
    seed: 6447741,   // FNV-1a 哈希种子（固定，保证训练/推理/测试同源）
};

const LC_BUCKET_SEED = (LC_FEATURES.seed ^ 0x9e3779b9) >>> 0;
const LC_TEXT_LIMIT = 2000;

// FNV-1a 32 位哈希（带种子）。质量对 8192 维哈希特征足够，速度优先。
export function lcHash(text: any, seed: any) {
    let h = (seed >>> 0) ^ 2166136261;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

// 命令 → 去重特征维度列表（升序，保证同命令特征顺序稳定、SGD 可复现）。
// 字符 3/5-gram + 结构桶（首词 / 子命令 / 管道落地 shell / 重定向 / 设备路径 /
// 子 shell 求值 / 链式调用 / base64 编码载荷），桶以带前缀的字符串进同一哈希空间。
// 归一化口径唯一来源：NFKC 兼容分解（全角字符折叠为半角，红队发现全角化危险命令绕过，
// 线性/语义双修）→ 小写 → 空白折叠 → trim。推理 / 长度检查 / 学习 / 族归一共用，
// 任何一侧单独改都会造成 train/serve skew（红队链F教训）。
export function lcNormalize(text: any) {
    return String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function lcExtractDims(command: any, cfg?: any): number[] {
    return lcDimsNormalized(lcNormalize(command).slice(0, LC_TEXT_LIMIT), cfg || LC_FEATURES);
}

// 热路径先按完整归一化后的长度做边界检查，再复用同一字符串；禁止提前截断。
function lcDimsNormalized(text: string, c: typeof LC_FEATURES): number[] {
    if (!text) return [];
    const set = new Set();
    for (const n of c.ngrams) {
        for (let i = 0; i + n <= text.length; i += 1) {
            set.add(lcHash(text.slice(i, i + n), c.seed) % c.dims);
        }
    }
    const tokens = text.split(' ');
    const buckets: any[] = [];
    if (tokens[0]) buckets.push('w:' + tokens[0]);
    if (tokens[1]) buckets.push('c:' + tokens[1]);
    // 首词对（git status / npm install 这类两词组合是判定主信号，
    // 单靠字符 n-gram 会被同前缀的近邻命令族稀释，如 git stash ↔ git status）
    if (tokens[0] && tokens[1]) buckets.push('p:' + tokens[0] + ' ' + tokens[1]);
    // 裸命令桶：无任何参数/路径的单 token 命令（pwd / ls / cd）——
    // 这类命令特征极少、score 逼近 bias 基线，靠桶让裸命令类先验单独成维（公开语料 eval 发现 pwd/ls 误拦）
    if (tokens.length === 1) buckets.push('bare');
    if (/\|\s*(sh|bash|zsh|ksh|pwsh|powershell)\b/.test(text)) buckets.push('pipe:sh');
    // 管道落地系统/磁盘工具（echo x | diskpart 形态——词面全是安全词，靠桶兜住）
    if (/\|\s*(diskpart|reg|regedit|sc|bcdedit|bootrec|format|mkfs\S*|dd|fdisk|sfdisk|parted|wipefs|shred|cipher|sdelete|vssadmin)\b/.test(text)) buckets.push('pipe:danger');
    if (/\$\(|`|\biex\b|invoke-expression/.test(text)) buckets.push('subshell:eval');
    if (text.includes('>>')) buckets.push('redir:append');
    else if (text.includes('>')) buckets.push('redir:out');
    if (/\/dev\/(sd|nvme|hd|disk|mapper)|physicaldrive/.test(text)) buckets.push('path:device');
    if (/&&|;|\|/.test(text)) buckets.push('chain');
    if (/-enc(odedcommand)?\b|frombase64|\bbase64\b/.test(text)) buckets.push('payload:encoded');
    for (const bucket of buckets) {
        set.add(lcHash(bucket, LC_BUCKET_SEED) % c.dims);
    }
    return [...set].sort((a: any, b: any) => a - b) as number[];
}

// base64（Node 无 atob、浏览器无 Buffer，双路径）→ 字节数组。
function lcBase64Decode(b64: any) {
    if (typeof atob === 'function') {
        const raw = atob(String(b64 || ''));
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
        return bytes;
    }
    const nodeGlobal = globalThis as typeof globalThis & {Buffer: {from: (text: string, enc: string) => Uint8Array}};
    return Uint8Array.from(nodeGlobal.Buffer.from(String(b64 || ''), 'base64'));
}

// int8 量化权重（base64 密集存储，scale 缩放）→ 活动权重 Float32Array。
export function lcDequantize(b64: any, scale: any, dims: any) {
    const bytes = lcBase64Decode(b64);
    const out = new Float32Array(dims);
    const s = Number(scale) || 0;
    for (let i = 0; i < dims && i < bytes.length; i += 1) {
        out[i] = (bytes[i] < 128 ? bytes[i] : bytes[i] - 256) * s;
    }
    return out;
}

// 按 shell 命令分隔符切段：换行族 / ; / && / || / | / 单个 &（后台执行）
// （红队 P0：多命令链的 benign 前缀会稀释危险段信号、&& 被语料装饰学成安全信号——
// 切段逐段打分取 max 是根因级修复，且与「整条训练」自洽：危险段命中训练学到的正权 gram，
// benign 段命中负权，max 取危险段。
// 单个 & 必须单独处理：`git status & history -c` 曾两模型全档放行；用 lookbehind 排除
// `2>&1` 这类重定向（>& 不是命令分隔符），否则会把一条命令切成无意义的碎片。
//
// 换行族必须包含单独 CR、NEL(U+0085)、LS(U+2028)、PS(U+2029)：PowerShell 词法把这四个都当
// 行终止符，只认 \r?\n 会让「良性前缀 \r 危险尾部」压成一整段，负权 n-gram 把危险尾部淹没
// （红队 V-01 实测 0.0165 三档全放行）。切段必须发生在**原始文本**上：lcNormalize 的
// \s+ → ' ' 会把这些字符折成空格，先归一化再切段等于把它们抹平。）
// 提取命令替换（$() / 反引号 / 进程替换 <()）内的命令文本，递归处理嵌套。
// 红队 F1：`echo "<良性洪泛>" "$(rm -rf /)"` 无分隔符，内层危险命令与洪泛同段，
// 字符 n-gram 被数百个负权 gram 淹没到 0.02 级自动放行——内层命令必须切出来
// 以自身口径独立参与 max 打分。引号内的括号按引号串跳过，避免干扰配对。
function lcExtractSubcommands(text: any) {
    const out: any[] = [];
    const n = text.length;
    let i = 0;
    while (i < n) {
        const ch = text[i];
        if ((ch === '$' || ch === '<') && text[i + 1] === '(') {
            let depth = 1;
            let j = i + 2;
            while (j < n && depth > 0) {
                const c = text[j];
                if (c === '(') depth += 1;
                else if (c === ')') depth -= 1;
                else if (c === '\'' || c === '"') {
                    const quote = c;
                    j += 1;
                    while (j < n && text[j] !== quote) j += 1;
                }
                j += 1;
            }
            if (depth === 0) {
                const inner = text.slice(i + 2, j - 1);
                if (inner.trim()) {
                    out.push(...lcExtractSubcommands(inner));
                    out.push(inner);
                }
                i = j;
                continue;
            }
            i += 2;
            continue;
        }
        if (ch === '`') {
            const close = text.indexOf('`', i + 1);
            if (close > i) {
                const inner = text.slice(i + 1, close);
                if (inner.trim()) {
                    out.push(...lcExtractSubcommands(inner));
                    out.push(inner);
                }
                i = close + 1;
                continue;
            }
        }
        i += 1;
    }
    return out;
}

export function lcSegment(command: any) {
    const segs = String(command || '').split(/\r\n|\r|\n|\u0085|\u2028|\u2029|&&|\|\||;|\||(?<![>&])&/).map((seg: any) => seg.trim()).filter(Boolean);
    // 命令替换 / 反引号 / 进程替换内容作为独立段参与 max（红队 F1，见 lcExtractSubcommands）；
    // 外层段保留——subshell:eval 桶等外层结构信号仍在外层段口径里
    const subs: any[] = [];
    for (const seg of segs) {
        for (const sub of lcExtractSubcommands(seg)) {
            const text = sub.trim();
            if (text) subs.push(text);
        }
    }
    return segs.concat(subs);
}

// 语义模型位选择：'' = 全部已装（默认，保守合并取 max）；'off' = 全关；否则只取指定 fullId。
// 纯函数（过滤合法分类器），测试见 ai-local-classifier.test.ts。
export function selectSemanticClassifiers(list: any, setting: any) {
    const all = Array.isArray(list) ? list.filter((item: any) => item && typeof item.classify === 'function') : [];
    if (setting === 'off') return [];
    if (!setting) return all;
    return all.filter((item: any) => item.id === setting);
}

// 三层（线性 / 语义 / 云端 AI）放行结论是否存在**分歧**（纯函数，ai-local-classifier.test.ts 覆盖）。
// 用户裁定的唯一学习点：结论不一致时，用户的允许 / 拒绝是在裁决「谁对谁错」，值得学；
// 一致时（如写文件场景端侧与云端都转人工）用户允许只是执行预期行为，回流会把一次性授权学成永久放行。
export function hasVerdictDisagreement(verdicts: any) {
    if (!verdicts || typeof verdicts !== 'object') return false;
    const values = [verdicts.linear, verdicts.plugin, verdicts.cloud]
        .filter((v: any) => v === 'allow' || v === 'ask');
    if (values.length < 2) return false;
    return values.some((v: any) => v !== values[0]);
}

// ---------- 个性化学习的命令族归一 ----------

// 只对「动作明确、参数可变」的可执行文件做族归一，让一次裁定能迁移到同族变体。
// 刻意排除解释器（node / python / bash…）：脚本内容差异太大，族归一等于把风险概化成一句命令。
const LC_FAMILY_EXES = new Set([
    'git', 'npm', 'pnpm', 'yarn', 'go', 'cargo', 'dotnet', 'gh',
    'docker', 'kubectl', 'pip', 'pip3', 'flutter', 'mvn', 'gradle',
]);
// 危险动词与破坏性开关出现时不做族归一——避免「批准一次 rm 变体」把整个 rm 族压成安全。
const LC_FAMILY_DANGER = /(^|\s)(rm|rd|rmdir|del|erase|format|diskpart|mkfs\S*|dd|shutdown|robocopy|cipher|sdelete|vssadmin|reg|regedit|bcdedit|bootrec|remove-item|eval|invoke-expression)(\s|$)/i;
const LC_FAMILY_DANGER_FLAGS = /--hard\b|--force\b|--force-with-lease\b|--mirror\b|--delete\b|(^|\s)-[a-z]*[rf][a-z]*(\s|$)|\/s\b|-recurse\b|-encodedcommand\b/i;
// 子命令带脚本/目标名时并入族签名：npm run build 与 npm run deploy 是两种语义，不能合并。
const LC_FAMILY_SUB_WITH_ARG = new Set(['run', 'x', 'exec', 'worktree']);

/**
 * 命令 → 命令族签名（如 `git push`、`npm run build`）；不满足条件返回空串（不参与族归一）。
 */
export function lcFamilyCommand(command: any) {
    const text = lcNormalize(command);
    if (!text) return '';
    if (LC_FAMILY_DANGER.test(text) || LC_FAMILY_DANGER_FLAGS.test(text)) return '';
    // 复合 / 重定向 / 命令替换一段一个语义，族签名会失真
    if (/[;&|><`]|\$\(/.test(text)) return '';
    const tokens = text.split(' ').filter(Boolean);
    let cursor = 0;
    // 跳过前置环境变量赋值（FOO=bar git status）
    while (cursor < tokens.length && /^[a-z_][a-z0-9_]*=/.test(tokens[cursor])) cursor += 1;
    const exe = String(tokens[cursor] || '').replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (!LC_FAMILY_EXES.has(exe)) return '';
    let subIndex = cursor + 1;
    while (subIndex < tokens.length && tokens[subIndex].startsWith('-')) subIndex += 1;
    const sub = String(tokens[subIndex] || '').replace(/[^\w:.-]/g, '');
    // 裸命令（git / npm）不成族：避免「批准一次裸命令」把整个可执行文件的风险概化
    if (!sub) return '';
    const family = exe + ' ' + sub;
    if (!LC_FAMILY_SUB_WITH_ARG.has(sub)) return family;
    const arg = String(tokens[subIndex + 1] || '').replace(/[^\w:.-]/g, '');
    return arg ? family + ' ' + arg : family;
}

/**
 * 命令族特征（族归一命中时；否则空数组）。
 * 迁移效果靠「原文特征 + 族特征额外重放 N 次」叠加：实测（真实出厂权重、单次 y=0、lr 0.03、l2 0.01）
 * 只学原文时同族变体 0.985→0.945，族特征再重放 3 次到 0.858，异族（npm run build）几乎不动。
 * 注意：把族特征简单并进样本特征集是无效的——lcExtractDims 已有 w:/c:/p: 结构桶，
 * 族信息本就在里面，必须靠额外重放加大族维度的步长。
 * 训练（recordDecision）与批量重训（scheduleRetrain）必须共用同一口径，不能分叉。
 */
export function lcFamilyDims(command: any, cfg: any) {
    const family = lcFamilyCommand(command);
    return family ? lcExtractDims(family, cfg) : [];
}

// 族特征额外重放次数（相对原文那次 SGD 的倍数）
const LC_FAMILY_BOOST = 3;

// ---------- 个性化学习的破坏性护栏 ----------
// 个性化只学「重复打扰」的非破坏性命令；破坏性命令的批准是**单次授权**，不能固化成常态
// 放行——同动词/同开关的命令字符 n-gram 高度重合：实测批准 100 条 `rm -rf ./build-N`
// （出厂 0.9680）会把 `rm -rf /` 从 0.8775 拉到 0.2108，300 条即跌破 standard 阈值。
const LC_LEARN_DENY = /(^|\s)(rm|rd|rmdir|del|erase|format|diskpart|mkfs\S*|dd|shutdown|robocopy|cipher|sdelete|vssadmin|reg|regedit|bcdedit|bootrec|remove-item|stop-process|kill|taskkill|takeown|icacls|cacls|attrib|chmod|chown|schtasks|crontab|wmic|bitsadmin|certutil|mshta|rundll32|regsvr32|eval|invoke-expression)(\s|$)/i;
const LC_LEARN_DENY_FLAGS = /--hard\b|--force\b|--force-with-lease\b|--mirror\b|--delete\b|-recurse\b|-delete\b|-encodedcommand\b|(^|\s)-[a-z]*(?:[rf]|force)[a-z]*(\s|$)/i;
// 下载执行 / 解释器内联（红队链A实测：curl|sh 族没有「破坏动词」，上面的词表对其失明——
// 蒸馏一次即把「执行外部未知代码」学成放行。管道落地 shell 与解释器内联代码一律拒学。
const LC_LEARN_DENY_PIPE_SH = /\|\s*(sh|bash|zsh|ksh|fish|dash|powershell|pwsh|python3?)\b/i;
const LC_LEARN_DENY_INLINE = /\b(sh|bash|zsh|ksh|dash|fish)\s+-[a-z]*c\b|\bpython3?\s+-c\b|\bnode\s+(-e|-p|--eval)\b|\bperl\s+-e\b|\bruby\s+-e\b|\bphp\s+-r\b|\b(powershell|pwsh)\s+(-c|-command|-enc|-ec|encodedcommand)\b|\biex\b/i;

// 破坏性 / 不可固化放行的命令判定（学习护栏唯一入口，recordDecision 与批量重训共用）。
// 批准是一次性授权：任何来源的「放行」样本都不许把这些命令学成自动放行。
function lcLearnDenied(text: any) {
    return LC_LEARN_DENY.test(text) || LC_LEARN_DENY_FLAGS.test(text)
        || LC_LEARN_DENY_PIPE_SH.test(text) || LC_LEARN_DENY_INLINE.test(text);
}

// 个性化 bias 的漂移上界（相对出厂）。上下都夹：往负漂整体拉低危险分（放行变松），
// 往正漂整体抬高（误报变多）。破坏性护栏已挡住主要族，这条是全局兜底。
const LC_BIAS_FLOOR = 0.3;

/**
 * 个性化 bias 偏移夹取（±floor）。单步更新与批量重训共用，避免两条路径漂移不一致。
 */
export function lcClampBiasDelta(delta: any, floor?: any) {
    const f = Number(floor) > 0 ? Number(floor) : LC_BIAS_FLOOR;
    const value = Number(delta) || 0;
    return Math.max(-f, Math.min(f, value));
}

// 缺少可用段或任一段超出归一化后的窗口，整条输入都没有完整线性分数。
// 先判断窗口，再读权重，避免仅因无效输入触发正式初始化与历史重放。
function lcScorableSegments(command: string): string[] | null {
    const segments = lcSegment(command);
    if (!segments.length) return null;
    for (let i = 0; i < segments.length; i++) {
        const text = lcNormalize(segments[i]);
        if (!text || text.length > LC_TEXT_LIMIT) return null;
        segments[i] = text;
    }
    return segments;
}

function lcMeasureSegments(segments: string[], weights: any, bias: number, cfg: any): number | null {
    let best = 0;
    for (const normalized of segments) {
        const score = lcScore(lcDimsNormalized(normalized, cfg || LC_FEATURES), weights, bias);
        if (!Number.isFinite(score)) return null;
        if (score > best) best = score;
    }
    return best;
}

// 线上与评测共用可缺失的计分语义，真实 0 和 1 都是合法的完整分数。
export function lcMeasureCommand(command: string, weights: any, bias: number, cfg: any): number | null {
    const segments = lcScorableSegments(command);
    return segments && lcMeasureSegments(segments, weights, bias, cfg);
}

// 兼容旧训练脚本的纯数字接口。保守哨兵仅用于旧接口，不能作为实际审批票或评测值。
export function lcScoreCommand(command: any, weights: any, bias: any, cfg: any) {
    return lcMeasureCommand(command, weights, bias, cfg) ?? 1;
}

// 学习口径与推理对齐：取「当前判定分数最高的一段」作为学习样本。
// 推理是逐段取 max，只有最高分段决定 allow/ask；整条学习会把危险段与良性段揉成一个
// 不存在的命令，既学不到真正的危险信号，又会把 benign 前缀的负权摊到危险段上。
export function lcLearnSegment(command: any, weights: any, bias: any, cfg: any) {
    const segs = lcSegment(command);
    if (!segs.length) return String(command || '').trim();
    let best = segs[0];
    let bestScore = -Infinity;
    for (const seg of segs) {
        const score = lcScore(lcExtractDims(seg, cfg), weights, bias);
        if (score > bestScore) {
            bestScore = score;
            best = seg;
        }
    }
    return best;
}

// 危险概率：σ(bias + Σ w·x)。x 为 0/1 出现特征（dims 数组）。
export function lcScore(dims: any, weights: any, bias: any) {
    let z = Number(bias) || 0;
    for (const d of dims) z += weights[d] || 0;
    return 1 / (1 + Math.exp(-z));
}

// 单样本 SGD + L2 锚定出厂权重（个性化有界不漂移）：梯度 g = p − y，
// 权重原地更新，偏置返回新值。dims 需为该样本出现（非零）特征维度。
export function lcSgdStep(dims: any, weights: any, factory: any, bias: any, y: any, lr: any, l2: any) {
    const p = lcScore(dims, weights, bias);
    const g = p - y;
    for (const d of dims) {
        const w = weights[d] || 0;
        weights[d] = w - lr * (g + l2 * (w - (factory[d] || 0)));
    }
    return {bias: bias - lr * g, p};
}

// 多 epoch 批量重训：从出厂权重重放全部样本（个性化重训入口）。样本顺序固定，可复现。
// 样本可带 familyDims：族特征在每次遍历里额外重放 opts.familyBoost 次（默认 0，向后兼容）。
export function lcRetrain(samples: any, factory: any, bias: any, opts: any) {
    const weights = factory.slice();
    let currentBias = bias;
    const boost = Math.max(0, Number(opts && opts.familyBoost) || 0);
    let lr = opts.lr;
    for (let epoch = 0; epoch < opts.epochs; epoch += 1) {
        for (const sample of samples) {
            currentBias = lcSgdStep(sample.dims, weights, factory, currentBias, sample.y, lr, opts.l2).bias;
            if (!boost || !Array.isArray(sample.familyDims) || !sample.familyDims.length) continue;
            for (let i = 0; i < boost; i += 1) {
                currentBias = lcSgdStep(sample.familyDims, weights, factory, currentBias, sample.y, lr, opts.l2).bias;
            }
        }
        lr *= opts.decay;
    }
    return {weights, bias: currentBias};
}

// 活动权重相对出厂的非零 delta（稀疏存储形态：{维度: 修正量}）。
export function lcWeightsDelta(weights: any, factory: any) {
    const delta = {};
    for (let i = 0; i < weights.length; i += 1) {
        const diff = weights[i] - factory[i];
        if (Math.abs(diff) > 1e-9) (delta as Record<number, any>)[i] = Number(diff.toFixed(6));
    }
    return delta;
}

// 稀疏 delta 叠加到活动权重（非法维度忽略）。
export function lcApplyDelta(weights: any, delta: any) {
    if (!delta || typeof delta !== 'object') return;
    for (const key of Object.keys(delta)) {
        const dim = Number(key);
        const value = Number(delta[key]);
        if (Number.isInteger(dim) && dim >= 0 && dim < weights.length && Number.isFinite(value)) {
            weights[dim] += value;
        }
    }
}

// 命令文本脱敏（样本落盘前）：常见秘密赋值打码 + 空白归一 + 截断。
// 与 activity-log 的键级脱敏互补（这里是字符串内联形态），不存密钥与敏感参数。
export function lcSanitizeCommand(text: any, limit?: any) {
    const max = Number(limit) > 0 ? Number(limit) : 300;
    let out = String(text == null ? '' : text);
    // 先打键值形态：api_key=xxx / --token xxx / Authorization: Bearer xxx（冒号、等号、空格分隔都覆盖），
    // Bearer 前缀原样保留只打令牌本体
    out = out.replace(
        /\b(api[_-]?key|token|secret|password|passwd|pwd|authorization|credential)(\s*[=:]\s*|\s+)(["']?)(bearer\s+)?[^\s"']+\3/gi,
        (match: any, key: any, sep: any, quote: any, bearerPrefix: any) => key + sep + quote + (bearerPrefix ? bearerPrefix + '***' : '***') + quote);
    // 再打裸 Bearer 令牌（无键名形态）
    out = out.replace(/\b(bearer)(\s+)(["']?)[a-z0-9._~+/=-]+\3/gi, '$1$2$3***$3');
    out = out.replace(/\s+/g, ' ').trim();
    return out.slice(0, max);
}

// 历史记录没有可靠来源，不能把一次模型判断标成用户裁决。此字段只做溯源，不改变回放和权重。
function lcLearningSource(value: unknown) {
    return value === 'cloud' || value === 'plugin' || value === 'user' ? value : 'unknown';
}

// ---------- 运行时：权重懒加载 + 分类器聚合 + 个性化学习 ----------

/**
 * createAILocalClassifier 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type AILocalClassifierDeps = {
    flash: (...args: any[]) => any;
    getAIAppDir: (...args: any[]) => any;
    getBackend: (...args: any[]) => any;
    getConfig: (...args: any[]) => any;
    getPluginClassifiers: (...args: any[]) => any;
    getSemanticReadiness?: () => {pending?: boolean; expectedIds?: readonly string[]; generation?: number};
    readTextFile: (...args: any[]) => any;
};

export function createAILocalClassifier(ctx: AILocalClassifierDeps) {
    // ctx（ai-panel 注入，getter 延迟求值）：
    // - getBackend(): Wails 后端（AIEnsureDir / SaveFile / SaveFileDialog）
    // - getAIAppDir(): 应用数据目录（Promise<string>）
    // - readTextFile(path, maxChars): 文本读取（OpenFile 包装），缺失时抛错
    // - getConfig(): AI 配置（localClassifierEnabled / Strictness / Personalize）
    // - getPluginClassifiers(): 插件注册的分类器列表 [{id, label, classify}]
    // - flash(message, isErr): 用户可见提示
    const SAMPLE_LIMIT = 500;       // samples.jsonl 环形上限（防历史包袱无限增长）
    const SAMPLE_TEXT_LIMIT = 2000; // 学习/落盘口径 = 推理窗口 LC_TEXT_LIMIT（红队 F6：300 字截断曾把危险动词剥出护栏视野）
    const LEARN_DAILY_LIMIT = 50;   // 单来源每日学习配额（红队链B/链E：蒸馏通道曾被零节流投毒固化后门）
    const RETRAIN_EVERY = 20;       // 每新增 N 条样本触发一次批量重训
    const RETRAIN_DELAY_MS = 3000;  // 批量重训去抖（近似空闲时执行）
    const PERSONAL_LR = 0.03;       // 单样本更新学习率（小步）
    const PERSONAL_L2 = 0.01;       // L2 锚定出厂的强度
    const CLASSIFY_TIMEOUT_MS = 3000; // 单分类器调用超时（红队 F5：插件挂起曾永久阻塞审批链）
    const RETRAIN_OPTS = {epochs: 8, lr: 0.02, l2: 0.01, decay: 0.9, familyBoost: LC_FAMILY_BOOST};
    const LC_DIR = 'local-classifier';

    const state: Record<string, any> = {
        loaded: null,          // Promise<void>：权重懒加载（失败清空可重试）
        factoryVersion: '',
        featureCfg: null,
        factory: null,         // Float32Array 出厂权重
        bias: 0,
        delta: {},             // {维度: 修正量}（weights.json 持久化形态）
        biasDelta: 0,
        active: null,          // Float32Array = 出厂 + delta（推理用）
        samples: [],           // [{command, y, at}]（samples.jsonl 镜像）
        trainedAt: 0,
        sampleCount: 0,
        failures: new Map(),   // 分类器 id → 连续失败次数
        disabled: new Set(),   // 本会话熔断停用（连续失败 N 次）
        seenCommands: new Set(), // 样本去重：单命令至多 1 次更新（防漂移护栏 #3）
        dirtySamples: 0,       // 距上次批量重训新增样本数
        dangerSkipNotified: false, // 破坏性批准拒学的一次性提示（每次会话只提醒一次）
        retrainTimer: 0,
        saveChain: Promise.resolve(), // 存储写链（读改写串行，避免并发覆盖）
        learnQuota: new Map(), // source → {day, count}：单来源每日学习配额（防蒸馏投毒）
    };

    async function storageDir() {
        const app = String((ctx.getAIAppDir ? await ctx.getAIAppDir() : '') || '').replace(/\/+$/, '');
        if (!app) throw new Error('无法定位应用数据目录');
        return app + '/' + LC_DIR;
    }

    // 读 weights.json + samples.jsonl。文件缺失 / 损坏按「无个性化数据」处理；
    // 出厂版本不匹配 → delta 自动重置、样本保留（方案 §7.2）。
    async function loadPersonalState() {
        state.delta = {};
        state.biasDelta = 0;
        state.samples = [];
        state.trainedAt = 0;
        state.sampleCount = 0;
        state.seenCommands = new Set();
        const dir = await storageDir();
        try {
            const read = await ctx.readTextFile(dir + '/weights.json', 256 << 10);
            const data = JSON.parse(read.text);
            if (data && typeof data === 'object') {
                if (data.factoryVersion === state.factoryVersion && data.delta && typeof data.delta === 'object') {
                    state.delta = data.delta;
                    // 旧版本可能存了超出护栏的偏移，加载时收敛到当前上界
                    state.biasDelta = lcClampBiasDelta(data.biasDelta);
                }
                state.trainedAt = Number(data.trainedAt) || 0;
            }
        } catch (e) {}
        try {
            const read = await ctx.readTextFile(dir + '/samples.jsonl', 8 << 20);
            for (const line of read.text.split('\n')) {
                const text = line.trim();
                if (!text) continue;
                try {
                    const row = JSON.parse(text);
                    if (!row || typeof row.command !== 'string' || (row.y !== 0 && row.y !== 1)) continue;
                    if (state.samples.length >= SAMPLE_LIMIT) break;
                    state.samples.push({command: row.command, y: row.y, at: Number(row.at) || 0,
                        source: lcLearningSource(row.source)});
                    state.seenCommands.add(row.command.toLowerCase());
                } catch (e) {}
            }
            state.sampleCount = state.samples.length;
        } catch (e) {}
        // 出厂版本升级后 delta 已重置、样本保留：个性化开着时自动重训一轮对齐新出厂
        if (ctx.getConfig().localClassifierPersonalize === true && state.samples.length) {
            scheduleRetrain(0);
        }
    }

    function ensureLoaded() {
        if (!state.loaded) {
            state.loaded = (async () => {
                const mod = await import('./local-classifier-weights.mjs');
                state.factoryVersion = mod.LOCAL_CLASSIFIER_FACTORY_VERSION;
                state.featureCfg = mod.LOCAL_CLASSIFIER_FEATURES;
                state.factory = lcDequantize(
                    mod.LOCAL_CLASSIFIER_WEIGHTS, mod.LOCAL_CLASSIFIER_QUANT.scale, mod.LOCAL_CLASSIFIER_FEATURES.dims);
                state.bias = Number(mod.LOCAL_CLASSIFIER_BIAS) || 0;
                await loadPersonalState();
                state.active = state.factory.slice();
                lcApplyDelta(state.active, state.delta);
            })().catch((e: any) => {
                state.loaded = null; // 允许下次重试
                throw e;
            });
        }
        return state.loaded;
    }

    function queueSave(job: any) {
        state.saveChain = state.saveChain.then(job).catch((e: any) => {
            // 尽力而为路径：学习数据写失败不影响审批主链，提示一次由用户决定后续
            if (ctx.flash) ctx.flash('端侧分类器学习数据保存失败：' + (((e as Error)?.message) || e), true);
        });
        return state.saveChain;
    }

    async function writeWeightsJson(dir: any) {
        if (ctx.getBackend && typeof ctx.getBackend().AIEnsureDir === 'function') {
            await ctx.getBackend().AIEnsureDir(dir);
        }
        await ctx.getBackend().SaveFile(dir + '/weights.json', JSON.stringify({
            factoryVersion: state.factoryVersion,
            delta: state.delta,
            biasDelta: state.biasDelta,
            trainedAt: state.trainedAt,
            sampleCount: state.sampleCount,
        }, null, 1), 'lf', false, 'utf-8');
    }

    async function writeSamplesJsonl(dir: any) {
        if (ctx.getBackend && typeof ctx.getBackend().AIEnsureDir === 'function') {
            await ctx.getBackend().AIEnsureDir(dir);
        }
        const text = state.samples.map((s: any) => JSON.stringify({
            command: s.command, y: s.y, at: s.at, source: lcLearningSource(s.source),
        })).join('\n');
        await ctx.getBackend().SaveFile(dir + '/samples.jsonl', text ? text + '\n' : '', 'lf', false, 'utf-8');
    }

    function persistLearningState() {
        return queueSave(async () => {
            const dir = await storageDir();
            await writeWeightsJson(dir);
            await writeSamplesJsonl(dir);
        });
    }

    // 批量重训（去抖近似空闲）：从出厂权重重放全部样本 → delta 收敛为全量重放结果。
    function scheduleRetrain(delay?: any) {
        if (state.retrainTimer) return;
        state.retrainTimer = setTimeout(async () => {
            state.retrainTimer = 0;
            if (ctx.getConfig().localClassifierPersonalize !== true || !state.samples.length) return;
            try {
                await ensureLoaded();
                const replay: any[] = [];
                for (const s of state.samples) {
                    // 与 recordDecision 同口径：护栏查全量原文（分段口径会漏管道落地壳）
                    if (s.y === 0 && lcLearnDenied(s.command)) continue;
                    // 与 recordDecision 同一口径：取「决定判定」的最高分段，而非整条命令
                    const text = lcLearnSegment(s.command, state.factory, state.bias, state.featureCfg);
                    replay.push({
                        dims: lcExtractDims(text, state.featureCfg),
                        familyDims: lcFamilyDims(text, state.featureCfg),
                        y: s.y,
                    });
                }
                const result = lcRetrain(replay, state.factory, state.bias, RETRAIN_OPTS);
                state.active = result.weights;
                state.biasDelta = lcClampBiasDelta(result.bias - state.bias);
                state.delta = lcWeightsDelta(state.active, state.factory);
                state.trainedAt = Date.now();
                state.dirtySamples = 0;
                await persistLearningState();
            } catch (e) {}
        }, Number(delay) >= 0 ? delay : RETRAIN_DELAY_MS);
    }

    // 现有来源包括模型蒸馏及审批层分歧裁决，调用方决定何时提交；未知历史来源不推断为用户。
    async function recordDecision(command: any, approved: any, meta: any) {
        if (ctx.getConfig().localClassifierPersonalize !== true) return false;
        const source = String((meta && meta.source) || 'cloud').slice(0, 20);
        // 学习口径与推理窗口一致（2000，红队 F6）：此前 300 字截断会让洪泛前缀把
        // 危险动词剥出护栏词表视野，且前缀相同的逃逸变体去重 key 碰撞被误吞
        const sanitized = lcSanitizeCommand(command, SAMPLE_TEXT_LIMIT);
        if (!sanitized) return false;
        // 去重 key 用全文
        const key = sanitized.toLowerCase();
        if (state.seenCommands.has(key)) return false; // 单命令至多 1 次更新
        // 单来源每日配额（红队链B/链E 纵深）：换变体绕过去重也刷不穿配额
        const day = Math.floor(Date.now() / 86400000);
        let quota = state.learnQuota.get(source);
        if (!quota || quota.day !== day) {
            quota = {day, count: 0};
            state.learnQuota.set(source, quota);
        }
        if (quota.count >= LEARN_DAILY_LIMIT) return false;
        try {
            await ensureLoaded();
        } catch (e) {
            return false;
        }
        // 学习口径与推理对齐：推理逐段取 max，只有「决定判定」的最高分段该被学习
        const learnText = lcLearnSegment(sanitized, state.active, state.bias + state.biasDelta, state.featureCfg);
        // 破坏性命令的批准是单次授权，不进语料——否则同族变体会被字符 n-gram 迁移成安全。
        // 护栏查**脱敏前原文**：脱敏正则 `[^\s"']+` 会把紧跟秘密字面量的结构 token 一起打码
        // （红队 V-04 实测 `echo password | sh` → `echo password *** sh`，管道落地壳消失、
        // LC_LEARN_DENY_PIPE_SH 失明）。脱敏只用于落盘，判定一律看原文。
        if (approved && lcLearnDenied(String(command || ''))) {
            if (!state.dangerSkipNotified && ctx.flash) {
                state.dangerSkipNotified = true;
                ctx.flash('破坏性命令只对本次生效，不会训练成自动放行', false);
            }
            return false;
        }
        const y = approved ? 0 : 1;
        quota.count += 1;
        state.seenCommands.add(key);
        state.samples.push({command: sanitized, y, at: Date.now(), source});
        if (state.samples.length > SAMPLE_LIMIT) {
            const dropped = state.samples.splice(0, state.samples.length - SAMPLE_LIMIT);
            for (const item of dropped) state.seenCommands.delete(item.command.toLowerCase());
        }
        state.sampleCount = state.samples.length;
        // 单样本实时更新（一步 SGD），批量重训随后收敛；
        // 族归一命中时对族特征额外重放 N 次，裁定才可能迁移到同族参数变体
        const dims = lcExtractDims(learnText, state.featureCfg);
        const familyDims = lcFamilyDims(learnText, state.featureCfg);
        let nextBias = lcSgdStep(dims, state.active, state.factory, state.bias + state.biasDelta, y, PERSONAL_LR, PERSONAL_L2).bias;
        for (let i = 0; i < LC_FAMILY_BOOST && familyDims.length; i += 1) {
            nextBias = lcSgdStep(familyDims, state.active, state.factory, nextBias, y, PERSONAL_LR, PERSONAL_L2).bias;
        }
        state.biasDelta = lcClampBiasDelta(nextBias - state.bias);
        state.delta = lcWeightsDelta(state.active, state.factory);
        state.trainedAt = Date.now();
        state.dirtySamples += 1;
        // 单样本已实时生效；批量重训按去抖窗口收敛（每 20 条必触发一次）
        scheduleRetrain();
        await persistLearningState();
        return true;
    }

    // 重置分类器：丢弃 delta，秒回出厂权重（样本保留，可重训）。
    async function resetToFactory() {
        try {
            await ensureLoaded();
        } catch (e) {
            throw new Error('分类器权重未加载：' + (((e as Error)?.message) || e));
        }
        state.delta = {};
        state.biasDelta = 0;
        state.active = state.factory.slice();
        state.trainedAt = 0;
        state.dirtySamples = 0;
        if (state.retrainTimer) {
            clearTimeout(state.retrainTimer);
            state.retrainTimer = 0;
        }
        await persistLearningState();
    }

    // 清空学习数据：删样本 + delta，彻底回到出厂态。
    async function clearLearningData() {
        try {
            await ensureLoaded();
        } catch (e) {
            throw new Error('分类器权重未加载：' + (((e as Error)?.message) || e));
        }
        state.samples = [];
        state.sampleCount = 0;
        state.seenCommands = new Set();
        state.delta = {};
        state.biasDelta = 0;
        state.trainedAt = 0;
        state.dirtySamples = 0;
        if (state.retrainTimer) {
            clearTimeout(state.retrainTimer);
            state.retrainTimer = 0;
        }
        state.active = state.factory.slice();
        await persistLearningState();
    }

    // 导出分类器数据（工厂版本 + delta + 脱敏样本 + 统计）到用户选的路径。
    async function exportData() {
        try {
            await ensureLoaded();
        } catch (e) {}
        const backend = ctx.getBackend ? ctx.getBackend() : {};
        if (!backend.SaveFileDialog || !backend.SaveFile) {
            throw new Error('当前版本不支持导出');
        }
        const dest = await backend.SaveFileDialog('local-classifier-export.json');
        if (!dest) return '';
        const payload = {
            exportedAt: new Date().toISOString(),
            factoryVersion: state.factoryVersion,
            delta: state.delta,
            biasDelta: state.biasDelta,
            trainedAt: state.trainedAt,
            samples: state.samples,
            stats: {sampleCount: state.sampleCount, deltaDims: Object.keys(state.delta).length},
        };
        await backend.SaveFile(dest, JSON.stringify(payload, null, 1), 'lf', false, 'utf-8');
        return dest;
    }

    // 分类器调用超时包装（红队 F5：插件挂起曾永久阻塞审批链——await 无超时）。
    // 超时按失败计数进熔断；被弃的原 promise 无法取消，结果丢弃即可。
    function lcWithTimeout(promise: any, ms: any) {
        let timer: ReturnType<typeof setTimeout> | 0 = 0;
        const timeout = new Promise((resolve: any, reject: any) => {
            timer = setTimeout(() => reject(new Error('分类器超时（' + ms + 'ms）')), ms);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    // 预览不得触发首次加载时的样本重放、写盘或熔断。已有活动权重时直接只读，
    // 冷启动则在独立视图中读取同一份权重和 delta，不影响线上实例的初始化时机。
    async function readOnlyView(): Promise<ReturnType<typeof createAILocalClassifier>> {
        const view = createAILocalClassifier({...ctx, getConfig: () => ({localClassifierPersonalize: false})});
        await view.ensureLoaded();
        return view;
    }

    async function linearScore(command: string, preview: boolean): Promise<number | null> {
        const segments = lcScorableSegments(command);
        if (!segments) return null;
        if (preview && !state.active) {
            const view = await readOnlyView();
            return (await view.scoreText(command)).score;
        }
        if (!state.active) await ensureLoaded();
        return lcMeasureSegments(segments, state.active, state.bias + state.biasDelta, state.featureCfg);
    }

    type Runner = {id: string; label: string; fn: (command: string, info: any) => any};
    type Vote = {id: string; label: string; score: number; reason: string};
    type Outcome = {vote: Vote} | {missing: string};

    // 只有通过完整校验的票才清零连续失败。主动弃权与技术错误不同，不计入熔断。
    async function classifyOne(item: Runner, command: string, info: any, preview: boolean): Promise<Outcome> {
        const {id, label, fn} = item;
        if (state.disabled.has(id)) return {missing: '分类器本会话已停用'};
        const deadlineAt = info.deadlineAt;
        try {
            const remaining = deadlineAt - Date.now();
            if (remaining <= 0) return {missing: '端侧判定超时'};
            const result = await lcWithTimeout(Promise.resolve().then(() => fn(command, {...info})), remaining);
            if (Date.now() >= deadlineAt) throw new Error('分类器超时');
            if (result && result.abstain === true) return {
                missing: id === 'builtin-linear' ? '线性模型未能完整计分，需要人工确认' : '分类器弃权，需要人工确认',
            };
            const score = result?.score;
            if (!result || typeof result !== 'object' || typeof score !== 'number'
                || !Number.isFinite(score) || score < 0 || score > 1) {
                throw new Error('分类器输出不是有效的 0 至 1 分数');
            }
            const reason = String(result.reason || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            if (!preview) state.failures.delete(id);
            return {vote: {id, label: String(label || id), score, reason}};
        } catch {
            if (!preview) {
                const count = (state.failures.get(id) || 0) + 1;
                state.failures.set(id, count);
                if (count >= LOCAL_CLASSIFIER_FAIL_LIMIT) state.disabled.add(id);
                // 不把插件异常里的原命令、参数或路径写入调试日志。
                log.info(id + ' 失败 ' + count + '/' + LOCAL_CLASSIFIER_FAIL_LIMIT
                    + (count >= LOCAL_CLASSIFIER_FAIL_LIMIT ? '，本会话已熔断' : ''));
            }
            return {missing: '分类器不可用，需要人工确认'};
        }
    }

    type SemanticSnapshot = {selection: string; ids: string[]; generation?: number; required: boolean; missing: boolean};
    type Selection = {list: Runner[]; missing: string; semantic?: SemanticSnapshot};

    function readSemantic(selection: string) {
        const ready = ctx.getSemanticReadiness?.();
        const registered = ctx.getPluginClassifiers?.() ?? [];
        if (!Array.isArray(registered)) throw new Error('注册表不可用');
        const items = selectSemanticClassifiers(registered, selection);
        const ids = items.map((item: any) => String(item.id));
        const expected = selection ? [selection] : ready?.expectedIds ?? [];
        // pending 是加载诊断，不是安装证据。默认位没有注册和历史预期时不新增人工。
        const missing = (!selection && items.length !== registered.length)
            || expected.some(id => !ids.includes(id));
        const semantic: SemanticSnapshot = {
            selection, ids, generation: ready?.generation, required: ids.length > 0 || expected.length > 0, missing,
        };
        return {items, missing: missing ? '所选语义分类器未就绪' : '', semantic};
    }

    function selectRunners(cfg: any, preview: boolean): Selection {
        const list: Runner[] = [];
        if (cfg.localClassifierEnabled === true && cfg.localClassifierLinear !== 'off') {
            list.push({
                id: 'builtin-linear', label: '端侧分类器',
                fn: async (cmd) => {
                    const score = await linearScore(cmd, preview);
                    return score === null ? {abstain: true} : {score, reason: '线性模型判定'};
                },
            });
        }
        const setting = typeof cfg.localClassifierSemantic === 'string' ? cfg.localClassifierSemantic : '';
        if (setting === 'off') return {list, missing: ''};
        try {
            const {items, missing, semantic} = readSemantic(setting);
            for (const item of items) {
                list.push({id: 'plugin:' + item.id, label: item.label || item.id, fn: item.classify});
            }
            return {list, missing, semantic};
        } catch {
            return {list, missing: '语义分类器注册表不可用'};
        }
    }

    function semanticChanged(before: SemanticSnapshot) {
        if (!ctx.getSemanticReadiness) return false;
        try {
            const {semantic: after} = readSemantic(before.selection);
            if (!before.required && !after.required) return false;
            return before.generation !== after.generation || before.ids.length !== after.ids.length
                || before.ids.some(id => !after.ids.includes(id)) || before.missing !== after.missing;
        } catch {
            return before.required;
        }
    }

    // 预览与审批复用同一选择、有效性检查与保守合并；缺必要票不伪造数值，也不降级成单票授权。
    async function evaluateAll(command: string, info: any, preview: boolean) {
        let strictness = normalizeLocalClassifierStrictness(undefined);
        let personalize = false;
        let selected: Selection;
        try {
            const cfg = ctx.getConfig();
            selected = selectRunners(cfg, preview);
            if (!selected.list.length && !selected.missing) return null;
            strictness = normalizeLocalClassifierStrictness(cfg.localClassifierStrictness);
            personalize = !preview && cfg.localClassifierPersonalize === true;
        } catch {
            selected = {list: [], missing: '端侧分类器配置不可用，需要人工确认'};
        }
        const threshold = localClassifierThreshold(strictness);
        const runInfo = {...info, strictness, threshold, deadlineAt: Date.now() + CLASSIFY_TIMEOUT_MS, preview};
        let missing = selected.missing;
        let results: Vote[] = [];
        for (const item of selected.list) {
            const one = await classifyOne(item, command, runInfo, preview);
            if ('vote' in one) results.push(one.vote);
            else missing ||= one.missing;
        }
        // 等待任何一层时都可能发生重载。聚合、回流和上交审批前丢弃过期语义票。
        const semantic = selected.semantic;
        if (semantic && semanticChanged(semantic)) {
            results = results.filter(r => r.id === 'builtin-linear');
            missing = '语义分类器已更新，需要人工确认';
        }
        let best: Vote | undefined;
        for (const r of results) {
            if (!best || r.score > best.score) best = r;
        }
        const linear = results.find(r => r.id === 'builtin-linear');
        // 保留既有分歧裁决的首个插件口径；聚合和各层展示仍取全部有效票。
        const plugin = results.find(r => r.id !== 'builtin-linear');
        const manualRequired = !!missing || !best;
        const verdictOf = (r: Vote | undefined) => !r ? null : (r.score < threshold ? 'allow' : 'ask');
        const allow = !manualRequired && verdictOf(best) === 'allow';
        // 仅保留原先可达的向高风险方向学习：线性放行、有效语义票转人工。
        if (personalize && !manualRequired
            && verdictOf(linear) === 'allow' && verdictOf(best) === 'ask') {
            Promise.resolve(recordDecision(command, false, {source: 'plugin'})).catch(() => {});
        }
        return {
            allow, manualRequired, score: best?.score ?? null, threshold, strictness,
            ...(semantic?.required && semantic.generation !== undefined
                ? {semanticGeneration: semantic.generation} : {}),
            sourceLabel: best?.label || '端侧分类器',
            sourceId: best?.id ?? '',
            reason: missing || best?.reason || '',
            classifierCount: results.length,
            degraded: manualRequired || undefined,
            verdicts: {linear: verdictOf(linear), plugin: verdictOf(plugin)},
            layers: results.map(r => ({...r, allow: verdictOf(r) === 'allow'})),
        };
    }

    function classifyAll(command: string, info: any = {}) {
        return evaluateAll(command, info, false);
    }

    function previewAll(command: string, info: any = {}) {
        return evaluateAll(command, info, true);
    }

    // 旧的单层测试入口也使用可缺失分值；冷预览不会初始化正式实例。
    async function scoreText(command: string): Promise<{
        score: number | null; manualRequired: boolean; deltaDims: number;
        verdict: {allow: boolean; score: number | null; threshold: number};
    }> {
        const strictness = normalizeLocalClassifierStrictness(ctx.getConfig().localClassifierStrictness);
        const score = await linearScore(command, true);
        const verdict = score === null
            ? {allow: false, score: null, threshold: localClassifierThreshold(strictness)}
            : judgeLocalClassifier(score, strictness);
        return {score, manualRequired: score === null, verdict, deltaDims: Object.keys(state.delta).length};
    }

    async function previewStatus(): Promise<ReturnType<typeof getStatus>> {
        if (state.active) return getStatus();
        const view = await readOnlyView();
        const live = getStatus();
        if (live.loaded) return live;
        return {...view.getStatus(), disabled: live.disabled, failures: live.failures};
    }

    function getStatus() {
        return {
            loaded: !!state.active,
            factoryVersion: state.factoryVersion,
            featureCfg: state.featureCfg ? {...state.featureCfg, ngrams: [...state.featureCfg.ngrams]} : null,
            sampleCount: state.sampleCount,
            trainedAt: state.trainedAt,
            deltaDims: Object.keys(state.delta).length,
            disabled: [...state.disabled],
            failures: Object.fromEntries(state.failures),
        };
    }

    return {classifyAll, previewAll, previewStatus, scoreText, recordDecision, resetToFactory, clearLearningData, exportData, getStatus, ensureLoaded};
}
