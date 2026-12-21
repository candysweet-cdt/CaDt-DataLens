// aux-window-modes.js：辅助独立窗（便签 / 会话监控 / 文件对比 / 查看 / 实时预览）的启动编排。
// 从 main.js 拆出（phase4 M1），函数体逐字搬移；backend/rt/appEvents/applySettings/baseNameOf 经 deps 注入（getter 活引用）。

import {buildAuxWindowHead} from './aux-window-head.ts';
import {createContextMenu} from '../../core/ui/contextmenu.ts';
import {normalizeTermText} from '../../ai/tools/ai-terminal-tools.ts';
import {createBridgeMemoView} from '../../bridge/memo/bridge-memo-view.ts';
import {createAIMonitorView} from '../../ai/agent/ai-monitor-view.ts';
import {createDiffWindowView} from '../../editor/views/diff-window-view.ts';
import {createLightView} from '../../editor/views/light-view.ts';
import {createPreviewWindowView, pickPreviewKind} from '../../editor/views/preview-window-view.ts';

type AuxWindowModesDeps = {
    appEvents: { onApp: (name: string, fn: (payload: any) => void) => () => void };
    applySettings: () => void;
    backend: any;
    baseNameOf: (path: string) => string;
    rt: Record<string, any>;
    // 便签视图在本窗口内要用的宿主能力（主窗口走 bridge-ui 注入，辅助窗必须自带）：
    // 渲染 Markdown 条目 / 复制定位点 / 删除确认 / 粘贴图片编码 / 文档表。
    // 缺任何一个都会在交互时抛 TypeError（审查 P1：原先只传 8 键，这里读 19 键）。
    renderMarkdownHtml: any;
    copyText: any;
    openConfirmDialog: (...args: any[]) => void;
    prepareImagePayload: (source: any, opts: any) => Promise<any>;
    docs: any[];
    memoConverters?: any;
};
export function createAuxWindowModes(deps: AuxWindowModesDeps) {
    // 辅助窗的轻提示：没有状态栏，走底部浮动条（自管超时，不进弹层栈）。
    let auxToastTimer = 0;
    function auxToast(msg: any, isErr: any) {
        let host = document.getElementById('aux-toast');
        if (!host) {
            host = document.createElement('div');
            host.id = 'aux-toast';
            document.body.appendChild(host);
        }
        host.textContent = String(msg == null ? '' : msg);
        host.classList.toggle('error', !!isErr);
        host.classList.add('show');
        clearTimeout(auxToastTimer);
        auxToastTimer = setTimeout(() => host.classList.remove('show'), 2600);
    }

    function closeAuxWindowSelf() {
        try { if (window.runtime && window.runtime.WindowClose) window.runtime.WindowClose(); } catch (e) {}
    }

    // 便签独立窗口：桌面便签形态（置顶小窗）。复用主窗口同一套便签视图、
    // store 与租约（memoApi.flushAll 走同一落盘链），外部变更经 resource-changed 同步。
    let memoPort: ReturnType<typeof createBridgeMemoView>['memoApi'] | null = null;
    function requireMemoPort() {
        if (!memoPort) throw new Error('便签窗口尚未准备好结算');
        return memoPort;
    }
    async function prepareMemoShutdown() {
        const port = requireMemoPort();
        await port.prepareClose('quit');
        await port.finishClose();
    }
    function notifyMemoCloseFailure(message: string) { auxToast(message, true); }
    async function startMemoWindowMode() {
        window.__auxWindowMode = 'memo';
        document.documentElement.classList.remove('app-booting');
        document.body.classList.add('memo-only');
        try { deps.applySettings(); } catch (e) {}
        let info = null;
        try { info = deps.backend.GetStartupMemo ? await deps.backend.GetStartupMemo() : null; } catch (e) {}
        if (!info || !info.scope) { closeAuxWindowSelf(); return; }
        const scope = info.scope === 'workspace' ? 'workspace' : 'global';
        const wsRoot = String(info.workspace || '');
        const head = buildAuxWindowHead({
            title: '便签',
            pill: scope === 'workspace' ? (deps.baseNameOf(wsRoot) || '工作区') : '全局',
            pillTitle: scope === 'workspace' ? wsRoot : '全局便签',
            actions: [{
                icon: 'close',
                tip: '关闭',
                onClick: closeAuxWindowSelf,
            }],
        });
        const host = document.createElement('div');
        host.className = 'aux-window-body';
        document.body.append(head, host);
        const menu = createContextMenu();
        const memoView = createBridgeMemoView({
            standaloneMemo: true,
            get backend() { return deps.backend; },
            get flash() { return auxToast; },
            // 便签视图挂载宿主已随 #editor→#tabs-host 改名改读 deps.els.tabsHost
            // （bridge-memo-view.ts 的 createMemoView / 灯箱两处）；独立窗没有主窗口
            // 那套 els，这里把同一容器同时喂给两个键，否则 tabsHost 为 undefined，
            // createMemoView 在 appendChild 处抛错、便签主体建不出来。
            get els() { return {editor: host, tabsHost: host}; },
            get ctxMenu() { return menu; },
            get workspaceFolder() { return wsRoot; },
            get rt() { return deps.rt; },
            get docs() { return deps.docs; },
            get renderMarkdownHtml() { return deps.renderMarkdownHtml; },
            get copyText() { return deps.copyText; },
            get openConfirmDialog() { return deps.openConfirmDialog; },
            get prepareImagePayload() { return deps.prepareImagePayload; },
            normalizeTermText,
            memoConverters: deps.memoConverters,
            initialScope: () => scope,
        });
        memoView.createMemoView({memo: true});
        memoPort = memoView.memoApi;
        // 外部变更同步：AI 写入 / 其他窗口保存 → 重载（与主窗口同一 resource-changed 链）。
        deps.appEvents.onApp('resource-changed', (payload: any) => memoView.memoOnResourceEvent(payload));
        // 注册对象仅属于此 WebView；卸载不启动新的磁盘操作。
        window.addEventListener('pagehide', () => { memoPort = null; }, {once: true});
    }

    // 会话监控窗：只读镜像——渲染被监控会话/群聊的 JSONL 时间线并尾随流式事件。
    // 不改会话归属：原窗口继续持有回合租约，这里只看 + 停止 + 跳回发起窗口。
    async function startMonitorWindowMode() {
        window.__auxWindowMode = 'monitor';
        document.documentElement.classList.remove('app-booting');
        document.body.classList.add('monitor-only');
        try { deps.applySettings(); } catch (e) {}
        let info = null;
        try { info = deps.backend.GetStartupMonitorSession ? await deps.backend.GetStartupMonitorSession() : null; } catch (e) {}
        if (!info || !info.sessionId) { closeAuxWindowSelf(); return; }
        const monitor = createAIMonitorView({
            get backend() { return deps.backend; },
            sessionId: String(info.sessionId),
            kind: info.kind === 'group' ? 'group' : 'session',
            workspace: String(info.workspace || ''),
            origin: String(info.origin || ''),
            onOpenHome: () => {
                if (info.origin && deps.backend.WindowFocusByName) return deps.backend.WindowFocusByName(info.origin);
            },
            onClose: () => closeAuxWindowSelf(),
        });
        monitor.mount(document.body);
        window.addEventListener('pagehide',function onHide(e){if(!e.persisted){monitor.dispose();window.removeEventListener('pagehide',onHide);}});
    }

    // 文件对比窗：读取两个文件 → 行级 diff + 可选语义差异，只读展示。
    async function startDiffWindowMode() {
        window.__auxWindowMode = 'diff';
        document.documentElement.classList.remove('app-booting');
        document.body.classList.add('diff-only');
        try { deps.applySettings(); } catch (e) {}
        let info = null;
        try { info = deps.backend.GetStartupDiff ? await deps.backend.GetStartupDiff() : null; } catch (e) {}
        if (!info || !info.left || !info.right) { closeAuxWindowSelf(); return; }
        const left = String(info.left);
        const right = String(info.right);
        let rerun = () => {};
        const head = buildAuxWindowHead({
            title: '文件对比',
            pill: (deps.baseNameOf(left) || left) + ' ↔ ' + (deps.baseNameOf(right) || right),
            pillTitle: left + '\n' + right,
            actions: [
                {
                    icon: 'refresh',
                    tip: '重新比较',
                    onClick: () => rerun(),
                },
                {icon: 'close', tip: '关闭', onClick: () => closeAuxWindowSelf()},
            ],
        });
        const host = document.createElement('div');
        host.className = 'aux-window-body';
        document.body.append(head, host);
        const view = createDiffWindowView({
            get backend() { return deps.backend; },
            left,
            right,
            container: host,
            onTitle: (text: any) => {
                try { if (window.runtime && window.runtime.WindowSetTitle) window.runtime.WindowSetTitle(text + ' · 文件对比 · CaDt-DataLens'); } catch (e) {}
            },
        });
        view.mount();
        rerun = () => view.run();
    }

    // 轻量查看窗：一个文件一个只读窗（文本高亮 / 图片），不占工作区归属，
    // 不会与打开它的主窗口抢会话/监听/租约——「双击即看」的正路。
    async function startLightWindowMode() {
        window.__auxWindowMode = 'light';
        document.documentElement.classList.remove('app-booting');
        document.body.classList.add('light-only');
        try { deps.applySettings(); } catch (e) {}
        let info = null;
        try { info = deps.backend.GetStartupLight ? await deps.backend.GetStartupLight() : null; } catch (e) {}
        if (!info || !info.path) { closeAuxWindowSelf(); return; }
        const path = String(info.path);
        const head = buildAuxWindowHead({
            title: '查看',
            pill: deps.baseNameOf(path) || path,
            pillTitle: path,
            actions: [{icon: 'close', tip: '关闭', onClick: () => closeAuxWindowSelf()}],
        });
        const host = document.createElement('div');
        host.className = 'aux-window-body';
        document.body.append(head, host);
        const view = createLightView({
            get backend() { return deps.backend; },
            path,
            baseNameOf: deps.baseNameOf,
            container: host,
        });
        view.mount();
        try { if (window.runtime && window.runtime.WindowSetTitle) window.runtime.WindowSetTitle((deps.baseNameOf(path) || path) + ' · 查看 · CaDt-DataLens'); } catch (e) {}
    }

    // 实时预览外置窗：markdown/HTML/SVG/图片的只读镜像，轮询磁盘 mtime 跟随保存。
    // 源文件在主窗口编辑，预览窗只读——写作时预览丢第二屏的形态。
    async function startPreviewWindowMode() {
        window.__auxWindowMode = 'preview';
        document.documentElement.classList.remove('app-booting');
        document.body.classList.add('preview-only');
        try { deps.applySettings(); } catch (e) {}
        let info = null;
        try { info = deps.backend.GetStartupPreview ? await deps.backend.GetStartupPreview() : null; } catch (e) {}
        if (!info || !info.path) { closeAuxWindowSelf(); return; }
        const path = String(info.path);
        const head = buildAuxWindowHead({
            title: '实时预览',
            pill: deps.baseNameOf(path) || path,
            pillTitle: path,
            actions: [
                ...(info.origin && deps.backend.WindowFocusByName ? [{
                    icon: 'new-window',
                    tip: '回到主窗口',
                    onClick: () => deps.backend.WindowFocusByName(info.origin),
                }] : []),
                {icon: 'close', tip: '关闭', onClick: () => closeAuxWindowSelf()},
            ],
        });
        const host = document.createElement('div');
        host.className = 'aux-window-body';
        document.body.append(head, host);
        const view = createPreviewWindowView({
            get backend() { return deps.backend; },
            path,
            kind: pickPreviewKind(path),
            container: host,
            openExternalUrl: (url: string) => {
                if (deps.rt && typeof deps.rt.BrowserOpenURL === 'function') deps.rt.BrowserOpenURL(url);
            },
        });
        view.mount();
        window.addEventListener('pagehide', () => view.dispose(), {once: true});
    }

    return {
        auxToast, closeAuxWindowSelf, buildAuxWindowHead,
        prepareMemoShutdown, requireMemoPort, notifyMemoCloseFailure, startMemoWindowMode, startMonitorWindowMode, startDiffWindowMode,
        startLightWindowMode, startPreviewWindowMode,
    };
}
