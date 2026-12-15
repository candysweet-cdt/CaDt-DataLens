// 桌面控制会话不能串用，私有元数据不得转发给工具。
package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDesktopStartupDiagnostics(t *testing.T) {
	for _, tc := range []struct{ stderr, want string }{{"desktop_worker_busy: xyz", "已有桌面执行器"}, {"当前桌面已有 Worker 或锁不可用", "单例锁不可用"}, {"unknown private detail", "意外退出"}} {
		err := desktopStartupError(errConnClosed, tc.stderr)
		if !errors.Is(err, errConnClosed) || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "private detail") {
			t.Fatal(err)
		}
	}
}

func TestDesktopWaitScope(t *testing.T) {
	for _, tc := range []struct {
		name, raw string
		deny      bool
	}{
		{"WaitFor", `{"condition":"text_exists","text":"ok"}`, false},
		{"WaitFor", `{"condition":"DOCUMENT-READY"}`, true},
		{"Batch", `{"actions":[{"action":"wait","condition":"any_of","any_of":[{"condition":"text","source":"document"}]}]}`, true},
		{"Batch", `{"actions":[{"action":"wait","condition":"text","source":"auto"}]}`, false},
	} {
		out, err := scopeDesktopWait(tc.name, []byte(tc.raw), []string{"WaitFor"})
		if (err != nil) != tc.deny || !tc.deny && !strings.Contains(string(out), `"source":"uia"`) {
			t.Fatal(tc, err, string(out))
		}
	}
}

func TestDesktopCompositionGrants(t *testing.T) {
	for _, tc := range []struct {
		args string
		ok   bool
	}{
		{`{"after":"vision"}`, false}, {`{"after":{"wait":"ui_stable","observe":"auto"}}`, true},
		{`{"actions":[{"action":"scrape"}]}`, false}, {`{"actions":[{"action":"click"}]}`, true},
		{`{"after":{"observe":"document"}}`, false},
	} {
		if err := checkDesktopComposition("Batch", []byte(tc.args), []string{"Observe", "Click", "WaitFor"}); (err == nil) != tc.ok {
			t.Fatal(tc, err)
		}
	}
}

