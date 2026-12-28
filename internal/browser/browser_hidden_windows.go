//go:build windows

package browser

// browser_hidden_windows.go：隐藏式只读浏览器（AI 的 hidden_browser_read 工具）的实例生命周期：
// 绑定、名额池、创建、事件闸、请求拦截与读取流程。回收面（空闲回收 / 关闭与硬杀 / 清扫）在
// browser_hidden_reap_windows.go。
//
// 形态（阶段 0 实测选定）：控件**显示着**，但摆在父窗口客户区之外（Left = -宽 … Right = 0）。
// 隐藏态（IsVisible=false）拿不到帧驱动内容——requestAnimationFrame 只回调一次就停、
// IntersectionObserver 不触发；显示着则一切正常，哪怕宿主窗口最小化、被收进托盘（顶层窗口隐藏）
// 或控件被同级窗口盖住（审查时实测：三种状态下帧驱动内容都照常渲染）。
// Win32 语义保证子窗口被父窗口客户区裁剪：摆在客户区之外，屏上不会有它的任何像素。
// 控件窗口刚创建时是不可见的 0×0 矩形（实测），摆放到位之后才 Show，所以创建期间也没有裸露窗口。
// 只在调用期间 Show，调用结束 Hide；另外把 z 序压在主 WebView 之下，双保险。
//
// 资源硬保障（方案 §3.9）：隐藏实例最多 hiddenMaxInstances 组，名额在「进程组确认消失」之前
// 不释放；每次调用有总预算；关不掉就按身份核验硬杀；失败进冷却。上界由结构保证，
// 不依赖任何清理步骤成功。隐藏实例走独立的名额表，不进 browserInstances——可见标签的
// 全部绑定（含 BrowserEval / BrowserSetBounds）都找不到它，模型也就无法借道操作它。

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"datalens/internal/appdata"

	"github.com/wailsapp/go-webview2/pkg/edge"
)

var errHiddenZombie = errors.New("后台浏览器实例已回收")

// hiddenInstance 是一个隐藏实例：一个 WebView2 控件 + 它专用的回环代理。
type hiddenInstance struct {
	id         string // hidden-<会话id>
	session    string
	profileDir string // = 身份核验的依据：进程组里每个进程的命令行都带它
	ownerHWND  uintptr
	logf       func(level, format string, args ...any)
	validate   func(ctx context.Context, rawURL string) error

	proxy      GuardProxy
	chromium   *edge.Chromium
	controller *edge.ICoreWebView2Controller
	webview    *edge.ICoreWebView2
	env        *edge.ICoreWebView2Environment
	hwndCtl    uintptr
	pid        uint32
	handlers   []*browserEventHandler
	embedded   bool // Embed 成功过。没成功的半成品没有控制器（库里已置空），关闭任务不能去碰它

	navDone   atomic.Int32 // 0 等待中 / 1 成功 / 2 失败（宿主线程写，调用方 goroutine 读）；只认 navID 那一次导航
	navStatus atomic.Int32
	// navHTTP 是主文档响应的 HTTP 状态码（NavigationCompleted 回调写）。HTTP 4xx/5xx 在 WebView2
	// 里是 IsSuccess=false + WebErrorStatus=0（UNKNOWN），只能靠它把「未知错误」还原成 HTTP 状态。
	navHTTP   atomic.Int32
	dead      atomic.Bool // 内核错误：实例已隔离，只等关闭
	zombie    atomic.Bool // 控制器已关闭 / 进程组已被硬杀：此后任何宿主任务都不得再碰它的 COM 指针
	closed    atomic.Bool // 控制器已正常关闭（创建失败时就地关闭也算）
	destroyed atomic.Bool // 关闭善后已经执行过一遍（结果见 gone）

	// 导航关联（只在宿主线程读写）：调用方发起导航前「上膛」，NavigationStarting 把那一次的
	// NavigationId 记下来，NavigationCompleted 只认这个 id。不关联的话，上一次复位（about:blank）
	// 迟到的完成事件会被当成本次导航的结果——失败页变成「成功 + 空正文」。
	navArmed bool
	navID    uint64

	// 文件锁（只在宿主线程读写）：读取 file:// 期间顶层文档锁定在授权的那个文件上。前端只授权了
	// 起始地址，页面用 meta refresh / location 跳到别的本地文件会把它的正文带出来。lockURI 是绑定
	// 自己那次导航在 NavigationStarting 里报出的规范化地址；lockHit 记「拦下过跳转」（调用方要读）。
	lockFile bool
	lockURI  string
	lockHit  atomic.Bool

	destroyOnce sync.Once
	gone        bool // destroyOnce 的结果：进程组已确认消失
}

// hiddenSlot 是一个名额。同一会话最多一个名额、一个名额同时只跑一次调用。
type hiddenSlot struct {
	session    string
	profileDir string
	gate       chan struct{} // 同会话单飞：容量 1

	mu         sync.Mutex // 保护 inst / createDone
	inst       *hiddenInstance
	createDone chan struct{} // 本次创建任务真正跑完时关闭（含迟到执行）

	// 最近一次读取的目标与标题（hiddenMu 保护）：实例读完后会空闲保留一段时间，
	// 面板「终端」胶囊据此展示「空闲 · 上次读取」并允许用户点开可见标签页 / 释放实例。
	lastURL   string
	lastTitle string

	lastUsed time.Time // hiddenMu 保护
	closing  atomic.Bool
	release  sync.Once
}

// hiddenReadToken 是一次在途读取的登记项。登记发生在取名额之前——预检、排队等名额
// （最长 hiddenBusyWait）同样要能被用户从面板里停止，而那时还没有名额。
type hiddenReadToken struct {
	url       string // 预检通过后的目标；预检前为空
	startedAt time.Time
	cancel    context.CancelFunc
	stopped   atomic.Bool // 用户点过停止：读取返回时把错误换成明确的「已被用户停止」
}

// 名额池。live 是可接调用的名额，held 是关闭中 / 尚未确认消失的名额——两者都占名额。
// 同一会话在同一时刻最多占一个名额（live 或 held）：两个名额会共用同一个 profile 目录。
var (
	hiddenMu            sync.Mutex
	hiddenLive          = map[string]*hiddenSlot{}
	hiddenHeld          = map[*hiddenSlot]struct{}{}
	hiddenReads         = map[string][]*hiddenReadToken{} // 在途读取（含还没拿到名额的）
	hiddenHost          *Host                             // 名额池属于首个使用它的宿主（生产只有一个）：回收循环用它做善后
	hiddenReaperOnce    sync.Once
	hiddenSweepOnce     sync.Once
	hiddenFailures      int
	hiddenCooldownUntil time.Time
	hiddenBreakerUntil  time.Time
)

// ---- 绑定方法 ----

