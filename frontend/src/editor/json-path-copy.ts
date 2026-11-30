// @ts-check
// json-path-copy.js：光标 → JSONPath 的复制编排（docs/unfinished-plans/json-cursor-path-copy.md）。
//
// 职责：取当前光标（Ace 双视图 / 纯文本 textarea）、判 JSON / JSONL、调 core/jsonpath.js 的
// jsonPathAt、复制 + 提示；另供状态栏常显（带 (docId,行,列) 记忆与 5 MB 上限）。
// 纯编排无 UI 构建；路径记法与 buildJsonLineMap / queryJsonPath 同源，复制即可粘进查询框。
//
// deps 全部 getter 惰性求值（照域模块惯例）：file / currentMode / editor / textArea /
// structureTextForDoc / copyText / flash。

import {jsonPathAt} from '../core/jsonpath.ts';

// 右键 / 快捷键是用户显式动作，单次计算放宽到 16 MB；状态栏逐光标移动走热路径，5 MB 封顶
const ACTION_MAX_CHARS = 16 * 1024 * 1024;
const STATUS_MAX_CHARS = 5 * 1024 * 1024;

/**
 * @param {{
 *   get file(): any,
 *   get currentMode(): string,
 *   get editor(): any,
 *   get textArea(): function,
 *   get structureTextForDoc(): function,
 *   get copyText(): function,
 *   get flash(): function,
 * }} deps
 */
export function createJsonPathCopy(deps: { get file(): any; get currentMode(): string; get editor(): any; get textArea(): Function; get structureTextForDoc(): Function; get copyText(): Function; get flash(): Function; }) {

    /** @param doc 文档对象 */
    function docJsonKind(doc: any): 'json' | 'jsonl' | null {
        const id = doc && doc.format && doc.format.id;
        return id === 'json' || id === 'jsonl' ? id : null;
    }

    /** @returns {{line: number, col: number}|null} 1 基行列；当前视图取不到光标时 null */
    function cursorLineCol() {
        const mode = deps.currentMode;
        if ((mode === 'code' || mode === 'split') && deps.editor && deps.editor.aceEditor) {
            const pos = deps.editor.aceEditor.getCursorPosition();
            return {line: pos.row + 1, col: pos.column + 1};
        }
        if (mode === 'text') {
            const ta = deps.textArea();
            if (!ta) return null;
            const idx = Number(ta.selectionStart) || 0;
            const before = String(ta.value || '').slice(0, idx).split('\n');
            return {line: before.length, col: (before[before.length - 1] || '').length + 1};
        }
        return null;
    }

    /** @returns {boolean} 右键菜单项 / 快捷键的可用判定 */
    function canCopyJsonPath() {
        const doc = deps.file;
        if (!doc || doc.binary || !docJsonKind(doc)) return false;
        const mode = deps.currentMode;
        if (mode !== 'code' && mode !== 'split' && mode !== 'text') return false;
        return !!cursorLineCol();
    }

    /**
     * 复制光标处 JSONPath。成功 / 失败都有 flash 反馈（复制本身走 deps.copyText 的统一链）。
     * @returns {Promise<boolean>}
     */
    async function copyJsonPath() {
        const doc = deps.file;
        const kind = docJsonKind(doc);
        const pos = cursorLineCol();
        if (!doc || !kind || !pos) return false;
        const text = deps.structureTextForDoc(doc);
        if (!text || text.length > ACTION_MAX_CHARS) {
            deps.flash('文件过大，无法计算 JSON 路径', true);
            return false;
        }
        const at = jsonPathAt(text, pos.line, pos.col, {jsonl: kind === 'jsonl'});
        if (!at) {
            deps.flash('光标位置取不到 JSON 路径', true);
            return false;
        }
        // copyText 成功即 flash「已复制…」——label 里带上路径本体，看一眼就知道复制了什么
        const ok = await deps.copyText(at.path, 'JSON 路径 ' + at.path);
        return ok !== false;
    }

    // —— 状态栏常显：≤5 MB 才算（方案 §3.2）；按 (docId, 行, 列, size) 记忆，光标不动不重算 ——
    let memoKey = '';
    let memoValue = '';

    /** @returns {string} 非当前光标的 JSON 路径串；不适用（非 JSON / 超限 / 取不到）返回空串 */
    function statusPathForDoc() {
        const doc = deps.file;
        if (!doc || doc.binary || doc.large) return '';
        const kind = docJsonKind(doc);
        if (!kind) return '';
        // doc.size 是打开时文件大小，纯预筛（避免每 keystroke 都碰编辑器取全文）
        if (Number(doc.size) > STATUS_MAX_CHARS) return '';
        const pos = cursorLineCol();
        if (!pos) return '';
        const text = deps.structureTextForDoc(doc);
        if (!text || text.length > STATUS_MAX_CHARS) return '';
        // memo 键带三采样点内容指纹（审查 P2：同长度编辑 + 光标不动会返回过期路径；
        // O(1) 采样，比全量 hash 便宜，碰撞概率对状态栏展示可忽略）
        const fp = text.length + ':' + (text.charCodeAt(0) | 0) + ':' +
            (text.charCodeAt(text.length >> 1) | 0) + ':' + (text.charCodeAt(text.length - 1) | 0);
        const key = doc.id + ':' + pos.line + ':' + pos.col + ':' + fp;
        if (key !== memoKey) {
            const at = jsonPathAt(text, pos.line, pos.col, {jsonl: kind === 'jsonl'});
            memoValue = at ? at.path : '';
            memoKey = key;
        }
        return memoValue;
    }

    return {canCopyJsonPath, copyJsonPath, statusPathForDoc};
}