func TestDesktopWorkerRoutesAcrossRestart(t *testing.T) {
	m, _, _ := newTestManager(t)
	starts, stops := 0, 0
	m.deps.DesktopOverlay = func() (func(), func(string, int32, int32), error) {
		starts++
		return func() { stops++ }, func(string, int32, int32) {}, nil
	}
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"},{"name":"beta"}]`), nil }
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]
	if list, err := c.MCPListServerTools("windows"); err != nil || len(list) != 2 {
		t.Fatal(list, err)
	}
	if snap := c.MCPSnapshot(); snap.Servers[0].State != "standby" || snap.Servers[0].ToolCount != 1 || e.client != nil {
		t.Fatal(snap)
	}
	const name = "mcp__windows__alpha"
	a, b := []byte(`{"__cadtDesktopSession":"a"}`), []byte(`{"__cadtDesktopSession":"b"}`)
	if _, err := m.CallTool(name, nil); err == nil {
		t.Fatal("缺少会话")
	}
	if _, err := m.CallTool("mcp__windows__beta", a); err == nil {
		t.Fatal("未授权工具")
	}
	if _, err := m.CallTool(name, a); err == nil {
		t.Fatal("未进入控制模式")
	}
	if starts != 0 {
		t.Fatal("待机或未授权时显示反馈层")
	}
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	if err := c.MCPDesktopControl("a", true); err != nil || starts != 1 || stops != 0 {
		t.Fatal("重复进入不能叠加反馈层", err)
	}
	old := e.client
	token := e.worker.generation
	if c.MCPDesktopHeartbeat("b") || !c.MCPDesktopHeartbeat("a") || token != e.worker.generation {
		t.Fatal("仅当前轮次可以续期，且不能延长 Worker 空闲时间")
	}
	if old == nil || e.worker.idle == nil || desktopIdleTimeout != 60*time.Second {
		t.Fatal("进入时没有启动或计时")
	}
	if _, err := m.acquireDesktop(e, "a", name); err != nil {
		t.Fatal(err)
	}
	m.expireDesktop(e, token)
	if e.client != old || e.worker.idle != nil {
		t.Fatal("调用中被回收")
	}
	m.finishDesktop(e, old)
	m.expireDesktop(e, token)
	if e.client != old {
		t.Fatal("旧计时器终止新调用")
	}
	if os.Getenv("CADT_TEST_REAL_IDLE") == "1" {
		defer time.AfterFunc(30*time.Second, func() { c.MCPDesktopHeartbeat("a") }).Stop()
		start := time.Now()
		select {
		case <-old.waitDone:
			if time.Since(start) < 59*time.Second {
				t.Fatal("提前退出")
			}
			t.Logf("进程实际退出耗时 %v", time.Since(start))
		case <-time.After(66 * time.Second):
			t.Fatal("未自动退出")
		}
		e.worker.serial.Lock()
		e.worker.serial.Unlock()
	} else {
		m.expireDesktop(e, e.worker.generation)
	}
	if e.client != nil || c.MCPSnapshot().Servers[0].State != "standby" {
		t.Fatal("回收后不应常驻")
	}
	if !c.MCPDesktopHeartbeat("a") || e.client != nil || stops != 0 || e.worker.overlay == nil {
		t.Fatal("回收进程不能关闭控制反馈")
	}
	if _, err := m.CallTool(name, a); err != nil {
		t.Fatal(err)
	}
	if e.client == nil || e.client == old {
		t.Fatal("回收后没有按需重启")
	}
	if _, err := m.CallTool(name, b); err == nil {
		t.Fatal("跨会话")
	}
	reused := e.client
	if err := c.MCPDesktopControl("b", false); err != nil || stops != 0 || starts != 1 {
		t.Fatal("唤醒或其他会话退出影响当前反馈层", err)
	}
	if err := c.MCPDesktopControl("a", false); err != nil {
		t.Fatal(err)
	}
	if stops != 1 || e.client != reused || e.worker.overlay != nil {
		t.Fatal("退出控制必须先关反馈层，允许进程继续待机")
	}
	if _, err := m.CallTool(name, a); err == nil {
		t.Fatal("退出后仍可调用")
	}
	if err := c.MCPDesktopControl("a", true); err != nil || reused != e.client {
		t.Fatal("同会话未复用", err)
	}
	if err := c.MCPDesktopControl("a", false); err != nil {
		t.Fatal(err)
	}
	if err := c.MCPDesktopControl("b", true); err != nil || reused == e.client {
		t.Fatal("跨会话复用缓存", err)
	}
	if err := m.RestartServer("windows"); err != nil {
		t.Fatal(err)
	}
	if e.client != nil {
		t.Fatal("重置不应常驻")
	}
	if err := c.MCPDesktopControl("b", true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.CallTool(name, b); err != nil {
		t.Fatal(err)
	}
	w := e.worker
	w.serial.Lock()
	m.renewDesktopLease(e, 15*time.Millisecond)
	w.serial.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	for {
		w.serial.Lock()
		done := w.overlay == nil && w.owner == "" && w.lease == nil && e.client == nil
		w.serial.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("失联后未自动关闭反馈和执行器")
		}
		time.Sleep(time.Millisecond)
	}
	if c.MCPDesktopHeartbeat("b") {
		t.Fatal("过期控制不可续期")
	}
	m.CloseAll()
	if starts != 4 || stops != starts {
		t.Fatalf("反馈层未配对清理: starts=%d stops=%d", starts, stops)
	}
}

func TestDesktopOverlayFailure(t *testing.T) {
	m, _, _ := newTestManager(t)
	defer m.CloseAll()
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	want := errors.New("反馈层创建失败")
	m.deps.DesktopOverlay = func() (func(), func(string, int32, int32), error) { return nil, nil, want }
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	e := m.servers["windows"]
	if _, err := m.acquireDesktop(e, "a", ""); !errors.Is(err, want) || e.worker.owner != "" || e.client != nil {
		t.Fatal("反馈层创建失败未撤销进入", err)
	}
}

