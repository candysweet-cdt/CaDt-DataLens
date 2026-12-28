// ai-skill-scan.ts：技能扫描（TE-SKILLS 自 ai-panel.js 闭包迁出）。
//
// 三件事：
//   ① 目录解析——工作区 / 工作区·通用 / 应用 / 用户·通用 / 内置，按 rank 决定谁覆盖谁；
//   ② 扫描 + 合并——文件技能与插件斜杠技能并列，同名按 rank → 根序 → 条目序先到先得；
//   ③ 缓存——**按会话根分桶**，TTL 5s、上限 8 格。
//
// 为什么缓存要随扫描一起迁出：缓存键是「会话根」，失效条件是「刚扫完的这批条目」。
// 留在宿主里只能靠调用方记得清，迁进来以后「谁写谁清」都在一个文件里。
// 槽对象身份必须稳定（设置页 getSkillsCache().at = 0 就地失效），所以这里是改字段、
// 不整体替换 Map 里的对象——这一条写进测试。
import {AI_BUILTIN_SKILLS} from '../core/ai-constants.ts';
// C 类纯函数：路径拼接（依赖倒置 R1）。
import {aiJoinPath} from '../core/ai-path.ts';
import {workspaceDataRoot} from '../../core/workspace/workspace-profile-path.ts';
import {workspaceKey as aiWorkspaceKey, normalizePath as aiNormalizePath} from '../session/ai-session-scope.ts';

export type AISkillScanDeps = {
    backend: any;
    /** 配置读取（getConfig 必须活引用：config 会被 reload 整体替换）。 */
    config: {
        get: () => any;
        /** 应用操作总开关（关闭时技能索引隐藏）。 */
        appControlOn: () => boolean;
    };
    /** 会话与作用域根。 */
    session: {
        current: () => any;
        scopeRoot: (session: any) => string;
        projectRoot: (session: any) => string;
    };
    /** 技能目录解析（应用 / 用户主目录 / 内置）。 */
    dirs: {
        app: () => Promise<string>;
        home: () => Promise<string>;
        builtinSkills: () => Promise<string>;
    };
    /** 插件斜杠技能。 */
    pluginSkills: any;
    /** 受限读文本。 */
    readText: (path: string, maxChars?: number) => Promise<any>;
};