// BrowserReadHidden 在本会话的隐藏浏览器里导航到 url，等脚本渲染后返回
// {title, url, text, links, truncated, settled, elapsedMs}。只读：没有点击、输入、脚本、截图。
//
// sessionID 由前端从 ctx.session.id 传入，实例与 profile 名都在这里推导（命名只有一处真源）。
// http/https 先过公网预检；file:// 信任前端已走读授权链。任何一步超时都按
// 「停止加载 → 关闭 → 核实」善后，调用方一定在预算内拿到结果或明确错误。
func (h *Host) BrowserReadHidden(ctx context.Context, sessionID, url string, waitMs, maxChars int) (map[string]any, error) {
	session, err := hiddenSessionID(sessionID)
	if err != nil {
		return nil, err
	}
	waitMs, maxChars = hiddenClampWait(waitMs), hiddenClampChars(maxChars)
	if h.deps.ValidateURL == nil || h.deps.NewGuardProxy == nil ||
		h.deps.CountProfileProcesses == nil || h.deps.KillProfileProcesses == nil {
		return nil, errHiddenNoDeps
	}

	// 在途读取登记（先于预检与取名额）：面板「终端」胶囊据此显示「读取中」，用户点停止
	// 时用它打断预检 / 排队 / 创建 / 导航中的任意一段。取消只作用于本次调用（readCtx）。
	readCtx, cancel := context.WithCancel(ctx)
	token := &hiddenReadToken{startedAt: time.Now(), cancel: cancel}
	hiddenMu.Lock()
	hiddenReads[session] = append(hiddenReads[session], token)
	hiddenMu.Unlock()
	defer func() {
		cancel()
		hiddenMu.Lock()
		list := hiddenReads[session]
		for i, item := range list {
			if item == token {
				list = append(list[:i], list[i+1:]...)
				break
			}
		}
		if len(list) == 0 {
			delete(hiddenReads, session)
		} else {
			hiddenReads[session] = list
		}
		hiddenMu.Unlock()
	}()

	// 预检（含域名解析）放在取名额之前：不合法的地址不值得占一次名额。预检返回规范化后的地址，
	// 后面只导航它——校验的和导航的必须是同一个串，否则「修剪空白、换一种拼写」就能绕开校验
	target, err := hiddenCheckURL(h.deps, readCtx, url)
	if err != nil {
		return nil, hiddenReadError(token, err)
	}
	hiddenMu.Lock()
	token.url = target
	hiddenMu.Unlock()
	// 上次运行遗留的 hidden-* 目录在任何隐藏实例创建之前清扫一次（进程内一次就够）
	hiddenSweepOnce.Do(h.hiddenSweepStale)

	slot, err := h.hiddenAcquire(readCtx, session)
	if err != nil {
		return nil, hiddenReadError(token, err)
	}
	defer func() { <-slot.gate }()
	hiddenMu.Lock()
	slot.lastURL = target
	slot.lastTitle = ""
	hiddenMu.Unlock()

	inst, err := h.hiddenEnsure(readCtx, slot)
	if err != nil {
		return nil, hiddenReadError(token, err)
	}
	res, err := h.hiddenRead(readCtx, slot, inst, hiddenReadReq{target: target, waitMs: waitMs, maxChars: maxChars})
	return res, hiddenReadError(token, err)
}

// hiddenReadError 把「用户停止」从取消链路的通用错误里辨认出来：停止后等待原语返回的
// context.Canceled / 实例回收错误对模型没有意义，统一换成可读文案。token.stopped 只由
// BrowserHiddenStop 置真；读取自然结束（成功或页面自身失败）时原样返回。
func hiddenReadError(token *hiddenReadToken, err error) error {
	if err == nil {
		return nil
	}
	if token.stopped.Load() {
		return errHiddenStopped
	}
	return err
}

// BrowserHiddenRelease 释放某个会话的隐藏实例并删除它的 profile。幂等；没有实例时也返回 nil。
// 会话删除时由前端清理链调用。回收在后台进行，不阻塞调用方。
func (h *Host) BrowserHiddenRelease(sessionID string) error {
	session, err := hiddenSessionID(sessionID)
	if err != nil {
		return err
	}
	hiddenMu.Lock()
	slot := hiddenLive[session]
	hiddenMu.Unlock()
	if slot != nil {
		go h.hiddenReleaseSlot(slot, "会话已删除")
	}
	return nil
}

// BrowserHiddenStatus 返回本会话隐藏实例的运行态，供面板「终端」胶囊展示与用户停止。
// live=false 表示没有可用的实例（从未创建 / 已回收）；其余字段只在 live 时有意义：
//   - reading：正在执行一次读取（此时点停止会取消这次读取）
//   - ready：实例已创建完成（false 时还在创建）
//   - url / title：最近一次读取的目标与标题（标题要等读取完成才更新）
//   - idleMs：距上次使用（创建或读取完成）的毫秒数，空闲超时的实例由回收循环回收
func (h *Host) BrowserHiddenStatus(sessionID string) (map[string]any, error) {
	session, err := hiddenSessionID(sessionID)
	if err != nil {
		return nil, err
	}
	hiddenMu.Lock()
	defer hiddenMu.Unlock()
	tokens := hiddenReads[session]
	slot := hiddenLive[session]
	if slot != nil && slot.closing.Load() {
		slot = nil
	}
	if len(tokens) == 0 && slot == nil {
		return map[string]any{"live": false}, nil
	}
	out := map[string]any{
		"live":    true,
		"reading": len(tokens) > 0,
		"ready":   false,
		"url":     "",
		"title":   "",
		"ageMs":   int64(0),
		"idleMs":  int64(0),
	}
	if len(tokens) > 0 {
		// 同会话正常只有一个；万一有重复调用，第一个是已经拿到调用闸的那个
		token := tokens[0]
		out["url"] = token.url
		out["ageMs"] = time.Since(token.startedAt).Milliseconds()
	}
	if slot != nil {
		slot.mu.Lock()
		out["ready"] = slot.inst != nil
		slot.mu.Unlock()
		if out["url"] == "" {
			out["url"] = slot.lastURL
		}
		out["title"] = slot.lastTitle
		out["idleMs"] = time.Since(slot.lastUsed).Milliseconds()
		if len(tokens) == 0 {
			out["ageMs"] = out["idleMs"]
		}
	}
	return out, nil
}

// BrowserHiddenStop 停止本会话的后台浏览器：取消在途读取（预检 / 排队 / 创建 / 导航任意一段），
// 并按标准善后「关 → 核实进程组 → 归还名额」回收已经存在的实例。幂等；什么都没在跑时也返回 nil。
func (h *Host) BrowserHiddenStop(sessionID string) error {
	session, err := hiddenSessionID(sessionID)
	if err != nil {
		return err
	}
	hiddenMu.Lock()
	// 复制一份 token 切片：读取结束路径会在锁内原地压缩 hiddenReads 的底层数组，
	// 锁外直接遍历共享底层数组是数据竞争（即便当前后果只是重复 cancel）。
	tokens := append([]*hiddenReadToken(nil), hiddenReads[session]...)
	for _, token := range tokens {
		token.stopped.Store(true)
	}
	slot := hiddenLive[session]
	hiddenMu.Unlock()
	for _, token := range tokens {
		token.cancel()
	}
	if slot != nil {
		go h.hiddenReleaseSlot(slot, "用户已停止")
	}
	return nil
}

// hiddenReleaseByOwner 释放归属指定宿主窗口的全部隐藏实例（窗口关闭时回收）。
func (h *Host) hiddenReleaseByOwner(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	hiddenMu.Lock()
	var targets []*hiddenSlot
	for _, slot := range hiddenLive {
		slot.mu.Lock()
		owner := uintptr(0)
		if slot.inst != nil {
			owner = slot.inst.ownerHWND
		}
		slot.mu.Unlock()
		if owner == hwnd {
			targets = append(targets, slot)
		}
	}
	hiddenMu.Unlock()
	for _, slot := range targets {
		go h.hiddenReleaseSlot(slot, "宿主窗口关闭")
	}
}

// ---- 名额 ----

func (h *Host) hiddenProfileRoot() string {
	if h.deps.HiddenProfileRoot != "" {
		return h.deps.HiddenProfileRoot
	}
	return filepath.Join(appdata.Root(), ProfileRoot)
}

func (h *Host) hiddenProfileDir(session string) string {
	return filepath.Join(h.hiddenProfileRoot(), hiddenProfileName(session))
}

// hiddenPoolRegister 记下名额池的宿主并启动回收循环（都只做一次）。
func hiddenPoolRegister(h *Host) {
	if hiddenHost == nil {
		hiddenHost = h
	}
	hiddenReaperOnce.Do(func() { go hiddenReaperLoop() })
}

func hiddenCooldownRemainingLocked() time.Duration {
	now := time.Now()
	if now.Before(hiddenBreakerUntil) {
		return hiddenBreakerUntil.Sub(now)
	}
	if now.Before(hiddenCooldownUntil) {
		return hiddenCooldownUntil.Sub(now)
	}
	return 0
}

func hiddenCooldownError(rem time.Duration) error {
	return fmt.Errorf("%w（约 %.0fs 后恢复）", errHiddenCooldown, rem.Seconds())
}

