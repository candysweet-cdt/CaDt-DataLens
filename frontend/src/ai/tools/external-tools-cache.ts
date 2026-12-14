// 每个面板持有自己的外部工具配置。不持有设置写权限，只同步 Go 真源。
// 常规读取共享请求；设置已变更时必须跨过旧请求，且迟到响应不能覆盖新快照。
import {defaultExternalToolsConfig, normalizeExternalToolsConfig} from './ai-external-tools.ts';

type Config = ReturnType<typeof normalizeExternalToolsConfig>;
export type ExternalToolsCacheDeps = {
    read: () => Promise<unknown>;
};

export function createExternalToolsCache(deps: ExternalToolsCacheDeps) {
    let current = defaultExternalToolsConfig();
    let loaded = false;
    let generation = 0;
    let pending: Promise<Config> | undefined;

    async function readLatest(ticket: number) {
        const raw = await deps.read();
        if (ticket === generation) {
            current = normalizeExternalToolsConfig(raw);
            loaded = true;
        }
        return current;
    }

    // 显式写后读必须保留异常，不能把旧默认值误报成写入结果。
    function refreshAfterWrite() {
        const ticket = ++generation;
        loaded = false;
        pending = readLatest(ticket).finally(() => {
            if (ticket === generation) pending = undefined;
        });
        return pending;
    }

    async function load(force = false) {
        if (!force && loaded) return current;
        try {
            return await (!force && pending ? pending : refreshAfterWrite());
        } catch {
            // 初始化或可选接口不可用时沿用最近成功值；下一次读取仍可重试。
            return current;
        }
    }

    return {current: () => current, load, refreshAfterWrite};
}