func TestDesktopOverlayPreference(t *testing.T) {
	m, _, _ := newTestManager(t)
	defer m.CloseAll()
	starts, stops := 0, 0
	m.deps.DesktopOverlay = func() (func(), func(string, int32, int32), error) {
		starts++
		return func() { stops++ }, func(string, int32, int32) {}, nil
	}
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	row := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	off := false
	cfg := MCPConfig{DesktopGo: true, DesktopOverlay: &off, MCPServers: map[string]MCPServerConfig{"windows": row}}
	m.ApplyConfig(cfg)
	e := m.servers["windows"]
	if _, err := m.acquireDesktop(e, "a", ""); err != nil {
		t.Fatal(err)
	}
	if starts != 0 || e.worker.overlay == nil || !e.worker.overlay.disabled {
		t.Fatal("关闭叠层时不应创建窗口：", starts, e.worker.overlay)
	}
	// 空反馈层占位仍要挂到传输上：Worker 靠 _meta 判定由宿主接管，否则会自己拉起叠层。
	st, ok := e.client.transport.(*stdioTransport)
	if !ok || st.overlay.Load() == nil {
		t.Fatal("关闭叠层时未向 Worker 声明宿主接管")
	}
	on := true
	cfg.DesktopOverlay = &on
	m.ApplyConfig(cfg)
	if starts != 1 || e.worker.overlay == nil || e.worker.overlay.disabled || st.overlay.Load() != e.worker.overlay {
		t.Fatal("控制进行中打开叠层应即时创建：", starts, e.worker.overlay)
	}
	offAgain := false
	cfg.DesktopOverlay = &offAgain
	m.ApplyConfig(cfg)
	if stops != 1 || e.worker.overlay == nil || !e.worker.overlay.disabled || st.overlay.Load() != e.worker.overlay {
		t.Fatal("控制进行中关闭叠层应即时撤下：", stops, e.worker.overlay)
	}
}

func TestDesktopOverlayProtocol(t *testing.T) {
	st := &stdioTransport{}
	peer, cleanup := newRPCConnForTest(st.onNotification)
	defer cleanup()
	st.conn = peer.conn
	var events []string
	st.onDesktopOverlay([]byte(`{"event":"suspend","seq":1}`))
	st.overlay.Store(&desktopOverlay{handle: func(event string, x, y int32) {
		if event == "click" && (x != -5 || y != 12) {
			t.Error(x, y)
		}
		events = append(events, event)
	}})
	call := &mcpClient{transport: st}
	done := make(chan error, 1)
	go func() {
		_, err := call.CallTool(context.Background(), "Screenshot", nil)
		done <- err
	}()
	req := peer.readRequest(t)
	var params struct {
		Meta      map[string]bool `json:"_meta"`
		Arguments map[string]any  `json:"arguments"`
	}
	if req.Method != "tools/call" || json.Unmarshal(req.Params, &params) != nil || !params.Meta["cadt/hostOverlay"] || len(params.Arguments) != 0 {
		t.Fatal(string(req.Params))
	}
	send := func(p string) {
		t.Helper()
		if _, err := fmt.Fprintln(peer.responses, `{"jsonrpc":"2.0","method":"notifications/cadt/desktopOverlay","params":`+p+`}`); err != nil {
			t.Fatal(err)
		}
	}
	send(`{"event":"click","x":-5,"y":12}`)
	send(`{"event":"suspend","seq":42}`)
	if msg := peer.readRequest(t); msg.Method != "notifications/cadt/overlaySuspended" || string(msg.Params) != "42" {
		t.Fatal(msg.Method, string(msg.Params))
	}
	send(`{"event":"resume"}`)
	send(`{"event":"exit"}`)
	peer.writeLine(t, string(fakeResult(req.ID, map[string]any{})))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(events, []string{"click", "suspend", "resume"}) {
		t.Fatal(events)
	}
}

