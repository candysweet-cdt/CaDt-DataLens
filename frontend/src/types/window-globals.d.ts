// 运行时挂到 window 上的宿主标记 / Wails runtime 门面（aux-window-modes / browser-tab-restore 等读）。
interface Window {
    runtime?: Record<string, any>;
    __auxWindowMode?: string;
    __aiFloatWindow?: boolean;
    __consoleWindowMode?: boolean;
    __harnessWindow?: any;
    __pluginLoadErrors?: any;
    ace?: any;
    go?: any;
    Terminal?: any;
    FitAddon?: any;
    ELK?: any;
    elk?: any;
}