export function createAISkillScan(deps: AISkillScanDeps) {
    function parseSkillText(text: any, fallbackName: any) {
        let name = fallbackName;
        let description = '';
        let body = text;
        const metadata: Record<string, string> = {};
        if (text.startsWith('---')) {
            const end = text.indexOf('\n---', 3);
            if (end > 0) {
                const front = text.slice(3, end);
                body = text.slice(end + 4).replace(/^\r?\n/, '');
                let inMetadata = false;
                for (const line of front.split(/\r?\n/)) {
                    if (/^\S/.test(line)) inMetadata = /^metadata:\s*$/.test(line);
                    const field = inMetadata && line.match(/^\s+cadt-(category|summary|tools|dependencies):\s*(.*)$/);
                    if (field) metadata[field[1]] = field[2].trim().replace(/^["']|["']$/g, '');
                    const nameMatch = line.match(/^name:\s*(.*)$/i);
                    const descMatch = line.match(/^description:\s*(.*)$/i);
                    if (nameMatch) name = nameMatch[1].trim().replace(/^["']|["']$/g, '') || name;
                    if (descMatch) description = descMatch[1].trim().replace(/^["']|["']$/g, '');
                }
            }
        }
        if (!description) {
            for (const line of body.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#') || trimmed === '---') continue;
                description = trimmed.slice(0, 80);
                break;
            }
        }
        return {
            name: name || fallbackName, description: description || '（无描述）', content: text,
            category: metadata.category, summary: metadata.summary, dependencies: metadata.dependencies,
            requiredTools: (metadata.tools || '').split(',').map(item => item.trim()).filter(Boolean),
        };
    }

    const AI_SKILL_RANKS = {workspace: 100, workspaceAgents: 200, plugin: 300, app: 400, userAgents: 500, builtin: 600};

    const AI_SKILLS_CACHE_TTL = 5000;
    const AI_SKILLS_CACHE_MAX = 8;
    const skillsCacheByRoot = new Map(); // wsKey -> {at, list}

    function cacheKeyOf(session: any) {
        const root = deps.session.scopeRoot(session || deps.session.current());
        return root ? aiWorkspaceKey(root) : '';
    }

    // 取（必要时建）某会话根对应的缓存槽。槽对象身份稳定，`slot.at = 0` 就是就地失效
    //（设置页 ai-settings-dialog 的 getSkillsCache().at = 0 走这条语义，故不改成整体替换）。
    function skillsCacheSlot(key: any) {
        const hit = skillsCacheByRoot.get(key);
        if (hit) return hit;
        if (skillsCacheByRoot.size >= AI_SKILLS_CACHE_MAX) {
            const oldest = skillsCacheByRoot.keys().next();
            if (oldest && !oldest.done) skillsCacheByRoot.delete(oldest.value);
        }
        const slot = {at: 0, list: []};
        skillsCacheByRoot.set(key, slot);
        return slot;
    }

    async function resolveSkillDirs(sessionOverride: any) {
        const dirs = [];
        const project = deps.session.projectRoot(sessionOverride || deps.session.current());
        if (project) {
            const dataRoot = await workspaceDataRoot(deps.backend, project);
            dirs.push({source: 'workspace', dir: aiNormalizePath(aiJoinPath(dataRoot, 'skills')), rank: AI_SKILL_RANKS.workspace});
            dirs.push({source: 'workspace-agents', dir: aiNormalizePath(aiJoinPath(project, '.agents/skills')), rank: AI_SKILL_RANKS.workspaceAgents});
        }
        const app = aiNormalizePath(await deps.dirs.app());
        if (app) dirs.push({source: 'app', dir: aiNormalizePath(aiJoinPath(app, 'ai-skills')), rank: AI_SKILL_RANKS.app});
        const home = await deps.dirs.home();
        if (home) dirs.push({source: 'user-agents', dir: aiNormalizePath(aiJoinPath(home, '.agents/skills')), rank: AI_SKILL_RANKS.userAgents});
        const builtin = await deps.dirs.builtinSkills();
        if (builtin) dirs.push({source: 'builtin', dir: builtin, rank: AI_SKILL_RANKS.builtin});
        return dirs;
    }

    async function listSkillsRaw(force: any, sessionOverride: any) {
        let forceScan = force === true;
        let session = sessionOverride;
        if (force && typeof force === 'object') {
            session = force;
            forceScan = false;
        }
        const target = session || deps.session.current();
        const cache = skillsCacheSlot(cacheKeyOf(target));
        if (!forceScan && Date.now() - cache.at < AI_SKILLS_CACHE_TTL) return cache.list;
        const candidates = [];
        for (let index = 0; index < AI_BUILTIN_SKILLS.length; index += 1) {
            const builtin = AI_BUILTIN_SKILLS[index];
            // 应用操作关闭时 app-operations 技能一并隐藏（避免模型加载用不到的动作表）
            if (builtin.name === 'app-operations' && !deps.config.appControlOn()) continue;
            candidates.push({
                name: builtin.name,
                description: builtin.description,
                category: builtin.category,
                summary: builtin.summary,
                // 只服务工作的内置技能（workOnly）：聊天面的技能索引不列，透传给组装器判定
                workOnly: (builtin as {workOnly?: boolean}).workOnly === true,
                path: '',
                source: 'builtin',
                content: builtin.content,
                builtin: true,
                rank: AI_SKILL_RANKS.builtin,
                rootOrder: 0,
                localOrder: index,
            });
        }
        let rootOrder = 0;
        for (const root of await resolveSkillDirs(target)) {
            rootOrder += 1;
            let listing;
            try {
                listing = await deps.backend.ReadDir(root.dir, 500);
            } catch (e) {
                continue;
            }
            const entries = ((listing && listing.entries) || [])
                .filter((entry: any) => entry && entry.isDir !== undefined)
                .sort((a: any, b: any) => String(a.name || '').localeCompare(String(b.name || '')));
            let localOrder = 0;
            for (const entry of entries) {
                let path = null;
                let fallback = entry.name;
                if (entry.isDir) {
                    path = aiJoinPath(entry.path, 'SKILL.md');
                    if (!entry.name) fallback = 'skill';
                } else if (String(entry.name || '').toLowerCase().endsWith('.md')) {
                    path = entry.path;
                    fallback = String(entry.name).replace(/\.md$/i, '');
                }
                if (!path) continue;
                let read;
                try {
                    read = await deps.readText(path, 64 << 10);
                } catch (e) {
                    continue;
                }
                const skill = parseSkillText(read.text, fallback);
                candidates.push({
                    ...skill,
                    path,
                    source: root.source,
                    builtin: root.source === 'builtin',
                    rank: root.rank,
                    rootOrder,
                    localOrder,
                });
                localOrder += 1;
            }
        }
        // 插件注册的斜杠技能（plugin/plugin-skills.js）：与文件技能并列合并。
        // content() 惰性求值 + 单点超时在纯模块里做；这里只 catch 整体失败（如模块未注入）。
        if (deps.pluginSkills && typeof deps.pluginSkills.getPluginSkillList === 'function') {
            let pluginSkills = [];
            try {
                pluginSkills = await deps.pluginSkills.getPluginSkillList({
                    plugin: {id: '', name: ''}, // 基座身份由各技能自己带，这里给空壳占位
                    workspace: deps.session.projectRoot(target) || '',
                    sessionId: target && target.id ? target.id : '',
                    origin: 'prompt',
                }) || [];
            } catch (e) {
                pluginSkills = [];
            }
            for (const skill of pluginSkills) {
                candidates.push({
                    ...skill,
                    builtin: false,
                    rootOrder: 0,
                    localOrder: candidates.length,
                });
            }
        }
        // rank 小者优先；同 rank 按根注册顺序，再按根内条目名顺序，先到先得。
        candidates.sort((a, b) => a.rank - b.rank || a.rootOrder - b.rootOrder || a.localOrder - b.localOrder);
        const merged = new Map();
        for (const candidate of candidates) {
            if (!merged.has(candidate.name)) merged.set(candidate.name, candidate);
        }
        const disabled = new Set((deps.config.get().disabledSkills || []).map((name: any) => String(name).toLowerCase()));
        const hidden = new Set((deps.config.get().hiddenSkills || []).map((name: any) => String(name).toLowerCase()));
        const list = [...merged.values()].map((skill) => ({
            ...skill,
            disabled: disabled.has(skill.name.toLowerCase()),
            hidden: hidden.has(skill.name.toLowerCase()),
        })).sort((a, b) => a.name.localeCompare(b.name));
        cache.at = Date.now();
        cache.list = list;
        return list;
    }

    /** 某会话根对应的缓存槽（设置页拿它做 `.at = 0` 就地失效）。 */
    function skillsCacheFor(session: any) {
        return skillsCacheSlot(cacheKeyOf(session || deps.session.current()));
    }

    /**
     * 所有会话根的桶一起丢掉（技能新建 / 启停 / 隐藏 / 换根后由宿主调用），下次访问按需重建。
     *
     * 缓存随扫描迁出本模块后，宿主那句 `skillsCacheByRoot.clear()` 已够不到这张表——
     * 必须由这里提供出口，否则宿主侧是 ReferenceError（排查发现，见
     * docs/reports/ 的检查记录；同类未定义引用靠 tsconfig.ai-panel.json 兜住）。
     */
    function clearSkillsCache() {
        skillsCacheByRoot.clear();
    }

    return {
        listSkillsRaw,
        skillsCacheFor,
        clearSkillsCache,
        parseSkillText,
        skillsCacheSlot,
        cacheKeyOf,
        resolveSkillDirs,
    };
}

/**
 * 技能来源的中文标签（纯映射，无副作用）。
 *
 * 从 ai-panel 闭包下沉（依赖倒置 R1）：它有 10 处消费者——ai-slash、
 * ai-system-context、memory-bundle 都各自经 ctx/deps 拿到同一份 switch，
 * 属典型的「纯逻辑被当成宿主能力传」。
 */
export function skillSourceLabel(source: string): string {
    if (source === 'builtin') return '内置';
    if (source === 'workspace') return '工作区';
    if (source === 'workspace-agents') return '工作区·通用';
    if (source === 'plugin') return '插件';
    if (source === 'user-agents') return '用户·通用';
    return '应用';
}
