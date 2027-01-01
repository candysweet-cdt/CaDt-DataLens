// Native Settings reuses the real settings panels. Never create a second workspace owner.
import {createIconButton} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {PER_WINDOW_LAYOUT_KEYS} from './settings-sync.ts';
import {installSettingsSaveReview, newerGeneration, validSettingsGeneration, type SettingsSaveReviewDeps} from './settings-save-review.ts';
import {settleSettingsForClose, settingsCloseFailureHint, noteSettingsWrite} from '../../core/settings/close-settlement.ts';

type Route = {pane?: string; row?: string; workspace?: string; generation?: string};
export const inSettingsWindow = () => document.body.classList.contains('settings-window');
export function rowTarget(el: HTMLElement | null): string {
    if (!el) return '';
    return el.id || el.querySelector<HTMLElement>('[id]')?.id || '';
}
export function serializeSettingsSnapshot(settings: Record<string, unknown>, stored: string | null, auxiliary: boolean): string {
    if (!auxiliary) return JSON.stringify(settings);
    // An auxiliary window must never write its own editor layout back to the shared slot.
    const saved: unknown = JSON.parse(stored || '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('无效的设置快照');
    const out = {...settings};
    for (const k of PER_WINDOW_LAYOUT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(saved, k)) out[k] = (saved as Record<string, unknown>)[k];
        else delete out[k];
    }
    return JSON.stringify(out);
}

/** A failed shared-storage write must not be broadcast as a committed preference.
 * A later successful retry clears the failure. It never saves another window's layout.
 * remoteEcho：远程合并触发的镜像回写与权威保存内容一致，不计入本页新写（不推进账本）。 */
export function createSnapshotWriter(save: () => void, onError: (message: string) => void,
    remoteEcho?: () => boolean) {
    let failed = false;
    const writer = {
        write(): boolean {
            if (!remoteEcho?.()) noteSettingsWrite();
            try { save(); failed = false; return true; }
            catch (error) { failed = true; onError('设置未保存，可重试：' + String(error)); return false; }
        },
        // 退出预检：未失败即无在途写；失败时只重试当前内存值，不编造成功。
        settle(): boolean { return failed ? writer.write() : true; },
        failed: () => failed,
    };
    return writer;
}

// 快照已成功写入时无需任何等待；上次拒写只能在重试真正成功后解除。
export function settleSnapshotForClose(writer: Pick<ReturnType<typeof createSnapshotWriter>, 'failed' | 'settle'>,
    onRecovered: () => void): boolean {
    const recovering = writer.failed();
    if (!writer.settle()) return false;
    if (recovering) onRecovered();
    return true;
}

type HostDeps = {
    getRoute(): Promise<Route | null>;
    onNavigate(fn: (needsPaint?: boolean) => void): void;
    workspace(value: string): void;
    ownerGeneration?(value: string | undefined): void;
    closeReview?: Pick<SettingsSaveReviewDeps, 'events' | 'vote'>;
    apply(): void;
    open(pane: string): void;
    locate(pane: string, row: HTMLElement): void;
    maximize(): void;
    minimize(): void;
    isMaximised?(): Promise<boolean>;
    /** 状态栏提示的可见出口：设置窗里 #app 被整体隐藏，flash 只写状态栏，用户看不到。 */
    toast?(text: string, isError: boolean): void;
    /** 隐藏复用时，骨架或目标页面已替换上一工作区的画面。 */
    reveal?(): void | Promise<void>;
};

