// 只读与可写独立窗口共用的宿主启动套件。外观与远程设置同步留在设置域，
// 可写窗口只在真实结算协议之外复用它；DEV mock 加载器由调用入口注入。
import {createBackendProxy, createRuntimeAdapter, loadWailsRuntime} from '../../core/wails-runtime.ts';
import {createAppEventBridge} from '../../core/app-events.ts';
import {kvGetJson} from '../../core/kv-store.ts';
import {SETTINGS_KEY} from '../../core/storage-keys.ts';
import {migrateLegacyTheme} from '../../core/theme/theme-model.ts';
import {themeRegistry} from '../../core/theme/theme-registry.ts';
import {applyThemeSnapshotStyle, readThemeSnapshot} from '../../core/theme/theme-snapshot.ts';
import {installDialogDrag, installModalStack, installTooltip} from '../../core/ui/public.ts';
import {createRemoteSettingsSync} from './settings-sync.ts';
import {cjkFonts, editorFonts, uiFonts} from '../controls/settings-fonts.ts';
import {createWindowLifetime} from '../../core/window/window-lifetime.ts';
import type {Backend} from '../../types/backend.d.ts';

type Runtime = NonNullable<ReturnType<typeof createRuntimeAdapter>>;
type DevMock = {mockRt: Runtime; mockBackend: Backend};

function applyAppearance(settings: Record<string, unknown>, backend: Backend) {
    const root = document.documentElement;
    const selected = String(settings.theme || 'dark');
    const legacy = migrateLegacyTheme(selected, String(settings.codeStyle || 'auto'));
    const requested = legacy?.theme || selected;
    const registered = themeRegistry.getUiTheme(requested);
    // 独立窗口不加载插件运行时：插件主题查不到时用主窗口留下的受控快照，仍查不到才退回内置默认。
    const snapshot = registered ? null : readThemeSnapshot(requested);
    const theme = registered || (snapshot ? {id: snapshot.id, bg: snapshot.bg} : themeRegistry.listUiThemes()[0]);
    applyThemeSnapshotStyle(snapshot);
    root.dataset.theme = theme.id;
    const code = themeRegistry.getCodeTheme(String(legacy?.codeStyle || settings.codeStyle || 'auto'));
    if (code) root.dataset.codeStyle = code.id;
    else delete root.dataset.codeStyle;
    const family = (fonts: typeof uiFonts, key: string) => (fonts.find(f => f.id === settings[key]) || fonts[0]).family;
    root.style.setProperty('--ui-font', family(uiFonts,'uiFont') + ', ' + family(cjkFonts,'uiCjkFont') + ', sans-serif');
    root.style.setProperty('--editor-font-family', family(editorFonts,'editorFontFamily') + ', ' + family(cjkFonts,'editorCjkFont') + ', monospace');
    const rgb = parseInt(theme.bg.slice(1), 16);
    void backend.SetWindowBg((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255)
        .catch(e => console.warn('设置查看窗背景失败', e));
}

export function startReadOnlyWindow(onRuntime: (rt: Runtime) => void) {
    return startWindowHost(onRuntime, true);
}

// 可写入口使用自己的持仓结算协议；不能继承只读窗口的即时退出回执。
export async function startWindowHost(onRuntime: (rt: Runtime) => void, readOnly: boolean,
    loadDevMock?: () => Promise<DevMock>) {
    const native = await loadWailsRuntime();
    let rt = createRuntimeAdapter(native);
    let backend = createBackendProxy(native?.Call);
    if (!native && (import.meta as any).env.DEV) {
        if (!loadDevMock) throw Error('无法连接窗口运行时');
        const mock = await loadDevMock();
        rt = mock.mockRt;
        backend = mock.mockBackend;
    }
    if (!rt) throw Error('无法连接窗口运行时');
    onRuntime(rt);
    if (!backend) throw Error('无法连接后端');
    const api: Backend = backend;
    const windowName = readOnly ? '' : (native ? await native.Window.Name() : 'memo-dev');
    const bridge = createAppEventBridge({rt, windowName, logf: console.warn});
    const lifetime = createWindowLifetime(window, bridge);
    // 这里仅接收应用级广播。只读窗没有待保存内容，按轮次登记回执；失败/取消后下一轮仍可再回执。
    let currentRound = '';
    let lastRound = '';
    const inFlight = new Set<string>();
    if (readOnly) {
        const roundOf = (payload: unknown) => typeof payload === 'string' ? payload :
            payload && typeof payload === 'object' && typeof (payload as {round?: unknown}).round === 'string'
                ? (payload as {round: string}).round : '';
        lifetime.appEvents.onApp('app-graceful-quit', async (payload: unknown) => {
            const round = roundOf(payload);
            if (!round || round === lastRound || inFlight.has(round)) return;
            inFlight.add(round);
            currentRound = round;
            try {
                if (currentRound !== round) return;
                await api.AppGracefulQuitAck(round);
                lastRound = round;
            } catch (error) {
                console.warn('查看窗退出回执失败', error);
            } finally {
                inFlight.delete(round);
                if (currentRound === round) currentRound = '';
            }
        });
        lifetime.appEvents.onApp('app-graceful-quit-canceled', (payload: unknown) => {
            const round = roundOf(payload);
            if (round && currentRound === round) currentRound = '';
        });
    }
    const snapshot = kvGetJson(SETTINGS_KEY, {});
    const settings = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {};
    const repaint = () => applyAppearance(settings, api);
    const sync = createRemoteSettingsSync(() => settings, repaint);
    lifetime.appEvents.onApp('settings-changed', event => sync.applyRemoteSettings(event?.values));
    repaint();
    installModalStack(window);
    installDialogDrag(window);
    installTooltip();
    return {backend: api, rt, lifetime, settings, windowName, bridge};
}
