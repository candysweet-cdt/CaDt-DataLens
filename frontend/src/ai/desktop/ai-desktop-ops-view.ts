// ai-desktop-ops-view.ts：内容区「桌面控制」标签页的正文渲染。
//
// 标签页由 bridge/views/bridge-desktop-ops-view.ts 建（pane + 容器 + 卸载契约），
// 正文在本模块：按 desktop-ops-model 的分段结果画「时间脊 + 段卡片」，
// 段列表倒序（最近一段在最上面），段内是操作流水，失败行可展开参数与结果。
//
// 刷新策略：桌面操作的消息会持续追加，而 toolRoundUi 的通知只在「面板正看着本会话」时
// 才发（ai-tool-round.ts:147）。标签页开着、用户却在看别的会话时收不到通知，所以这里
// 用 1s 的轻量指纹轮询兜底：只对 role='tool' 且属于桌面工具的消息算指纹，量级是几十条，
// 变化才整段重绘；进行中段的「已持续」每秒就地更新文本，不重建 DOM。
//
// 依赖全部经 deps 注入（面板闭包里的会话表 / 桌面控制域 / 剪贴板），本模块不 import 面板。
import {
    desktopOpsSegments,
    opsClock,
    opsDuration,
    segmentCopyText,
    segmentStatusLabel,
    segmentSummaryText,
    type DesktopOpsCall,
    type DesktopOpsModel,
    type DesktopOpsSegment,
} from './desktop-ops-model.ts';
import {el as domEl} from '../../core/dom.ts';
import {createDesktopCredential, type DesktopCredentialDialog} from './desktop-credential.ts';

type DesktopOpsSessionLike = {
    id?: string;
    title?: string;
    messages?: any[];
    desktopEnabled?: boolean;
    /** 权限档：凭据入口只在 edit 档出现（auto / full 档密码按普通输入处理）。 */
    scope?: string;
};

export type DesktopOpsViewDeps = {
    /** 按 id 取会话真身（消息与启用状态都从这里读）。 */
    sessionById: (id: string) => DesktopOpsSessionLike | null;
    /** 当前查看的会话（胶囊点开时用它的 id）。 */
    currentSession: () => DesktopOpsSessionLike | null;
    /** 退出必须同时释放宿主反馈层。 */
    desktop: {
        enabledOn: (session: any) => boolean;
        activeOn: (session: any) => boolean;
        release: (session: DesktopOpsSessionLike) => {wasActive?: boolean; released?: Promise<boolean>};
        /** 安全提供凭据的端口（面板注入；缺省时不显示入口）。只有 Go 执行器的控制模式下才有归属标识。 */
        credentials?: {
            ownerFor: (session: any) => string | undefined;
            keepSecret: (owner: string, action: string, ref: string, label: string, value: string) => Promise<string[]>;
            /** 会话信箱投递（忙则排到下一轮边界，闲则唤醒一轮）。 */
            notify: (session: DesktopOpsSessionLike, notice: {kind: string; label: string; content: string}) => unknown;
            dialog: DesktopCredentialDialog;
        };
    };
    /** 会话级启用开关（面板的唯一写口；名字避开 set* 前缀，避免被 deps-shape 的渲染回调棘轮误判）。 */
    applyEnabled: (session: any, enabled: boolean) => boolean;
    flash: (text: string, isError?: boolean) => void;
    copyText: (text: string) => void;
    /** 在内容区打开本标签页（bridge 的 openDesktopOpsTab）。 */
    openTab: (spec: {sessionId: string; title?: string}) => any;
    /** 控制模式变化后刷新面板的胶囊 / 跑马灯。 */
    refreshChips: () => void;
    /** 时钟注入（测试可控）。 */
    now?: () => number;
};

type DesktopOpsHost = {
    sessionId: string;
    root: HTMLElement;
    timer: number;
    fingerprint: string;
    /** 用户手动展开 / 收起过的段号（重绘后恢复 open 状态；最新的段默认展开）。 */
    expanded: Set<number>;
    collapsed: Set<number>;
};