// hiddenNoteFailure 记一次失败并进入冷却：5s → 10s → 20s → 40s → 60s（封顶）；成功一次清零。
// 每连续 5 次失败熔断 10 分钟。
func hiddenNoteFailure(logf func(level, format string, args ...any), what string, err error) {
	hiddenMu.Lock()
	hiddenFailures++
	// 冷却 5s → 10s → 20s → 40s → 60s（封顶）。成功一次清零（hiddenNoteSuccess）
	shift := hiddenFailures - 1
	if shift > 4 {
		shift = 4
	}
	wait := hiddenCooldownBase << uint(shift)
	if wait > hiddenCooldownMax {
		wait = hiddenCooldownMax
	}
	hiddenCooldownUntil = time.Now().Add(wait)
	breaker := ""
	// 每连续 5 次失败熔断一次：按「次数是 5 的倍数」判。只在恰好第 5 次判的话，熔断到期后
	// 还在失败（第 6、7… 次）就只剩冷却，持续性故障不再被熔断。
	if hiddenFailures%hiddenBreakerAfter == 0 {
		hiddenBreakerUntil = time.Now().Add(hiddenBreakerFor)
		breaker = fmt.Sprintf("，连续 %d 次失败，熔断 %.0f 分钟", hiddenFailures, hiddenBreakerFor.Minutes())
	}
	failures := hiddenFailures
	hiddenMu.Unlock()
	if logf != nil {
		logf("WARN", "hidden-browser：%s失败（连续 %d 次），冷却 %.0fs%s：%v", what, failures, wait.Seconds(), breaker, err)
	}
}

func hiddenNoteSuccess() {
	hiddenMu.Lock()
	hiddenFailures = 0
	hiddenCooldownUntil = time.Time{}
	hiddenBreakerUntil = time.Time{}
	hiddenMu.Unlock()
}

// hiddenTakeGate 在 deadline 之前尝试占住信号闸；ctx 取消或超时返回 false。
func hiddenTakeGate(ctx context.Context, gate chan struct{}, deadline time.Time) bool {
	select {
	case gate <- struct{}{}:
		return true
	default:
	}
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case gate <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	case <-timer.C:
		return false
	}
}

// hiddenPickVictimLocked 挑「最久未用且此刻空闲」的名额并预占（置 closing，之后新调用不会再选它）。
// 调用方持有 hiddenMu。
func hiddenPickVictimLocked() *hiddenSlot {
	var victim *hiddenSlot
	for _, slot := range hiddenLive {
		if len(slot.gate) != 0 || slot.closing.Load() {
			continue
		}
		if victim == nil || slot.lastUsed.Before(victim.lastUsed) {
			victim = slot
		}
	}
	if victim != nil {
		victim.closing.Store(true)
	}
	return victim
}

// hiddenHeldForLocked 报告某会话是否还有「未确认消失」的旧名额。调用方持有 hiddenMu。
func hiddenHeldForLocked(session string) bool {
	for slot := range hiddenHeld {
		if slot.session == session {
			return true
		}
	}
	return false
}

// hiddenTakeSlot 找到或新建本会话的名额。调用方持有 hiddenMu；它可能挑出一个待淘汰的名额（victim），
// 淘汰要同步释放，得等调用方放开锁之后再做。两者都没有表示「池里都忙」或「该会话的旧名额还在回收」。
func (h *Host) hiddenTakeSlotLocked(session string) (slot, victim *hiddenSlot, err error) {
	hiddenPoolRegister(h)
	if slot = hiddenLive[session]; slot != nil {
		return slot, nil, nil
	}
	if rem := hiddenCooldownRemainingLocked(); rem > 0 {
		return nil, nil, hiddenCooldownError(rem)
	}
	// 该会话的旧名额还没确认消失：它的进程组可能还占着同一个 profile 目录，另建一个会撞在一起
	//（新实例的创建挂到超时、旧名额的目录清理删到新实例）。等它归还。
	if hiddenHeldForLocked(session) {
		return nil, nil, nil
	}
	// 池里有正在淘汰 / 善后的名额：等它确认消失再决定。held 不计入 hiddenLive 的
	// closing 扫描，若不在这里挡一下，一次取名额会在 250ms 重试里连续挑第二个受害者，
	// 把其它会话的空闲实例也一起杀掉（旧同步实现只淘汰一个）。
	if len(hiddenHeld) > 0 {
		return nil, nil, nil
	}
	if len(hiddenLive)+len(hiddenHeld) < hiddenMaxInstances {
		slot = &hiddenSlot{
			session:    session,
			profileDir: h.hiddenProfileDir(session),
			gate:       make(chan struct{}, 1),
			lastUsed:   time.Now(),
		}
		hiddenLive[session] = slot
		return slot, nil, nil
	}
	// 已经有名额在关闭（上一轮淘汰 / 用户停止）：等它归还再决定，避免一次取名额连挑多个受害者。
	for _, other := range hiddenLive {
		if other.closing.Load() {
			return nil, nil, nil
		}
	}
	// 满员：淘汰最久未用的空闲实例。都在忙就等一等（别的调用有自己的预算，总会结束）
	return nil, hiddenPickVictimLocked(), nil
}

// hiddenAcquire 取本会话的名额：没有就新建（满员时淘汰最久未用的空闲实例），再占住它的调用闸
// （同会话单飞）。拿不到就每 250ms 重试，直到 hiddenBusyWait；期间 ctx 取消立刻返回。
func (h *Host) hiddenAcquire(ctx context.Context, session string) (*hiddenSlot, error) {
	deadline := time.Now().Add(hiddenBusyWait)
	for {
		if err := ctx.Err(); err != nil {
			return nil, fmt.Errorf("读取被取消：%w", err)
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("%w（%d 个名额都在使用中）", errHiddenBusy, hiddenMaxInstances)
		}
		hiddenMu.Lock()
		slot, victim, err := h.hiddenTakeSlotLocked(session)
		hiddenMu.Unlock()
		if err != nil {
			return nil, err
		}
		if victim != nil {
			// 淘汰放到后台：释放流程要等受害者的调用让路（最长 hiddenBusyWait），同步跑会把
			// 当前调用一起卡住——用户点停止后取消要能立刻生效。受害者被移出 hiddenLive 后
			// 下一轮自然看到「满员」，由 hiddenPause 的 250ms 节流等待它归还。
			go h.hiddenReleaseSlot(victim, "名额已满，淘汰最久未用的实例")
			continue
		}
		if slot != nil && hiddenTakeGate(ctx, slot.gate, deadline) {
			// 拿到闸之后再确认名额仍然有效：刚好被回收 / 被淘汰的名额不能再用
			hiddenMu.Lock()
			valid := hiddenLive[session] == slot && !slot.closing.Load()
			hiddenMu.Unlock()
			if valid {
				return slot, nil
			}
			<-slot.gate
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, fmt.Errorf("读取被取消：%w", err)
		}
		if !hiddenPause(ctx, 250*time.Millisecond) {
			return nil, fmt.Errorf("读取被取消：%w", ctx.Err())
		}
	}
}