func TestDesktopWorkerCallTimeoutRecovers(t *testing.T) {
	m, _, _ := newTestManager(t)
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
		s.CallTimeoutMs = 150
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	if e.client == nil {
		t.Fatal("进入控制模式应启动 Worker")
	}
	old := e.client
	name := "mcp__windows__alpha"
	_, err := m.CallTool(name, []byte(`{"__cadtDesktopSession":"a","__hang":true}`))
	if err == nil || !strings.Contains(err.Error(), "超时") || !strings.Contains(err.Error(), "按需重启执行器") {
		t.Fatalf("超时应返回可恢复提示：%v", err)
	}
	e.worker.serial.Lock()
	m.mu.Lock()
	stopped, client, toolCount, owner := e.workerStopped, e.client, len(e.registry), e.worker.owner
	srv := m.snapshotLocked().Servers[0]
	m.mu.Unlock()
	e.worker.serial.Unlock()
	if stopped || client != nil || toolCount != 1 || owner != "a" {
		t.Fatalf("超时回收应保留工具与控制归属且不进 workerStopped：stopped=%v client=%v tools=%d owner=%q", stopped, client, toolCount, owner)
	}
	if srv.State != "standby" || srv.ToolCount != 1 || srv.Reason != "" {
		t.Fatalf("快照应为待机且工具仍在：%+v", srv)
	}
	// 下一次调用按需启动新的 Worker，无需手动重启或重新进入控制模式
	res, err := m.CallTool(name, []byte(`{"__cadtDesktopSession":"a"}`))
	if err != nil || !strings.Contains(res.Text, "hello from fake") {
		t.Fatalf("超时后应自动唤醒新 Worker：%q %v", res.Text, err)
	}
	if e.client == nil || e.client == old {
		t.Fatal("应启动新的 Worker 连接")
	}
}

func TestDesktopWorkerSelfTimeoutRecovers(t *testing.T) {
	m, _, _ := newTestManager(t)
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	old := e.client
	name := "mcp__windows__alpha"
	// 模拟 Worker 自身 40 秒工具超时退出（退出码 75）
	if _, err := m.CallTool(name, []byte(`{"__cadtDesktopSession":"a","__exit":75}`)); err == nil {
		t.Fatal("Worker 超时退出时进行中的调用应失败")
	}
	mcpWaitFor(t, 5*time.Second, func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		return e.client == nil && e.status.State == "standby"
	}, "Worker 超时退出后未回收为待机")
	e.worker.serial.Lock()
	m.mu.Lock()
	stopped, toolCount, owner := e.workerStopped, len(e.registry), e.worker.owner
	srv := m.snapshotLocked().Servers[0]
	m.mu.Unlock()
	e.worker.serial.Unlock()
	if stopped || toolCount != 1 || owner != "a" || srv.ToolCount != 1 || srv.Reason != "" {
		t.Fatalf("超时退出应保留工具与控制归属且不进 workerStopped：stopped=%v tools=%d owner=%q srv=%+v", stopped, toolCount, owner, srv)
	}
	// 下一次调用自动拉起新 Worker（无需手动重启或重新进入控制模式）
	res, err := m.CallTool(name, []byte(`{"__cadtDesktopSession":"a"}`))
	if err != nil || !strings.Contains(res.Text, "hello from fake") {
		t.Fatalf("超时退出后应自动唤醒新 Worker：%q %v", res.Text, err)
	}
	if e.client == nil || e.client == old {
		t.Fatal("应启动新的 Worker 连接")
	}
}

func TestDesktopWorkerAbnormalExitStillRequiresRestart(t *testing.T) {
	m, _, _ := newTestManager(t)
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	name := "mcp__windows__alpha"
	// 退出码 73（急停 / 异常停止）仍保持「必须有显式重启」的安全语义
	if _, err := m.CallTool(name, []byte(`{"__cadtDesktopSession":"a","__exit":73}`)); err == nil {
		t.Fatal("Worker 异常退出时进行中的调用应失败")
	}
	mcpWaitFor(t, 5*time.Second, func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		return e.workerStopped && e.status.Reason == "desktop-worker-stopped" && len(e.registry) == 0
	}, "异常退出后应停在 desktop-worker-stopped 并撤下工具")
	m.mu.Lock()
	state := e.status.State
	m.mu.Unlock()
	if state != "failed" {
		t.Fatalf("异常退出状态应为 failed，实际 %q", state)
	}
	if _, err := m.CallTool(name, []byte(`{"__cadtDesktopSession":"a"}`)); err == nil {
		t.Fatal("停止态不应自动恢复")
	}
	if info, err := c.MCPDesktopWorker("restart"); err != nil || info.Stopped || info.ToolCount != 1 || info.State != "standby" {
		t.Fatalf("显式重启后应恢复：%+v %v", info, err)
	}
}