export function createAIDesktopOpsView(deps: DesktopOpsViewDeps) {
    const hosts = new Map<HTMLElement, DesktopOpsHost>();
    const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
    const credentialPort = deps.desktop.credentials;
    const credential = credentialPort ? createDesktopCredential({
        dialog: credentialPort.dialog, keepSecret: credentialPort.keepSecret, flash: deps.flash,
    }) : null;
    // 会话 → 最近一次控制轮次的标识。退出控制后归属标识取不到了，靠它把那一轮保管的凭据清单清掉。
    const owners = new Map<string, string>();

    /** 控制模式结束后，这一轮保管的凭据清单不再展示（宿主那边同时已清除）。 */
    function trackOwner(session: DesktopOpsSessionLike, live: boolean): string {
        const id = String(session.id || '');
        const owner = live && credentialPort ? credentialPort.ownerFor(session) || '' : '';
        if (owner) owners.set(id, owner);
        else if (credential && owners.has(id)) {
            credential.forget(owners.get(id));
            owners.delete(id);
        }
        return owner;
    }

    // 指纹只算桌面相关的 tool 消息：整段 messages 太长，而这段的变化全在这里。
    function fingerprintOf(host: DesktopOpsHost, session: DesktopOpsSessionLike | null): string {
        const live = !!(session && deps.desktop.activeOn(session));
        const enabled = !!(session && deps.desktop.enabledOn(session));
        const messages = Array.isArray(session && session.messages) ? session!.messages! : [];
        // 本轮保管的凭据清单与权限档也进指纹：保管 / 撤回、切档之后工具栏要跟着变。
        const owner = session && credentialPort ? (credentialPort.ownerFor(session) || '') : '';
        return (live ? '1' : '0') + (enabled ? '1' : '0') + '|' + String(session?.scope || '') + '|'
            + (owner && credential ? credential.refsOf(owner).join(',') : '') + '|'
            + messages.filter((message) => message && message.role === 'tool'
                && (message.name === 'windows_control_mode' || String(message.name || '').startsWith('mcp__windows__')))
                .map((message) => message.name + ':' + String(message.status || '') + ':' + String(message.content || '').length).join('|');
    }

    function openTabForCurrent(): any {
        const session = deps.currentSession();
        if (!session || !session.id) return null;
        return deps.openTab({sessionId: String(session.id), title: String(session.title || '')});
    }

    // ---------- 头部：状态点 + 标题 + 会话名 + 三个计数 ----------
    function renderSummary(session: DesktopOpsSessionLike, model: DesktopOpsModel): HTMLElement {
        const head = domEl('div', 'do-sum');
        const live = deps.desktop.activeOn(session);
        const title = domEl('div', 'do-sum-top');
        const ping = domEl('span', live ? 'do-ping live' : 'do-ping');
        title.append(ping);
        title.append(domEl('span', 'do-title', '桌面控制'));
        const sub = [session.title ? '会话「' + session.title + '」' : '本会话'];
        if (!deps.desktop.enabledOn(session)) sub.push('未启用');
        title.append(domEl('span', 'do-sub', sub.join(' · ')));
        const kpis = domEl('div', 'do-kpis');
        for (const [value, label, bad] of [
            [String(model.totalSegments), '控制段', false],
            [String(model.totalCalls), '次操作', false],
            [String(model.totalFailed), '失败', model.totalFailed > 0],
        ] as Array<[string, string, boolean]>) {
            const kpi = domEl('div', 'do-kpi');
            kpi.append(domEl('b', bad ? 'bad' : '', value), domEl('span', '', label));
            kpis.append(kpi);
        }
        title.append(kpis);
        head.append(title);
        return head;
    }

    // ---------- 工具栏：说明 + 退出控制 / 关闭桌面控制 ----------
    function renderToolbar(session: DesktopOpsSessionLike): HTMLElement {
        const bar = domEl('div', 'do-toolbar');
        bar.append(domEl('span', 'do-hint', '最新的一段在最上面 · 越往下时间越早'));
        const actions = domEl('div', 'do-actions');
        if (deps.desktop.activeOn(session)) {
            const exitBtn = domEl('button', 'do-btn', '退出控制模式') as HTMLButtonElement;
            exitBtn.type = 'button';
            exitBtn.dataset.tip = '让 AI 交还控制权（会话仍保持启用）';
            exitBtn.addEventListener('click', async () => {
                const result = deps.desktop.release(session);
                deps.refreshChips();
                syncAll();
                if (result.wasActive && await result.released && !deps.desktop.activeOn(session)) deps.flash('已退出控制模式');
            });
            actions.append(exitBtn);
            // 凭据入口只在本轮控制有归属标识时出现（用户自备的桌面服务没有凭据通道）；
            // 并且只在 edit 档出现——auto / full 档不要求密码走凭据通道。
            const owner = trackOwner(session, true);
            if (credential && owner && session.scope === 'edit') {
                const refs = credential.refsOf(owner);
                if (refs.length) actions.append(domEl('span', 'do-badge', '凭据 ' + refs.join('、')));
                const keyBtn = domEl('button', 'do-btn', '安全提供凭据') as HTMLButtonElement;
                keyBtn.type = 'button';
                keyBtn.dataset.tip = '密码只交给执行器写入密码框，AI 只拿到一个引用';
                keyBtn.addEventListener('click', () => credential.open(owner, (text) => credentialPort!.notify(session,
                    {kind: 'desktop-credential', label: '桌面凭据', content: text})));
                actions.append(keyBtn);
            }
        } else {
            trackOwner(session, false);
        }
        if (deps.desktop.enabledOn(session)) {
            const offBtn = domEl('button', 'do-btn danger', '关闭桌面控制') as HTMLButtonElement;
            offBtn.type = 'button';
            offBtn.dataset.tip = '关闭本会话的桌面控制：退出控制模式并收回授权';
            offBtn.addEventListener('click', () => {
                deps.applyEnabled(session, false);
                deps.refreshChips();
                syncAll();
            });
            actions.append(offBtn);
        } else if (!deps.desktop.activeOn(session)) {
            const onBtn = domEl('button', 'do-btn', '开启桌面控制') as HTMLButtonElement;
            onBtn.type = 'button';
            onBtn.addEventListener('click', () => {
                deps.applyEnabled(session, true);
                deps.refreshChips();
                syncAll();
            });
            actions.append(onBtn);
        }
        bar.append(actions);
        return bar;
    }

    // ---------- 一条操作 ----------
    function renderCall(call: DesktopOpsCall): HTMLElement {
        const wrap = domEl('div', 'do-call' + (call.status === 'error' ? ' bad' : ''));
        const row = domEl('div', 'do-row');
        row.append(domEl('span', 'do-tm', opsClock(call.ts)));
        const action = domEl('span', 'do-act');
        action.append(domEl('i', 'do-dot ' + call.status));
        action.append(document.createTextNode(call.action));
        row.append(action);
        row.append(domEl('span', 'do-arg', call.detail || '（无参数）'));
        const statusText = call.status === 'error' ? '失败' : (call.status === 'running' ? '执行中' : '完成');
        row.append(domEl('span', 'do-st ' + call.status, statusText));
        wrap.append(row);
        const more = domEl('details', 'do-more') as HTMLDetailsElement;
        more.append(domEl('summary', '', call.status === 'error' ? '参数与结果' : '详情'));
        const body = domEl('div', 'do-kv');
        if (call.rawArgs) {
            body.append(domEl('div', 'do-kv-k', '参数'));
            const pre = domEl('pre', 'do-pre', call.rawArgs);
            body.append(pre);
        }
        if (call.result) {
            body.append(domEl('div', 'do-kv-k', '结果'));
            body.append(domEl('pre', 'do-pre', call.result));
        }
        if (!call.rawArgs && !call.result) body.append(domEl('div', 'do-kv-k', '没有参数与结果可展开'));
        more.append(body);
        wrap.append(more);
        return wrap;
    }

    // ---------- 一个段 ----------
    function renderSegment(host: DesktopOpsHost, session: DesktopOpsSessionLike, segment: DesktopOpsSegment, defaultOpen: boolean): HTMLElement {
        const entry = domEl('div', 'do-entry');
        entry.append(domEl('span', segment.live ? 'do-node live' : 'do-node'));
        const card = domEl('div', 'do-seg' + (segment.live ? ' live' : ''));
        const collapsible = !segment.live;
        const details = collapsible ? (domEl('details', 'do-seg-box') as HTMLDetailsElement) : null;
        if (details && (host.expanded.has(segment.seq) || (defaultOpen && !host.collapsed.has(segment.seq)))) details.open = true;

        const head = domEl('div', 'do-seg-h');
        const mid = domEl('div', 'do-seg-mid');
        const line1 = domEl('div', 'do-l1');
        line1.append(domEl('span', 'do-no' + (segment.live ? ' live' : ''), '第 ' + segment.seq + ' 段'));
        const span = domEl('span', 'do-span', opsClock(segment.startedAt) + ' → ' + (segment.live ? '现在' : (segment.endedAt ? opsClock(segment.endedAt) : '—')));
        line1.append(span);
        const dur = domEl('span', 'do-dur' + (segment.live ? ' live' : ''), opsDuration(segment.startedAt, segment.endedAt || now()));
        if (segment.live) dur.dataset.live = '1';
        dur.dataset.started = String(segment.startedAt);
        line1.append(dur);
        line1.append(domEl('span', 'do-badge' + (segment.live ? ' live' : ''), segmentStatusLabel(segment)));
        mid.append(line1);
        const line2Text = (segment.reason ? '进入原因：' + segment.reason + ' · ' : '') + segmentSummaryText(segment);
        mid.append(domEl('div', 'do-l2', line2Text));
        head.append(mid);

        const copy = domEl('button', 'do-copy', '复制本段') as HTMLButtonElement;
        copy.type = 'button';
        copy.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            deps.copyText(segmentCopyText(segment));
            deps.flash('已复制第 ' + segment.seq + ' 段的操作记录');
        });
        head.append(copy);

        if (details) {
            const summary = domEl('summary', 'do-seg-sum');
            summary.append(head);
            details.append(summary);
            details.addEventListener('toggle', () => {
                if (details.open) { host.expanded.add(segment.seq); host.collapsed.delete(segment.seq); }
                else { host.expanded.delete(segment.seq); host.collapsed.add(segment.seq); }
            });
            card.append(details);
        } else {
            card.append(head);
        }

        const table = domEl('div', 'do-tbl');
        if (!segment.calls.length) {
            table.append(domEl('div', 'do-empty-row', '这一段没有工具调用（进入后直接退出）。'));
        } else {
            for (const call of segment.calls) table.append(renderCall(call));
        }
        card.append(table);
        entry.append(card);
        return entry;
    }

    function renderEmpty(session: DesktopOpsSessionLike): HTMLElement {
        const box = domEl('div', 'do-empty');
        box.append(domEl('div', 'do-empty-t', '这个会话还没有桌面控制记录'));
        box.append(domEl('div', 'do-empty-s', deps.desktop.enabledOn(session)
            ? 'AI 调用 windows_control_mode 进入控制模式后，这里的每一步操作都会按段记下来。'
            : '开启桌面控制后，AI 每次进入控制模式都会在这里留下一段操作记录。'));
        return box;
    }

    // ---------- 整页 ----------
    function render(host: DesktopOpsHost): void {
        if (!host.root.isConnected) return;
        const session = deps.sessionById(host.sessionId);
        host.fingerprint = fingerprintOf(host, session);
        host.root.replaceChildren();
        if (!session) {
            host.root.append(domEl('div', 'do-empty', '标签页对应的会话已不存在（可能已删除）。'));
            return;
        }
        const model = desktopOpsSegments(session.messages || [], {live: deps.desktop.activeOn(session)});
        const shell = domEl('div', 'do-shell');
        shell.append(renderSummary(session, model));
        shell.append(renderToolbar(session));
        const segs = domEl('div', 'do-segs');
        if (!model.segments.length) {
            segs.append(renderEmpty(session));
        } else {
            model.segments.forEach((segment, index) => {
                // 最新的段（index 0）默认展开；更早的段默认折叠成一行摘要
                segs.append(renderSegment(host, session, segment, index === 0));
                // 段间空隙：倒序列表里，下面一段是更早的；空闲量按「下一段的结束 → 本段开始」算
                const older = model.segments[index + 1];
                if (older) {
                    const gapStart = older.endedAt || older.startedAt;
                    const gap = segment.startedAt - gapStart;
                    if (gap > 60 * 1000) segs.append(domEl('div', 'do-gap', '空闲 ' + opsDuration(gapStart, segment.startedAt)));
                }
            });
        }
        shell.append(segs);
        host.root.append(shell);
    }

    // 进行中段的「已持续」每秒就地更新，不重建 DOM。
    function tick(host: DesktopOpsHost): void {
        if (!host.root.isConnected) return;
        const session = deps.sessionById(host.sessionId);
        const next = fingerprintOf(host, session);
        if (next !== host.fingerprint) {
            render(host);
            return;
        }
        const live = host.root.querySelectorAll('.do-dur[data-live="1"]');
        live.forEach((node) => {
            const started = Number((node as HTMLElement).dataset.started) || 0;
            node.textContent = opsDuration(started, now());
        });
    }

    function mount(root: HTMLElement, spec: any): boolean {
        if (!root) return false;
        const sessionId = String((spec && spec.sessionId) || '').trim();
        if (!sessionId) return false;
        unmount(root);
        const host: DesktopOpsHost = {sessionId, root, timer: 0, fingerprint: '', expanded: new Set(), collapsed: new Set()};
        hosts.set(root, host);
        render(host);
        host.timer = window.setInterval(() => tick(host), 1000);
        return true;
    }

    function unmount(root: HTMLElement): void {
        const host = hosts.get(root);
        if (!host) return;
        if (host.timer) window.clearInterval(host.timer);
        hosts.delete(root);
    }

    function syncAll(): void {
        for (const host of hosts.values()) render(host);
    }

    // 面板 bridge* 方法的薄转发表（主文件只展开这一行）
    const bridgeMethods = {
        bridgeMountDesktopOps: (root: HTMLElement, spec: any) => mount(root, spec),
        bridgeUnmountDesktopOps: (root: HTMLElement) => unmount(root),
    };

    return {bridgeMethods, openTabForCurrent, syncAll, mount, unmount};
}
