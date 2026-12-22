// Window-local ownership of memo export navigation; not the converter itself.
type Direction = 'request' | 'show';

export function createMemoExportCoordinator() {
    const active = new Set<Direction>();

    async function run<T>(direction: Direction, navigate: () => Promise<T>): Promise<T | undefined> {
        if (active.has(direction)) return;
        active.add(direction);
        try {
            return await navigate();
        } finally {
            active.delete(direction);
        }
    }

    return {run};
}