func hiddenPause(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// hiddenHoldSlot 把一个名额转成「未确认消失」：从会话表摘除、继续占名额，由回收循环重试善后。
func hiddenHoldSlot(slot *hiddenSlot) {
	hiddenMu.Lock()
	defer hiddenMu.Unlock()
	slot.closing.Store(true)
	if hiddenLive[slot.session] == slot {
		delete(hiddenLive, slot.session)
	}
	hiddenHeld[slot] = struct{}{}
}

func hiddenFreeSlot(slot *hiddenSlot) {
	hiddenMu.Lock()
	defer hiddenMu.Unlock()
	if hiddenLive[slot.session] == slot {
		delete(hiddenLive, slot.session)
	}
	delete(hiddenHeld, slot)
}

// hiddenReleaseSlot 释放一个名额：等它的调用与创建让开，销毁实例，确认进程组消失后归还名额。
// 幂等（同一个名额只释放一次）。调用方不得持有 hiddenMu。
func (h *Host) hiddenReleaseSlot(slot *hiddenSlot, reason string) {
	slot.release.Do(func() { h.hiddenReleaseSlotInner(slot, reason) })
}

func (h *Host) hiddenReleaseSlotInner(slot *hiddenSlot, reason string) {
	hiddenHoldSlot(slot)
	// 等正在进行的调用让出闸。调用有自己的预算，正常情况下总会结束；
	// 真卡死了就不等了——随后销毁实例会让它剩下的宿主任务全部落空。
	tookGate := hiddenTakeGate(context.Background(), slot.gate, time.Now().Add(hiddenBusyWait))

	inst, _ := hiddenWaitCreated(slot, true)
	if inst != nil {
		h.hiddenDestroy(inst, reason)
		slot.mu.Lock()
		if slot.inst == inst && inst.gone {
			slot.inst = nil
		}
		slot.mu.Unlock()
	} else if !h.hiddenProcsGoneDir(slot.profileDir) {
		// 没有存活实例也要核一遍：半成品（创建到一半失败）同样可能留下进程
		h.hiddenKillDir(slot.profileDir, reason)
		if h.hiddenWaitGoneDir(slot.profileDir, hiddenVerifyBudget) {
			h.hiddenRemoveProfileDir(slot.profileDir, "")
		}
	}
	slot.mu.Lock()
	left := slot.inst
	slot.mu.Unlock()
	// 进程组确认消失才归还名额；确认不了就留在 held 里，由回收循环重试
	if left == nil && h.hiddenProcsGoneDir(slot.profileDir) {
		hiddenFreeSlot(slot)
	}
	if tookGate {
		<-slot.gate
	}
}

// hiddenWaitCreated 等名额的创建任务出结果（可能还在宿主线程队列里），返回它的实例与
// 「创建任务是否已经结束」。wait=false 时不等（回收循环用）；wait=true 时最多等到创建预算用尽。
// ended=false 时实例不可信：迟到的任务自己会收尾（名额已置 closing，它不会建、建完也会就地关）。
func hiddenWaitCreated(slot *hiddenSlot, wait bool) (*hiddenInstance, bool) {
	slot.mu.Lock()
	done := slot.createDone
	slot.mu.Unlock()
	if done != nil {
		select {
		case <-done:
		default:
			if !wait {
				return nil, false
			}
			timer := time.NewTimer(hiddenCreateBudget + hiddenStepBudget)
			defer timer.Stop()
			select {
			case <-done:
			case <-timer.C:
				return nil, false
			}
		}
	}
	slot.mu.Lock()
	defer slot.mu.Unlock()
	return slot.inst, true
}

// ---- 创建 ----

// hiddenEnsure 取名额里的存活实例；没有（或已失效）就新建一个。调用方持有名额的调用闸。
func (h *Host) hiddenEnsure(ctx context.Context, slot *hiddenSlot) (*hiddenInstance, error) {
	slot.mu.Lock()
	inst := slot.inst
	slot.mu.Unlock()
	if inst != nil {
		if !inst.dead.Load() && !inst.zombie.Load() {
			return inst, nil
		}
		// 失效实例：先回收再重建
		if !h.hiddenRetire(slot, inst, "实例已失效") {
			return nil, errHiddenUnrecover
		}
	}
	hiddenMu.Lock()
	cool := hiddenCooldownRemainingLocked()
	hiddenMu.Unlock()
	if cool > 0 {
		return nil, hiddenCooldownError(cool)
	}
	hwnd := h.parentFor(ctx)
	if hwnd == 0 {
		return nil, errHiddenNoWindow
	}
	// profile 目录必须是绝对路径：它是身份核验的依据，要和进程命令行里的逐字对得上。
	// 应用数据目录没就绪时它会退化成相对路径，进程组就永远「数不到」——名额归还与硬杀全部落空。
	if root := h.hiddenProfileRoot(); !filepath.IsAbs(root) {
		return nil, errors.New("后台浏览器不可用：应用数据目录未就绪")
	}

	inst = &hiddenInstance{
		id:         hiddenInstanceID(slot.session),
		session:    slot.session,
		profileDir: slot.profileDir,
		ownerHWND:  hwnd,
		logf:       h.logf,
		validate:   h.deps.ValidateURL,
	}
	proxy, err := h.deps.NewGuardProxy()
	if err != nil {
		hiddenNoteFailure(h.logf, "新建回环代理", err)
		return nil, fmt.Errorf("后台浏览器不可用（回环代理启动失败）：%w", err)
	}
	inst.proxy = proxy
	inst.logf("INFO", "hidden-browser %s：开始创建（profile=%s，代理=%s）", inst.id, inst.profileDir, proxy.Addr())

	done := make(chan struct{})
	slot.mu.Lock()
	slot.createDone = done
	slot.mu.Unlock()

	started := time.Now()
	var createErr error
	// 看门狗比 Embed 自己的上限（hiddenCreateBudget）多留一步：两者等长的话，慢盘上谁先到期看时序，
	// 健康的实例会被迟到关闭。
	jobErr := browserHostRunWith(hiddenCreateBudget+hiddenStepBudget, func() {
		defer close(done) // 任务真正跑完（成功、失败、还是迟到执行）
		if slot.closing.Load() {
			createErr = errHiddenReleased
			return
		}
		createErr = hiddenCreateOnHost(inst, hwnd)
		// 身份自检：自己的进程组必须数得到。数不到说明「profile 目录 ↔ 进程命令行」对不上（路径被
		// 规范化、8.3 短名之类），之后的硬杀与「名额在进程组确认消失前不释放」都会落空——宁可拒用。
		if createErr == nil && h.deps.CountProfileProcesses(inst.profileDir) == 0 {
			inst.logf("ERROR", "hidden-browser %s：新实例的进程组识别不到（profile=%s），已就地关闭", inst.id, inst.profileDir)
			hiddenCloseOnHost(inst)
			createErr = errHiddenIdentity
		}
		// 失败的半成品也发布：回收流程要靠它找到 profile
		slot.mu.Lock()
		slot.inst = inst
		slot.mu.Unlock()
		if createErr == nil && slot.closing.Load() {
			// 创建期间被要求释放：调用方已经放弃，这里就地关掉；名额由释放流程核实后归还
			hiddenCloseOnHost(inst)
		}
	})
	// 调用方在预算内没等到结果也算失败（善后由任务自己完成：它看到 closing 就不建，建完发现 closing 就地关）
	if jobErr != nil {
		hiddenHoldSlot(slot)
	}
	if jobErr != nil || createErr != nil || inst.dead.Load() {
		if errors.Is(createErr, errHiddenReleased) {
			return nil, errHiddenReleased
		}
		cause := createErr
		if cause == nil {
			cause = jobErr
		}
		if jobErr == nil && !slot.closing.Load() {
			h.hiddenRetire(slot, inst, "创建失败")
		}
		hiddenNoteFailure(h.logf, "创建隐藏实例", cause)
		inst.logf("ERROR", "hidden-browser %s：创建失败（%dms）：%v", inst.id, time.Since(started).Milliseconds(), cause)
		return nil, fmt.Errorf("后台浏览器创建失败：%w", cause)
	}
	inst.logf("INFO", "hidden-browser %s：实例已创建（%dms，浏览器主进程 pid=%d）", inst.id, time.Since(started).Milliseconds(), inst.pid)
	hiddenMu.Lock()
	slot.lastUsed = time.Now()
	hiddenMu.Unlock()
	if slot.closing.Load() {
		return nil, errHiddenReleased
	}
	return inst, nil
}

// hiddenRetire 回收一个实例并把名额里的引用清掉；返回进程组是否已确认消失。
// 没确认消失时名额保持占用（转交回收循环重试），不新建、不顶替。
func (h *Host) hiddenRetire(slot *hiddenSlot, inst *hiddenInstance, reason string) bool {
	gone := h.hiddenDestroy(inst, reason)
	slot.mu.Lock()
	if slot.inst == inst && gone {
		slot.inst = nil
	}
	slot.mu.Unlock()
	if !gone {
		hiddenHoldSlot(slot)
	}
	return gone
}

// hiddenCreateOnHost 在宿主线程上创建隐藏实例（宿主线程调用）。
func hiddenCreateOnHost(inst *hiddenInstance, hwnd uintptr) error {
	c := edge.NewChromium()
	// 库的 errorCallback 已本地补丁为「只回调、不退出」；这里把出错实例隔离掉
	c.SetErrorCallback(func(err error) {
		if !inst.dead.Swap(true) {
			inst.logf("ERROR", "hidden-browser %s 内核错误（实例已隔离）：%v", inst.id, err)
		}
	})
	// 前置修复后的 Embed 自带上限：创建失败 / 超时都会在预算内返回 false，不再永久卡住宿主线程
	c.EmbedTimeout = hiddenCreateBudget
	c.DataPath = inst.profileDir
	c.AdditionalBrowserArgs = hiddenBrowserArgs(inst.proxy.Addr())
	// 权限一律拒绝：定位、摄像头、剪贴板……隐藏页面没有任何正当用途需要它们
	c.SetGlobalPermission(edge.CoreWebView2PermissionStateDeny)
	c.NavigationCompletedCallback = func(_ *edge.ICoreWebView2, args *edge.ICoreWebView2NavigationCompletedEventArgs) {
		// 只认调用方发起的那次导航（NavigationId 关联，见 hiddenAttachGuards 的 navGuard）：
		// 复位用的 about:blank、页面自己发起的后续导航，完成事件都不算数
		if id, _ := wvNavCompletedID(args); id != inst.navID {
			return
		}
		ok, status := wvNavCompletedStatus(args)
		inst.navStatus.Store(status)
		if !ok {
			if code, has := wvNavCompletedHTTPStatus(args); has {
				inst.navHTTP.Store(code)
			}
			inst.logf("WARN", "hidden-browser %s：导航未成功（WebErrorStatus=%d：%s，HTTP=%d）", inst.id, status, hiddenWebErrorHint(status), inst.navHTTP.Load())
		}
		if ok {
			inst.navDone.Store(1)
		} else {
			inst.navDone.Store(2)
		}
	}
	c.ProcessFailedCallback = func(_ *edge.ICoreWebView2, args *edge.ICoreWebView2ProcessFailedEventArgs) {
		// 0 浏览器主进程退出 / 1 渲染进程退出 / 2 渲染进程无响应 / 3 子框架渲染进程退出 / 4 工具进程 / 5 沙箱助手 / 6 GPU
		kind := int32(-1)
		if args != nil {
			if k, err := args.GetProcessFailedKind(); err == nil {
				kind = int32(k)
			}
		}
		inst.logf("WARN", "hidden-browser %s：WebView2 进程失败（kind=%d）", inst.id, kind)
		inst.navStatus.Store(kindProcessFailed)
		inst.navDone.Store(2) // 让等导航 / 等就绪的调用方立刻返回，不当成功
	}
	c.WebResourceRequestedCallback = func(req *edge.ICoreWebView2WebResourceRequest, args *edge.ICoreWebView2WebResourceRequestedEventArgs) {
		defer func() {
			if r := recover(); r != nil {
				inst.logf("WARN", "hidden-browser %s：请求拦截回调 panic（已忽略）：%v", inst.id, r)
			}
		}()
		hiddenOnRequest(inst, req, args)
	}
	inst.chromium = c
	before := browserWebviewChildren(hwnd)
	if !c.Embed(hwnd) {
		return fmt.Errorf("创建浏览器控件失败：%w", c.EmbedErr())
	}
	inst.embedded = true
	for h := range browserWebviewChildren(hwnd) {
		if !before[h] {
			inst.hwndCtl = h
			break
		}
	}
	ctrl := c.GetController()
	wv, err := ctrl.GetCoreWebView2()
	if err != nil {
		return fmt.Errorf("获取浏览器内核失败：%w", err)
	}
	inst.controller, inst.webview, inst.env = ctrl, wv, c.Environment()
	var pid uint32
	hr, _, _ := syscall.SyscallN(wvProc(wv, wvSlotGetBrowserProcessID), uintptr(unsafe.Pointer(wv)), uintptr(unsafe.Pointer(&pid)))
	if hr == 0 {
		inst.pid = pid
	}
	// 辅层防线：全量资源请求进拦截回调（代理参数万一没生效时兜底）。WebSocket 握手不进这里，靠代理。
	c.AddWebResourceRequestedFilter("*", edge.COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)
	if err := hiddenApplySettings(inst); err != nil {
		return err
	}
	// 三段初始化脚本都是安全守卫，注册失败就没有它们：宁可创建失败，也不能带着缺口放出去
	for _, script := range []string{browserNewWindowGuardScript, hiddenWebRTCGuardScript, hiddenUIGuardScript} {
		if err := wvInitScript(wv, script); err != nil {
			return fmt.Errorf("注册页面守卫脚本失败：%w", err)
		}
	}
	if err := hiddenAttachGuards(inst); err != nil {
		return err
	}
	// 先摆到客户区之外、再隐藏：Embed 之后控件以库默认矩形存在着，两步之间不留可见窗口
	hiddenPlaceControl(inst, before)
	_ = c.Hide() // 形态 B：只在调用期间 Show
	return nil
}

// hiddenBrowserArgs 是隐藏实例的 Chromium 参数。
func hiddenBrowserArgs(proxyAddr string) []string {
	return []string{
		// 主层 SSRF 防线：全部请求交给进程内的回环代理，由它做拨号期校验（WebView2 不走 Go 的拨号器）。
		"--proxy-server=" + proxyAddr,
		// 取消 Chromium 对回环地址的默认绕过：不取消的话 127.0.0.1 的请求会绕过代理直连（实测）。
		"--proxy-bypass-list=<-loopback>",
		// 形态 B：控件要出帧驱动内容，后台节流全部关掉；宿主窗口最小化 / 被别的窗口盖住时照常渲染。
		"--disable-background-timer-throttling",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		// 用户看不见这个浏览器：页面不许出声（静音 + 有声自动播放要用户手势）
		"--mute-audio",
		"--autoplay-policy=document-user-activation-required",
	}
}

// hiddenApplySettings 关掉隐藏实例用不着、又可能弹出 UI 或落盘的默认行为。
func hiddenApplySettings(inst *hiddenInstance) error {
	st, err := inst.chromium.GetSettings()
	if err != nil {
		return fmt.Errorf("读取浏览器设置失败：%w", err)
	}
	// 阶段 0 实测：alert/confirm/prompt 在隐藏实例里会让页面卡到超时；关掉默认对话框后
	// alert 立即返回、confirm 返回 false、prompt 返回 null（挂空的 ScriptDialogOpening 处理器并不能抑制）。
	if err := st.PutAreDefaultScriptDialogsEnabled(false); err != nil {
		return fmt.Errorf("关闭默认脚本对话框失败：%w", err)
	}
	_ = st.PutAreDefaultContextMenusEnabled(false)
	_ = st.PutIsStatusBarEnabled(false)
	_ = st.PutAreDevToolsEnabled(false)
	_ = st.PutIsZoomControlEnabled(false)
	// 内置错误页关掉：导航失败时 NavigationCompleted 给出明确的 IsSuccess=false，
	// 工具据此报明确错误，而不是把「无法访问此网站」当成页面正文交给模型。
	_ = st.PutIsBuiltInErrorPageEnabled(false)
	return nil
}

// hiddenAttachGuards 挂三道事件闸：下载一律取消、非白名单方案的导航一律取消（子框架再拦网络共享）、
// 读取本地文件期间顶层文档锁定在授权的那个文件上。
func hiddenAttachGuards(inst *hiddenInstance) error {
	logf := inst.logf
	// 不挂它时，带 Content-Disposition: attachment 的响应会默认落到用户的下载目录（实测）。
	// 处理器构造与应用窗口共用（browser_download_windows.go），这里只定日志。
	inst.handlers = append(inst.handlers, newDownloadCancelHandler(logf, func() {
		inst.logf("INFO", "hidden-browser %s：已取消一次下载", inst.id)
	}))
	if err := wvAddDownloadCancel(inst.webview, inst.handlers[len(inst.handlers)-1]); err != nil {
		return fmt.Errorf("挂下载闸失败：%w", err)
	}
	// 顶层导航闸，一件事三用：外部协议（mailto:、自定义 scheme）可能拉起别的程序，按方案白名单取消；
	// 记下调用方那次导航的 NavigationId（完成事件只认它）；读取本地文件期间把顶层文档锁在授权文件上。
	navGuard := func(_, args uintptr) {
		if args == 0 {
			return
		}
		uri, err := wvSlotStringOut(unsafe.Pointer(args), wvNavStartingSlotGetUri)
		if err != nil {
			return
		}
		if !hiddenSchemeAllowed(uri) {
			_ = wvSlotPutBool(unsafe.Pointer(args), wvNavStartingSlotPutCancel, true)
			inst.logf("WARN", "hidden-browser %s：已拦截非白名单方案的导航 %q", inst.id, uri)
			return
		}
		if inst.navArmed && !hiddenIsAbout(uri) {
			inst.navArmed = false
			inst.navID, _ = wvSlotU64Out(unsafe.Pointer(args), wvNavStartingSlotGetNavigationID)
		}
		if inst.hiddenLockBlocks(uri) {
			inst.lockHit.Store(true)
			_ = wvSlotPutBool(unsafe.Pointer(args), wvNavStartingSlotPutCancel, true)
			inst.logf("WARN", "hidden-browser %s：已拦截本地文件页面的跳转 %q（顶层文档锁定在授权文件上）", inst.id, uri)
		}
	}
	inst.handlers = append(inst.handlers, newBrowserEventHandler(wvIIDNavigationStartingEventHandler, logf, navGuard))
	if err := wvAddHandler(unsafe.Pointer(inst.webview), wvSlotAddNavigationStarting, inst.handlers[len(inst.handlers)-1]); err != nil {
		return fmt.Errorf("挂导航闸失败：%w", err)
	}
	// 子框架导航闸：方案白名单之外再拦一道网络共享——file://主机/共享 的框架会走 SMB 去连别的机器
	frameGuard := func(_, args uintptr) {
		if args == 0 {
			return
		}
		uri, err := wvSlotStringOut(unsafe.Pointer(args), wvNavStartingSlotGetUri)
		if err != nil {
			return
		}
		if hiddenSchemeAllowed(uri) && !hiddenIsUNCFile(uri) {
			return
		}
		_ = wvSlotPutBool(unsafe.Pointer(args), wvNavStartingSlotPutCancel, true)
		inst.logf("WARN", "hidden-browser %s：已拦截子框架导航 %q", inst.id, uri)
	}
	inst.handlers = append(inst.handlers, newBrowserEventHandler(wvIIDFrameNavigationStartingEventHandler, logf, frameGuard))
	if err := wvAddHandler(unsafe.Pointer(inst.webview), wvSlotAddFrameNavigationStarting, inst.handlers[len(inst.handlers)-1]); err != nil {
		return fmt.Errorf("挂子框架导航闸失败：%w", err)
	}
	return nil
}

// hiddenIsAbout 报告地址是不是 about: 方案（复位用的 about:blank）。
func hiddenIsAbout(uri string) bool {
	return len(uri) > 5 && strings.EqualFold(uri[:5], "about")
}

// hiddenLockBlocks 判定一次顶层导航是否违反文件锁（宿主线程调用）。
// 读取 file:// 期间：第一次非 about 的 NavigationStarting 就是绑定自己发起的那次导航，记下它的规范化
// 地址作为锁定地址；之后顶层只放行回到锁定地址（reload）与 about:（复位用），其余一律取消——
// 页面跳去别的本地文件会带出没授权的内容，跳去网站也不是「读这个文件」。
func (inst *hiddenInstance) hiddenLockBlocks(uri string) bool {
	if !inst.lockFile || hiddenIsAbout(uri) {
		return false
	}
	if inst.lockURI == "" {
		inst.lockURI = uri
		return false
	}
	return uri != inst.lockURI
}

// hiddenPlaceControl 把控件摆到宿主窗口客户区之外，并把 z 序压到主 WebView 之下。
// before 是 Embed 之前宿主窗口下已有的 WebView2 子窗口（即主 WebView），拿它当 z 序锚点。
// 摆位原语与可见浏览器共用 browserPlaceOffscreen（browser_windows.go），只是尺寸固定为
// 隐藏读取的默认视口。
func hiddenPlaceControl(inst *hiddenInstance, before map[uintptr]bool) {
	scale := browserHwndDpiScale(inst.hwndCtl)
	if inst.hwndCtl == 0 {
		scale = browserHwndDpiScale(inst.ownerHWND)
	}
	var anchor uintptr
	for h := range before {
		anchor = h
		break
	}
	browserPlaceOffscreen(inst.chromium, inst.hwndCtl, anchor,
		int(math.Round(float64(hiddenViewportW)*scale)),
		int(math.Round(float64(hiddenViewportH)*scale)))
}

// hiddenOnRequest 是辅层防线（宿主线程回调）：对每个 http(s) 请求做公网预检，不合法就地合成拒绝。
// 代理才是主层（拿得到实际拨号 IP）；这里挡的是「代理参数没生效」的情形。
// 域名解析会占住宿主线程，所以取 deferral、换 goroutine 解析、再回宿主线程收尾。
func hiddenOnRequest(inst *hiddenInstance, req *edge.ICoreWebView2WebResourceRequest, args *edge.ICoreWebView2WebResourceRequestedEventArgs) {
	uri, err := req.GetUri()
	if err != nil {
		return
	}
	u, err := url.Parse(uri)
	if err != nil {
		return
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		// 本地页面的子资源若指向网络共享（file://主机/共享），会走 SMB 去连别的机器——拦掉。
		// 其余非 http(s)（file / data / blob / about）放行；外部协议由 NavigationStarting 取消。
		if u.Scheme == "file" && hiddenIsUNCFile(uri) {
			hiddenBlockRequest(inst, args)
			inst.logf("WARN", "hidden-browser %s：已拦截指向网络共享的本地文件请求 %s", inst.id, uri)
		}
		return
	}
	// 子资源只校验「协议 + 主机 + 端口」：带长查询串的完整地址会超过校验器的长度上限，
	// 那不是「非公网」，不能拦（主层代理对完整地址另有校验）。
	target := u.Scheme + "://" + u.Host + "/"
	if net.ParseIP(u.Hostname()) != nil {
		// IP 字面量不需要解析：同步判，不留悬挂时间
		ctx, cancel := context.WithTimeout(context.Background(), hiddenStepBudget)
		defer cancel()
		if err := inst.validate(ctx, target); err != nil {
			hiddenBlockRequest(inst, args)
			inst.logf("WARN", "hidden-browser %s：拦截非公网地址请求 %s（%v）", inst.id, uri, err)
		}
		return
	}
	def, err := args.GetDeferral()
	if err != nil {
		return // 拿不到 deferral 就只能放行：这里拖住不回，主层代理仍然管得到它
	}
	args.AddRef() // 离开回调后原生可能已释放参数对象，自己留一份引用
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), hiddenStepBudget)
		verr := inst.validate(ctx, target)
		cancel()
		_ = browserHostRun(func() {
			// 库的 ICoreWebView2Deferral.Release() 是上游 bug（调的是 AddRef），按 IUnknown::Release 自己放
			defer wvRelease(unsafe.Pointer(def))
			defer args.Release()
			if inst.zombie.Load() {
				return // 实例已回收：原生侧的引用随之作废
			}
			if verr != nil {
				hiddenBlockRequest(inst, args)
				inst.logf("WARN", "hidden-browser %s：拦截非公网域名请求 %s（%v）", inst.id, uri, verr)
			}
			_ = def.Complete()
		})
	}()
}

