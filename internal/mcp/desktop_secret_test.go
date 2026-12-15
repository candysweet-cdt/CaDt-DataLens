// desktop_secret_test.go：凭据只经宿主内存和通往 Worker 的管道。
// 这里核对下发的形态、归属隔离、唤醒后重发与退出后清空；不接触桌面。
package mcp

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

const (
	secretPushMethod  = "notifications/cadt/desktopSecrets"
	secretPushReplace = `{"action":"replace","items":[{"label":"登录密码","ref":"cred_1","value":"p@ss"}],"owner":"a"}`
	secretPushClear   = `{"action":"clear","items":[],"owner":""}`
)

func TestDesktopSecretPayload(t *testing.T) {
	now := time.Now()
	list := []desktopSecret{
		{ref: "cred_1", label: "登录密码", value: "p@ss", expires: now.Add(time.Minute)},
		{ref: "cred_2", label: "", value: "expired", expires: now.Add(-time.Second)},
	}
	data, err := json.Marshal(desktopSecretPayload(list, "a", now))
	if err != nil || string(data) != secretPushReplace {
		t.Fatalf("下发形态变了：\n%s\n%s", data, secretPushReplace)
	}
	// 没有归属会话：即使清单里还有东西，也只能是清空指令，不带任何条目。
	if data, _ = json.Marshal(desktopSecretPayload(list, "", now)); string(data) != secretPushClear {
		t.Fatalf("没有归属会话时必须是清空指令：%s", data)
	}
	refs := desktopSecretCatalog(list, now)
	if strings.Join(refs, ",") != "cred_1(登录密码)" {
		t.Fatal("目录只列未过期的引用与用途：", refs)
	}
	removed := removeDesktopSecret(list, "cred_1")
	if len(removed) != 1 || removed[0].ref != "cred_2" || len(removeDesktopSecret(list, "")) != 0 {
		t.Fatal("撤回单条或全部")
	}
}

func readSecretPush(t *testing.T, peer *rpcTestPeer) string {
	t.Helper()
	msg := peer.readRequest(t)
	if msg.Method != secretPushMethod {
		t.Fatalf("期待凭据下发，收到 %s", msg.Method)
	}
	return string(msg.Params)
}

func TestDesktopSecretRoundTrip(t *testing.T) {
	m, _, _ := newTestManager(t)
	st := &stdioTransport{}
	peer, cleanup := newRPCConnForTest(st.onNotification)
	defer cleanup()
	st.conn = peer.conn
	e := &mcpServerEntry{name: "windows", client: &mcpClient{transport: st}, worker: &desktopRuntime{owner: "a"}}
	m.servers["windows"] = e
	c := &Client{mgr: m}
	for _, tc := range []struct{ owner, action, ref, value string }{
		{"b", "set", "", "x"}, {"a", "set", "", ""}, {"a", "set", "cred x", "v"}, {"a", "bogus", "", "v"},
	} {
		if _, err := c.MCPDesktopSecret(tc.owner, tc.action, tc.ref, "", tc.value); err == nil {
			t.Fatal("不合规的保管请求被接受：", tc)
		}
	}
	select {
	case msg := <-peer.requestCh:
		t.Fatal("被拒的请求不应该产生下发：", msg.Method)
	default:
	}
	refs, err := c.MCPDesktopSecret("a", "set", "", "登录密码", "p@ss")
	if err != nil || strings.Join(refs, ",") != "cred_1(登录密码)" {
		t.Fatal(refs, err)
	}
	if got := readSecretPush(t, peer); got != secretPushReplace {
		t.Fatalf("保管后没有原样下发：\n%s\n%s", got, secretPushReplace)
	}
	// 同一条引用再保管是更新，不新增；换内容后清单整体重发。
	if refs, err = c.MCPDesktopSecret("a", "set", "cred_1", "登录密码", "n3w"); err != nil || len(refs) != 1 {
		t.Fatal(refs, err)
	}
	if got := readSecretPush(t, peer); !strings.Contains(got, `"value":"n3w"`) || strings.Contains(got, "p@ss") {
		t.Fatal("更新后下发的应是新值：", got)
	}
	if refs, err = c.MCPDesktopSecret("a", "clear", "cred_1", "", ""); err != nil || len(refs) != 0 {
		t.Fatal(refs, err)
	}
	if got := readSecretPush(t, peer); strings.Contains(got, "n3w") || strings.Contains(got, "p@ss") || strings.Contains(got, "cred_1") {
		t.Fatal("撤回后的下发不应再带凭据：", got)
	}
	c.MCPDesktopSecret("a", "set", "", "", "again")
	readSecretPush(t, peer)
	// 退出控制：Worker 继续待机，也要收到清空指令；宿主内存里同时清掉。
	if err := m.releaseDesktop(e, "a", false); err != nil {
		t.Fatal(err)
	}
	if got := readSecretPush(t, peer); got != secretPushClear {
		t.Fatalf("退出控制后应下发清空指令：\n%s\n%s", got, secretPushClear)
	}
	if len(e.worker.secrets) != 0 || e.worker.secretOwner != "" {
		t.Fatal("退出控制后宿主仍留着凭据")
	}
	if _, err := c.MCPDesktopSecret("a", "set", "", "", "again"); !errors.Is(err, errDesktopSecretOwner) {
		t.Fatal("退出控制后不能再保管", err)
	}
}

