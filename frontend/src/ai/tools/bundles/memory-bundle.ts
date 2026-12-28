// memory-bundle.ts：记忆 / 偏好 / 技能 / 通知 / 工作日志 / 会话检索六族的工具执行体
// （AP-15b 自 ai-panel.js 的 executeToolInner switch 抽出，14 个工具）。
//
// 为什么是这一族先搬（实测）：按「case 区间内引用的闭包顶层标识符」量依赖面，
// 这 14 个只依赖 1–5 个宿主符号，而 app_control（18）/ background_command（17）/
// propose_patch（13）属于 AGENTS.md 说的「密集闭包共享执行体」——它们留在主文件才对。
// 判据：deps 少 + 工具族内聚 → 可成 bundle；deps 多且互相调 → 不是拆分而是搬家。
//
// 状态边界（arch-policy R6/R7）：模块**不直接写宿主状态**。
//   · 读：config.preferences / worklogEnabled 经 deps 的取值回调；
//   · 写：偏好增删走 deps.mutatePreferences(mutator) —— 宿主在回调里执行变更、
//     再统一 saveAIConfig + 重绘。模块拿不到 config 对象本身，无法绕过落盘链路。
//   · 其余工具只读文件系统或调用 backend，不持有任何跨调用状态。

import {aiTextOf, aiClampInt, aiNowId, AI_PREF_LIMIT, AI_PREF_TEXT_LIMIT} from '../../core/ai-constants.ts';
// skill_use 的 inline-visual 分层：聊天会话只给按需层（模板与速查），判定与规范已常驻在 <visual> 块
import {isChatSession} from '../../session/ai-session-scope.ts';
import {visualDisabled} from '../../session/ai-session-visual-mode.ts';
import {VISUAL_RULES} from '../../../core/render/visual-spec.ts';

// C 类纯函数/纯映射：原本经 deps 传入，现直接 import 或内联（依赖倒置 R1）。
import {aiJoinPath, aiPathDir} from '../../core/ai-path.ts';
import {skillSourceLabel} from '../../skills/ai-skill-scan.ts';
import {formatSessionSearchResult, sessionLogDigest} from '../../session/ai-session-tools.ts';
import {queryAppActions, appActionDomainText} from '../../core/app-action-catalog.ts';
import type {AppActionGroup} from '../../core/app-action-catalog.ts';
import {truncateSkillDescription} from '../../core/ai-system-context.ts';
import {workspaceKey as aiWorkspaceKey} from '../../session/ai-session-scope.ts';

/** 偏好条目（config.preferences 的成员）。 */
export interface AIPreferenceEntry {
    id: string;
    text: string;
    source?: string;
    createdAt?: number;
    updatedAt?: number;
}

export type MemoryBundleDeps = {
    /** 后端绑定（读目录 / 读写记忆文件 / 会话检索 / 工作日志）。 */
    backend: any;
    /** 宿主的记忆存储侧：目录解析与受限读取。 */
    fs: {
        /** 记忆目录（工作区 .cadt/memory 或应用数据）。 */
        memoryDirOf: (session: any) => Promise<{dir: string; mode: string}>;
        /** 读文本文件（带大小上限）。 */
        readText: (path: string, maxChars: number, allowLarge?: boolean) => Promise<{text: string}>;
    };
    /** 会话与作用域。 */
    session: {
        byId: (id: string) => any;
        scopeRoot: (session: any) => string;
        projectRoot: (session: any) => string;
        /** session_history 执行体（在 ai-session-history.ts）。 */
        historyQuery: (session: any, input: any) => Promise<string>;
    };
    /** 技能链。 */
    skills: {
        list: (force: boolean, session: any) => Promise<any[]>;
    };
    /** 用户偏好与工作日志开关。**写必须经 mutate** —— 宿主在回调里改并统一落盘。 */
    prefs: {
        list: () => AIPreferenceEntry[];
        worklogEnabled: () => boolean;
        mutate: <T>(mutator: (list: AIPreferenceEntry[]) => T) => T;
    };
    /** 消息中心投递（notify_send）。 */
    addMessage: (message: any, opts?: any) => void;
    /** 记忆不可用时的提示文案（宿主按工作区/应用数据模式拼）。 */
    memoryNoRootText: string;
};

/**
 * deps：记忆/技能/偏好/会话检索的宿主能力。模块内零写宿主状态。
 */
