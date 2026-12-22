# go-webview2 本地补丁清单

`third_party/go-webview2` 是 `github.com/wailsapp/go-webview2` v1.0.22 的本地副本（根 `go.mod` 的 `replace`）。
相对上游只有下面这些改动，每一处都在源码里带「本地补丁」或「CaDt-DataLens patch」注释。
**升级依赖时按本清单逐条重新套用**——漏掉任何一条，对应的故障就会回来。

| # | 日期 | 位置 | 内容 | 不打的后果 |
| --- | --- | --- | --- | --- |
| 1 | 2026-11-16 | `pkg/edge/chromium.go` `errorCallback` | 上游在回调之后无条件 `os.Exit(1)`；改为只通知回调方，由调用方隔离出故障的实例 | 页面一条可恢复的错误（非字符串消息等）让整个应用闪退 |
| 2 | 2026-11-16 | `chromium.go` `MessageReceived` | 非字符串消息取不到内容时丢弃这次派发 | 用空消息回显 |
| 3 | 2026-11-17 | `chromium.go` `createControllerCompleted` | 控制器为空时直接放弃初始化；上游会继续对 nil 调 `AddRef` | nil 解引用发生在 COM 回调帧里，进程瞬间消失、无日志 |
| 4 | 2026-11-17 | `chromium.go` 事件登记处 | 上游登记失败走 `log.Fatal`；改为回调 `errorCallback` | 同上，直接退进程 |
| 5 | — | `webviewloader/app_browser_args.go`、`env_create_options.go` 与 `native_module.go` 两处调用点、`chromium.go` 的 `AdditionalBrowserArgs` | 开出 Chromium 参数注入点（应用传入的参数与运行时参数合并；注入为空时与上游行为逐字一致） | 没法给 WebView2 传命令行开关（禁用原生迷你菜单、隐藏浏览器的代理参数等） |
| 6 | 2026-12-06 | `chromium.go` `Embed` 及其辅助 | `Embed` 等待带上限（`EmbedTimeout`，默认 60s）：`MsgWaitForMultipleObjects + PeekMessage` 轮询；创建期失败立即结束等待（`createFailed` / `embedFail`）；`BrowserPath` 不存在时直接返回；`releasePartial()` 释放半成品引用；`closeController()`；`EmbedErr()` 带出失败原因 | 环境 / 控制器创建失败时 `Embed` 永不返回，唯一的宿主线程被占死 |
| 7 | 2026-12-06 | `chromium.go` 的 `embedAborted` 与 `embedPending` | `Embed` 放弃（超时返回）之后：迟到的环境回调不再建控制器；迟到的控制器就地 Close 并释放；在途期间回调对象登记保活 | 窗口上留下一个没人持有、关不掉的控制器和整组浏览器进程；回调对象被 GC 回收后是释放后使用 |

| 8 | 2026-12-22 | `chromium.go` `ShuttingDown` | Wails 最终 WM_CLOSE 在 WebView 所属线程显式 Close 控制器、释放本实例拥有的引用并挡回排队回调/已关窗后的迟到显隐；嵌入浏览器保留自身关闭，先 `MarkShuttingDown` | 原生窗销毁与 WebView 控制器关闭不同步，共用 profile 的浏览器进程可在宿主退出后继续清理 |

## 已知但没在这里打补丁的上游问题

- `ICoreWebView2Deferral.Release()` 调的是 `AddRef`（上游 bug）。`internal/browser` 的请求拦截自己按 `IUnknown::Release` 放引用，不走它；要改上游的话是那一处。
