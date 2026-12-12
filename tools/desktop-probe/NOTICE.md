# desktop-probe 第三方参考与许可

本探针的以下部分按 MIT 许可证参考并改编自开源项目，保留其版权声明：

## remote-win-mcp

- 来源：https://github.com/Showoot/remote-win-mcp
- 许可：MIT
- 改编部分：`com.go` 的 COM 调用骨架与 HRESULT 分类、`uia.go` 的 IUIAutomation IID/vtable 槽位与 CacheRequest 建法、`tree.go` 的缓存属性读取与遍历预算思路。
- 原项目版权头：Copyright (c) Showoot（以原仓库 LICENSE 为准）。

## claude-computer-use

- 来源：https://github.com/racass-pixel/claude-computer-use
- 许可：MIT
- 改编部分：`overlay.go` 的分层窗口（UpdateLayeredWindow）与点击穿透/捕获排除做法、四边条边框与 HUD/涟漪的动画组织。
- 原项目版权头：Copyright (c) racass-pixel（以原仓库 LICENSE 为准）。

## 其他

- UIA 的 IID、CLSID、vtable 槽位与属性 ID 来自 Windows SDK 的 `UIAutomationClient.h`。
- 截图走 GDI（BitBlt），输入走 `SendInput`，均为系统 API。