/** 记忆文件名校验（仅允许安全字符且以 .md 结尾；防路径穿越）。
 *  只有本模块用 → 随实现自持，不再经 deps 传递（依赖倒置 R1）。
 *  正则**逐字取自** ai-panel.js:6285 的原定义（含中文区间与 1-64 长度上限）——
 *  简化成 `[^\w.-]` 会把中文文件名判成非法，是行为变更。 */
const MEMORY_NAME_RULE = /^[A-Za-z0-9_\-\u4e00-\u9fff]{1,64}\.md$/i;
function memoryFileName(value: unknown): string {
    const name = String(value == null ? '' : value).trim();
    if (!MEMORY_NAME_RULE.test(name) || name.includes('..')) {
        throw new Error('记忆文件名无效（仅允许安全字符且以 .md 结尾）');
    }
    return name;
}

export function createMemoryToolHandlers(deps: MemoryBundleDeps) {
    const {backend, fs, session, skills, prefs, addMessage, memoryNoRootText} = deps;

    /** 记忆目录 + 空根判定，三处工具共用。 */
    async function requireMemoryDir(ctx: any) {
        const mem = await fs.memoryDirOf(ctx && ctx.session);
        if (!mem.dir) throw new Error(memoryNoRootText);
        return mem;
    }

    return {
        memory_list: async (input: any, ctx: any) => {
            const mem = await requireMemoryDir(ctx);
            if (backend.AIEnsureDir) await backend.AIEnsureDir(mem.dir);
            let listing;
            try {
                listing = await backend.ReadDir(mem.dir, 200);
            } catch (e) {
                return '记忆目录为空：' + mem.dir;
            }
            const files = (listing.entries || []).filter((entry: any) => !entry.isDir && /\.md$/i.test(entry.name));
            if (!files.length) return '记忆目录为空：' + mem.dir;
            return '记忆目录（' + mem.mode + '）：' + mem.dir + '\n' + files.map((file: any) => '- ' + file.name).join('\n');
        },

        memory_read: async (input: any, ctx: any) => {
            const name = memoryFileName(input.name);
            const mem = await requireMemoryDir(ctx);
            const read = await fs.readText(aiJoinPath(mem.dir, name), 64 << 10);
            return '记忆文件：' + name + '\n\n' + read.text;
        },

        memory_write: async (input: any, ctx: any) => {
            const name = memoryFileName(input.name);
            let content = aiTextOf(input.content);
            if (!content.trim()) throw new Error('记忆内容为空');
            if (content.length > 60 << 10) {
                // 留出提示语的余量：Go 侧按 rune 复核同一上限并拒绝超限内容（不静默截断）
                content = content.slice(0, (60 << 10) - 32) + '\n…（内容过长，已截断到 60KB）';
            }
            const mem = await requireMemoryDir(ctx);
            if (backend.AIEnsureDir) await backend.AIEnsureDir(mem.dir);
            // 走锁 + 原子写通道（批次 E3）：两会话并发写同一份 MEMORY.md 时，
            // 裸 SaveFile 整份替换会丢更新。首参是**记忆目录**（mem.dir），不是工作区根。
            if (!backend.AIMemoryWrite) {
                await backend.SaveFile(aiJoinPath(mem.dir, name), content, 'lf', false, 'utf-8');
            } else {
                await backend.AIMemoryWrite(mem.dir, name, content);
            }
            return '已写入记忆 ' + name + '（' + content.length + ' 字符，' + mem.mode + '）';
        },

        write_worklog: async (input: any, ctx: any) => {
            // AI 工作日志：只写标题 + 一句话摘要，正文与敏感信息一律不落盘（Go 侧再做一次清洗）。
            if (!prefs.worklogEnabled()) {
                throw new Error('工作日志已被用户关闭（设置 → AI → 权限 → AI 工具权限）');
            }
            if (!backend.AIWorklogAppend) throw new Error('当前版本不支持工作日志');
            // 会话根（批次 E：aiProjectRoot 已会话化，内部就是会话根 + 兼容回落）
            const worklogRoot = session.scopeRoot(ctx && ctx.session) || session.projectRoot(ctx && ctx.session);
            if (!worklogRoot) throw new Error('当前没有工作区，无法写工作日志');
            const worklogTitle = aiTextOf(input.title).trim();
            if (!worklogTitle) throw new Error('日志标题为空');
            const worklogDay = await backend.AIWorklogAppend(worklogRoot, worklogTitle, aiTextOf(input.summary).trim());
            return '已记录工作日志：' + worklogDay + '（索引见 .cadt/logs/INDEX.md）';
        },

        notify_send: async (input: any, ctx: any) => {
            const title = aiTextOf(input.title).trim().slice(0, 80);
            if (!title) throw new Error('消息标题为空');
            const body = aiTextOf(input.body).trim().slice(0, 500);
            const toast = input.toast === true;
            if (typeof addMessage !== 'function') throw new Error('当前版本不支持消息中心');
            addMessage({kind: 'ai', title, body, sessionId: ctx.session ? ctx.session.id : ''}, {toast});
            return toast
                ? '消息已弹出并送入状态栏【消息】中心：' + title
                : '消息已送入状态栏【消息】中心：' + title;
        },

        preference_list: async (input: any, ctx: any) => {
            const items = prefs.list() || [];
            if (!items.length) return '用户偏好为空（可用 preference_write 新增）。';
            return '用户偏好（共 ' + items.length + ' 条）：\n' + items.map((pref) =>
                '- [' + pref.id + '] ' + pref.text + (pref.source === 'ai' ? '（AI 记录）' : '')
            ).join('\n');
        },

        preference_write: async (input: any, ctx: any) => {
            const text = aiTextOf(input.text).trim().slice(0, AI_PREF_TEXT_LIMIT);
            if (!text) throw new Error('偏好内容为空');
            const id = aiTextOf(input.id).trim();
            const items = prefs.list() || [];
            let entry: AIPreferenceEntry | null = id ? items.find((pref) => pref.id === id) || null : null;
            if (id && !entry) throw new Error('偏好不存在：' + id + '（先用 preference_list 查看 id）');
            const updating = !!entry;
            if (!entry) {
                const dup = items.find((pref) => pref.text === text);
                if (dup) return '已存在相同偏好 [' + dup.id + ']，无需重复添加。';
                if (items.length >= AI_PREF_LIMIT) {
                    throw new Error('偏好数量已达上限（' + AI_PREF_LIMIT + ' 条），请先删除不用的条目');
                }
                entry = prefs.mutate((list) => {
                    const created: AIPreferenceEntry = {
                        id: aiNowId('pref-'), text, source: 'ai', createdAt: Date.now(), updatedAt: Date.now(),
                    };
                    list.push(created);
                    return created;
                });
            } else {
                entry = prefs.mutate((list) => {
                    const found = list.find((pref) => pref.id === entry!.id) || entry!;
                    found.text = text;
                    found.source = 'ai';
                    found.updatedAt = Date.now();
                    return found;
                });
            }
            return (updating ? '已更新用户偏好 [' : '已记录用户偏好 [') + entry.id + ']：' + entry.text;
        },

        preference_remove: async (input: any, ctx: any) => {
            const id = aiTextOf(input.id).trim();
            const text = aiTextOf(input.text).trim();
            if (!id && !text) throw new Error('请提供偏好 id 或 text');
            const items = prefs.list() || [];
            const index = id
                ? items.findIndex((pref) => pref.id === id)
                : items.findIndex((pref) => pref.text === text);
            if (index < 0) throw new Error('偏好不存在（先用 preference_list 查看）');
            const removed = prefs.mutate((list) => list.splice(index, 1)[0]);
            return '已删除用户偏好：' + (removed ? removed.text : '');
        },

        skill_use: async (input: any, ctx: any) => {
            const name = aiTextOf(input.name).trim();
            if (!name) throw new Error('技能名称为空');
            const all = await skills.list(true, ctx && ctx.session);
            const skill = all.find((item: any) => item.name.toLowerCase() === name.toLowerCase());
            if (!skill) throw new Error('技能不存在：' + name);
            const baseDir = skill.path ? aiPathDir(skill.path) : '';
            // 聊天会话常驻了 inline-visual 的判定与规范（系统提示词的 <visual> 块）：加载技能只给模板与
            // 各图型速查这一层，不与常驻层重复。只认内置技能（用户自建的同名技能照常给全文）。
            if (skill.builtin && skill.name === 'inline-visual' && visualDisabled(ctx?.session)) {
                return '本会话已禁用配图，请使用文字、表格或列表。';
            }
            const resident = skill.builtin === true && skill.name === 'inline-visual' && isChatSession(ctx && ctx.session);
            return '技能：' + skill.name + '（' + skillSourceLabel(skill.source) + '）' +
                (baseDir ? '\n技能目录：' + baseDir : '') +
                (resident ? '\n（判定与规范已常驻在系统提示词的 <visual> 块，这里只给模板与各图型速查）' : '') +
                '\n\n' + (resident ? VISUAL_RULES.onDemand : skill.content) + '\n\n请遵循该技能指令。';
        },

        skill_list: async (input: any, ctx: any) => {
            const all = await skills.list(true, ctx && ctx.session);
            if (!all.length) return '当前没有可用技能。把 SKILL.md 放进技能目录即可（工作区 .cadt/skills、.agents/skills 或应用数据 ai-skills）。';
            const groups = new Map<string, any[]>();
            for (const skill of all) {
                const label = skillSourceLabel(skill.source);
                if (!groups.has(label)) groups.set(label, []);
                groups.get(label)!.push(skill);
            }
            const lines: string[] = [];
            for (const [label, items] of groups) {
                lines.push('【' + label + '】');
                for (const skill of items) {
                    lines.push('- ' + skill.name + '：' + truncateSkillDescription(skill.summary || skill.description) +
                        (skill.disabled ? '（已禁用）' : (skill.hidden ? '（不在 AI 索引）' : '')));
                }
            }
            return '全部技能（' + all.length + ' 个）：\n' + lines.join('\n');
        },

        query_app_action: async (input: any, ctx: any) => {
            // app_control 动作详情查询：只读、不触发任何宿主动作，所有档位与计划模式可用。
            // 传 group 时整域返回（用 appActionDomainText 给全量 detail），否则模糊查询最多 8 条。
            const group = aiTextOf(input.group).trim();
            const validGroups: AppActionGroup[] = ['window', 'settings', 'ai-session', 'group', 'external', 'inspect'];
            if (group && validGroups.indexOf(group as AppActionGroup) < 0) {
                throw new Error('未知域：' + group + '；可选 ' + validGroups.join(' / '));
            }
            const query = aiTextOf(input.query).trim();
            if (group && !query) return appActionDomainText(group as AppActionGroup);
            const hits = queryAppActions(query, group || undefined, aiClampInt(input.limit, 1, 20, 8));
            if (!hits.length) return '没有匹配的动作。换关键词试试，或传 group 浏览整域（' + validGroups.join(' / ') + '）。';
            return hits.map((s) => '【' + s.name + '｜' + s.group + '】' + s.detail).join('\n\n');
        },

        session_history: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session) throw new Error('缺少会话上下文');
            return await session.historyQuery(ctx.session, input);
        },

        session_search: async (input: any, ctx: any) => {
            // 跨会话检索：Go 侧 AISessionSearchScoped 只搜未归档会话，硬预算 100 条 / 3 秒。
            // 结果可能来自别的工作区，渲染时由 formatSessionSearchResult 统一标注。
            const query = aiTextOf(input.query).trim();
            if (!query) throw new Error('搜索内容为空');
            if (!backend.AISessionSearchScoped) throw new Error('当前版本不支持会话检索（请重新构建或更新应用）');
            const limit = aiClampInt(input.limit, 1, 100, 20);
            const brief = input.full !== true;
            // workspace 下推到 Go 检索阶段（别的工作区命中不占 limit）。
            // "current" → 发起会话的根；具体路径 → 归一化 key；省略 → 空串（搜全部）。
            const workspaceRaw = aiTextOf(input.workspace).trim();
            const workspaceKey = workspaceRaw
                ? aiWorkspaceKey(workspaceRaw === 'current' ? (session.scopeRoot(ctx && ctx.session) || '') : workspaceRaw)
                : '';
            const result = await backend.AISessionSearchScoped(query, limit, brief, workspaceKey);
            return formatSessionSearchResult(query, result);
        },

        session_read: async (input: any, ctx: any) => {
            const id = aiTextOf(input.id).trim();
            if (!id) throw new Error('id 不能为空（先用 session_search 或 session_list 取会话 id）');
            if (!backend.AISessionRead) throw new Error('当前版本不支持读取会话日志（请重新构建或更新应用）');
            const raw = await backend.AISessionRead(id);
            if (!raw) {
                return '会话没有可读的日志：' + id + '（可能已被删除，或还没落盘）。先用 session_search 重新找 id。';
            }
            const digestSession = session.byId(id);
            return sessionLogDigest(raw, {
                limit: aiClampInt(input.limit, 1, 50, 20),
                query: aiTextOf(input.query).trim(),
                // 比对基准 = **调用方所在会话**的根（与日志头里的 workspace 比对，跨工作区时
                // 摘要里追加「这是别的工作区的会话」提示）。批次 E：从窗口根改为会话根。
                workspace: session.scopeRoot(ctx && ctx.session),
                group: digestSession ? (digestSession.group || '') : '',
                id,
            });
        },
    };
}
