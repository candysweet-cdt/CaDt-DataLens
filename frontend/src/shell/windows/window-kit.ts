// 只读辅助窗口的宿主接线。每个 WebView 只创建自己的事件桥和生命周期，
// 外观变化不写配置、不广播。可写窗口需要另行接入关闭结算协议。
import {createBackendProxy, createRuntimeAdapter, loadWailsRuntime} from '../../core/wails-runtime.ts';
import {createAppEventBridge} from '../../core/app-events.ts';
import {kvGetJson} from '../../core/kv-store.ts';
import {SETTINGS_KEY} from '../../core/storage-keys.ts';
import {migrateLegacyTheme} from '../../core/theme/theme-model.ts';
import {themeRegistry} from '../../core/theme/theme-registry.ts';
import {installModalStack, installTooltip} from '../../core/ui/public.ts';
import {createRemoteSettingsSync} from '../../settings/runtime/settings-sync.ts';
import {cjkFonts, editorFonts, uiFonts} from '../../settings/controls/settings-fonts.ts';
import {createWindowLifetime} from './window-lifetime.ts';
import type {Backend} from '../../types/backend.d';

type Runtime = NonNullable<ReturnType<typeof createRuntimeAdapter>>;

function applyAppearance(settings: Record<string, unknown>, backend: Backend) {
    const root = document.documentElement;
    const selected = String(settings.theme || 'dark');
    const legacy = migrateLegacyTheme(selected, String(settings.codeStyle || 'auto'));
    const theme = themeRegistry.getUiTheme(legacy?.theme || selected) || themeRegistry.listUiThemes()[0];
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

export async function startReadOnlyWindow(onRuntime: (rt: Runtime) => void) {
    const native = await loadWailsRuntime();
    let rt = createRuntimeAdapter(native);
    let backend = createBackendProxy(native?.Call);
    if (!native && (import.meta as any).env.DEV) {
        const mock = await import('../../dev/mock-backend.ts');
        rt = mock.mockRt;
        backend = mock.mockBackend;
    }
    if (!rt) throw Error('无法连接窗口运行时');
    onRuntime(rt);
    if (!backend) throw Error('无法连接后端');
    const api: Backend = backend;
    const bridge = createAppEventBridge({rt, logf: console.warn});
    const lifetime = createWindowLifetime(window, bridge);
    // 这里仅接收应用级广播。只读窗没有待保存内容，先注册回执再等待载荷。
    let quitting = false;
    lifetime.appEvents.onApp('app-graceful-quit', async () => {
        if (quitting) return;
        quitting = true;
        try { await api.AppGracefulQuitAck(); }
        catch (error) { console.warn('查看窗退出回执失败', error); }
    });
    const snapshot = kvGetJson(SETTINGS_KEY, {});
    const settings = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {};
    const repaint = () => applyAppearance(settings, api);
    const sync = createRemoteSettingsSync(() => settings, repaint);
    lifetime.appEvents.onApp('settings-changed', event => sync.applyRemoteSettings(event?.values));
    repaint();
    installModalStack(window);
    installTooltip();
    return {backend: api, rt, lifetime};
}
