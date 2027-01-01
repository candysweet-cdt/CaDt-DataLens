// 浏览器原生 Files 拖放始终禁止默认跳转；只有带运行时的主窗才接 Wails 和树内拖放。
import {createFileDropRouter} from './file-drop-router.ts';
import {installDropHighlightFallback} from './file-drop-highlight.ts';
import {installInternalDrop} from './internal-drop.ts';
import type {WindowLifetime} from '../windows/window-lifetime.ts';

type WindowDropDeps = {
    lifetime: WindowLifetime;
    window: Window;
    document: Document;
    runtime: boolean;
    onboardingOpen: () => boolean;
    flash: (message: string, error?: boolean) => void;
    openPaths: (paths: string[]) => unknown;
    copyIntoDir: (paths: string[], dir: string) => unknown;
    currentRoot: () => string;
    dbDrop: (paths: string[]) => unknown;
    aiAttach: (paths: string[], view?:string,dropPoint?:{x:number;y:number}) => unknown;
    workspaceRootsDrop?: (paths: string[]) => unknown;
};

// 工作区配置弹窗晚于窗口拖放路由创建：面板构造时登记处理器，拖放时按当前登记转发。
let workspaceRootsDropHandler: ((paths: readonly string[]) => void) | undefined;
export function registerWorkspaceRootsDrop(handler: (paths: readonly string[]) => void): void {
    workspaceRootsDropHandler = handler;
}
export function workspaceRootsDrop(paths: readonly string[]): void {
    workspaceRootsDropHandler?.(paths);
}

export function installWindowDrop(deps: WindowDropDeps) {
    const {window, document, lifetime} = deps;
    const preventNavigation = (event: DragEvent) => {
        if ((event.dataTransfer?.types?.indexOf('Files') ?? -1) >= 0) event.preventDefault();
    };
    for (const name of ['dragenter', 'dragover', 'dragleave', 'drop'] as const) {
        window.addEventListener(name, preventNavigation, true);
        lifetime.add(() => window.removeEventListener(name, preventNavigation, true));
    }
    if (!deps.runtime) return;
    const {appEvents} = lifetime;
    const dropRouter = createFileDropRouter({
        flash: deps.flash, openPaths: deps.openPaths, copyIntoDir: deps.copyIntoDir,
        workspaceFolder: deps.currentRoot, dbDrop: deps.dbDrop, aiAttach: deps.aiAttach,
        workspaceRootsDrop: deps.workspaceRootsDrop ?? workspaceRootsDrop,
    });
    lifetime.add(installDropHighlightFallback(window, document));
    lifetime.add(installInternalDrop(window, document, {
        onDrop: (paths: string[], route: string, view?:string) => {
            if (route) void dropRouter.handle({filenames: paths, target: route, attrs:view ? {'data-drop-composer':view} : {}});
        },
    }));
    appEvents.onWindow('app-file-drop', (data) => {
        const result = deps.onboardingOpen() ? undefined : dropRouter.handle(data);
        // 同步清理，不能等文件读完才撤掉遮罩；心跳兜底处理拖出窗口/取消的情况。
        document.querySelectorAll('.file-drop-target-active').forEach((el) => el.classList.remove('file-drop-target-active'));
        return result;
    });
}
