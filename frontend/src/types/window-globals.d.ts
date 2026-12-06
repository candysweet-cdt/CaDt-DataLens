// 运行时挂到 window 上的宿主标记 / Wails runtime 门面（aux-window-modes / browser-tab-restore 等读）。
interface Window {
    runtime?: Record<string, any>;
    // Wails v3 runtime 的全局门面（窗口控制 flags 等）。真实运行时注入，只读不改。
    wails?: Record<string, any>;
    // Wails v3 runtime 内部门面：setResizable 切 JS 侧边缘检测开关（不动系统 WS_THICKFRAME）。
    _wails?: Record<string, any>;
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
    // dev/mock-backend 与调试用钩子统一挂在 __ 前缀下（127+ 种），用索引签名一次收口；
    // 只匹配双下划线前缀，不影响其它 Window 属性的类型检查。
    [key: `__${string}`]: any;
}
