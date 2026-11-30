package main

// app_wiring.go：宿主注入的**完整性清单**。
//
// 每个「宿主必须注入的钩子」在这里登记一个探针；漏注入（或注入成 nil）时
// app_wiring_test.go 直接红，而不是等某个功能静默不工作——Emit 为 nil 时引擎
// 丢事件、Logf 为 nil 时诊断信息蒸发，两者都不会报错，只有用户能感觉到「不对」。
//
// 与 arch_policy_test.go 的差别：那边管**有多少**钩子（只减不增的预算），
// 这边管**接没接上**（数量再少，漏一个也是坏的）。迁移到构造函数 Deps 的域
// 从这里删行（构造器自己 fail-fast），同时从 go_hooks_baseline.txt 删行。
//
// 两张表按注入时机分：
//   - initProbes：host.go / embed_assets.go / platform_windows.go 的 init 里接线，
//     测试进程走到 TestAppWiringInitPhase 时已经生效；
//   - startupProbes：App.wireEventHooks() 里接线（需要 App 实例，但无副作用），
//     测试显式调一次再断言。

import (
	"datalens/internal/activity"
	"datalens/internal/aicatalog"
	"datalens/internal/aichat"
	"datalens/internal/aigen"
	"datalens/internal/aigroups"
	"datalens/internal/aischedule"
	"datalens/internal/aitransport"
	"datalens/internal/aiusage"
	"datalens/internal/browser"
	"datalens/internal/cmdbridge"
	"datalens/internal/cognition"
	"datalens/internal/dbclient"
	"datalens/internal/desktopmcp"
	"datalens/internal/envvars"
	"datalens/internal/gitinfo"
	"datalens/internal/httpclient"
	"datalens/internal/mcp"
	"datalens/internal/mcpsamples"
	"datalens/internal/notify"
	"datalens/internal/orchestration"
	"datalens/internal/patch"
	"datalens/internal/plugins"
	"datalens/internal/reading"
	"datalens/internal/run"
	"datalens/internal/screenshot"
	"datalens/internal/sessionindex"
	"datalens/internal/sessionstore"
	"datalens/internal/skills"
	"datalens/internal/terminal"
	"datalens/internal/tray"
	"datalens/internal/usagestats"
	"datalens/internal/watch"
)

type wiringProbe struct {
	name string
	ok   func() bool
}