// hiddenBlockRequest 给请求合成一个拒绝响应（宿主线程调用）。
func hiddenBlockRequest(inst *hiddenInstance, args *edge.ICoreWebView2WebResourceRequestedEventArgs) {
	if inst.env == nil {
		return
	}
	resp, err := inst.env.CreateWebResourceResponse([]byte(hiddenProxyRefusal), 403, "Forbidden", "Content-Type: text/plain")
	if err != nil {
		return
	}
	_ = args.PutResponse(resp)
	resp.Release()
}

// ---- 读取 ----

// hiddenHostTask 在宿主线程上跑一个针对实例的短任务。实例已被硬杀或已关闭时直接报错、
// 不碰任何 COM 指针——迟到的任务（超时后才出队）全靠这一步挡住。
func hiddenHostTask(inst *hiddenInstance, limit time.Duration, fn func()) error {
	var taskErr error
	err := browserHostRunWith(limit, func() {
		if inst.zombie.Load() || inst.webview == nil || inst.controller == nil {
			taskErr = errHiddenZombie
			return
		}
		fn()
	})
	if err != nil {
		return err
	}
	return taskErr
}

// hiddenReadReq 是一次读取的入参（收成一个结构，免得参数越堆越多）。
type hiddenReadReq struct {
	target   string // 规范化后的地址：预检过的就是它，导航的也是它
	waitMs   int
	maxChars int
}

