// Wire scope: only fixed product destinations. Keep this allowlist aligned with window_aux.go.
import {APP_PAGES} from '../../core/app-pages.ts';
import {ownerControlPage} from './settings-owner-controls.ts';
import {pathKey} from '../../core/event-scope.ts';

export const SETTINGS_DIAGNOSTIC_LANGUAGES = Object.freeze([
    'py', 'js', 'ts', 'go', 'cdt', 'java', 'c', 'cpp', 'rs', 'php', 'rb', 'lua', 'bat', 'ps1', 'sh',
] as const);
type Diagnostic = typeof SETTINGS_DIAGNOSTIC_LANGUAGES[number];
type SettingsOwnerView = Readonly<{
    page: string;
    diagnostic?: Diagnostic;
    market?: '' | 'offline-voice-input' | 'onnx' | 'dataset';
    voice?: 'mcp' | 'caps';
    gen?: boolean;
}>;

export function settingsOwnerView(key: unknown): SettingsOwnerView | null {
    if (ownerControlPage(key)) return {page: key as string};
    const diagnostic = SETTINGS_DIAGNOSTIC_LANGUAGES.find(ext => key === 'run-selftest-' + ext);
    if (diagnostic) return {page: 'run-diagnostic', diagnostic};
    switch (key) {
        case 'plugins-market': return {page: 'plugins', market: ''};
        case 'plugins-market-offline-voice-input': return {page: 'plugins', market: 'offline-voice-input'};
        case 'plugins-market-onnx': return {page: 'plugins', market: 'onnx'};
        case 'plugins-market-dataset': return {page: 'plugins', market: 'dataset'};
        case 'external-tools-voice-mcp': return {page: 'external-tools', voice: 'mcp'};
        case 'external-tools-voice-caps': return {page: 'external-tools', voice: 'caps'};
        case 'external-tools-gen-models': return {page: 'external-tools', gen: true};
        case 'onboarding': return {page: 'onboarding'};
        case 'memory-manager': return {page: 'memory-manager'};
        case 'classifier-manager': return {page: 'classifier-manager'};
        case 'inject-preview': return {page: 'inject-preview'};
        case 'project-rules-editor': return {page: 'project-rules-editor'};
        default:
            return typeof key === 'string' && APP_PAGES.some(page => page.id === key) ? {page: key} : null;
    }
}

// The application tab alone is not a receipt for a requested tool, plugin
// segment or preset. Verify the owner's already-mounted surface, without running it.
export function ownerPanelMounted(view: SettingsOwnerView, root: HTMLElement): boolean {
    const visible = (selector: string): HTMLElement | null => {
        const el = root.querySelector<HTMLElement>(selector);
        return el?.isConnected && el.getClientRects().length && el.getBoundingClientRect().height > 0
            && getComputedStyle(el).visibility !== 'hidden' ? el : null;
    };
    if (view.page === 'plugins') {
        if (!visible('.plc-body')) return false;
        if (view.market === undefined) return true;
        const search = visible('#plugin-market-search') as HTMLInputElement | null;
        return !!search && search.value === view.market;
    }
    if (view.page === 'external-tools') {
        if (!visible('#extcap-tabs')) return false;
        if (view.voice === 'mcp') return !!visible('[data-extcap-sec="mcp"] #ai-opt-mcp-add');
        if (view.voice === 'caps') return !!visible('[data-extcap-sec="caps"] [data-cap="asr"]');
        if (view.gen) return !!(visible('[data-extcap-sec="caps"] [data-cap="image"]') || visible('[data-extcap-sec="caps"] [data-cap="video"]'));
    }
    return true;
}

// Rendering a tab and populating its source configuration are separate promises.
// Accept only the originally matched visible root and exact target; keep the
// independent host ticket's ten-second expiry unchanged.
export function waitForOwnerPanel(view: SettingsOwnerView, root: HTMLElement, current: () => boolean, budgetMs = 2500): Promise<boolean> {
    const live = (): boolean => root.isConnected && root.getClientRects().length > 0 && current();
    if (!live()) return Promise.resolve(false);
    if (ownerPanelMounted(view, root)) return Promise.resolve(true);
    if (view.page !== 'plugins' && view.page !== 'external-tools') return Promise.resolve(false);
    return new Promise(resolve => {
        const deadline = performance.now() + budgetMs;
        const finish = (ok: boolean): void => {
            observer.disconnect();
            root.removeEventListener('input', inspect, true);
            clearTimeout(timer);
            resolve(ok);
        };
        const inspect = (): void => {
            if (!live() || performance.now() >= deadline) finish(false);
            else if (ownerPanelMounted(view, root)) finish(true);
        };
        const observer = new MutationObserver(inspect);
        const timer = setTimeout(() => finish(false), budgetMs);
        root.addEventListener('input', inspect, true);
        observer.observe(root, {subtree: true, childList: true, attributes: true});
        inspect();
    });
}

export function settingsOwnerRequest(destination: string, generation: string | undefined): string {
    if (!settingsOwnerView(destination)) throw Error('无效页面');
    if (!generation || !/^(?:0|[1-9][0-9]{0,19})$/.test(generation)) throw Error('设置页位置尚未就绪，请重试');
    return destination + ':' + generation;
}

