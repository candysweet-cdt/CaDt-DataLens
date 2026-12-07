// @ts-check
// format-convert.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// ---- 格式互转 + JSON 修复 ----
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {formats} from '../../core/formats.ts';
import {repairJson} from '../../core/json/jsonrepair.ts';

// formats.js 格式驱动的最小面（formats.js 未开检查，推断形状是宽 object）。
type FormatConvertDriver = {
    stringify: (value: unknown) => unknown;
};
// 文档的最小面（编辑器文档）。
type FormatConvertDoc = {
    path?: string;
    name?: string;
    text?: string;
    editor?: FormatConvertEditor | null;
    format?: { id?: string; parse: (text: string) => unknown; stringify: (value: unknown) => unknown; } | null;
};
// 编辑器门面的最小面（editor-groups）。
type FormatConvertEditor = {
    getText: () => string;
    setText: (text: string) => void;
};
type FormatConvertDeps = {
    file?: FormatConvertDoc | null;
    flash: (message: string, isError?: boolean) => void;
    baseNameOf: (path: string) => string;
    backend: import('../../types/backend.d').Backend;
    openPath: (path: string) => Promise<void>;
    // 调用点透传、本文件体不读取：读写文本一律走 deps.file.editor（见 deps.file.editor.getText），
    // 不使用宿主级 editor；保留声明以容忍调用点的对象字面量。
    editor?: any;
};

/** @param  deps */
export function createFormatConvert(deps: FormatConvertDeps) {



const CONVERT_TARGET_LABELS: Record<string, string> = {json: 'JSON', yaml: 'YAML', toml: 'TOML', jsonl: 'JSONL', csv: 'CSV', xml: 'XML'};

const CONVERT_EXT: Record<string, string> = {json: '.json', yaml: '.yaml', toml: '.toml', jsonl: '.jsonl', csv: '.csv', xml: '.xml'};

/** @param  sourceId @returns  */
function convertTargetsFor(sourceId: string): string[] {
    
    const table: Record<string, string[]> = {
        json: ['yaml', 'toml', 'jsonl', 'csv', 'xml'],
        yaml: ['json', 'toml', 'jsonl', 'csv'],
        toml: ['json', 'yaml', 'csv'],
        jsonl: ['json', 'yaml', 'csv'],
        csv: ['json', 'yaml'],
        xml: ['json', 'yaml'],
    };
    // 部分格式（markdown 等）没有 stringify，整体推断形状与驱动面不重叠，经 unknown 双跳转收口
    const allFormats =  ( (formats) as (unknown)) as (Record<string, FormatConvertDriver>);
    return (table[sourceId] || []).filter((tid) => allFormats[tid] && allFormats[tid].stringify);
}

/** @param  targetId */
async function convertCurrentTo(targetId: string) {
    if (!deps.file || !deps.file.editor || !deps.file.format) return;
    const target = ( ( (formats) as (unknown)) as (Record<string, FormatConvertDriver>))[targetId];
    if (!target || !target.stringify) return;
    const text = deps.file.editor.getText();
    let value;
    try {
        value = deps.file.format.parse(text);
    } catch (e) {
        const err =  (e) as (Error);
        deps.flash('当前内容解析失败：' + err.message, true);
        return;
    }
    if (targetId === 'jsonl' && !Array.isArray(value)) value = [value];
    let out;
    try {
        // stringify 产物即落盘文本
        out =  (target.stringify(value)) as (string);
    } catch (e) {
        const err =  (e) as (Error);
        deps.flash('转换失败：' + err.message, true);
        return;
    }
    const base = deps.baseNameOf(deps.file.path || deps.file.name || '未命名');
    const stem = base.replace(/\.[^.]+$/, '') || '转换结果';
    let destPath = '';
    try {
        destPath = await deps.backend.SaveFileDialog(stem + (CONVERT_EXT[targetId] || '.txt'));
    } catch (e) {
        return;
    }
    if (!destPath) return;
    try {
        await deps.backend.SaveFile(destPath, out, '', false, 'utf-8');
    } catch (e) {
        const err =  (e) as (Error);
        deps.flash('保存失败：' + err.message, true);
        return;
    }
    await deps.openPath(destPath);
    deps.flash('已转换为 ' + (CONVERT_TARGET_LABELS[targetId] || targetId) + '：' + deps.baseNameOf(destPath));
}

function convertMenuItems() {
    const id = deps.file && deps.file.format ? deps.file.format.id || '' : '';
    const targets = convertTargetsFor(id);
    if (!targets.length) return [{label: '当前格式不支持转换', disabled: true}];
    return targets.map((tid) => ({
        label: (CONVERT_TARGET_LABELS[tid] || tid) + '（另存为新文件）',
        action: () => convertCurrentTo(tid),
    }));
}

function repairJsonAction() {
    if (!deps.file || !deps.file.editor) return;
    const text = deps.file.editor.getText();
    let invalid = null;
    try {
        JSON.parse(text);
    } catch (e) {
        invalid = e;
    }
    if (!invalid) {
        deps.flash('JSON 本身有效，无需修复');
        return;
    }
    const result = repairJson(text);
    if (!result.ok) {
        const invalidErr =  (invalid) as ({ message?: unknown; });
        deps.flash('无法自动修复（' + (invalidErr.message || '解析失败') + '），请手动处理', true);
        return;
    }
    const fixedText =  (result.text) as (string);
    deps.file.editor.setText(fixedText);
    deps.file.text = fixedText;
    deps.flash('已修复 ' + (result.fixes.length ? '：' + result.fixes.join('、') : ''));
}


    return {convertCurrentTo, convertMenuItems, repairJsonAction};
}
