//go:build windows

package engine

// worker.go：仅在独立子进程启用的桌面租约、急停和超时边界。
// 阻塞的第三方 COM 调用不能安全抢占，取消时终止本 Worker，由宿主重建。
import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var workerActive atomic.Bool
var workerStopping atomic.Bool
var workerInput atomic.Pointer[inputLease]
var workerSend sync.Mutex
var heldInputs = map[uint32]input{}

// DesktopWorkerSchema 与 Worker 握手共用同一工具表，读取时无需初始化 COM。
func DesktopWorkerSchema() ([]byte, error) { return json.Marshal(workerTools()) }

func workerTools() []toolDef {
	tools := append([]toolDef(nil), probeTools...)
	for i := range tools {
		t := &tools[i]
		t.InputSchema = maps.Clone(t.InputSchema)
		props := maps.Clone(t.InputSchema["properties"].(map[string]any))
		t.InputSchema["properties"] = props
		delete(props, "save_path")
		switch t.Name {
		case "Screenshot":
			t.Description = "Return a PNG of the screen or window without writing files."
		case "App":
			t.Description = "List packages, launch an installed app, resize/switch windows or navigate a browser."
			props["mode"] = strProp("packages | launch | resize | switch | ensure (unique title or launch once) | navigate (alias, http(s) url) | focus (window, no input)")
			for _, k := range []string{"executable", "cwd", "args"} {
				delete(props, k)
			}
		}
		extendDesktopSchema(t, props)
		shortenWorkerHelp(t, props)
		if t.Name == "App" {
			props["reason"] = strProp("Purpose; no secrets")
		}
	}
	return tools
}

type inputLease struct {
	foreground uintptr
	stamp      atomic.Uint32
	// pid 非零表示按窗口指名的操作（Click window=…）：授权范围扩到该进程的窗口与弹窗，
	// 菜单激活时前台可能是同进程的弹窗窗口，而不是被点名的主窗口。
	pid    uint32
	app    *appPermit
	visual *targetFrame // validated again at the first actionable SendInput
}

func RunDesktopWorker() error {
	for _, f := range []*os.File{os.Stdin, os.Stdout} {
		if f == nil {
			return fmt.Errorf("worker requires stdio")
		}
		kind, err := windows.GetFileType(windows.Handle(f.Fd()))
		if err != nil || kind != windows.FILE_TYPE_PIPE {
			return fmt.Errorf("worker requires pipes")
		}
	}
	name, _ := windows.UTF16PtrFromString(`Local\CaDt-DataLens-DesktopWorker-v1`)
	lock, err := windows.CreateMutex(nil, false, name)
	if lock != 0 {
		defer windows.CloseHandle(lock)
	}
	if err != nil {
		if err == windows.ERROR_ALREADY_EXISTS {
			return fmt.Errorf("desktop_worker_busy: 当前 Windows 会话已有桌面执行器，请先退出其他控制任务或测试进程")
		}
		return fmt.Errorf("当前桌面已有 Worker 或锁不可用: %w", err)
	}
	setDPIAware()
	workerActive.Store(true)
	defer workerActive.Store(false)
	return runMCP()
}

const (
	workerExitStop        = 73
	workerExitStopDelayed = 74
	// workerExitTimeout：Worker 因单次工具/UIA 超时自行终止。宿主按「待机可唤醒」回收
	// （保留桌面工具与控制归属，下次合法调用按需重启 Worker），不当作意外掉线。
	workerExitTimeout = 75
)

// stopExitCode：超时类终止返回 75；急停、队列溢出、断线、取消等其余原因返回 73
// （宿主按异常掉线处理并要求显式重启——急停后不自动恢复的安全语义）。
func stopExitCode(reason string) int {
	switch reason {
	case "call timeout", "UIA timeout":
		return workerExitTimeout
	}
	return workerExitStop
}

func stopWorker(reason string) {
	if !workerStopping.CompareAndSwap(false, true) {
		return
	}
	code := stopExitCode(reason)
	time.AfterFunc(300*time.Millisecond, func() { os.Exit(code) })
	workerSend.Lock()
	releaseHeld()
	workerSend.Unlock()
	fmt.Fprintln(os.Stderr, "desktop worker stopped:", reason)
	os.Exit(code)
}

func monitorStop() (func(), error) {
	done, quit := make(chan struct{}), make(chan struct{})
	ready := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		ok, _, err := user32.NewProc("RegisterHotKey").Call(0, 1, 0x4003, 0x79)
		if ok == 0 {
			ready <- fmt.Errorf("无法注册 Ctrl+Alt+F10: %w", err)
			return
		}
		defer user32.NewProc("UnregisterHotKey").Call(0, 1)
		ready <- nil
		var msg eventMessage
		ticker := time.NewTicker(12 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-quit:
				return
			case <-ticker.C:
				if ok, _, _ := peekEventMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0x312, 0x312, 1); ok != 0 {
					stopWorker("Ctrl+Alt+F10")
					return
				}
			}
		}
	}()
	if err := <-ready; err != nil {
		return nil, err
	}
	return func() { close(quit); <-done }, nil
}

