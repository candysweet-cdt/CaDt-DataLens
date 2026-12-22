//go:build windows

package browser

// browser_hidden_reap_windows.go：隐藏式只读浏览器的回收面——空闲回收循环、未确认消失名额的重试、
// 关闭与按身份核验硬杀、profile 目录清理、启动清扫。实例表、创建与读取在 browser_hidden_windows.go。
//
// 善后的唯一口径：「关 → 等进程组退出 → 硬杀 → 核实归零 → 删目录 → 归还名额」。任何一步确认不了，
// 名额就保持占用（held），由回收循环重试——上界由结构保证，不依赖任何清理步骤成功。

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/appdata"
)

// hiddenReaperLoop 每 30 秒巡一遍：回收空闲超时的实例，重试尚未确认消失的名额。
func hiddenReaperLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		hiddenMu.Lock()
		h := hiddenHost
		var idle []*hiddenSlot
		for _, slot := range hiddenLive {
			if !slot.closing.Load() && len(slot.gate) == 0 && time.Since(slot.lastUsed) > hiddenIdleTimeout {
				slot.closing.Store(true)
				idle = append(idle, slot)
			}
		}
		held := make([]*hiddenSlot, 0, len(hiddenHeld))
		for slot := range hiddenHeld {
			held = append(held, slot)
		}
		hiddenMu.Unlock()
		if h == nil {
			continue
		}
		for _, slot := range idle {
			go h.hiddenReleaseSlot(slot, "空闲超时")
		}
		for _, slot := range held {
			h.hiddenReapHeld(slot)
		}
	}
}

// hiddenReapHeld 给「未确认消失」的名额再试一次。
//   - 调用闸被占着：释放流程正在等在途调用让路，实例还在被使用——不动；
//   - 创建任务还没结束：这一轮跳过，迟到的任务自己会收尾；
//   - 关闭善后还没执行过：交给它（destroyOnce 保证只跑一遍）；
//   - 已经关闭过、只是进程组当时没归零：数进程 → 硬杀 → 核实 → 归还。
//
// 最后一种不能走 hiddenDestroy：它的结果缓存在 destroyOnce 里（当时是 false），
// 再调多少次都只是读回旧的 false——进程哪怕下一秒就退了，名额也永远回不来。
func (h *Host) hiddenReapHeld(slot *hiddenSlot) {
	if len(slot.gate) != 0 {
		return
	}
	inst, ended := hiddenWaitCreated(slot, false)
	if !ended {
		return
	}
	if inst != nil && !inst.destroyed.Load() {
		if h.hiddenDestroy(inst, "回收未确认的名额") {
			hiddenFreeSlot(slot)
		}
		return
	}
	h.hiddenReapProcs(slot)
}

// hiddenReapProcs 是「实例已关闭（或从没建成）、进程组未确认消失」的名额的善后：
// 归零就删目录、归还名额；仍有残留就按身份核验硬杀，再等一轮核实。
func (h *Host) hiddenReapProcs(slot *hiddenSlot) {
	if !h.hiddenProcsGoneDir(slot.profileDir) {
		h.hiddenKillDir(slot.profileDir, "回收未确认的名额")
		if !h.hiddenWaitGoneDir(slot.profileDir, hiddenVerifyBudget) {
			return
		}
	}
	h.hiddenRemoveProfileDir(slot.profileDir, "")
	slot.mu.Lock()
	slot.inst = nil
	slot.mu.Unlock()
	hiddenFreeSlot(slot)
	h.logf("INFO", "hidden-browser：名额已归还（profile=%s）", slot.profileDir)
}

// ---- 关闭与硬杀 ----

// hiddenCloseLimit 是关闭任务的上限：默认 hiddenCloseBudget，测试经 Deps 调小来注入「宿主线程卡住」。
func (h *Host) hiddenCloseLimit() time.Duration {
	if d := h.deps.HiddenCloseBudget; d > 0 {
		return d
	}
	return hiddenCloseBudget
}

