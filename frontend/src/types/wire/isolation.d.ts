// Wire contract for the repository-independent snapshot provider.
export type SnapshotInfo = {
    provider: 'snapshot'; name: string; path: string; baseRef: string;
    excluded: number; copied: number;
};
export type SnapshotFile = {
    relPath: string; kind: 'add' | 'modify' | 'delete'; status: string;
    reason?: string; detail?: string; added: number; removed: number;
};
export type SnapshotPreview = {
    provider: 'snapshot'; planId: string; root: string; summary: string;
    files: SnapshotFile[]; added: number; removed: number;
};
export type SnapshotResult = {mode: string; applied: number; skipped: number;
    files: SnapshotFile[]; added: number; removed: number};
