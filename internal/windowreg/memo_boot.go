package windowreg

import "sync/atomic"

var memoWatchEpoch atomic.Uint64

func NextMemoWatchEpoch() uint64 { return memoWatchEpoch.Add(1) }

// memoBootRoute 控制便签独立入口是否启用；默认保持旧路由，只有显式
// -X datalens/internal/windowreg.memoBootRoute=standalone 的隔离实验构建才切入
// /memo.html，不改变绑定和持久化。
var memoBootRoute = "legacy"

// UseStandaloneMemoEntry 决定 ModeMemo 是否装配独立便签入口。
func UseStandaloneMemoEntry() bool { return memoBootRoute == "standalone" }
