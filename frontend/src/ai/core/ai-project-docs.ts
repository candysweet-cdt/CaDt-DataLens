// ai-project-docs.ts：项目约定文件（AGENTS.md / CLAUDE.md）的**仓库根钳制发现 + 注入预算**。
//
// 为什么不是「只读工作区根那一份」：真实仓库是多层的——根 AGENTS.md 写全局纪律，子项目再写
// 自己的约定（本仓库就是这样，根 AGENTS.md 之外还有 collaboration/ 的口径）。只看一层会让
// 子项目规则整块丢失；无限向上找又会让父目录的约定渗漏进来（`D:\Project\AGENTS.md` 不该
// 出现在每个子仓库的提示词里）。所以：**上界 = 仓库根（`.git` 所在层），下界 = 会话作用域根**，
// 沿途每一层取一个候选（AGENTS.md 优先，不合并 CLAUDE.md），由外到内拼接。
//
// 预算：超过总预算时**截断并回显**——「静默裁掉」是模型「以为自己看过」的根源，
// 所以被裁了多少字符、还有哪些文件整份没进来，必须写进提示词让模型知道缺口在哪。
//
// 纯函数模块：文件系统访问全部经 opts 注入（宿主传 ctx.readTextFile / ctx.backend.GitRepoRootFor），
// 因此本文件可以直接单测，不需要面板与后端。
import {aiJoinPath} from './ai-path.ts';

/** 候选文件名，顺序即优先级：同名只取第一个命中的，不合并（两份规则打架时合并反而更糟）。 */
export const AGENT_DOC_NAMES = ['AGENTS.md', 'CLAUDE.md'];

/** 注入预算（KiB）：默认 64 = 搬家前单文件读取上限，改默认值等于改变现有仓库的注入量。 */
export const AGENTS_BUDGET_DEFAULT_KB = 64;
export const AGENTS_BUDGET_MIN_KB = 8;
export const AGENTS_BUDGET_MAX_KB = 512;
const KB = 1024;

export type AgentDocItem = {path: string; file: string; text: string; clipped?: number};
export type AgentDocFileMeta = {path: string; file: string; chars: number; clipped: number};
export type AgentsDocsMeta = {
    loaded: boolean;
    chars: number;
    path: string;
    file: string;
    files: AgentDocFileMeta[];
    /** 沿途扫过但没有任何候选文件的目录数（用于「子项目规则没进来」时的解释）。 */
    dirsScanned: number;
    /** 因预算整份未注入的文件（相对路径）。 */
    dropped: string[];
    /** 因预算被裁掉的字符数（只发生在最后一份进入的文件尾部）。 */
    clipped: number;
    budgetChars: number;
};

/** 归一化预算：越界钳制、非法回落默认值（返回 KiB）。 */
export function clampBudgetKb(value: unknown): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return AGENTS_BUDGET_DEFAULT_KB;
    return Math.min(AGENTS_BUDGET_MAX_KB, Math.max(AGENTS_BUDGET_MIN_KB, n));
}

/**
 * 由外到内的目录链（仓库根在前，作用域根在后）。
 *
 * repoRoot 为空、或不是 projectRoot 的祖先（例如作用域根在别的盘、或是会话沙盒）时
 * **只返回 projectRoot**——宁可不跨层，也不要注入与当前仓库无关的约定。
 */
export function docDirChain(repoRoot: string, projectRoot: string, samePath: (a: string, b: string) => boolean): string[] {
    const root = String(projectRoot || '').replace(/[\\/]+$/, '');
    if (!root) return [];
    const top = String(repoRoot || '').replace(/[\\/]+$/, '');
    if (!top || !samePath(root.slice(0, top.length), top)) return [root];
    const chain: string[] = [];
    let cur = root;
    for (let guard = 0; guard < 64; guard += 1) {
        chain.unshift(cur);
        if (samePath(cur, top)) break;
        const parent = cur.replace(/[\\/][^\\/]*$/, '');
        if (!parent || parent === cur) break;
        cur = parent;
    }
    return chain;
}

/** 候选表兜底：调用方没给 names 时用默认顺序。 */
export function pickDocName(names?: string[]): string[] {
    return Array.isArray(names) && names.length ? names : AGENT_DOC_NAMES;
}

/**
 * 预算装配：按给定顺序累计，放不下的整份丢弃，**最后一份按剩余预算截断**。
 * 顺序即优先级——外层（仓库根）规则更通用，先被裁的不该是它。
 */
export function assembleDocBudget(items: AgentDocItem[], budgetChars: number): {kept: AgentDocItem[]; dropped: string[]; clipped: number} {
    const kept: AgentDocItem[] = [];
    const dropped: string[] = [];
    let used = 0;
    let clipped = 0;
    const cap = Math.max(0, Math.floor(budgetChars) || 0);
    for (const item of items || []) {
        const text = String(item && item.text || '');
        if (!text.trim()) continue;
        const room = cap - used;
        if (room <= 0) {
            dropped.push(String((item && (item.path || item.file)) || ''));
            continue;
        }
        if (text.length <= room) {
            kept.push({...item, clipped: 0});
            used += text.length;
            continue;
        }
        kept.push({...item, text: text.slice(0, room), clipped: text.length - room});
        clipped += text.length - room;
        used = cap;
    }
    return {kept, dropped, clipped};
}