// The scoped event only opens a visible confirmation. The user's click in the
// actual editor uses its normal read-only guard, real run quota and output panel.
export function presentSettingsDiagnostic(lang: Diagnostic, host: {
    scope(): string;
    confirm(message: string, action: () => void, ok: string, title: string): void;
    run(lang: Diagnostic): unknown;
    error(message: string): void;
}): void {
    const scope = host.scope();
    let consumed = false;
    host.confirm('运行内置 .' + lang + ' 自检？结果将显示在本窗口的运行面板。', () => {
        if (consumed) return;
        consumed = true;
        if (host.scope() !== scope) { host.error('工作区已改变，请从设置重新发起自检。'); return; }
        Promise.resolve().then(() => host.run(lang)).catch(err => host.error('运行自检失败：' + String(err)));
    }, '运行自检', '语言环境自检');
}

/** Independent settings waits for the Go route; a missing owner cannot dismiss its error. */
export function afterSettingsOwnerOpen(result: unknown, onOpened: () => void): void {
    if (result instanceof Promise) {
        void result.then(value => { if (value === true) onOpened(); }).catch(error => {
            console.warn('设置来源页面打开失败', error);
        });
    } else if (result !== false) {
        onOpened();
    }
}

/**
 * 独立设置候选的 owner 页面跳转出口（P5 Batch 2 从候选入口抽出的窄函数）。
 * 返回 true 才允许隐藏设置窗：来源代次在 await 期间变化（错代）、后端拒绝或异常一律 false 留窗；
 * 请求串里带 destination:generation，Go 侧按来源窗/工作区/世代复验。
 */
export function createSettingsOwnerPageOpener(port: {
    backend: {OpenSettingsOwnerPage?: (page: string) => unknown};
    flash(message: string, isError?: boolean): void;
    getGeneration(): string | undefined;
}) {
    return async function openOwnerPage(destination: string, directory = false): Promise<boolean> {
        const generation = port.getGeneration();
        if (!generation) {
            port.flash('设置窗来源尚未就绪，请重试。', true);
            return false;
        }
        let request: string;
        try {
            request = (directory ? 'directory/' : '') + settingsOwnerRequest(destination, generation);
        } catch (error) {
            port.flash(String(error), true);
            return false;
        }
        if (!port.backend.OpenSettingsOwnerPage) {
            port.flash('当前版本不支持设置来源页面跳转。', true);
            return false;
        }
        try {
            await port.backend.OpenSettingsOwnerPage(request);
            // 后端已受理，但代次可能在等待期间被新一轮导航换掉：旧回执不得隐藏新路由的窗口。
            return generation === port.getGeneration();
        } catch (error) {
            if (generation === port.getGeneration()) port.flash(String(error), true);
            return false;
        }
    };
}

type DirectoryOpenedDoc = {
    appPage: string;
    appPageWorkspace?: string;
    appPageRoot?: Pick<HTMLElement, 'isConnected'> & {
        classList: Pick<DOMTokenList, 'contains'>;
        getClientRects(): {length: number};
    } | null;
    tabUnmount?: (() => void) | null;
};
type DirectoryStage = 'claim' | 'mounted' | 'failed';

export async function awaitSettingsDirectoryHidden(ticket: unknown, opening: Promise<unknown> | void, port: {
    verify(id: string): Promise<boolean>;
    active(): boolean;
    resume(): void;
}): Promise<void> {
    if (typeof ticket !== 'string' || !/^[1-9][0-9]{0,19}$/.test(ticket)) return;
    try {
        // A new onboarding presentation may already be requested but waiting on
        // the native dispatcher. Settle it before checking the old hide receipt.
        await opening;
        if (port.active() && await port.verify(ticket) && port.active()) port.resume();
    } catch (error) {
        console.warn('未能确认应用目录设置窗已隐藏', error);
    }
}

export async function presentSettingsDirectoryPage(payload: unknown, port: {
    open(page: string, root?: string): DirectoryOpenedDoc | null | Promise<DirectoryOpenedDoc | null>;
    boundWorkspace(): string | null | undefined;
    receipt(id: string, stage: DirectoryStage): Promise<boolean>;
    error(message: string): void;
}): Promise<void> {
    if (!payload || typeof payload !== 'object' || !('id' in payload) || !('page' in payload) || !('workspace' in payload)
        || typeof payload.id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(payload.id)
        || typeof payload.page !== 'string' || typeof payload.workspace !== 'string') return;
    const {id, workspace} = payload;
    const page = APP_PAGES.find(item => item.id === payload.page);
    if (!page) return;
    try {
        if (!await port.receipt(id, 'claim')) return;
        let opened = false;
        try {
            const matchesWorkspace = () => !page.perWorkspace
                || (workspace !== '' && pathKey(port.boundWorkspace()) === pathKey(workspace));
            if (matchesWorkspace()) {
                const doc = await port.open(page.id, page.perWorkspace ? workspace : undefined);
                opened = matchesWorkspace() && doc?.appPage === page.id && !!doc.appPageRoot?.isConnected
                    && doc.appPageRoot.getClientRects().length > 0 && !doc.appPageRoot.classList.contains('empty')
                    && typeof doc.tabUnmount === 'function'
                    && (!page.perWorkspace || pathKey(doc.appPageWorkspace) === pathKey(workspace));
            }
            if (!opened) port.error('应用页面尚未就绪，设置窗口仍保留。');
        } finally {
            await port.receipt(id, opened ? 'mounted' : 'failed');
        }
    } catch (error) {
        port.error('打开应用页面失败：' + String(error));
    }
}
