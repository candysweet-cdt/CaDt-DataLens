// ai-file-probe.ts：读「可能不存在的文件」的统一探测（存在 / 缺失 / 其他错误）。
//
// 三条分支此前没有行为测试，只能靠调用方的 try/catch 约定；抽出来后可以直接构造。
// deps 只收宿主独有的两个能力（读文件、错误文本化），不碰 DOM / 窗口。
export type FileProbeDeps = {
    /** 读文本文件（走宿主的编码 / 大文件策略）。 */
    readText: (path: any, maxChars: any) => Promise<any>;
    /** 把异常转成可读文本。 */
    errText: (e: unknown) => string;
};

/** 缺失类错误：这些文案一律当作「文件不存在」，其余错误原样抛出。 */
const MISSING = /not exist|no such file|cannot find|找不到|不存在/i;

export function createFileProbe(deps: FileProbeDeps) {
    async function readOptionalText(path: any) {
        try {
            const read = await deps.readText(path, null);
            return {exists: true, text: read.text, data: read.data};
        } catch (e) {
            const message = deps.errText(e);
            if (MISSING.test(message)) {
                return {exists: false, text: '', data: null};
            }
            throw e;
        }
    }
    return {readOptionalText};
}
