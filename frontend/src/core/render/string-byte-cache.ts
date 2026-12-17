// An LRU for derived strings. Count the UTF-16 upper bound of retained
// key + value, plus a conservative per-entry charge; never cache an oversize item.
export function createStringByteCache(maxBytes: number) {
    const entries = new Map<string, {value: string; bytes: number}>();
    let retained = 0;

    function remove(key: string) {
        const old = entries.get(key);
        if (!old) return;
        retained -= old.bytes;
        entries.delete(key);
    }

    return {
        get(key: string): string | undefined {
            const entry = entries.get(key);
            if (!entry) return undefined;
            entries.delete(key);
            entries.set(key, entry);
            return entry.value;
        },
        set(key: string, value: string) {
            remove(key);
            const bytes = 128 + 2 * (key.length + value.length);
            if (bytes > maxBytes) return;
            for (const oldest of entries.keys()) {
                if (retained + bytes <= maxBytes) break;
                remove(oldest);
            }
            entries.set(key, {value, bytes});
            retained += bytes;
        },
        deleteWhere(match: (key: string) => boolean) {
            for (const key of entries.keys()) if (match(key)) remove(key);
        },
        clear() {
            entries.clear();
            retained = 0;
        },
    };
}
