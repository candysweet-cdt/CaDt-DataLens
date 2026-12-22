# 便签与设置窗的本地构建默认

不带路由覆盖的构建默认打开独立便签 `/memo.html` 和独立设置窗 `/settings-standalone.html`，用户偏好随设置窗走同一路由。旧入口仍可以通过 Go 构建参数显式选择；两个开关可单独使用：

```powershell
go build -tags production -ldflags '-H windowsgui -X datalens/internal/windowreg.memoBootRoute=legacy -X datalens/internal/windowreg.settingsBootRoute=legacy' -o .\CaDt-DataLens-legacy.exe .
```

旧设置窗仍使用 `/settings.html`；旧便签仍由主页面的便签窗模式承接。回退属于构建选项，不会改变已启动的实例或迁移用户数据。

这是明确选择的本地默认，不是更新、发布或验收放行。原 R21 性能/物理可见记录及其判定不改写；真实插件与系统保存框不属于本地合成路由冒烟。
