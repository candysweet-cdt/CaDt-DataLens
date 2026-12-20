import {el} from '../../core/dom.ts';
import {createButton, createModal} from '../../core/ui/public.ts';
import {validWorkspaceAlias, type WorkspaceProfile} from '../../core/workspace/workspace-profile-path.ts';

const title = '查看仓库归属（只读）';
const status = {
    repository: '识别到本地 Git 目录结构',
    linked: '识别到链接工作树结构',
    ordinary: '在已允许范围没发现仓库标记',
    unknown: '未核验',
    offline: '目录不可用，未核验',
} as const;
const relation = {root: '仓库根', within: '位于工作树内', nested: '嵌套工作树'} as const;
type Kind = keyof typeof status;
type Relation = keyof typeof relation;
type Evidence = {kind: Kind; relation?: Relation; group?: string};
type Request = (id: string, revision: number) => Promise<unknown>;
let active: {controller: AbortController; close: () => void} | undefined;
let pendingTransport: Promise<unknown> | undefined;

export function invalidateWorkspaceRepoOwnership() {
    const previous = active;
    active = undefined;
    previous?.controller.abort();
    previous?.close();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function ownKey<T extends object>(obj: T, value: unknown): value is keyof T {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(obj, value);
}

function evidenceFor(profile: WorkspaceProfile, input: unknown): Map<string, Evidence> | undefined {
    const answer = asRecord(input);
    if (!answer || answer.workspaceId !== profile.id || answer.revision !== profile.revision ||
        !Array.isArray(answer.rows) || answer.rows.length > profile.roots.length) return;
    const evidence = new Map<string, Evidence>();
    for (const candidate of answer.rows) {
        const row = asRecord(candidate);
        if (!row || typeof row.rootId !== 'string' || !ownKey(status, row.kind) || evidence.has(row.rootId)) return;
        const root = profile.roots.find(root => root.id === row.rootId);
        if (!root || row.alias !== root.alias || row.primary !== (root.id === profile.major)) return;
        const known = row.kind === 'repository' || row.kind === 'linked';
        const group = known && typeof row.worktreeGroup === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(row.worktreeGroup)
            ? row.worktreeGroup : undefined;
        evidence.set(root.id, {kind: row.kind, relation: known && ownKey(relation, row.relation) ? row.relation : undefined, group});
    }
    return evidence;
}

function renderRows(profile: WorkspaceProfile, evidence: Map<string, Evidence>) {
    const groups = new Map<string, number>();
    for (const info of evidence.values()) {
        if (info.group) groups.set(info.group, (groups.get(info.group) ?? 0) + 1);
    }
    const groupNumbers = new Map<string, number>();
    const list = el('ul', 'workspace-repo-ownership-list');
    profile.roots.forEach((root, index) => {
        const info = evidence.get(root.id);
        const primary = profile.major === root.id;
        const name = root.alias.length <= 100 && validWorkspaceAlias(root.alias)
            ? root.alias : (primary ? '主目录' : '附加目录 ' + (index + 1));
        const description: string[] = [status[info?.kind ?? 'unknown']];
        if (info?.relation) description.push(relation[info.relation]);
        if (info?.group && (groups.get(info.group) ?? 0) > 1) {
            if (!groupNumbers.has(info.group)) groupNumbers.set(info.group, groupNumbers.size + 1);
            description.push('同一工作树 ' + groupNumbers.get(info.group) + '（' + groups.get(info.group) + ' 个登记目录）');
        } else if (info?.kind === 'repository' && info.relation === 'root' && info.group) {
            description.push('独立登记');
        }
        const row = el('li', 'workspace-repo-ownership-row');
        const nameRow = el('div', 'workspace-repo-ownership-name');
        nameRow.append(el('strong', '', name), el('span', '', primary ? '主目录' : '附加目录'));
        row.append(nameRow, el('div', 'workspace-repo-ownership-status', description.join(' · ')));
        list.appendChild(row);
    });
    return list;
}

export function openWorkspaceRepoOwnership(profile: WorkspaceProfile, request: Request, isCurrent: () => boolean, anchor?: HTMLElement) {
    if (active || !isCurrent()) return;
    const controller = new AbortController();
    const message = el('p', '', '正在核验已登记目录…');
    message.setAttribute('role', 'status');
    const content = el('div', 'workspace-repo-ownership');
    content.append(el('p', 'workspace-repo-ownership-intro', '只核验已登记范围，不探测未登记的上级目录，也不执行 Git 操作。'), message);
    const focusOpener = () => queueMicrotask(() => {
        if (!active && isCurrent() && anchor?.isConnected) anchor.focus({preventScroll: true});
    });
    const closeButton = createButton({label: '关闭', onClick: () => { invalidateWorkspaceRepoOwnership(); focusOpener(); }});
    const modal = createModal({
        id: 'workspace-repo-ownership', mask: 'auto', ariaLabel: title, restoreFocus: false,
        initialFocus: closeButton, onClose: () => {
            if (active?.controller === controller) active = undefined;
            controller.abort();
            focusOpener();
        },
    });
    active = {controller, close: () => modal.close()};
    modal.open({title, body: content, footer: [closeButton]});

    function stillCurrent() {
        if (controller.signal.aborted) return false;
        if (isCurrent()) return true;
        invalidateWorkspaceRepoOwnership();
        return false;
    }
    async function inspect() {
        // Wails does not expose an abortable request here. Keep one IPC in flight;
        // a newly clicked view waits and may start only while it is still current.
        if (pendingTransport) {
            message.textContent = '上一次核验尚未结束，可以关闭此窗口。';
            await pendingTransport.catch(() => undefined);
        }
        if (!stillCurrent()) return;
        message.textContent = '正在核验已登记目录…';
        let own: Promise<unknown> | undefined;
        try {
            own = Promise.resolve(request(profile.id, profile.revision));
            pendingTransport = own;
            const raw = await own;
            if (!stillCurrent()) return;
            const evidence = evidenceFor(profile, raw);
            if (!evidence) throw new Error('invalid inspection response');
            message.textContent = '核验完成';
            content.appendChild(renderRows(profile, evidence));
        } catch {
            if (stillCurrent()) message.textContent = '暂未能核验仓库归属。关闭后可重新查看。';
        } finally {
            if (pendingTransport === own) pendingTransport = undefined;
        }
    }
    void inspect();
}