func TestDesktopHotkeyEmergencyStop(t *testing.T) {
	m, _, _ := newTestManager(t)
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	// 注入假热键：记录注册次数与停止调用，并暴露触发回调。
	starts, stops := 0, 0
	var onStop func()
	m.deps.DesktopHotkey = func(fn func()) (func(), error) {
		starts++
		onStop = fn
		return func() { stops++ }, nil
	}
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]

	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	if starts != 1 || onStop == nil {
		t.Fatalf("进入控制模式应安装一次急停热键监听：starts=%d", starts)
	}
	// 控制会话进行中（没有活跃写操作）触发急停：结束控制、停 Worker、撤工具、停在 stopped。
	onStop()
	if e.workerStopped == false {
		t.Fatal("急停后应进入 desktop-worker-stopped")
	}
	e.worker.serial.Lock()
	m.mu.Lock()
	owner, client, toolCount := e.worker.owner, e.client, len(e.registry)
	srv := m.snapshotLocked().Servers[0]
	m.mu.Unlock()
	e.worker.serial.Unlock()
	if owner != "" || client != nil || toolCount != 0 {
		t.Fatalf("急停后未清理干净：owner=%q client=%v tools=%d", owner, client, toolCount)
	}
	if srv.State != "failed" || srv.Reason != "desktop-worker-stopped" || srv.ToolCount != 0 {
		t.Fatalf("急停后快照不符：%+v", srv)
	}
	if stops != 1 {
		t.Fatalf("急停收尾应停止热键监听：stops=%d", stops)
	}
	// 幂等：同一回调再触发不重复动作
	onStop()
	if stops != 1 {
		t.Fatalf("重复触发不应再次收尾：stops=%d", stops)
	}
	// 停止态下桌面工具不可用；显式重启后可重新进入控制模式并重新安装监听
	if _, err := m.CallTool("mcp__windows__alpha", []byte(`{"__cadtDesktopSession":"a"}`)); err == nil {
		t.Fatal("急停后不应再能调用桌面工具")
	}
	if info, err := c.MCPDesktopWorker("restart"); err != nil || info.Stopped || info.ToolCount != 1 {
		t.Fatalf("显式重启应恢复工具：%+v %v", info, err)
	}
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	if starts != 2 {
		t.Fatalf("重新进入控制模式应再次安装监听：starts=%d", starts)
	}
	// 正常退出控制模式应卸载监听
	if err := c.MCPDesktopControl("a", false); err != nil {
		t.Fatal(err)
	}
	if stops != 2 {
		t.Fatalf("退出控制模式应停止监听：stops=%d", stops)
	}
}

func TestDesktopHotkeyRegistrationFailureBlocksEnter(t *testing.T) {
	m, _, _ := newTestManager(t)
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	want := errors.New("热键被占用")
	m.deps.DesktopHotkey = func(fn func()) (func(), error) { return nil, want }
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]
	err := c.MCPDesktopControl("a", true)
	if !errors.Is(err, want) || !strings.Contains(err.Error(), "Ctrl+Alt+F10") {
		t.Fatalf("急停热键注册失败应拒绝进入控制模式：%v", err)
	}
	m.mu.Lock()
	owner, client := e.worker.owner, e.client
	m.mu.Unlock()
	if owner != "" || client != nil {
		t.Fatalf("注册失败后不应处于控制态：owner=%q client=%v", owner, client)
	}
}

