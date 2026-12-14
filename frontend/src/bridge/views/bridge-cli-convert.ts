// CLI 转换模式：隐藏窗口加载前端格式层，转换完立即退出（--convert）。
// 从 bridge-ui.js 拆出。
import {detectFormat, convertTargetDriver} from '../../core/formats.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {exactJsonOutput} from './cli-json-numbers.ts';

// formats.js 格式驱动的最小面（formats.js 未开检查，推断形状是宽 object）。
type CliFormatDriver = {
    id: string;
    name?: string;
    parse: (text: string) => unknown;
    stringify: (value: unknown) => unknown;
};
type BridgeCliConvertDeps = {
    hasWails: boolean;
    backend: import('../../types/backend.d').Backend;
};

/** @param {BridgeCliConvertDeps} deps */
export function createBridgeCliConvert(deps: BridgeCliConvertDeps) {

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
    
    let target: CliFormatDriver | null = null;
    let targetError = '';
    try {
        target =  (convertTargetDriver(req.to)) as (CliFormatDriver);
    } catch (e) {
        const err =  (e) as ({ message?: unknown; } | null | undefined);
        targetError = String(err && err.message || e);
    }
    const results = [];
    for (const job of req.jobs || []) {
        try {
            if (targetError) throw new Error(targetError);
            // OpenFile 绑定返回 unknown（FileData 待补），本地收窄到转换用到的最小面
            const data =  (await deps.backend.OpenFile(job.input, 'auto')) as ({ binary?: boolean; content?: unknown; });
            if (!data || data.binary) throw new Error('二进制文件不支持转换');
            const content = String(data.content == null ? '' : data.content);
            const source =  (detectFormat(job.input, content)) as (CliFormatDriver);
            if (typeof source.parse !== 'function' || typeof source.stringify !== 'function') {
                throw new Error('不支持读取该格式：' + (source.name || ''));
            }
            const value = source.parse(content);
            // targetError 分支在循环内已 throw，走到这里 target 必已就位
            const dest = target as CliFormatDriver;
            const output = exactJsonOutput(source.id, dest.id, content, value) ?? dest.stringify(value);
            results.push({
                input: job.input,
                output: job.output || '',
                content: output == null ? '' : String(output),
            });
        } catch (e) {
            const err =  (e) as ({ message?: unknown; } | null | undefined);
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
