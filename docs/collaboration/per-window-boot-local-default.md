# 便签与设置窗的本地构建默认

不带路由覆盖的构建默认打开独立便签 `/memo.html`；独立设置窗默认走 `/settings.html`（主入口的设置窗模式：与主窗口同一套真实设置页、AI 面板设置域与全部弹层，不简化任何功能）。轻量候选设置入口 `/settings-standalone.html` 仍可以通过 Go 构建参数显式选择；两个开关可单独使用：

```powershell
go build -tags production -ldflags '-H windowsgui -X datalens/internal/windowreg.settingsBootRoute=standalone' -o .\CaDt-DataLens-standalone-settings.exe .
```

轻量候选入口是独立装配的设置页（不含 AI 面板设置域、模型用量查询与完整分组弹层），默认不使用；便签的旧入口仍由主页面的便签窗模式承接（`-X datalens/internal/windowreg.memoBootRoute=legacy`）。路由选择属于构建选项，不会改变已启动的实例或迁移用户数据。

这是明确选择的本地默认，不是更新、发布或验收放行。原 R21 性能/物理可见记录及其判定不改写；真实插件与系统保存框不属于本地合成路由冒烟。