// hiddenReadRun 是一次读取的上下文：名额、实例、代理拒绝计数的基线。各阶段的不顺都交给它的
// *Failed 方法，「哪些是页面的事不进冷却、哪些是运行时故障要进」只有这一份口径。
type hiddenReadRun struct {
	h    *Host
	slot *hiddenSlot
	inst *hiddenInstance
	// 代理取局部引用：实例若在读取途中被回收，inst.proxy 会被置空，而这里还要读拒绝计数
	proxy GuardProxy
	// 拒绝计数按目标主机取基线：页面里指向内网的子资源被拒，不该把主文档的失败算成「被拒」
	targetHost    string
	hostRefusals  int64
	totalRefusals int64
}

func hiddenHostOf(target string) string {
	u, err := url.Parse(target)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// hiddenRead 是一次读取的全过程：显示 → 导航 → 等导航 → 等就绪 → 取文本 → 复位。
// 调用方持有名额的调用闸。任何一步出问题都在预算内拿到结果或明确错误。
func (h *Host) hiddenRead(ctx context.Context, slot *hiddenSlot, inst *hiddenInstance, req hiddenReadReq) (map[string]any, error) {
	started := time.Now()
	host := hiddenHostOf(req.target)
	run := &hiddenReadRun{h: h, slot: slot, inst: inst, proxy: inst.proxy, targetHost: host,
		hostRefusals: inst.proxy.RefusalsFor(host), totalRefusals: inst.proxy.Refusals()}
	lockFile := strings.HasPrefix(strings.ToLower(req.target), "file:")
	var navErr error
	if err := hiddenHostTask(inst, hiddenStepBudget, func() {
		// 形态 B：只在调用期间显示（控件在客户区之外，屏上不会有像素）
		_ = inst.chromium.Show()
		inst.navDone.Store(0)
		inst.navStatus.Store(0)
		inst.navHTTP.Store(0)
		inst.navArmed, inst.navID = true, 0
		inst.lockFile, inst.lockURI = lockFile, ""
		inst.lockHit.Store(false)
		navErr = wvNavigate(inst.webview, req.target)
	}); err != nil {
		return nil, h.hiddenLost(slot, inst, "发起导航", err)
	}
	if navErr != nil {
		_ = h.hiddenReset(inst)
		return nil, fmt.Errorf("导航失败：%w", navErr)
	}
	inst.logf("INFO", "hidden-browser %s：导航 %s", inst.id, req.target)
	if err := h.hiddenWaitNav(ctx, inst); err != nil {
		return nil, run.navFailed(err)
	}
	settled, err := h.hiddenWaitSettled(ctx, inst, time.Duration(req.waitMs)*time.Millisecond)
	if err != nil {
		return nil, run.settleFailed(err)
	}
	page, lockedURI, extractErr := h.hiddenExtract(inst, req.maxChars)
	redirected := inst.lockHit.Load()
	resetErr := h.hiddenReset(inst)
	if resetErr != nil {
		return nil, h.hiddenLost(slot, inst, "复位页面", resetErr)
	}
	if extractErr != nil {
		return nil, run.extractFailed(extractErr)
	}
	hiddenMu.Lock()
	slot.lastUsed = time.Now()
	hiddenMu.Unlock()
	if err := run.fileLockCheck(page, lockedURI, redirected); err != nil {
		return nil, err
	}
	// 主文档拿到的是代理的合成响应：不是页面正文，按明确错误报
	if refusal, isProxy := hiddenIsProxyRefusal(page.Text); isProxy {
		if refusal {
			// 预检过了、拨号期校验没过——正是 DNS 重绑定的那一次
			return nil, errHiddenBlockedDial
		}
		return nil, errors.New("后台浏览器无法连接该地址（域名解析不了或源站不可达）")
	}
	// 状态查询用：下一次打开「终端」弹层时能显示刚才读到的标题。放在全部检查之后，
	// 被文件锁 / 代理拒掉的页面不留下标题。
	hiddenMu.Lock()
	slot.lastTitle = page.Title
	hiddenMu.Unlock()
	hiddenNoteSuccess()
	inst.logf("INFO", "hidden-browser %s：读取完成（%dms，正文 %d 字符，就绪=%v）", inst.id, time.Since(started).Milliseconds(), len([]rune(page.Text)), settled)
	return hiddenResult(page, settled, time.Since(started)), nil
}

// navFailed 处理导航阶段的不顺，分四类：
//   - 页面自己跳走、被文件锁拦下：报「该文件会跳转」，实例复位后保留；
//   - 实例在读取途中被回收（会话删除 / 关窗 / 被淘汰 / 硬杀）：不是故障，原样报「已回收」；
//   - 主文档的目标被代理拒绝（预检过了、拨号期校验没过——正是 DNS 重绑定的那一次）；
//   - 其余（加载失败 / 超时 / 被取消 / 页面进程崩溃）：页面的事，回收实例但不进冷却。
func (r *hiddenReadRun) navFailed(err error) error {
	if r.inst.lockHit.Load() {
		_ = r.h.hiddenReset(r.inst)
		return errHiddenFileRedirect
	}
	if errors.Is(err, errHiddenReleased) {
		return err
	}
	if r.inst.dead.Load() {
		return r.h.hiddenLost(r.slot, r.inst, "页面加载", err)
	}
	// Chromium 对「被代理拒绝的主文档」直接判导航失败（WebErrorStatus=0），不展示 403 页面，所以靠拒绝计数辨认
	if r.proxy != nil && r.proxy.RefusalsFor(r.targetHost) > r.hostRefusals {
		r.h.hiddenRetire(r.slot, r.inst, "主文档被代理拒绝")
		return errHiddenBlockedDial
	}
	if r.inst.navStatus.Load() == 0 && r.proxy != nil && r.proxy.Refusals() > r.totalRefusals {
		// 目标主机没被拒，但这次读取里有别的地址被拒、主文档又以「未知错误」收场：多半是跳转目标在内网
		r.h.hiddenRetire(r.slot, r.inst, "主文档被代理拒绝")
		return fmt.Errorf("%w（页面跳转到的地址）", errHiddenBlockedDial)
	}
	return r.pageFailed(err)
}

// pageFailed 是「页面自己的问题」的统一善后：回收实例，但不记冷却。页面可能还卡着（脚本死循环、
// 永远加载不完的资源、渲染进程无响应），整组回收比带着它复用更稳，下次调用 0.5s 就能重建。
func (r *hiddenReadRun) pageFailed(err error) error {
	if !r.h.hiddenRetire(r.slot, r.inst, "页面加载未完成") {
		return errHiddenUnrecover
	}
	return err
}

// settleFailed：就绪等待阶段只有两种结局算页面的事——读取被取消、页面进程退出。其余（宿主线程
// 卡住、内核错误）走实例失联，记冷却。
func (r *hiddenReadRun) settleFailed(err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, errHiddenPageProcessGone) {
		return r.pageFailed(err)
	}
	return r.h.hiddenLost(r.slot, r.inst, "等待页面就绪", err)
}

