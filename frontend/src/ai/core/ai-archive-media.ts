// 归档媒体读取能力只跟随内存对象，不进入 JSONL 或跨会话复制。
// 预览、导出和日志共用在途请求，失败可再次读取。
export const archiveMediaReaders = new WeakMap<object, () => Promise<void>>();

export function registerArchiveMedia(item: {data?: string}, read: () => Promise<void>) {
    let pending: Promise<void> | undefined;
    archiveMediaReaders.set(item, () => {
        if (item.data) return Promise.resolve();
        return pending ??= read().finally(() => { pending = undefined; });
    });
}