// 控制器恢复绘制后让出一帧。与取路由并行：快路径直接画内容，慢路径先画骨架。
async function revealCachedSettings(d: HostDeps, current: () => boolean) {
    if (typeof globalThis.requestAnimationFrame === 'function') {
        await new Promise<void>(resolve => {
            const finish = () => {
                globalThis.clearTimeout(timeout);
                globalThis.cancelAnimationFrame?.(frame);
                resolve();
            };
            // 隐藏的 WebView2 可能没有帧回调。
            const timeout = globalThis.setTimeout(finish, 80);
            let frame = globalThis.requestAnimationFrame(() => { frame = globalThis.requestAnimationFrame(finish); });
        });
    }
    if (current()) await d.reveal?.();
}
export async function startStandaloneSettings(d: HostDeps): Promise<void> {
    document.body.classList.add('settings-window');
    // flash 只写主窗口状态栏（#st-message 在被隐藏的 #app 里）：把它的变化镜像到可见出口，
    // 否则设置页里的保存失败 / 跳转失败等提示全部静默。
    const status = document.getElementById('st-message');
    if (d.toast && status && typeof MutationObserver !== 'undefined') {
        new MutationObserver(() => {
            const text = status.textContent || '';
            if (text) d.toast!(text, status.classList.contains('error'));
        }).observe(status, {childList: true, characterData: true, subtree: true});
    }
    // Delegate native dragging to Wails, not to the normal in-overlay dialog drag handler.
    let navigating = false;
    let latestGeneration = '';
    function acceptOwnerGeneration(generation: unknown) {
        if (!validSettingsGeneration(generation) ||
            (latestGeneration && !newerGeneration(generation, latestGeneration))) return;
        latestGeneration = generation;
        d.ownerGeneration?.(generation);
    }
    const dlg = document.querySelector<HTMLElement>('#dlg-settings');
    // 初始焦点落在容器而不是导航项：tabindex=-1 让 Tab 仍从窗内起步，又不会点亮导航按钮的焦点环。
    if (dlg) dlg.tabIndex = -1;
    if (d.closeReview && dlg) {
        const priorInert = dlg.inert;
        const closeReview = d.closeReview;
        installSettingsSaveReview({
            ...closeReview,
            freeze: frozen => { dlg.inert = frozen || priorInert; },
            settle: () => settleSettingsForClose(),
            failureHint: () => settingsCloseFailureHint(),
            resumeGeneration: generation => {
                // Use the generation captured by the original Go abort, never a late read
                // of a newly rebound owner. Normal navigation wins.
                if (!navigating) acceptOwnerGeneration(generation);
            },
            notify: text => d.toast?.(text, true),
        });
    }
    const head = dlg?.querySelector<HTMLElement>('.dialog-head');
    if (head) {
        head.dataset.settingsCaption = 'true';
        const close = head.querySelector('button');
        const minButton = createIconButton({
            icon: 'minimize', iconSize: 12, accessibleName: '最小化',
            appearance: 'plain', className: 'settings-caption-action', onClick: d.minimize,
        });
        minButton.title = '最小化';
        const maxButton = createIconButton({
            icon: 'maximize', iconSize: 12, accessibleName: '最大化或还原',
            appearance: 'plain', className: 'settings-caption-action',
            onClick: () => { d.maximize(); globalThis.setTimeout(syncMaxIcon, 100); },
        });
        maxButton.title = '最大化';
        const syncMaxIcon = async () => {
            if (!d.isMaximised) return;
            try {
                const maximised = await d.isMaximised();
                maxButton.innerHTML = iconSvg(maximised ? 'restore' : 'maximize', 12);
                const tip = maximised ? '还原' : '最大化';
                maxButton.dataset.tip = tip;
                maxButton.title = tip;
                maxButton.setAttribute('aria-label', tip);
            } catch (error) {
                console.warn('读取设置窗口最大化状态失败', error);
            }
        };
        head.insertBefore(minButton, close);
        head.insertBefore(maxButton, close);
        head.addEventListener('dblclick', e => {
            if ((e.target as Element | null)?.closest('button')) return;
            d.maximize();
            globalThis.setTimeout(syncMaxIcon, 100);
        });
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('resize', () => { void syncMaxIcon(); });
        }
        void syncMaxIcon();
    }
    // 「窗口置顶」只作用于单个编辑窗口，独立设置窗不展示这一行（编辑窗口可从「窗口」菜单 / 快速切换切换）；
    // index.html 保留原行供编辑窗口内的本地设置回退使用，这里只从独立窗 DOM 摘掉，搜索索引也不会收录。
    document.getElementById('opt-always-on-top')?.closest('.set-row')?.remove();
    // ai-opt-display-mode 由独立 AI 页宿主（ai-settings-pages.ts）统一禁用并提供来源窗跳转，避免双重提示与重复按钮。
    for (const id of ['opt-writing-mode','run-profile-select']) {
        const control = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
        if (!control) continue;
        control.disabled = true;
        const row = control.closest('.set-row');
        if (row && !row.querySelector('.settings-local-hint')) {
            const hint = document.createElement('small'); hint.className = 'settings-local-hint';
            hint.textContent = '此项仅影响当前编辑窗口，请在编辑窗口中切换。';
            row.querySelector('.set-main')?.append(hint);
        }
    }
    let epoch = 0, first = true;
    const navigate = async (needsPaint = false) => {
        const own = ++epoch;
        if (needsPaint) {
            document.documentElement.classList.add('app-booting');
            void revealCachedSettings(d, () => own === epoch).catch(error => console.warn('显示设置窗口失败', error));
        }
        navigating = true;
        d.ownerGeneration?.(undefined);
        const route = await d.getRoute().catch(error => {
            console.warn('读取设置页位置失败，打开通用设置', error);
            return null;
        });
        if (own !== epoch) return;
        d.workspace(route?.workspace || '');
        navigating = false;
        acceptOwnerGeneration(route?.generation);
        const initialRoute = first;
        if (first) {first = false; d.apply();}
        // Never interpolate renderer or CLI input into a CSS selector.
        const pane = Array.from(document.querySelectorAll<HTMLElement>('.snav-item[data-pane], .settings-pane[data-pane]'))
            .some(el => el.dataset.pane === route?.pane) ? route!.pane! : 'general';
        const row = route?.row ? document.getElementById(route.row) : null;
        // locate 本身会打开面板，避免重复构建和刷新同一页。
        const target = row && row.closest<HTMLElement>('.settings-pane')?.dataset.pane === pane ? row : null;
        if (target) d.locate(pane, target);
        else d.open(pane);
        document.documentElement.classList.remove('app-booting');
        const retry = document.querySelector<HTMLAnchorElement>('#settings-start a');
        if (retry) retry.hidden = true;
        if (!target) dlg?.focus({preventScroll:true});
        // 首开加载途中被关闭又重开时，导航事件可能早于订阅。只补发一次，原生侧检查可见性。
        if (initialRoute && !needsPaint && route?.generation && route.generation !== '0') {
            await revealCachedSettings(d, () => own === epoch);
        }
    };
    // Subscribe before consuming the snapshot. A request arriving mid-boot cannot be lost.
    d.onNavigate(needsPaint => { void navigate(needsPaint).catch(error => console.warn('切换设置页失败', error)); });
    await navigate();
}