func workerMutation(name string, args map[string]any) bool {
	switch name {
	case "Click", "Type", "Shortcut", "Scroll", "Move", "MultiEdit", "MultiSelect", "Act", "Batch":
		return true
	case "Find":
		return args["action"] != nil && args["action"] != "list"
	case "App":
		return args["mode"] != "packages"
	case "Clipboard":
		return args["mode"] != "get"
	}
	return false
}

func workerLimits(name string, args map[string]any) error {
	if wantsRelativePoint(args) {
		if (name != "Click" && name != "Type") || !workerActive.Load() {
			return fmt.Errorf("relative_loc 和 shot_ref 仅支持内置 Click 或 Type")
		}
		if _, _, err := relativePointArgs(args); err != nil {
			return err
		}
	}
	for key, maxVal := range map[string]int{"clicks": 3, "wheel_times": 100, "max_nodes": 5000, "depth": 64} {
		if _, ok := args[key]; !ok {
			continue
		}
		n, valid := intArgOK(args, key)
		if !valid || n < 0 || n > maxVal {
			return fmt.Errorf("%s 超出范围 0..%d", key, maxVal)
		}
	}
	for _, key := range []string{"labels", "locs", "args"} {
		if a, ok := decodeJSONish(args[key]).([]any); ok && len(a) > 32 {
			return fmt.Errorf("%s 最多 32 项", key)
		}
	}
	if len(strArg(args, "shortcut")) > 128 || len(strArg(args, "text")) > 65536 {
		return fmt.Errorf("输入过长")
	}
	if name == "Wait" && intArg(args, "duration") > 30 || name == "WaitFor" && floatArg(args, "timeout") > 30 {
		return fmt.Errorf("等待上限 30 秒（内置 Worker 的 timeout 最多 30，默认 10）")
	}
	if workerActive.Load() {
		if strings.TrimSpace(strArg(args, "save_path")) != "" {
			return fmt.Errorf("内置 Worker 不直接写入文件")
		}
		if name == "App" && strings.EqualFold(strings.TrimSpace(strArg(args, "mode")), "launch_executable") {
			return fmt.Errorf("请使用带审批的命令工具")
		}
	}
	return nil
}

type workerFailures struct {
	count int
	until time.Time
}

func (f *workerFailures) record(failed bool, now time.Time) {
	if !failed {
		f.count = 0
		return
	}
	f.count++
	if f.count >= 3 {
		f.until = now.Add(10 * time.Second)
		f.count = 0
	}
}

func (s *probeServer) guardedCall(name string, args map[string]any) callResult {
	if name == "ControlStatus" {
		return appJSON(map[string]any{"worker": workerActive.Load(), "stopping": workerStopping.Load(), "cooldown_ms": max(0, time.Until(s.failures.until).Milliseconds()), "secrets": secrets.count(), "emergency_stop": "Ctrl+Alt+F10 during input"})
	}
	if err := workerLimits(name, args); err != nil {
		return errResult(err.Error())
	}
	if name == "App" && strArg(args, "mode") == "focus" && (!strings.HasPrefix(strArg(args, "window"), windowIDPrefix) || strArg(args, "name") != "") {
		return paramError("App(mode=focus) 需要 ListWindows 返回的 window=win@...，不能提供应用名")
	}
	if !workerActive.Load() || !workerMutation(name, args) {
		return s.dispatch(name, args)
	}
	if time.Now().Before(s.failures.until) {
		return errResult(cooldownRestMessage + "，请重新观察")
	}
	var permit *appPermit
	var approvedInput *approvalInput
	if name != "Clipboard" {
		if req := s.apps.request; req != nil && req.Token != "" {
			stamp, err := inputStamp()
			if err != nil {
				return errResult(err.Error())
			}
			approvedInput = &approvalInput{stamp: stamp, foreground: foregroundWindow(), since: time.Now()}
		}
		var blocked *callResult
		permit, blocked = s.apps.authorize(name, args)
		if blocked != nil {
			return *blocked
		}
		activeApp.Store(permit)
		defer activeApp.Store(nil)
	}
	delete(args, "reason")
	stop, err := monitorStop()
	if err != nil {
		return errResult(err.Error())
	}
	defer stop()
	if approvedInput != nil {
		if err := approvedInput.idle(); err != nil {
			return errResult(err.Error())
		}
	}
	focusOnly := name == "App" && strArg(args, "mode") == "focus"
	if !focusOnly && permit != nil && permit.bindForeground && foregroundWindow() != permit.hwnd {
		if s.apps.request.Token == "" || windowPID(foregroundWindow()) != uint32(os.Getppid()) || ensureForeground(permit.hwnd) != nil || foregroundWindow() != permit.hwnd {
			return appBlocked(errChangedApp.Error())
		}
	}
	scopePID, err := prepareWindowClick(name, args, s.toolWindow)
	if err != nil {
		return errResult(err.Error())
	}
	lease := &inputLease{foreground: foregroundWindow(), pid: scopePID}
	if permit != nil && name != "App" {
		if err := permit.verify(lease.foreground); err != nil {
			return appBlocked(err.Error())
		}
		if err := permit.bindHostedLifetime(&s.changes); err != nil {
			return appBlocked(err.Error())
		}
		lease.app = permit
	}
	stamp, err := inputStamp()
	if err != nil || lease.foreground == 0 {
		return errResult("无法确认前台输入状态")
	}
	// Explicit target restoration may change focus but cannot excuse a new
	// input tick between approval and entering the ordinary execution lease.
	if approvedInput != nil && approvedInput.stamp != stamp {
		return errResult(errTakenOver.Error())
	}
	lease.stamp.Store(stamp)
	workerInput.Store(lease)
	defer workerInput.Store(nil)
	if hostOverlay.Load() == nil {
		overlay, err := startControlOverlay("AI 正在控制电脑 · Ctrl+Alt+F10 停止")
		if err != nil {
			return errResult(err.Error())
		}
		defer overlay.stopOverlay()
	}
	if err := checkLease(); err != nil {
		return errResult(err.Error())
	}
	// 只有进入发送阶段后的失败才计入冷却：没找到、参数写错、等待超时都没有动过界面。
	before := actionSeq.Load()
	res := s.dispatch(name, args)
	if permit != nil && !res.IsError && s.apps.request.Token != "" && permit.canRemember() {
		res.ConfirmedApp = permit.id
	}
	s.failures.record(res.IsError && actionSeq.Load() != before, time.Now())
	return res
}