func TestDesktopWorkerControlActions(t *testing.T) {
	m, _, _ := newTestManager(t)
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	c := &Client{mgr: m}
	defer m.CloseAll()
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]

	info, err := c.MCPDesktopWorker("status")
	if err != nil || info.State != "standby" || info.ToolCount != 1 || info.Running || info.Control || info.Stopped {
		t.Fatalf("初始状态不符：%+v %v", info, err)
	}
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.CallTool("mcp__windows__alpha", []byte(`{"__cadtDesktopSession":"a"}`)); err != nil {
		t.Fatal(err)
	}
	info, err = c.MCPDesktopWorker("状态")
	if err != nil || info.State != "connected" || !info.Running || !info.Control || info.ToolCount != 1 {
		t.Fatalf("运行中状态不符：%+v %v", info, err)
	}
	// 已有健康 Worker 时「开启」不应打断它
	before := e.client
	if info, err = c.MCPDesktopWorker("开启"); err != nil || !info.Running || e.client != before {
		t.Fatalf("健康执行器不应被开启动作打断：%+v %v", info, err)
	}
	// 停止：结束控制、终止进程，工具保留
	info, err = c.MCPDesktopWorker("停止")
	if err != nil || info.Running || info.Control || info.State != "standby" || info.ToolCount != 1 {
		t.Fatalf("停止后状态不符：%+v %v", info, err)
	}
	if _, err := m.CallTool("mcp__windows__alpha", []byte(`{"__cadtDesktopSession":"a"}`)); err == nil {
		t.Fatal("停止后旧控制会话不应继续调用")
	}
	// 模拟急停后的停止态：工具撤下、workerStopped=true
	m.mu.Lock()
	e.workerStopped = true
	m.clearToolsLocked(e)
	e.setStatusLocked(func(s *mcpStatus) {
		s.State, s.Reason = "failed", "desktop-worker-stopped"
		s.LastError = "桌面执行器已停止"
	})
	m.emitStatusLocked()
	m.mu.Unlock()
	if info, err = c.MCPDesktopWorker("status"); err != nil || !info.Stopped || info.ToolCount != 0 {
		t.Fatalf("停止态快照不符：%+v %v", info, err)
	}
	if info, err = c.MCPDesktopWorker("开启"); err != nil || info.Stopped || info.State != "standby" || info.ToolCount != 1 || info.Reason != "" {
		t.Fatalf("开启后应恢复工具：%+v %v", info, err)
	}
	// 开启后可以再次进入控制模式并启动新 Worker；重启同样恢复并结束控制
	if err := c.MCPDesktopControl("b", true); err != nil {
		t.Fatal(err)
	}
	if info, err = c.MCPDesktopWorker("restart"); err != nil || info.Running || info.Control || info.ToolCount != 1 || info.State != "standby" {
		t.Fatalf("重启后状态不符：%+v %v", info, err)
	}
	if _, err := c.MCPDesktopWorker("bogus"); err == nil {
		t.Fatal("未知动作应报错")
	}
}

func TestWorkerLossRequiresExplicitRestart(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, _, _ := newTestManager(t)
	m.enabled = true
	c := &mcpClient{}
	entry := &mcpServerEntry{name: "windows", client: c, cfg: MCPServerConfig{
		Command: exe, Args: []string{"--desktop-worker"}, EnabledTools: []string{"ControlStatus"},
	}}
	m.servers[entry.name] = entry
	m.onLost(entry.name, c, "emergency stop")
	m.LazyStartAll()
	m.mu.Lock()
	defer m.mu.Unlock()
	if !entry.workerStopped || entry.client != nil || entry.retryTimer != nil || entry.connecting || entry.status.Reason != "desktop-worker-stopped" {
		t.Fatal("急停后错误恢复连接")
	}
}

func TestWorkerOwnership(t *testing.T) {
	var c mcpClient
	owner, scope, args := desktopPayload([]byte(`{"__cadtDesktopSession":"a","__cadtDesktopScope":"auto","query":"x"}`))
	if owner != "a" || scope != "auto" || string(args) != `{"query":"x"}` {
		t.Fatal(owner, scope, string(args))
	}
	// 没有私有字段时原样返回；只有档位时也要剥掉。
	if o, sc, raw := desktopPayload([]byte(`{"query":"x"}`)); o != "" || sc != "" || string(raw) != `{"query":"x"}` {
		t.Fatal(o, sc, string(raw))
	}
	if _, sc, raw := desktopPayload([]byte(`{"__cadtDesktopScope":"full"}`)); sc != "full" || string(raw) != `{}` {
		t.Fatal(sc, string(raw))
	}
	if c.claimDesktop("") == nil || c.claimDesktop(owner) != nil || c.claimDesktop("b") == nil || c.claimDesktop(owner) != nil {
		t.Fatal("跨会话互斥失效")
	}
}