// hiddenCloseOnHost 关闭实例的 WebView2 控件（宿主线程调用；幂等）。
// Embed 就没成功的半成品没有控制器（库里已置空）——库的 Hide() 会对它空指针，这里直接返回。
// 关掉之后立刻置 zombie：控制器已不在，迟到的宿主任务（请求拦截的收尾等）不得再碰它的 COM 对象。
func hiddenCloseOnHost(inst *hiddenInstance) {
	if inst.zombie.Load() || !inst.embedded {
		return
	}
	if inst.chromium != nil {
		inst.chromium.MarkShuttingDown()
		_ = inst.chromium.Hide()
	}
	ctrl := inst.controller
	if ctrl == nil && inst.chromium != nil {
		ctrl = inst.chromium.GetController() // Embed 之后、赋值之前失败的半成品：控制器只在库里
	}
	if ctrl != nil {
		if err := wvControllerClose(ctrl); err != nil {
			inst.logf("WARN", "hidden-browser %s：控制器关闭失败：%v", inst.id, err)
		}
		inst.controller = nil
		inst.webview = nil
	}
	inst.closed.Store(true)
	inst.zombie.Store(true)
}

// hiddenDestroy 关闭实例并确认进程组消失，返回是否确认消失。幂等；结果缓存在 destroyOnce 里，
// 所以「关了但没确认归零」的名额不能靠再调它重试——那条路由 hiddenReapProcs 负责。
//
//	关闭任务只给 hiddenCloseBudget：超时说明宿主线程卡着、Close 发不出去，直接硬杀；
//	正常关闭后再核一遍进程数（进程树是异步退出的，实测约 0.5s 归零），不归零同样硬杀。
//	硬杀之后置 zombie：迟到的关闭任务与其它任务看到它就空转，不会去碰已死的 COM 指针。
//	硬杀路径不回收事件处理器在登记表里的引用、也不还控制器 / 内核的 COM 引用（原生侧的
//	对象已经没了，再 Release 风险大于收益）：几个小对象随实例一起等 GC，不累计。
func (h *Host) hiddenDestroy(inst *hiddenInstance, reason string) bool {
	inst.destroyOnce.Do(func() {
		inst.gone = h.hiddenDestroyInner(inst, reason)
		inst.destroyed.Store(true)
	})
	return inst.gone
}

func (h *Host) hiddenDestroyInner(inst *hiddenInstance, reason string) bool {
	started := time.Now()
	// 先关代理：页面可能还有请求挂在代理上（等一个十几秒的拨号），Chromium 关闭时会等它们收尾。
	// 代理一关，这些请求立即失败，控制器关闭才不会拖成「进程组 5 秒不退」。
	if inst.proxy != nil {
		_ = inst.proxy.Close()
		inst.proxy = nil
	}
	// closeOK 的口径是「控制器已经不在」：创建失败时就地关过、或 Embed 根本没成功的，都不必再上宿主线程
	closeOK := !inst.embedded || inst.closed.Load()
	if !closeOK && !inst.zombie.Load() {
		closeOK = browserHostRunWith(h.hiddenCloseLimit(), func() { hiddenCloseOnHost(inst) }) == nil
	}
	if closeOK {
		// 控制器已正常关闭：原生侧对事件处理器的引用随之归还，放掉登记表里的那一份。
		// 硬杀路径不放——进程组没了，但进程内的 COM 对象还在，迟到的 Release 仍可能打到处理器上。
		browserHandlerReleaseAll(inst.handlers)
	}
	gone := false
	if closeOK {
		gone = h.hiddenWaitGoneDir(inst.profileDir, hiddenCloseExitGrace)
	}
	if !gone {
		h.hiddenKillDir(inst.profileDir, reason)
		gone = h.hiddenWaitGoneDir(inst.profileDir, hiddenVerifyBudget)
		switch {
		case !gone:
			// 杀完还没归零：真正的异常，进冷却并让回收循环继续盯
			hiddenNoteFailure(h.logf, "硬杀后进程组仍未归零", errBrowserHostStuck)
		case !closeOK:
			// 关闭任务超时（宿主线程卡住）：运行时故障，冷却
			hiddenNoteFailure(h.logf, "关闭任务超时后硬杀", errBrowserHostStuck)
		default:
			// 关闭任务成功、只是进程树退得慢，硬杀已确认归零：不冷却，别惩罚后续调用
			inst.logf("WARN", "hidden-browser %s：关闭后进程树 %s 内未自行退出，已按身份核验硬杀", inst.id, hiddenCloseExitGrace)
		}
	}
	inst.zombie.Store(true)
	if gone {
		h.hiddenRemoveProfileDir(inst.profileDir, inst.id)
	}
	inst.logf("INFO", "hidden-browser %s：已回收（%s，%dms，关闭任务=%v，进程组归零=%v）",
		inst.id, reason, time.Since(started).Milliseconds(), closeOK, gone)
	return gone
}

func (h *Host) hiddenProcsGoneDir(dir string) bool {
	return h.deps.CountProfileProcesses(dir) == 0
}

