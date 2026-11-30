// @ts-check
// nav-history.js：光标导航历史（docs/unfinished-plans/cursor-nav-history.md）。
//
// 双栈语义（对齐 JetBrains Ctrl+Alt+←/→）：
//   · 「跳转」发生时，跳转前位置入 back 栈、forward 栈清空；
//   · Alt+←（back）把当前位置压 forward、弹 back 栈顶跳过去；Alt+→ 反向；
//   · 经历史导航产生的移动（navigating 标志）不再入栈，防回环；
//   · 光标停留 ≥2 秒也记一个可返回锚点（dwell）——dwell 不清 forward 栈（不是跳转）；
//   · 栈条目 {docId, path, line, col}：doc 关了按 path 重开（deps.jumpTo 内部处理），重开失败跳过；
//   · 容量 100，连续同位置去重；不持久化（重启从零开始是合理语义）。
//
// 漏斗埋点约定：跳转函数开头 `const from = nav.captureOrigin()`，落点 `nav.recordJump(from, target)`。
// 早退路径（doc 缺失等）天然不记录，无悬挂状态。
//
// deps：{getCurrent(): {docId, path, line, col}|null, jumpTo(entry): void|Promise<void>,
//        dwellMs?: number}，getter 惰性；dwellMs 仅供测试注入，生产默认 2000。

const CAPACITY = 100;
const DWELL_MS = 2000;

/**
 * @param {{
 *   get getCurrent(): function,
 *   get jumpTo(): function,
 *   dwellMs?: number,
 * }} deps
 */
export function createNavHistory(deps: { get getCurrent(): Function; get jumpTo(): Function; dwellMs?: number; }) {
    
    const backStack: Array<{ docId: number; path: string; line: number; col: number; }> = [];
    
    const forwardStack: Array<{ docId: number; path: string; line: number; col: number; }> = [];
    const dwellMs = Number(deps && deps.dwellMs) > 0 ? Number(deps.dwellMs) : DWELL_MS;
    let navigating = false;
    let dwellTimer = 0;

    /** @param {{docId: number, path: string, line: number, col: number}|null} a @param {any} b */
    function sameSpot(a: { docId: number; path: string; line: number; col: number; } | null, b: any) {
        return !!a && !!b && a.docId === b.docId && a.line === b.line && a.col === b.col;
    }

    /**
     * 入 back 栈（去重连续同位 + 容量裁剪）；clearForward 时连 forward 一起清（真跳转语义）。
     * @param {{docId: number, path: string, line: number, col: number}|null} entry
     * @param {boolean} clearForward
     */
    function pushAnchor(entry: { docId: number; path: string; line: number; col: number; } | null, clearForward: boolean) {
        if (!entry) return;
        if (backStack.length && sameSpot(backStack[backStack.length - 1], entry)) {
            if (clearForward) forwardStack.length = 0;
            return;
        }
        backStack.push(entry);
        if (backStack.length > CAPACITY) backStack.shift();
        if (clearForward) forwardStack.length = 0;
    }

    /**
     * 漏斗开头调：快照当前光标（跳转来源）。
     * @returns {{docId: number, path: string, line: number, col: number}|null}
     */
    function captureOrigin() {
        try {
            return deps.getCurrent() || null;
        } catch (e) {
            return null;
        }
    }

    /**
     * 漏斗落点调：来源入栈。历史导航（navigating）期间短路；from 缺失 / 与目标同位不记。
     * @param {{docId: number, path: string, line: number, col: number}|null} from
     * @param {{docId: number, path: string, line: number, col: number}|null} to
     */
    function recordJump(from: { docId: number; path: string; line: number; col: number; } | null, to: { docId: number; path: string; line: number; col: number; } | null) {
        if (navigating || !from) return;
        if (sameSpot(from, to)) return; // 原地跳转不记
        pushAnchor(from, true);
        void to; // to 目前只参与去重口径；保留参数给将来「跳转目标列表」用
    }

    /**
     * 光标活动：重排 2s 停留锚点。打字 / 移动的密集变化只留最后一个。
     */
    function noteCursorActivity() {
        if (dwellTimer) clearTimeout(dwellTimer);
        const current = (() => {
            try {
                return deps.getCurrent() || null;
            } catch (e) {
                return null;
            }
        })();
        dwellTimer = setTimeout(() => {
            dwellTimer = 0;
            // dwell 是「在这里待过」的锚点：入 back 栈但不清 forward（不是跳转）
            pushAnchor(current, false);
        }, dwellMs);
    }

    /**
     * 弹栈跳转的公共体：跳过与当前位置相同的条目；jumpTo 失败（doc 重开失败等）跳过该条
     * 继续翻更早的；成功时把跳转前位置记入另一侧栈。
     * @param {Array<{docId: number, path: string, line: number, col: number}>} stack 源栈
     * @param {'back'|'forward'} dir 方向：back 成功后位置进 forward，反之进 back
     * @returns {Promise<boolean>}
     */
    async function popAndJump(stack: Array<{ docId: number; path: string; line: number; col: number; }>, dir: 'back' | 'forward'): Promise<boolean> {
        if (navigating) return false;
        while (stack.length) {
            const current = captureOrigin();
            const entry = stack.pop() || null;
            if (sameSpot(entry, current)) continue;
            navigating = true;
            let ok = false;
            try {
                ok = await deps.jumpTo(entry) !== false;
            } catch (e) {
                ok = false; // 重开失败等：跳过本条，继续翻更早的
            } finally {
                navigating = false;
            }
            if (!ok) continue;
            if (current) {
                if (dir === 'back') {
                    forwardStack.push(current);
                    if (forwardStack.length > CAPACITY) forwardStack.shift();
                } else {
                    pushAnchor(current, false); // 前进也是一次移动：留返回锚（不清 forward）
                }
            }
            return true;
        }
        return false;
    }

    /** @returns {Promise<boolean>} 是否发起了返回（栈空 / 导航中返回 false） */
    async function back() {
        return popAndJump(backStack, 'back');
    }

    /** @returns {Promise<boolean>} 是否发起了前进 */
    async function forward() {
        return popAndJump(forwardStack, 'forward');
    }

    function canBack() {
        return backStack.length > 0;
    }

    function canForward() {
        return forwardStack.length > 0;
    }

    /**
     * 最近到最早排列的 back 栈条目（命令面板 / 未来面板用）。
     * @param {number} [limit]
     */
    function list(limit: number = 20) {
        return backStack.slice(-Math.max(1, limit)).reverse().slice();
    }

    function dispose() {
        if (dwellTimer) {
            clearTimeout(dwellTimer);
            dwellTimer = 0;
        }
        backStack.length = 0;
        forwardStack.length = 0;
    }

    return {captureOrigin, recordJump, noteCursorActivity, back, forward, canBack, canForward, list, dispose};
}
