// Wire scope: only fixed product destinations. Keep this allowlist aligned with window_aux.go.
import {APP_PAGES} from '../../core/app-pages.ts';
import {pathKey} from '../../core/event-scope.ts';

export const SETTINGS_DIAGNOSTIC_LANGUAGES = Object.freeze([
    'py', 'js', 'ts', 'go', 'java', 'c', 'cpp', 'rs', 'php', 'rb', 'lua', 'bat', 'ps1', 'sh',
] as const);
type Diagnostic = typeof SETTINGS_DIAGNOSTIC_LANGUAGES[number];
type SettingsOwnerView = Readonly<{
    page: string;
    diagnostic?: Diagnostic;
    market?: '' | 'offline-voice-input' | 'onnx' | 'dataset';
    voice?: 'mcp' | 'caps';
}>;

export function settingsOwnerView(key: unknown): SettingsOwnerView | null {
    const diagnostic = SETTINGS_DIAGNOSTIC_LANGUAGES.find(ext => key === 'run-selftest-' + ext);
    if (diagnostic) return {page: 'run-diagnostic', diagnostic};
    switch (key) {
        case 'plugins-market': return {page: 'plugins', market: ''};
        case 'plugins-market-offline-voice-input': return {page: 'plugins', market: 'offline-voice-input'};
        case 'plugins-market-onnx': return {page: 'plugins', market: 'onnx'};
        case 'plugins-market-dataset': return {page: 'plugins', market: 'dataset'};
        case 'external-tools-voice-mcp': return {page: 'external-tools', voice: 'mcp'};
        case 'external-tools-voice-caps': return {page: 'external-tools', voice: 'caps'};
        case 'onboarding': return {page: 'onboarding'};
        default:
            return typeof key === 'string' && APP_PAGES.some(page => page.id === key) ? {page: key} : null;
    }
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