// extractFailed：取文本脚本没正常返回、结果解不出，是页面的问题（渲染进程卡死、页面改写了
// JSON.stringify 之类），不记冷却；宿主线程层面的失败才是实例失联。
func (r *hiddenReadRun) extractFailed(err error) error {
	if errors.Is(err, errHiddenPageFault) {
		return r.pageFailed(err)
	}
	return r.h.hiddenLost(r.slot, r.inst, "读取页面内容", err)
}

// fileLockCheck 复核文件锁：拦到过跳转，或页面最终地址与锁定地址对不上，都不把正文交出去。
func (r *hiddenReadRun) fileLockCheck(page hiddenPage, lockedURI string, redirected bool) error {
	if redirected {
		return errHiddenFileRedirect // 导航闸已经记过「已拦截本地文件页面的跳转」
	}
	if lockedURI == "" || hiddenFileKey(page.URL) == hiddenFileKey(lockedURI) {
		return nil
	}
	r.inst.logf("WARN", "hidden-browser %s：本地文件页面的最终地址 %q 与授权文件不符，结果已丢弃", r.inst.id, page.URL)
	return errHiddenFileRedirect
}

// kindProcessFailed 是 navStatus 的哨兵：导航是被 ProcessFailed 打断的，不是 NavigationCompleted。
const kindProcessFailed int32 = -1