/** 缺口提示：只在真有裁剪 / 丢弃时产出一段，让模型知道自己没看过什么、上哪儿调。 */
export function budgetNote(dropped: string[], clipped: number, budgetChars: number, settingLabel: string): string {
    if (!dropped.length && !clipped) return '';
    const bits: string[] = [];
    if (clipped) bits.push('尾部 ' + clipped + ' 字符未注入');
    if (dropped.length) bits.push('另有 ' + dropped.length + ' 个约定文件整份未注入（' + dropped.join('、') + '）');
    return '注入预算 ' + budgetChars + ' 字符已用满：' + bits.join('；')
        + '。需要完整内容时用 read_file 直接读该文件，或请用户在 ' + settingLabel + ' 调大「AGENTS.md 注入预算」。';
}

export type CollectAgentsDocsOpts = {
    projectRoot: string;
    names?: string[];
    budgetChars: number;
    /** 仓库根探测（internal/gitinfo 的 .git 标记上溯）；缺省 = 不跨层，只读作用域根。 */
    repoRootOf?: (dir: string) => string | Promise<string>;
    /** 读取文本；抛错 = 该候选不存在。 */
    readText: (path: string, maxChars: number) => Promise<{text?: string} | string>;
    /** 路径展示（去掉盘符与用户名那一层，与 <workspace_context> 同口径）。 */
    displayPath?: (path: string) => string;
    /** 两个路径是否同一个（大小写与分隔符折叠）；缺省用严格相等。 */
    samePath?: (a: string, b: string) => boolean;
    settingLabel?: string;
};

/**
 * 收集并渲染项目约定文件。
 *
 * 返回的 meta 在「什么都没读到」时也要诚实：loaded=false，path 留最后一个候选，
 * 这样上下文面板能看出「找过了，没有」而不是「没找」。
 */
export async function collectAgentsDocs(opts: CollectAgentsDocsOpts): Promise<{blocks: string[]; meta: AgentsDocsMeta}> {
    const names = pickDocName(opts.names);
    const samePath = opts.samePath || ((a: string, b: string) => a === b);
    const projectRoot = String(opts.projectRoot || '');
    let repoRoot = '';
    if (typeof opts.repoRootOf === 'function') {
        try {
            repoRoot = String(await opts.repoRootOf(projectRoot) || '');
        } catch (e) {
            repoRoot = ''; // 仓库根探测失败只意味着「不跨层」，不该让整块项目规则消失
        }
    }
    const dirs = docDirChain(repoRoot, projectRoot, samePath);
    const items: AgentDocItem[] = [];
    let lastCandidate = '';
    let dirsScanned = 0;
    const cap = Math.max(0, Math.floor(opts.budgetChars) || 0);
    for (const dir of dirs) {
        dirsScanned += 1;
        for (const name of names) {
            const path = aiJoinPath(dir, name);
            lastCandidate = path;
            try {
                const read = await opts.readText(path, cap || Number.MAX_SAFE_INTEGER);
                const text = typeof read === 'string' ? read : String((read && read.text) || '');
                if (!text.trim()) continue;
                items.push({path, file: name, text});
                break; // 一个目录只取一份，避免同一目录两份规则打架
            } catch (e) {
                // 该候选不存在/读不到：继续下一个
            }
        }
    }
    const {kept, dropped, clipped} = assembleDocBudget(items, cap || Number.MAX_SAFE_INTEGER);
    const display = (path: string) => (opts.displayPath ? opts.displayPath(path) : path);
    const blocks = kept.map((item) => {
        const attr = ' path="' + display(item.path).replace(/"/g, '&quot;') + '" file="' + item.file + '"';
        return '<agents_md' + attr + '>\n' + item.text + '\n</agents_md>';
    });
    const note = budgetNote(dropped, clipped, cap, opts.settingLabel || '设置 → AI → 项目与记忆');
    if (note) blocks.push('<agents_md_note>' + note + '</agents_md_note>');
    const chars = kept.reduce((sum, item) => sum + String(item.text || '').length, 0);
    const meta: AgentsDocsMeta = {
        loaded: kept.length > 0,
        chars,
        path: kept.length ? kept[0].path : lastCandidate,
        file: kept.length ? kept[0].file : '',
        files: kept.map((item) => ({
            path: item.path, file: item.file, chars: String(item.text || '').length, clipped: item.clipped || 0,
        })),
        dirsScanned,
        dropped,
        clipped,
        budgetChars: cap,
    };
    return {blocks, meta};
}
