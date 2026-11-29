// @ts-check
// CLI 转换模式：隐藏窗口加载前端格式层，转换完立即退出（--convert）。
// 从 bridge-ui.js 拆出。
import {detectFormat, convertTargetDriver} from '../core/formats.js';
import {parseJson} from '../core/json-safe.ts';

/**
 * formats.js 格式驱动的最小面（formats.js 未开检查，推断形状是宽 object）。
 * @typedef {Object} CliFormatDriver
 * @property {string} [name]
 * @property {(text: string) => unknown} parse
 * @property {(value: unknown) => unknown} stringify
 */
/**
 * @typedef {Object} BridgeCliConvertDeps
 * @property {boolean} hasWails dev 模式为 false（mock 后端没有转换请求）
 * @property {import('../types/backend').Backend} backend
 */

/** @param {BridgeCliConvertDeps} deps */
export function createBridgeCliConvert(deps) {

// ---- CLI 转换模式：隐藏窗口加载前端格式层，转换完立即退出 ----

async function maybeRunConvertJob() {
    if (!deps.hasWails || !deps.backend.GetConvertRequest) return false;
    let raw = '';
    try {
        raw = await deps.backend.GetConvertRequest();
    } catch (e) {
        return false;
    }
    if (!raw) return false;
    const req = parseJson(raw, null);
    if (!req || typeof req !== 'object') return false;
    /** @type {CliFormatDriver | null} */
    let target = null;
    let targetError = '';
    try {
        target = /** @type {CliFormatDriver} */ (convertTargetDriver(req.to));
    } catch (e) {
        const err = /** @type {{message?: unknown} | null | undefined} */ (e);
        targetError = String(err && err.message || e);
    }
    const results = [];
    for (const job of req.jobs || []) {
        try {
            if (targetError) throw new Error(targetError);
            // OpenFile 绑定返回 unknown（FileData 待补），本地收窄到转换用到的最小面
            const data = /** @type {{binary?: boolean, content?: unknown}} */ (await deps.backend.OpenFile(job.input, 'auto'));
            if (!data || data.binary) throw new Error('二进制文件不支持转换');
            const content = String(data.content == null ? '' : data.content);
            const source = /** @type {CliFormatDriver} */ (detectFormat(job.input, content));
            if (typeof source.parse !== 'function' || typeof source.stringify !== 'function') {
                throw new Error('不支持读取该格式：' + (source.name || ''));
            }
            const value = source.parse(content);
            // targetError 分支在循环内已 throw，走到这里 target 必已就位
            const output = (/** @type {CliFormatDriver} */ (target)).stringify(value);
            results.push({
                input: job.input,
                output: job.output || '',
                content: output == null ? '' : String(output),
            });
        } catch (e) {
            const err = /** @type {{message?: unknown} | null | undefined} */ (e);
            results.push({
                input: job.input,
                output: job.output || '',
                error: String(err && err.message || e),
            });
        }
    }
    try {
        await deps.backend.FinishConvert(JSON.stringify({stdout: !!req.stdout, results}));
    } catch (e) {}
    return true;
}


return {maybeRunConvertJob};
}