// initProbes 是 init 阶段必须接上的宿主注入。
var initProbes = []wiringProbe{
	{"activity.AppDataDir", func() bool { return activity.AppDataDir != nil }},
	{"activity.Logf", func() bool { return activity.Logf != nil }},
	{"aicatalog.AppDataDir", func() bool { return aicatalog.AppDataDir != nil }},
	{"aicatalog.Version", func() bool { return aicatalog.Version != "" }},
	{"aichat.Logf", func() bool { return aichat.Logf != nil }},
	{"aigen.Version", func() bool { return aigen.Version != "" }},
	{"aigroups.AppDataDir", func() bool { return aigroups.AppDataDir != nil }},
	{"aigroups.OwnerForCall", func() bool { return aigroups.OwnerForCall != nil }},
	{"aischedule.Logf", func() bool { return aischedule.Logf != nil }},
	{"aitransport.AttachWatchdog", func() bool { return aitransport.AttachWatchdog != nil }},
	{"aitransport.Logf", func() bool { return aitransport.Logf != nil }},
	{"aitransport.LogsDir", func() bool { return aitransport.LogsDir != nil }},
	{"aitransport.Version", func() bool { return aitransport.Version != "" }},
	{"aiusage.Version", func() bool { return aiusage.Version != "" }},
	{"browser.FindParent", func() bool { return browser.FindParent != nil }},
	{"browser.Logf", func() bool { return browser.Logf != nil }},
	{"browser.ParentForCall", func() bool { return browser.ParentForCall != nil }},
	{"cognition.OwnerForCall", func() bool { return cognition.OwnerForCall != nil }},
	{"dbclient.AppDataDir", func() bool { return dbclient.AppDataDir != nil }},
	{"dbclient.Logf", func() bool { return dbclient.Logf != nil }},
	{"desktopmcp.Emit", func() bool { return desktopmcp.Emit != nil }},
	{"desktopmcp.Logf", func() bool { return desktopmcp.Logf != nil }},
	{"envvars.AppDataDir", func() bool { return envvars.AppDataDir != nil }},
	{"gitinfo.OnMutateWorktree", func() bool { return gitinfo.OnMutateWorktree != nil }},
	{"httpclient.AppDataDir", func() bool { return httpclient.AppDataDir != nil }},
	{"httpclient.Logf", func() bool { return httpclient.Logf != nil }},
	{"mcp.AppDataDir", func() bool { return mcp.AppDataDir != nil }},
	{"mcp.Logf", func() bool { return mcp.Logf != nil }},
	{"mcp.PrepareServer", func() bool { return mcp.PrepareServer != nil }},
	{"mcpsamples.Version", func() bool { return mcpsamples.Version != "" }},
	{"notify.Logf", func() bool { return notify.Logf != nil }},
	{"orchestration.Logf", func() bool { return orchestration.Logf != nil }},
	{"patch.AppDataDir", func() bool { return patch.AppDataDir != nil }},
	{"patch.Logf", func() bool { return patch.Logf != nil }},
	{"patch.OnWriteBackup", func() bool { return patch.OnWriteBackup != nil }},
	{"plugins.DisabledPlugins", func() bool { return plugins.DisabledPlugins != nil }},
	{"plugins.Logf", func() bool { return plugins.Logf != nil }},
	{"plugins.MarketSource", func() bool { return plugins.MarketSource != nil }},
	{"plugins.OnBulkMutate", func() bool { return plugins.OnBulkMutate != nil }},
	{"plugins.PluginsPathMode", func() bool { return plugins.PluginsPathMode != nil }},
	{"plugins.SaveDisabledPlugins", func() bool { return plugins.SaveDisabledPlugins != nil }},
	{"plugins.SaveMarketSource", func() bool { return plugins.SaveMarketSource != nil }},
	{"plugins.SavePluginsPathMode", func() bool { return plugins.SavePluginsPathMode != nil }},
	{"reading.DebugEnabled", func() bool { return reading.DebugEnabled != nil }},
	{"reading.Logf", func() bool { return reading.Logf != nil }},
	{"screenshot.FindParent", func() bool { return screenshot.FindParent != nil }},
	{"screenshot.ParentForCall", func() bool { return screenshot.ParentForCall != nil }},
	{"sessionindex.AppDataDir", func() bool { return sessionindex.AppDataDir != nil }},
	{"sessionstore.AppDataDir", func() bool { return sessionstore.AppDataDir != nil }},
	{"sessionstore.OnBodyChange", func() bool { return sessionstore.OnBodyChange != nil }},
	{"sessionstore.OnClear", func() bool { return sessionstore.OnClear != nil }},
	{"sessionstore.OnMetaChange", func() bool { return sessionstore.OnMetaChange != nil }},
	{"sessionstore.OnRemove", func() bool { return sessionstore.OnRemove != nil }},
	{"sessionstore.OwnerForCall", func() bool { return sessionstore.OwnerForCall != nil }},
	{"skills.Logf", func() bool { return skills.Logf != nil }},
	{"skills.Version", func() bool { return skills.Version != "" }},
	{"tray.Logf", func() bool { return tray.Logf != nil }},
	{"usagestats.Logf", func() bool { return usagestats.Logf != nil }},
}

// optionalProbes 是**故意允许为空**的钩子：为空时是可见的降级，不是静默失效，
// 所以不进断言。每条都要写清「为空时发生什么」。
var optionalProbes = []wiringProbe{
	// mcp.ImageSaver：为空时 internal/mcp 用自带的 DefaultImageSaver
	// （%TEMP%/CaDt-DataLens/mcp-images），图片照样落盘，只是位置不同。
	{"mcp.ImageSaver", func() bool { return mcp.ImageSaver != nil }},
}

// startupProbes 是 wireEventHooks 阶段必须接上的事件出口。
var startupProbes = []wiringProbe{
	{"aichat.Emit", func() bool { return aichat.Emit != nil }},
	{"aischedule.Emit", func() bool { return aischedule.Emit != nil }},
	{"browser.Emit", func() bool { return browser.Emit != nil }},
	{"cmdbridge.Emit", func() bool { return cmdbridge.Emit != nil }},
	{"notify.OnToastActivation", func() bool { return notify.OnToastActivation != nil }},
	{"reading.Emit", func() bool { return reading.Emit != nil }},
	{"run.Emit", func() bool { return run.Emit != nil }},
	{"terminal.Emit", func() bool { return terminal.Emit != nil }},
	{"watch.Emit", func() bool { return watch.Emit != nil }},
	{"watch.Logf", func() bool { return watch.Logf != nil }},
}
