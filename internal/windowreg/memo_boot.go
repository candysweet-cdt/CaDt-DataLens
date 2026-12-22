package windowreg

import "sync/atomic"

var memoWatchEpoch atomic.Uint64

func NextMemoWatchEpoch() uint64 { return memoWatchEpoch.Add(1) }

// memoBootRoute 默认使用 /memo.html，不改变绑定和持久化。
// 构建时可显式传入 -X datalens/internal/windowreg.memoBootRoute=legacy 回退旧入口。
var memoBootRoute = "standalone"

// UseStandaloneMemoEntry 决定 ModeMemo 是否装配独立便签入口。
func UseStandaloneMemoEntry() bool { return memoBootRoute == "standalone" }