func (h *Host) hiddenWaitGoneDir(dir string, limit time.Duration) bool {
	deadline := time.Now().Add(limit)
	for {
		if h.hiddenProcsGoneDir(dir) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// hiddenKillDir 按身份核验硬杀：镜像名是 msedgewebview2.exe 且命令行含该 profile 路径的进程才终止，
// 核验不过一律不杀（宁可占着名额，也不误杀应用自己的 WebView2）。先杀主进程，子进程会自行退出。
// 返回终止数；返回 -1 表示有进程核验不过、没能终止（调用方据此决定是否记冷却）。
func (h *Host) hiddenKillDir(dir, reason string) int {
	killed, err := h.deps.KillProfileProcesses(dir)
	if err != nil {
		h.logf("WARN", "hidden-browser：硬杀 %s 有进程未通过身份核验（%s），未终止：%v", filepath.Base(dir), reason, err)
		return -1
	}
	h.logf("WARN", "hidden-browser：硬杀 %s（%s）：经身份核验终止 %d 个进程（profile=%s）", filepath.Base(dir), reason, killed, dir)
	return killed
}

// hiddenRemoveProfileDir 删除 profile 目录，带退避重试：控制器 Close 之后进程树是异步退出的，
// 立刻删会被还没退出的 WebView2 进程拒绝（实测约 50ms 后可删）。仍失败则留给启动清扫。
func (h *Host) hiddenRemoveProfileDir(dir, id string) {
	var err error
	for _, delay := range []time.Duration{0, 100 * time.Millisecond, 300 * time.Millisecond, time.Second, 3 * time.Second} {
		time.Sleep(delay)
		if err = os.RemoveAll(dir); err == nil {
			if id != "" {
				h.logf("INFO", "hidden-browser %s：profile 目录已删除", id)
			}
			return
		}
	}
	h.logf("WARN", "hidden-browser：profile 目录删除失败，留给启动清扫：%s（%v）", dir, err)
}

// hiddenSweepStale 清扫上次运行遗留的 hidden-* 目录。只在首次使用隐藏浏览器之前跑一次：
// 只动修改时间早于 hiddenStaleAge 的（ActiveProfileDirs 是进程内注册表，看不到别的进程在用的实例），
// 先按身份核验终止占着目录的僵尸进程（它会锁住目录，让新实例的创建挂起），再删目录。
func (h *Host) hiddenSweepStale() {
	if h.deps.HiddenProfileRoot == "" && appdata.Root() == "" {
		return
	}
	root := h.hiddenProfileRoot()
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		if !e.IsDir() || !strings.HasPrefix(name, hiddenIDPrefix) {
			continue
		}
		dir := filepath.Join(root, name)
		if time.Since(hiddenNewestMTime(dir, 2)) < hiddenStaleAge {
			continue // 可能是别的进程正在用的
		}
		if h.deps.CountProfileProcesses != nil && h.deps.CountProfileProcesses(dir) > 0 && h.deps.KillProfileProcesses != nil {
			if killed, err := h.deps.KillProfileProcesses(dir); err != nil {
				h.logf("WARN", "hidden-browser：启动清扫终止僵尸进程时有进程未通过身份核验（%s）：%v", name, err)
			} else if killed > 0 {
				h.logf("WARN", "hidden-browser：启动清扫终止了 %d 个僵尸 WebView2 进程（%s）", killed, name)
			}
			deadline := time.Now().Add(hiddenVerifyBudget)
			for h.deps.CountProfileProcesses(dir) > 0 && time.Now().Before(deadline) {
				time.Sleep(100 * time.Millisecond)
			}
		}
		if err := os.RemoveAll(dir); err != nil {
			h.logf("WARN", "hidden-browser：启动清扫删除遗留 profile 失败：%s（%v）", name, err)
		} else {
			h.logf("INFO", "hidden-browser：启动清扫删除遗留 profile %s", name)
		}
	}
}

// hiddenNewestMTime 返回目录及其下 depth 层以内各项的最晚修改时间。
func hiddenNewestMTime(dir string, depth int) time.Time {
	newest := time.Time{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return newest
	}
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			continue
		}
		if info.ModTime().After(newest) {
			newest = info.ModTime()
		}
		if depth > 1 && e.IsDir() {
			if sub := hiddenNewestMTime(filepath.Join(dir, e.Name()), depth-1); sub.After(newest) {
				newest = sub
			}
		}
	}
	return newest
}
