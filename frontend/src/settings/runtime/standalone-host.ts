// Native Settings reuses the real settings panels. Never create a second workspace owner.
import {createMarkerButton} from '../../core/ui/public.ts';
import {PER_WINDOW_LAYOUT_KEYS} from './settings-sync.ts';

type Route = {pane?: string; row?: string; workspace?: string};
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

type HostDeps = {
    getRoute(): Promise<Route | null>;
    onNavigate(fn: () => void): void;
    workspace(value: string): void;
    apply(): void;
    open(pane: string): void;
    locate(pane: string, row: HTMLElement): void;
    maximize(): void;
    minimize(): void;
};
export async function startStandaloneSettings(d: HostDeps): Promise<void> {
    document.body.classList.add('settings-window');
    // Delegate native dragging to Wails, not to the normal in-overlay dialog drag handler.
    const dlg = document.querySelector<HTMLElement>('#dlg-settings');
    const head = dlg?.querySelector<HTMLElement>('.dialog-head');
    if (head) {
        head.dataset.settingsCaption = 'true';
        head.addEventListener('dblclick', e => { if (!(e.target as Element)?.closest('button')) d.maximize(); });
        const close = head.querySelector('button');
        for (const [label, glyph, run] of [
            ['最小化','min', d.minimize], ['最大化或还原','max', d.maximize],
        ] as const) {
            const button = createMarkerButton({className: 'settings-caption-action', accessibleName: label, onClick: run});
            button.dataset.glyph = glyph;
            button.title = label;
            head.insertBefore(button, close);
        }
    }
    for (const id of ['opt-always-on-top','opt-writing-mode','ai-opt-display-mode','run-profile-select']) {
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
    const navigate = async () => {
        const own = ++epoch;
        const route = await d.getRoute().catch(error => {
            console.warn('读取设置页位置失败，打开通用设置', error);
            return null;
        });
        if (own !== epoch) return;
        d.workspace(route?.workspace || '');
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
        if (!target) dlg?.querySelector<HTMLElement>('.snav-item.active')?.focus({preventScroll:true});
    };
    // Subscribe before consuming the snapshot. A request arriving mid-boot cannot be lost.
    d.onNavigate(() => { void navigate().catch(error => console.warn('切换设置页失败', error)); });
    await navigate();
}
