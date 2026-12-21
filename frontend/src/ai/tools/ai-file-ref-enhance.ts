// ai-file-ref-enhance.ts：把 AI 回复里的文件引用升级成可点击链接（AP-17g 自 ai-panel.js 拆出）——
// 形状判定（parseFileRef，纯函数）→ 解析绝对路径（裸文件名先按已开标签页匹配，其余走
// deps.aiResolveScopePath 工作区相对解析）→ GetPathInfo 校验真实存在（不存在就保持普通 code，
// 零误伤）→ 点击在编辑器打开并跳行（实际动作在 tools/ai-file-refs 的 applyFileRefChip）。
// stat 结果按绝对路径缓存（上限 512）：流式期间每帧重渲染都会重建 code 节点，缓存避免同一路径
// 反复 stat。标记用 dataset.aiRefState 防重复处理（pending / none）。
// deps：getWorkspaceContext（取已开文件做裸名匹配）/ aiResolveScopePath / currentSession / backend.
import {applyFileRefChip, parseFileRef, pickOpenFileMatch} from './ai-file-refs.ts';
// 限定路径（短名::相对路径）的显示名：引用芯片的悬停提示用限定名而不是绝对路径。
import {workspaceMemberLabel} from '../core/ai-workspace-paths.ts';

type FileRef = {path: string} & Record<string, unknown>;

// 限定路径引用的形状：parseFileRef 会把 'api::src/x.json' 当成 URL scheme 拒掉
//（SCHEME_RE 命中 'api:'），这里单独解析——短名合法 + 余下部分按同一套行列后缀规则解析。
const QUALIFIED_ALIAS_RE = /^[\p{L}\p{N}._-]+$/u;

export function parseQualifiedFileRef(raw: unknown): FileRef | null {
    const text = String(raw == null ? '' : raw).trim();
    const sep = text.indexOf('::');
    if (sep <= 0) return null;
    const alias = text.slice(0, sep);
    if (!QUALIFIED_ALIAS_RE.test(alias)) return null;
    const rest = text.slice(sep + 2);
    if (!rest) return null;
    // 行/列后缀沿用 parseFileRef 的同一套规则（:42 / :42:8 / :42-56）
    const parsed = parseFileRef(rest);
    if (!parsed) return null;
    return {path: alias + '::' + parsed.path, line: parsed.line, col: parsed.col, lineEnd: parsed.lineEnd};
}
type RefChipTarget = HTMLElement & {textContent: string | null};
type FileRefBackend = {
    GetPathInfo?: ((path: string) => Promise<{isDir?: boolean} | null | undefined>) | null;
};
type AIFileRefEnhanceDeps = {
    getWorkspaceContext: () => {openFiles?: unknown} | null | undefined;
    aiResolveScopePath: (path: string, session: unknown, purpose?: any) => string;
    currentSession: () => unknown;
    backend: () => FileRefBackend;
    /** 会话作用域根（限定名的反查要用它定位成员快照）。 */
    scopeRootOf?: (session: unknown) => string;
};

/**
 * deps
 */
export function createAIFileRefEnhance(deps: AIFileRefEnhanceDeps) {
    const aiRefStatCache = new Map<string, boolean>();

    /**
     * inline code 节点
     * 解析出的绝对路径
     * 引用形状
     * 文件是否存在（false 时退化成普通 code）
     */
    function markFileRefChip(code: RefChipTarget, abs: string, ref: FileRef, ok: boolean): void {
        if (!ok) {
            code.dataset.aiRefState = 'none';
            return;
        }
        // 上 class / dataset 交给 ai-file-refs（那里刻意不检查 isConnected：重放渲染时
        // 节点还没 append，缓存命中又是同步调用，检查就会把引用永久退化成普通 code）
        applyFileRefChip(code, abs, ref);
        // 附加目录的引用：悬停提示显示限定名（api::src/x.json），绝对路径仍留在 dataset 里
        const label = workspaceMemberLabel(scopeRootOf(), abs);
        if (label && code.dataset) code.dataset.tip = label;
    }

    /**
     * 待扫描的作用域根（一条 AI 回复的渲染容器）
     */
    /** 会话根（限定名反查用）；未注入时退化为空串（反查查不到 → 保留旧显示）。 */
    function scopeRootOf(): string {
        return typeof deps.scopeRootOf === 'function' ? String(deps.scopeRootOf(deps.currentSession()) || '') : '';
    }

    function enhanceAIFileRefs(scopeEl: HTMLElement | null | undefined): void {
        if (!scopeEl) return;
        for (const code of scopeEl.querySelectorAll('code')) {
            if (code.closest('pre')) continue; // 围栏代码块不做文件引用
            const chip = code as RefChipTarget;
            if (chip.dataset.aiRefState) continue;
            // 限定路径（api::src/x.json）不是 URL scheme：parseFileRef 会拒它，这里单独解析
            const ref = (parseFileRef(chip.textContent) as FileRef | null) || parseQualifiedFileRef(chip.textContent);
            if (!ref) continue;
            chip.dataset.aiRefState = 'pending';
            let abs = pickOpenFileMatch(ref, (deps.getWorkspaceContext() || {}).openFiles);
            if (!abs) {
                try {
                    abs = deps.aiResolveScopePath(ref.path, deps.currentSession());
                } catch (e) {
                    // 附加目录的限定路径（api::src/x.json）解析成真实目标后在工作区外：
                    // aiResolveScopePath 会以 outOfWorkspace 抛出并带真实 absPath（读授权链同款契约）。
                    // 引用芯片只是渲染链上的定位展示，随后仍用 GetPathInfo 校验存在性；不能因为越界
                    // 就把已解析的真实目标的点击能力丢掉。
                    const out = e as {outOfWorkspace?: boolean; absPath?: string} | null;
                    if (!out || !out.outOfWorkspace || !out.absPath) {
                        chip.dataset.aiRefState = 'none';
                        continue;
                    }
                    abs = out.absPath;
                }
            }
            const cached = aiRefStatCache.get(abs);
            if (cached !== undefined) {
                markFileRefChip(chip, abs, ref, cached);
                continue;
            }
            const backend = deps.backend();
            if (!backend.GetPathInfo) {
                chip.dataset.aiRefState = 'none';
                continue;
            }
            Promise.resolve(backend.GetPathInfo(abs)).then((info) => {
                const ok = !!(info && !info.isDir);
                if (aiRefStatCache.size > 512) aiRefStatCache.clear();
                aiRefStatCache.set(abs, ok);
                markFileRefChip(chip, abs, ref, ok);
            }).catch(() => {
                // 尽力而为：stat 失败（不存在/越界/虚拟文档）保持普通 code 样式
                if (aiRefStatCache.size > 512) aiRefStatCache.clear();
                aiRefStatCache.set(abs, false);
                chip.dataset.aiRefState = 'none';
            });
        }
    }

    return {enhanceAIFileRefs};
}
