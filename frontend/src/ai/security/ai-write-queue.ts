// 串行写队列：规则文件是读-改-写，连续变更必须有序；退出预检等待在途写并回报最近一次是否成功。
export function createOrderedWriteQueue() {
    let tail = Promise.resolve();
    let pending = 0;
    let failed = false;
    return {
        enqueue(task: () => any) {
            pending++;
            const next = tail.then(task, task);
            // 忽略原因：队尾只用于串行化链，失败由入队的 next 调用方与 settle 记录。
            tail = next.catch(() => {});
            next.then(
                () => { pending--; failed = false; },
                () => { pending--; failed = true; },
            );
            return next;
        },
        async settle(): Promise<boolean> {
            while (pending > 0) await tail;
            return !failed;
        },
        current: () => tail,
        failed: () => failed,
    };
}