func checkLease() error {
	if workerStopping.Load() {
		return fmt.Errorf("已请求停止")
	}
	if l := workerInput.Load(); l != nil {
		current, err := inputStamp()
		if err != nil || current != l.stamp.Load() {
			return errTakenOver
		}
		fg := foregroundWindow()
		if l.app != nil {
			if err := l.app.recheckInput(fg); err != nil {
				return err
			}
		}
		if fg != l.foreground && !(l.pid != 0 && windowPID(fg) == l.pid) {
			return errTakenOver
		}
	}
	return nil
}

// 扫描与执行分离。连接关闭时禁止再开始动作；忙碌时强制结束整个隔离进程。
var workerBusy atomic.Bool
var workerDisconnected atomic.Bool
var outstanding sync.Map

func workerLines(scan func() bool, read func() string) <-chan string {
	lines := make(chan string, 16)
	go func() {
		defer close(lines)
		for scan() {
			line := read()
			if workerActive.Load() {
				var r rpcRequest
				if json.Unmarshal([]byte(line), &r) != nil {
					continue
				}
				if r.Method == "notifications/cadt/desktopSecrets" {
					// 宿主下发或撤回凭据。在扫描协程里直接落库，不能排到正在执行的工具调用后面；
					// 失败原因不外传，避免把参数内容写进日志。
					if secrets.apply(r.Params) != nil {
						fmt.Fprintln(os.Stderr, "desktop worker: 凭据指令无效")
					}
					continue
				}
				if r.Method == "notifications/cadt/desktopPolicy" {
					// 权限档策略随每次工具调用前下发；同样在扫描协程里落库，先于随后到达的 tools/call。
					if secrets.applyPolicy(r.Params) != nil {
						fmt.Fprintln(os.Stderr, "desktop worker: 权限档策略无效")
					}
					continue
				}
				if r.Method == "notifications/cadt/overlaySuspended" {
					if bridge := hostOverlay.Load(); bridge != nil {
						bridge.acknowledge(r.Params)
					}
					continue
				}
				if r.Method == "notifications/cancelled" {
					var p struct {
						RequestID json.RawMessage `json:"requestId"`
					}
					if json.Unmarshal(r.Params, &p) == nil && len(p.RequestID) > 0 {
						if _, ok := outstanding.Load(string(p.RequestID)); ok {
							stopWorker("MCP cancellation")
						}
					}
					continue
				}
				if r.Method == "tools/call" && len(r.ID) > 0 {
					outstanding.Store(string(r.ID), true)
				}
			}
			select {
			case lines <- line:
			default:
				if workerActive.Load() {
					stopWorker("queue overflow")
				}
				lines <- line
			}
		}
		if workerActive.Load() {
			workerDisconnected.Store(true)
			if workerBusy.Load() {
				stopWorker("host disconnected")
			}
		}
	}()
	return lines
}
