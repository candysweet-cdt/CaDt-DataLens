// File-search lane: one actual RPC and one replaceable waiting plan per panel.
// Invalidating a waiting plan never releases the currently running RPC.
export function createLatestFileSearchLane<T>() {
    type Work = {
        run: () => Promise<T>;
        resolve: (value: T | undefined) => void;
        reject: (reason: unknown) => void;
    };
    let active = false;
    let waiting: Work | undefined;
    const discardWaiting = () => {
        waiting?.resolve(undefined);
        waiting = undefined;
    };
    function start(work: Work) {
        active = true;
        void Promise.resolve().then(work.run).then(work.resolve, work.reject).finally(() => {
            active = false;
            const next = waiting;
            waiting = undefined;
            if (next) start(next);
        });
    }
    return {
        discardWaiting,
        enqueue(run: () => Promise<T>) {
            return new Promise<T | undefined>((resolve, reject) => {
                const next: Work = {run, resolve, reject};
                if (!active) start(next);
                else {
                    discardWaiting();
                    waiting = next;
                }
            });
        },
    };
}
