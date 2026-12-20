// A full, bounded watch set belongs to one mounted tree. The window event
// bridge filters owner before forwarding a notification to this controller.
import type {WorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';

export type MemberWatchSubscription = {ref: WorkspaceReference; revision: number; token: string};
export type MemberWatchPort = (epoch: number, subscriptions: MemberWatchSubscription[]) => Promise<readonly string[]>;

type Target = Omit<MemberWatchSubscription, 'token'> & {
    refresh(): void;
    active(): boolean;
};

const MAX_WATCHED = 12;
// Tokens disambiguate render lifetimes as well as two per-window controllers.
const mintPrefix = () => globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
type Snapshot = {
    epoch: number;
    byToken: Map<string, Target>;
    retired: Set<string>;
    early: Set<string>;
    accepted?: Set<string>;
};

type Notice = {kind: 'workspace-member-directory'; owner: string; epoch: number; token: string; live: boolean};
function isNotice(value: unknown): value is Notice {
    if (!value || typeof value !== 'object') return false;
    const event = value as Partial<Notice>;
    return event.kind === 'workspace-member-directory' && typeof event.owner === 'string' && !!event.owner &&
        Number.isSafeInteger(event.epoch) && typeof event.token === 'string' && typeof event.live === 'boolean';
}

export function createWorkspaceMemberWatches(send?: MemberWatchPort) {
    const prefix = mintPrefix();
    let seq = 0;
    let tokens = new Map<Target, string>();
    let current: Snapshot = {epoch: 0, byToken: new Map(), retired: new Set(), early: new Set(), accepted: new Set()};

    function sync(open: Iterable<Target>, retry?: Target): void {
        if (!send) return;
        const next = new Map<Target, string>();
        for (const branch of open) {
            if (!branch.active()) continue;
            next.set(branch, tokens.get(branch) ?? ('wm-' + prefix + '-' + ++seq));
            if (next.size === MAX_WATCHED) break;
        }
        const retryToken = retry ? next.get(retry) : undefined;
        const retryNeeded = retryToken && current.accepted && !current.accepted.has(retryToken);
        if (!retryNeeded && tokens.size === next.size && Array.from(next.keys()).every(key => tokens.has(key))) return;
        tokens = next;
        const snapshot: Snapshot = {
            epoch: current.epoch + 1,
            byToken: new Map(Array.from(next, ([target, token]) => [token, target])),
            retired: new Set(),
            early: new Set(),
        };
        current = snapshot;
        const batch = Array.from(snapshot.byToken, ([token, {ref, revision}]) => ({ref: {...ref}, revision, token}));
        void acknowledge();
        async function acknowledge() {
            try {
                const accepted = await send!(snapshot.epoch, batch);
                if (current !== snapshot) return;
                snapshot.accepted = new Set(Array.isArray(accepted) ? accepted.filter(token =>
                    snapshot.byToken.has(token) && !snapshot.retired.has(token)) : []);
                for (const token of snapshot.early) {
                    const branch = snapshot.byToken.get(token);
                    if (snapshot.accepted.has(token) && branch?.active()) branch.refresh();
                }
            } catch {
                // A rejected batch is not retried repeatedly. The existing
                // refresh control still works and may retry this branch.
                if (current === snapshot) snapshot.accepted = new Set();
            } finally {
                snapshot.early.clear();
            }
        }
    }

    function notice(payload: unknown): void {
        if (!isNotice(payload) || payload.epoch !== current.epoch) return;
        const {token} = payload;
        const target = current.byToken.get(token);
        if (!target || !target.active() || current.retired.has(token)) return;
        if (!payload.live) {
            current.retired.add(token);
            current.accepted?.delete(token);
            current.early.delete(token);
        } else if (!current.accepted) current.early.add(token);
        else if (current.accepted.has(token)) target.refresh();
    }

    return {sync, notice};
}
