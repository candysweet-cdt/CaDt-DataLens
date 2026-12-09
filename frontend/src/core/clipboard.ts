// core/clipboard.js：系统剪贴板工具的统一入口。
//
// ① 文本写入（copyTextToClipboard）：原先三处各写一套：main.js 只走 Go 绑定（backend.CopyText），
//    外部工具页与 app-pages/ui-kit 只走 Web API（navigator.clipboard），失败文案也各不相同。
//    统一口径：**先试 Go 绑定，再退 Web API**。WebView2 里 Web API 在窗口失焦 / 权限受限时会失败，
//    Go 侧（Win32 剪贴板）更可靠；反过来 Go 绑定缺失（老版本 exe、dev/mock 环境）时用 Web API 兜底。
//    两者都失败返回 false，由调用方决定提示（本模块不弹任何 UI）。
// ② 粘贴事件里的文件快照（snapshotPasteFiles）：图片写入走 core/image-clipboard.js，本模块只取。
//
// 文件快照为什么存在：paste 事件的 DataTransfer 只在处理器的**同步阶段**有效。一旦 await 过
// （例如先回读系统剪贴板的文件列表，或等一次弹窗），items 就被清空、getAsFile() 全返回 null——
// 贴图内容（CF_DIB：截图工具 / 网页复制图片）在剪贴板里没有文件列表，只能靠这份快照活到异步流程。
// 所以入口处必须**先** snapshotPasteFiles(data)，再去 await 别的东西。

/**
 * copyTextToClipboard 把文本写入系统剪贴板。
 * @param {string} text 要复制的文本；空串直接返回 false（清空用户剪贴板没有意义）
 * @param {{goCopy?:(text:string)=>Promise<void>|void}} [options] goCopy = Go 侧复制绑定（可选）
 * @returns {Promise<boolean>} true = 已写入
 */
export async function copyTextToClipboard(text: string, options: { goCopy?: (text: string) => Promise<void> | void; } = {}): Promise<boolean> {
    const value = text == null ? '' : String(text);
    if (!value) return false;
    const goCopy = typeof options.goCopy === 'function' ? options.goCopy : null;
    if (goCopy) {
        try {
            await goCopy(value);
            return true;
        } catch (e) {
            // Go 侧不可用（绑定缺失 / IPC 失败）：静默退 Web API，失败原因由最终结果表达
        }
    }
    return writeWithWebApi(value);
}

// writeWithWebApi 走浏览器异步剪贴板；不可用 / 被拒（未聚焦、无权限）返回 false。
/**
 * @param {string} value 要写入的文本（调用方已确保非空）
 * @returns {Promise<boolean>}
 */
async function writeWithWebApi(value: string): Promise<boolean> {
    try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return false;
        await navigator.clipboard.writeText(value);
        return true;
    } catch (e) {
        return false;
    }
}

/** 粘贴数据里的图片 / 视频 File 快照（其它类型与目录一律不收）。 */
export type PastedFiles = { images: File[]; videos: File[] };

/**
 * snapshotPasteFiles 同步取出粘贴数据里的图片 / 视频 File。
 * data 活的 DataTransfer（paste 事件的 clipboardData）；形状不对时返回空快照。
 * 必须在任何 await 之前调用——事件结束后 DataTransfer 里的 items 就空了。
 */
export function snapshotPasteFiles(data: unknown): PastedFiles {
    const out: PastedFiles = {images: [], videos: []};
    const items = (data as DataTransfer | null | undefined)?.items;
    if (!items) return out;
    for (const item of Array.from(items)) {
        if (!item || item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (!file) continue;
        // DataTransferItem.type 与 File.type 在 file 项上同源；两者都空时按非媒体跳过。
        const type = String(item.type || file.type || '');
        if (type.startsWith('image/')) out.images.push(file);
        else if (type.startsWith('video/')) out.videos.push(file);
    }
    return out;
}

/** isPastedFiles 判定一个值是不是 snapshotPasteFiles 的产物（供接收方区分「活 DataTransfer / 快照」）。 */
export function isPastedFiles(value: unknown): value is PastedFiles {
    const v = (value as PastedFiles | null | undefined);
    return !!v && Array.isArray(v.images) && Array.isArray(v.videos);
}