// hiddenWaitNav 等导航完成（等待发生在调用方 goroutine，不占宿主线程）。
func (h *Host) hiddenWaitNav(ctx context.Context, inst *hiddenInstance) error {
	deadline := time.Now().Add(hiddenNavBudget)
	ticker := time.NewTicker(30 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("读取被取消：%w", ctx.Err())
		case <-ticker.C:
		}
		if inst.dead.Load() {
			return errors.New("后台浏览器内核错误（实例已隔离）")
		}
		switch inst.navDone.Load() {
		case 1:
			return nil
		case 2:
			status := inst.navStatus.Load()
			if status == kindProcessFailed {
				return errHiddenPageProcessGone
			}
			if status == 0 {
				// HTTP 4xx/5xx 的主文档响应在 WebView2 里是 IsSuccess=false + UNKNOWN(0)：
				// 报出 HTTP 状态，别让模型只看到一句「未知错误」而反复重试同一个 404。
				if code := inst.navHTTP.Load(); code >= 400 {
					return fmt.Errorf("页面返回 HTTP %d（页面加载失败）", code)
				}
			}
			return fmt.Errorf("页面加载失败（WebErrorStatus=%d：%s）", status, hiddenWebErrorHint(status))
		}
		if inst.zombie.Load() {
			return errHiddenReleased // 实例在读取途中被回收：不会再有完成事件，别干等到导航预算用尽
		}
		if time.Now().After(deadline) {
			return errors.New("页面加载超时（30s）：该站点响应过慢或一直有请求未完成，可稍后重试")
		}
	}
}

// hiddenWaitSettled 等页面就绪：readyState 到 complete 之后，正文长度连续 hiddenSettleMin 不变视为稳定。
// 正文一直为空则等到 waitMs 用尽——图片 / XML / PDF 这类没有文档正文的页面除外，它们等不出文本，
// 直接返回。到期仍不稳定返回 settled=false（按现状返回，不报错）。
func (h *Host) hiddenWaitSettled(ctx context.Context, inst *hiddenInstance, wait time.Duration) (bool, error) {
	deadline := time.Now().Add(wait)
	lastLen := -1
	lastChange := time.Now()
	for {
		var raw string
		var probeErr error
		err := hiddenHostTask(inst, hiddenStepBudget, func() {
			handler, err := wvCallExecScriptStart(inst.webview, hiddenProbeScript)
			if err != nil {
				probeErr = err
				return
			}
			raw, probeErr = handler.waitPump(hiddenStepBudget)
		})
		if err != nil {
			return false, err
		}
		if inst.navDone.Load() == 2 && inst.navStatus.Load() == kindProcessFailed {
			return false, errHiddenPageProcessGone
		}
		if probeErr == nil {
			if p, derr := hiddenDecodeProbe(raw); derr == nil && p.RS == "complete" {
				if p.N == 0 && !hiddenTextDocument(p.CT) {
					return false, nil
				}
				now := time.Now()
				if p.N != lastLen {
					lastLen, lastChange = p.N, now
				} else if p.N > 0 && now.Sub(lastChange) >= hiddenSettleMin {
					return true, nil
				}
			}
		}
		if !time.Now().Before(deadline) {
			return false, nil
		}
		if inst.dead.Load() {
			return false, errors.New("后台浏览器内核错误（实例已隔离）")
		}
		select {
		case <-ctx.Done():
			return false, fmt.Errorf("读取被取消：%w", ctx.Err())
		case <-time.After(hiddenProbeInterval):
		}
	}
}

// hiddenExtract 在宿主线程上执行取文本脚本。返回页面结构与文件锁的锁定地址（非文件读取为空串）。
// 脚本没返回 / 结果解不出是页面的问题，用 errHiddenPageFault 包起来，调用方据此不记运行时故障。
func (h *Host) hiddenExtract(inst *hiddenInstance, maxChars int) (hiddenPage, string, error) {
	var raw, locked string
	var scriptErr error
	err := hiddenHostTask(inst, hiddenExtractBudget, func() {
		locked = inst.lockURI
		handler, err := wvCallExecScriptStart(inst.webview,
			fmt.Sprintf(hiddenExtractScript, maxChars, hiddenTitleCharsMax, hiddenLinksMax, hiddenLinkCharsMax))
		if err != nil {
			scriptErr = err
			return
		}
		raw, scriptErr = handler.waitPump(hiddenExtractBudget)
	})
	if err != nil {
		return hiddenPage{}, "", err // 宿主线程层面的问题：交给调用方按实例失联处理
	}
	if scriptErr != nil {
		return hiddenPage{}, locked, fmt.Errorf("%w（取文本脚本没有正常返回）：%v", errHiddenPageFault, scriptErr)
	}
	page, err := hiddenDecodePage(raw)
	if err != nil {
		return hiddenPage{}, locked, fmt.Errorf("%w（页面结果解不出）：%v", errHiddenPageFault, err)
	}
	return page, locked, nil
}

// hiddenReset 调用结束的复位：导航到 about:blank 停掉页面脚本（广告、动画、定时器不再占 CPU），再隐藏控件。
// 文件锁与导航关联一并解除：下一次读取重新上膛。
func (h *Host) hiddenReset(inst *hiddenInstance) error {
	return hiddenHostTask(inst, hiddenStepBudget, func() {
		inst.navArmed = false
		inst.lockFile, inst.lockURI = false, ""
		inst.navDone.Store(0)
		_ = wvNavigate(inst.webview, "about:blank")
		_ = inst.chromium.Hide()
	})
}

// hiddenLost 处理「实例失联」：宿主线程卡住、实例被隔离或已回收。回收实例、记冷却；
// 回收不了就让名额保持占用，由回收循环重试。
func (h *Host) hiddenLost(slot *hiddenSlot, inst *hiddenInstance, what string, err error) error {
	if errors.Is(err, errHiddenZombie) {
		// 实例是被正常回收的（会话删除 / 窗口关闭 / 被淘汰），不是故障，不进冷却
		return errHiddenReleased
	}
	hiddenNoteFailure(h.logf, what, err)
	inst.logf("ERROR", "hidden-browser %s：%s时实例失联：%v", inst.id, what, err)
	if !h.hiddenRetire(slot, inst, what+"时实例失联") {
		return errHiddenUnrecover
	}
	return fmt.Errorf("后台浏览器实例失联（已回收）：%v", err)
}
