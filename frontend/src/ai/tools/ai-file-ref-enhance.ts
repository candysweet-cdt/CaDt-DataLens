// ai-file-ref-enhance.ts：把 AI 回复里的文件引用升级成可点击链接（AP-17g 自 ai-panel.js 拆出）——
// 形状判定（parseFileRef，纯函数）→ 解析绝对路径（裸文件名先按已开标签页匹配，其余走
// deps.aiResolveScopePath 工作区相对解析）→ GetPathInfo 校验真实存在（不存在就保持普通 code，
// 零误伤）→ 点击在编辑器打开并跳行（实际动作在 tools/ai-file-refs 的 applyFileRefChip）。
// stat 结果按绝对路径缓存（上限 512）：流式期间每帧重渲染都会重建 code 节点，缓存避免同一路径
// 反复 stat。标记用 dataset.aiRefState 防重复处理（pending / none）。
// deps：getWorkspaceContext（取已开文件做裸名匹配）/ aiResolveScopePath / currentSession / backend.
import {applyFileRefChip, parseFileRef, pickOpenFileMatch} from './ai-file-refs.ts';

type FileRef = {path: string} & Record<string, unknown>;
type RefChipTarget = HTMLElement & {textContent: string | null};
type FileRefBackend = {
    GetPathInfo?: ((path: string) => Promise<{isDir?: boolean} | null | undefined>) | null;
};
type AIFileRefEnhanceDeps = {
    getWorkspaceContext: () => {openFiles?: unknown} | null | undefined;
    aiResolveScopePath: (path: string, session: unknown) => string;
    currentSession: () => unknown;
    backend: () => FileRefBackend;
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
    }

    /**
     * 待扫描的作用域根（一条 AI 回复的渲染容器）
     */
    function enhanceAIFileRefs(scopeEl: HTMLElement | null | undefined): void {
        if (!scopeEl) return;
        for (const code of scopeEl.querySelectorAll('code')) {
            if (code.closest('pre')) continue; // 围栏代码块不做文件引用
            const chip = code as RefChipTarget;
            if (chip.dataset.aiRefState) continue;
            const ref = parseFileRef(chip.textContent) as FileRef | null;
            if (!ref) continue;
            chip.dataset.aiRefState = 'pending';
            let abs = pickOpenFileMatch(ref, (deps.getWorkspaceContext() || {}).openFiles);
            if (!abs) {
                try {
                    abs = deps.aiResolveScopePath(ref.path, deps.currentSession());
                } catch (e) {
                    chip.dataset.aiRefState = 'none';
                    continue;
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
