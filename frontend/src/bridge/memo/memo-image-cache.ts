import {createStringByteCache} from '../../core/render/string-byte-cache.ts';

export type MemoImageScope = 'global' | 'workspace';
type ImageContext = Readonly<{scope: MemoImageScope; workspace: string; revision: number}>;

// Bound retained Base64 at the window level, not the number of photos.
// Large photos still render normally; only their cross-render cache is skipped.
const IMAGE_CACHE_BYTES = 4 * 1024 * 1024;

export function createMemoImageCache(deps: {
    workspace: () => string;
    root: (scope: MemoImageScope, workspace: string) => Promise<string>;
    read: (path: string) => Promise<string>;
}, maxBytes = IMAGE_CACHE_BYTES) {
    const cache = createStringByteCache(maxBytes);
    const inflight = new Map<string, Promise<string>>();
    const revisions: Record<MemoImageScope, number> = {global: 0, workspace: 0};

    function capture(scope: MemoImageScope): ImageContext {
        return {scope, workspace: scope === 'workspace' ? deps.workspace() : '', revision: revisions[scope]};
    }
    function current(ctx: ImageContext) {
        return ctx.revision === revisions[ctx.scope]
            && (ctx.scope === 'global' || ctx.workspace === deps.workspace());
    }
    const prefix = (ctx: ImageContext) => JSON.stringify([ctx.scope, ctx.workspace]) + '\n';
    const get = (ctx: ImageContext, rel: string) => current(ctx) ? cache.get(prefix(ctx) + rel) : undefined;

    function dropWhere(match: (key: string) => boolean) {
        cache.deleteWhere(match);
        for (const key of inflight.keys()) if (match(key)) inflight.delete(key);
    }

    function invalidate(scope: MemoImageScope) {
        revisions[scope]++;
        const scopePrefix = JSON.stringify([scope]).slice(0, -1) + ',';
        dropWhere(key => key.startsWith(scopePrefix));
    }

    function prune(ctx: ImageContext, refs: ReadonlySet<string>) {
        const base = prefix(ctx);
        dropWhere(key => key.startsWith(base) && !refs.has(key.slice(base.length)));
    }

    async function read(ctx: ImageContext, rel: string): Promise<string> {
        if (!current(ctx) || (ctx.scope === 'workspace' && !ctx.workspace)) return '';
        const key = prefix(ctx) + rel;
        const hit = cache.get(key);
        if (hit !== undefined) return hit;
        const active = inflight.get(key);
        if (active) return active;
        const request = Promise.resolve().then(async () => {
            const valid = () => current(ctx) && inflight.get(key) === request;
            if (!valid()) return '';
            const root = await deps.root(ctx.scope, ctx.workspace);
            if (!root || !valid()) return '';
            const url = await deps.read(root + '/' + rel);
            if (!valid()) return '';
            if (url) cache.set(key, url);
            return url || '';
        }).finally(() => {
            if (inflight.get(key) === request) inflight.delete(key);
        });
        inflight.set(key, request);
        return request;
    }

    return {capture, current, get, read, prune, invalidate};
}
