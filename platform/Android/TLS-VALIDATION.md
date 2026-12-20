# Windows 只读 v1 联调（合成）

不启动正式客户端、不安装模拟器。Android 启动入口仍为合成会话，APK 没有 INTERNET 权限；生产端配对、设备撤权、审批、写入均未接通。本目录的 HTTPS 工程代码未装配到应用。

`tools/build-live.ps1` 只生成 Windows JVM 端检查器。由远程工作区的隔离测试启动回环服务并将测试 origin、临时公开 CA 和一次性只读 token 通过 stdin 传入。检查器只访问一个字面 `127.0.0.1` HTTPS origin，跳过系统代理，不改变系统信任，标准证书名称校验，不跟随跳转、不持久化 token。应用侧仍用之前的合成数据。

预期链路：真正 Wails/WebView2 合成首段 → Go v1 凭证检查/事件流 → Kotlin 严格 JSON 投影。自动检查空信任链拒绝、匿名与错误令牌拒绝、未知会话/旧代际拒绝、心跳不推进游标；等待回合增量时切换会话，关连接会真实中断阻塞读取；以旧会话已知游标续接，只在读取确认快照后判定终态。

**证据范围：**Windows JVM，不是 Android TLS provider、平板触控、旋转、局域网、真实用户数据或生产授权验收。设备和真实产品端点仍未开启。

Windows 串行 `-race` 联调 8/8，旧 Wails 原生回归另 8/8。停机验证回环端口关闭，试验 Wails/JVM/WebView2 及临时 profile 无残留。该结论仅针对实际测试用的 Windows 程序，不向 Android TLS、真实首次配对或 LAN 可达性外推。独立平板验收预案见 [fixture-lan](fixture-lan/README.md)。

现有 192.168 同段预演是额外、单独获批的路径。Windows 本机证据不外推到它，也不替代 P1a 的非 192.168 网段与目标 Android 实测。