// Worker 空闲回收会清空它内存里的凭据：下一次唤醒必须重新下发，退出控制必须通知清空。
func TestDesktopSecretAcrossRecycle(t *testing.T) {
	m, _, _ := newTestManager(t)
	defer m.CloseAll()
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	c := &Client{mgr: m}
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	e := m.servers["windows"]
	pushed := func(want string) {
		t.Helper()
		res, err := m.CallTool("mcp__windows__alpha", []byte(`{"__cadtDesktopSession":"a","__pushes":true}`))
		if err != nil || res.IsError || res.Text != "pushes="+want {
			t.Fatalf("下发记录应为 %q：%q %v", want, res.Text, err)
		}
	}
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MCPDesktopSecret("a", "set", "", "登录密码", "p@ss"); err != nil {
		t.Fatal(err)
	}
	pushed("1 replace:1")
	m.expireDesktop(e, e.worker.generation)
	if e.client != nil {
		t.Fatal("空闲回收没有结束进程")
	}
	pushed("1 replace:1")
	if err := c.MCPDesktopControl("a", false); err != nil {
		t.Fatal(err)
	}
	// 同一会话重新进入时复用还在待机的 Worker：进程里的记录证明退出时发过清空指令。
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	pushed("2 clear:0")
}

// 权限档策略随每次桌面工具调用前下发给 Worker：edit 仍要求凭据通道，auto / full 不强制。
func TestDesktopPolicyPush(t *testing.T) {
	m, _, _ := newTestManager(t)
	defer m.CloseAll()
	m.deps.DesktopSchema = func() ([]byte, error) { return []byte(`[{"name":"alpha"}]`), nil }
	c := &Client{mgr: m}
	cfg := mcpTestServerConfig(t, "ok", func(s *MCPServerConfig) {
		s.Args = []string{"--desktop-worker"}
		s.EnabledTools = []string{"alpha"}
	})
	m.ApplyConfig(MCPConfig{DesktopGo: true, MCPServers: map[string]MCPServerConfig{"windows": cfg}})
	m.LazyStartAll()
	if err := c.MCPDesktopControl("a", true); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ scope, want string }{
		{"edit", "policy=true"},
		{"auto", "policy=false"},
		{"full", "policy=false"},
	} {
		raw := []byte(`{"__cadtDesktopSession":"a","__cadtDesktopScope":"` + tc.scope + `","__policy":true}`)
		res, err := m.CallTool("mcp__windows__alpha", raw)
		if err != nil || res.IsError || res.Text != tc.want {
			t.Fatalf("%s: %q %v", tc.scope, res.Text, err)
		}
	}
}

// 宿主先记下、Worker 再整条拒收会让两边清单不一致：条数上限必须在宿主这一侧拦住。
func TestDesktopSecretLimit(t *testing.T) {
	m, _, _ := newTestManager(t)
	e := &mcpServerEntry{name: "windows", worker: &desktopRuntime{owner: "a"}}
	m.servers["windows"] = e
	c := &Client{mgr: m}
	for i := 0; i < desktopSecretMax; i++ {
		if refs, err := c.MCPDesktopSecret("a", "set", "", "", "v"); err != nil || len(refs) != i+1 || refs[i] != fmt.Sprintf("cred_%d", i+1) {
			t.Fatal(i, refs, err)
		}
	}
	if _, err := c.MCPDesktopSecret("a", "set", "", "", "ninth"); !errors.Is(err, errDesktopSecretFull) {
		t.Fatal("第九条应被拒绝", err)
	}
	if _, err := c.MCPDesktopSecret("a", "set", "cred_9", "", "ninth"); !errors.Is(err, errDesktopSecretFull) {
		t.Fatal("点名新增同样不能超过上限", err)
	}
	// 已满时更新已有的一条仍然可以；被拒的两次尝试没有改动清单。
	refs, err := c.MCPDesktopSecret("a", "set", "cred_1", "登录密码", "new")
	if err != nil || len(refs) != desktopSecretMax {
		t.Fatal(refs, err)
	}
	if len(e.worker.secrets) != desktopSecretMax || refs[0] != "cred_1(登录密码)" || refs[7] != "cred_8" {
		t.Fatal(len(e.worker.secrets), refs)
	}
}
