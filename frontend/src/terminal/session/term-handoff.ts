// Join the atomic retained snapshot and owner-routed live chunks. Cursor is measured
// in bytes of the normalized UTF-8 sent by Go, not UTF-16 string.length.
export function handoffOutput(write: (text: string) => void, fault: (message: string) => void,
    limitBytes = 256 * 1024, limitChunks = 2048, gapMs = 2000) {
    const encoder = new TextEncoder();
    const pending = new Map<number, {text: string; end: number}>();
    let cursor: number | undefined, failed = false, buffered = 0;
    let exit: {at: number; show: () => void} | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    function stopWatch() { if (watchdog !== undefined) clearTimeout(watchdog); watchdog = undefined; }
    function watch() {
        const gap = cursor !== undefined && (pending.size > 0 || (exit && exit.at > cursor));
        if (failed || !gap) { stopWatch(); return; }
        if (watchdog === undefined) watchdog = setTimeout(() => abort('等待缺失的终端输出超时'), gapMs);
    }
    function checkExit() {
        if (exit && cursor !== undefined && cursor >= exit.at && !failed) {
            const {show} = exit; exit = undefined; show();
        }
    }
    function abort(message: string) {
        if (failed) return;
        failed = true; stopWatch(); exit = undefined;
        pending.clear();
        buffered = 0;
        fault(message);
    }
    function drain() {
        if (cursor === undefined || failed) return;
        let next;
        while ((next = pending.get(cursor))) {
            pending.delete(cursor);
            buffered -= next.end - cursor;
            cursor = next.end;
            write(next.text);
        }
        checkExit(); watch();
    }
    return {
        push(text: string, end: number) {
            if (failed || !text) return;
            const size = encoder.encode(text).length, begin = end - size;
            if (!Number.isSafeInteger(end) || begin < 0) { abort('输出偏移无效'); return; }
            if (cursor !== undefined && end <= cursor) return;
            if (cursor !== undefined && begin < cursor) { abort('输出片段与快照不一致'); return; }
            if (cursor === begin) { cursor = end; write(text); drain(); return; }
            const prior = pending.get(begin);
            if (prior) {
                if (text !== prior.text) abort('同一偏移收到不同输出');
                return;
            }
            if (buffered + size > limitBytes || pending.size >= limitChunks) { abort('输出交接超出缓冲上限'); return; }
            buffered += size;
            pending.set(begin, {text, end}); watch();
        },
        endAt(at: number, show: () => void) { exit = {at, show}; checkExit(); watch(); },
        dispose() { failed=true; stopWatch(); pending.clear(); exit=undefined; },
        start(text: string, end: number) {
            if (failed || cursor !== undefined) return;
            if (!Number.isSafeInteger(end) || end < encoder.encode(text).length) { abort('终端快照偏移无效'); return; }
            cursor = end;
            for (const [begin, chunk] of pending) {
                if (chunk.end <= cursor) { pending.delete(begin); buffered -= chunk.end - begin; }
                else if (begin < cursor) { abort('快照切断了实时输出'); return; }
            }
            if (text) write(text);
            drain();
        },
    };
}

// One deadline for idle IPC; no polling or repeating timers. A late result cannot remount a removed view.
export function awaitHandoff<T>(start: () => Promise<T>, signal: AbortSignal, timeoutMs = 5000): Promise<T> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(Error('终端交接已取消')); return; }
        const cancel = () => { finish(); reject(Error('终端交接已取消')); };
        const timer = setTimeout(() => { finish(); reject(Error('等待终端交接响应超时')); }, timeoutMs);
        function finish() { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
        signal.addEventListener('abort', cancel, {once:true});
        Promise.resolve().then(() => { if (signal.aborted) throw Error('终端交接已取消'); return start(); })
            .then(value => { finish(); resolve(value); }, err => { finish(); reject(err); });
    });
}
