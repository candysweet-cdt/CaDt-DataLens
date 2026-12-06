package netguard

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// testDialer 返回一个把任意「公网主机名:端口」都映射到 target 的假拨号器：
// 让转发路径的用例不碰外网，又能证明代理确实按请求的绝对 URI 出网。
func testDialer(target string) dialFunc {
	return func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, target)
	}
}

func proxyClient(t *testing.T, p *Proxy) *http.Client {
	t.Helper()
	u, err := url.Parse("http://" + p.Addr())
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(u)},
		Timeout:   10 * time.Second,
	}
}

// TestProxyRejectsLoopbackHTTP：真实拨号器（Dialer()）下，回环靶机经代理的普通 HTTP 必须被拒，
// 且靶机收不到任何请求。
func TestProxyRejectsLoopbackHTTP(t *testing.T) {
	var hits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte("secret"))
	}))
	defer target.Close()

	p, err := NewProxy(ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	resp, err := proxyClient(t, p).Get("http://" + target.Listener.Addr().String() + "/secret")
	if err != nil {
		t.Fatalf("经代理请求失败：%v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("回环地址应被代理拒绝，实际 HTTP %d（body=%q）", resp.StatusCode, body)
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("靶机不应收到请求，实际命中 %d 次", n)
	}
}

// TestProxyRejectsLoopbackConnect：CONNECT 到回环靶机必须拿到 403，靶机收不到连接。
func TestProxyRejectsLoopbackConnect(t *testing.T) {
	var conns atomic.Int32
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			conns.Add(1)
			_ = c.Close()
		}
	}()

	p, err := NewProxy(ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	status := testConnect(t, p.Addr(), ln.Addr().String())
	if !strings.Contains(status, " 403 ") {
		t.Fatalf("CONNECT 回环地址应被拒绝（403），实际 %q", status)
	}
	if n := conns.Load(); n != 0 {
		t.Fatalf("靶机不应收到连接，实际 %d 次", n)
	}
}

// testConnect 手写一次 CONNECT 握手，返回状态行。
func testConnect(t *testing.T, proxyAddr, target string) string {
	t.Helper()
	conn, err := net.DialTimeout("tcp", proxyAddr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatalf("读 CONNECT 响应失败：%v", err)
	}
	return line
}

// TestProxyForwardsHTTP：假拨号器下，普通 HTTP 按绝对 URI 转发，方法 / 路径 / 请求头 / 请求体原样到达。
func TestProxyForwardsHTTP(t *testing.T) {
	type seen struct {
		method, path, ua, body string
		xff                    string
	}
	got := make(chan seen, 1)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got <- seen{method: r.Method, path: r.URL.RequestURI(), ua: r.Header.Get("X-Probe"), body: string(body), xff: r.Header.Get("X-Forwarded-For")}
		_, _ = w.Write([]byte("origin-ok"))
	}))
	defer target.Close()

	p, err := newProxy(testDialer(target.Listener.Addr().String()), ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	req, _ := http.NewRequest(http.MethodPost, "http://example.invalid/some/path?q=1", strings.NewReader("payload"))
	req.Header.Set("X-Probe", "yes")
	resp, err := proxyClient(t, p).Do(req)
	if err != nil {
		t.Fatalf("经代理请求失败：%v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "origin-ok" {
		t.Fatalf("转发响应 = %d %q", resp.StatusCode, body)
	}
	s := <-got
	if s.method != http.MethodPost || s.path != "/some/path?q=1" || s.ua != "yes" || s.body != "payload" {
		t.Fatalf("源站收到 = %+v", s)
	}
	if s.xff != "" {
		t.Fatalf("代理不应给源站加 X-Forwarded-For，实际 %q", s.xff)
	}
}

// TestProxyForwardsConnectTunnel：CONNECT 握手通过后是透传隧道，两个方向都能走数据。
func TestProxyForwardsConnectTunnel(t *testing.T) {
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			c, err := echo.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _ = io.Copy(c, c)
				_ = c.Close()
			}()
		}
	}()

	p, err := newProxy(testDialer(echo.Addr().String()), ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	conn, err := net.DialTimeout("tcp", p.Addr(), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	// 握手与第一段载荷同包写出：模拟 TLS ClientHello 紧跟 CONNECT 的真实形态，
	// 隧道必须把 Hijack 前已缓冲的数据也交给源站。
	if _, err := io.WriteString(conn, "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\nhello-tunnel"); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("读 CONNECT 响应失败：%v", err)
	}
	if len(line) < 12 || line[9:12] != strconv.Itoa(http.StatusOK) {
		t.Fatalf("CONNECT 握手应返回 200，实际 %q", line)
	}
	// 跳过剩余响应头
	for {
		h, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("读响应头失败：%v", err)
		}
		if h == "\r\n" {
			break
		}
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "-again"); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(io.LimitReader(br, int64(len("hello-tunnel-again"))))
	if err != nil && len(got) < len("hello-tunnel-again") {
		t.Fatalf("读回显失败：%v（已读 %q）", err, got)
	}
	if string(got) != "hello-tunnel-again" {
		t.Fatalf("隧道回显 = %q", got)
	}
}

// TestProxyRejectsOriginForm：不是绝对 URI 的请求无从转发，直接 400。
func TestProxyRejectsOriginForm(t *testing.T) {
	p, err := newProxy(testDialer("127.0.0.1:9"), ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	resp, err := http.Get("http://" + p.Addr() + "/relative")
	if err != nil {
		t.Fatalf("直连代理端口失败：%v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("相对 URI 应 400，实际 %d", resp.StatusCode)
	}
}

// TestProxyCloseClosesTunnels：Close 必须连带关掉已建立的隧道（Hijack 后 http.Server 不再管它们）。
func TestProxyCloseClosesTunnels(t *testing.T) {
	held := make(chan net.Conn, 1)
	hold, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer hold.Close()
	go func() {
		c, err := hold.Accept()
		if err != nil {
			return
		}
		held <- c // 一直握着不关，模拟不主动断开的对端
		_, _ = io.Copy(io.Discard, c)
	}()

	p, err := newProxy(testDialer(hold.Addr().String()), ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp", p.Addr(), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	if line, err := bufio.NewReader(conn).ReadString('\n'); err != nil || line[9:12] != strconv.Itoa(http.StatusOK) {
		t.Fatalf("CONNECT 握手失败：%q（err=%v）", line, err)
	}
	select {
	case c := <-held:
		defer c.Close()
	case <-time.After(3 * time.Second):
		t.Fatal("源站未收到隧道连接")
	}

	if err := p.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	buf := make([]byte, 16)
	if _, err := conn.Read(buf); !errors.Is(err, io.EOF) {
		t.Fatalf("Close 后隧道应被关闭（读到 EOF），实际 err=%v", err)
	}
	// 重复 Close 不应报错
	if err := p.Close(); err != nil {
		t.Fatalf("重复 Close 报错：%v", err)
	}
}

// ---- 上游代理（系统代理）出网 ----

// fakeUpstreamProxy 是一个两用上游代理：普通请求回固定页，CONNECT 隧道接到 tunnelTo。
type fakeUpstreamProxy struct {
	addr     string
	tunnelTo string
	mu       sync.Mutex
	log      []string
}

func newFakeUpstreamProxy(t *testing.T, tunnelTo string) *fakeUpstreamProxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &fakeUpstreamProxy{addr: ln.Addr().String(), tunnelTo: tunnelTo}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				br := bufio.NewReader(c)
				req, err := http.ReadRequest(br)
				if err != nil {
					return
				}
				p.mu.Lock()
				p.log = append(p.log, req.Method+" "+req.RequestURI)
				target := p.tunnelTo
				p.mu.Unlock()
				if req.Method == http.MethodConnect {
					if target == "" {
						_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
						return
					}
					up, derr := net.DialTimeout("tcp", target, 3*time.Second)
					if derr != nil {
						_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
						return
					}
					defer up.Close()
					_, _ = io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n")
					go func() { _, _ = io.Copy(up, br); _ = up.Close() }()
					_, _ = io.Copy(c, up)
					return
				}
				body := "upstream-ok"
				_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: "+
					strconv.Itoa(len(body))+"\r\n\r\n"+body)
			}(c)
		}
	}()
	return p
}

func (p *fakeUpstreamProxy) seen() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.log...)
}

func upstreamAll(addr string) func(*http.Request) (*url.URL, error) {
	return func(*http.Request) (*url.URL, error) { return url.Parse("http://" + addr) }
}

// upstreamPublicLookup 给上游用例换掉 DNS：example.invalid 解析到测试网段外的公网地址。
func upstreamPublicLookup(_ context.Context, host string) ([]net.IP, error) {
	switch host {
	case "example.invalid":
		return []net.IP{net.ParseIP("93.184.216.34")}, nil
	case "127.0.0.1", "localhost":
		return []net.IP{net.ParseIP("127.0.0.1")}, nil
	default:
		return []net.IP{net.ParseIP("93.184.216.34")}, nil
	}
}

// TestProxyUpstreamHTTP：走上游时普通请求以绝对 URI 交给上游；非公网目标在本地预检就被拒、上游收不到。
func TestProxyUpstreamHTTP(t *testing.T) {
	up := newFakeUpstreamProxy(t, "")
	p, err := NewProxy(ProxyOptions{Upstream: upstreamAll(up.addr), Lookup: upstreamPublicLookup})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	resp, err := proxyClient(t, p).Get("http://example.invalid/from-upstream")
	if err != nil {
		t.Fatalf("经上游的请求失败：%v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "upstream-ok" {
		t.Fatalf("上游响应 = %d %q", resp.StatusCode, body)
	}
	if seen := up.seen(); len(seen) != 1 || seen[0] != "GET http://example.invalid/from-upstream" {
		t.Fatalf("上游应收到绝对 URI 请求，实际：%v", seen)
	}

	// 非公网目标：本地预检拒绝，上游收不到
	resp2, err := proxyClient(t, p).Get("http://127.0.0.1:1/secret")
	if err != nil {
		t.Fatalf("请求应被拒（而不是网络错误）：%v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("非公网目标应 403，实际 %d", resp2.StatusCode)
	}
	if seen := up.seen(); len(seen) != 1 {
		t.Fatalf("被拒的目标不应交给上游，实际上游收到：%v", seen)
	}
	if p.Refusals() != 1 {
		t.Fatalf("拒绝计数应为 1，实际 %d", p.Refusals())
	}
}

// TestProxyUpstreamConnect：CONNECT 走上游代理的隧道；预检不过的 CONNECT 不交给上游。
func TestProxyUpstreamConnect(t *testing.T) {
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			c, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(c, c); _ = c.Close() }()
		}
	}()
	up := newFakeUpstreamProxy(t, echo.Addr().String())
	p, err := NewProxy(ProxyOptions{Upstream: upstreamAll(up.addr), Lookup: upstreamPublicLookup})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	conn, err := net.DialTimeout("tcp", p.Addr(), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\nabc"); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	line, err := br.ReadString('\n')
	if err != nil || !strings.Contains(line, " 200 ") {
		t.Fatalf("CONNECT 应经上游成功（200），实际 %q（err=%v）", line, err)
	}
	for {
		h, _ := br.ReadString('\n')
		if h == "\r\n" || h == "" {
			break
		}
	}
	got, _ := io.ReadAll(io.LimitReader(br, 3))
	if string(got) != "abc" {
		t.Fatalf("隧道回显 = %q", got)
	}
	if seen := up.seen(); len(seen) != 1 || seen[0] != "CONNECT example.invalid:443" {
		t.Fatalf("上游应收到 CONNECT，实际：%v", seen)
	}

	// 回环目标：本地预检拒绝，上游收不到
	if status := testConnect(t, p.Addr(), "127.0.0.1:1"); !strings.Contains(status, " 403 ") {
		t.Fatalf("回环目标的 CONNECT 应 403，实际 %q", status)
	}
	if seen := up.seen(); len(seen) != 1 {
		t.Fatalf("被拒的 CONNECT 不应交给上游，实际：%v", seen)
	}
}

// TestProxyUpstreamSOCKS5：上游是 socks5 时走 SOCKS5 握手；域名以 ATYP=3 原样交给上游解析。
func TestProxyUpstreamSOCKS5(t *testing.T) {
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			c, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(c, c); _ = c.Close() }()
		}
	}()
	socksLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer socksLn.Close()
	var seen atomic.Value
	seen.Store("")
	go func() {
		for {
			c, err := socksLn.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				br := bufio.NewReader(c)
				head := make([]byte, 2)
				if _, err := io.ReadFull(br, head); err != nil {
					return
				}
				methods := make([]byte, int(head[1]))
				if _, err := io.ReadFull(br, methods); err != nil {
					return
				}
				if _, err := c.Write([]byte{0x05, 0x00}); err != nil {
					return
				}
				req := make([]byte, 4)
				if _, err := io.ReadFull(br, req); err != nil {
					return
				}
				var host string
				switch req[3] {
				case 0x01:
					b := make([]byte, 4)
					_, _ = io.ReadFull(br, b)
					host = net.IP(b).String()
				case 0x03:
					l, _ := br.ReadByte()
					b := make([]byte, int(l))
					_, _ = io.ReadFull(br, b)
					host = string(b)
				case 0x04:
					b := make([]byte, 16)
					_, _ = io.ReadFull(br, b)
					host = net.IP(b).String()
				}
				portBytes := make([]byte, 2)
				_, _ = io.ReadFull(br, portBytes)
				seen.Store(host + ":" + strconv.Itoa(int(portBytes[0])<<8|int(portBytes[1])))
				up, derr := net.DialTimeout("tcp", echo.Addr().String(), 3*time.Second)
				if derr != nil {
					_, _ = c.Write([]byte{0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
					return
				}
				defer up.Close()
				_, _ = c.Write([]byte{0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
				go func() { _, _ = io.Copy(up, br); _ = up.Close() }()
				_, _ = io.Copy(c, up)
			}(c)
		}
	}()

	p, err := NewProxy(ProxyOptions{Upstream: func(*http.Request) (*url.URL, error) {
		return url.Parse("socks5://" + socksLn.Addr().String())
	}, Lookup: upstreamPublicLookup})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	conn, err := net.DialTimeout("tcp", p.Addr(), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "CONNECT example.invalid:8443 HTTP/1.1\r\nHost: example.invalid:8443\r\n\r\nxyz"); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	line, err := br.ReadString('\n')
	if err != nil || !strings.Contains(line, " 200 ") {
		t.Fatalf("CONNECT 应经 SOCKS5 成功（200），实际 %q（err=%v）", line, err)
	}
	for {
		h, _ := br.ReadString('\n')
		if h == "\r\n" || h == "" {
			break
		}
	}
	got, _ := io.ReadAll(io.LimitReader(br, 3))
	if string(got) != "xyz" {
		t.Fatalf("隧道回显 = %q", got)
	}
	if gotHost := seen.Load().(string); gotHost != "example.invalid:8443" {
		t.Fatalf("SOCKS5 目标应为域名形态 example.invalid:8443，实际 %q", gotHost)
	}
}

// TestProxyUpstreamLookupFailureIsNotRefusal：上游模式下「域名解析不了」不是「被拒」——回 502、不计拒绝数。
// 以前一律 403 并计数，调用方会把「域名解析不了」报成「该地址被公网校验拒绝」，和直连模式的分类也对不上。
func TestProxyUpstreamLookupFailureIsNotRefusal(t *testing.T) {
	up := newFakeUpstreamProxy(t, "")
	lookupErr := errors.New("no such host")
	p, err := NewProxy(ProxyOptions{Upstream: upstreamAll(up.addr), Lookup: func(context.Context, string) ([]net.IP, error) {
		return nil, lookupErr
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	resp, err := proxyClient(t, p).Get("http://nx.example.invalid/")
	if err != nil {
		t.Fatalf("请求应拿到代理的合成响应（而不是网络错误）：%v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || string(body) != ProxyErrorBody {
		t.Fatalf("解析失败应 502 + ProxyErrorBody，实际 %d %q", resp.StatusCode, body)
	}
	if status := testConnect(t, p.Addr(), "nx.example.invalid:443"); !strings.Contains(status, " 502 ") {
		t.Fatalf("CONNECT 的解析失败同样应 502，实际 %q", status)
	}
	if p.Refusals() != 0 {
		t.Fatalf("解析失败不该记拒绝，实际 %d", p.Refusals())
	}
	if seen := up.seen(); len(seen) != 0 {
		t.Fatalf("解析不了的目标不该交给上游，实际上游收到：%v", seen)
	}
	// 对照：目标确实不是公网地址才是「被拒」
	resp2, err := proxyClient(t, p).Get("http://127.0.0.1:1/secret")
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden || p.Refusals() != 1 {
		t.Fatalf("回环目标应 403 并记拒绝，实际 %d / %d", resp2.StatusCode, p.Refusals())
	}
}

// TestProxyRefusalsArePerHost：拒绝按目标主机归因。页面里指向内网的子资源被拒，不该让主文档的主机
// 看起来「被拒」——调用方判断「页面没出来是不是因为被拒」看的是目标主机自己的计数。
func TestProxyRefusalsArePerHost(t *testing.T) {
	p, err := NewProxy(ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	client := proxyClient(t, p)
	resp, err := client.Get("http://127.0.0.1:1/a")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if status := testConnect(t, p.Addr(), "127.0.0.1:2"); !strings.Contains(status, " 403 ") {
		t.Fatalf("CONNECT 回环应 403，实际 %q", status)
	}
	if resp, err = client.Get("http://[::1]:3/"); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if p.Refusals() != 3 || p.RefusalsFor("127.0.0.1") != 2 || p.RefusalsFor("[::1]") != 1 || p.RefusalsFor("::1") != 1 {
		t.Fatalf("拒绝计数归因不对：total=%d 127.0.0.1=%d [::1]=%d ::1=%d",
			p.Refusals(), p.RefusalsFor("127.0.0.1"), p.RefusalsFor("[::1]"), p.RefusalsFor("::1"))
	}
	if p.RefusalsFor("example.com") != 0 {
		t.Fatal("没被拒过的主机应为 0")
	}
}

// TestProxyUpstreamAddrIsNotExempt：目标恰好是上游代理自己的地址、又按 bypass 规则直连时，
// 拨号期的校验不许跳过。以前按「地址在不在上游地址表里」豁免，等于给本机代理端口开了直连。
func TestProxyUpstreamAddrIsNotExempt(t *testing.T) {
	up := newFakeUpstreamProxy(t, "")
	// 系统代理是 up；本机地址命中 bypass（ProxyOverride 常见的 127.* / <local>）→ 目标直连
	upstream := func(r *http.Request) (*url.URL, error) {
		if strings.HasPrefix(r.URL.Host, "127.0.0.1:") {
			return nil, nil
		}
		return url.Parse("http://" + up.addr)
	}
	p, err := NewProxy(ProxyOptions{Upstream: upstream, Lookup: upstreamPublicLookup})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	client := proxyClient(t, p)

	// 先正常经上游出一次（旧实现在这一步把上游地址登记成「免检」）
	resp, err := client.Get("http://example.invalid/via-upstream")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if seen := up.seen(); len(seen) != 1 {
		t.Fatalf("预热请求应经上游，实际上游收到：%v", seen)
	}
	// 再直接请求上游代理自己的端口：它是回环地址，必须被拒，上游收不到这次请求
	resp2, err := client.Get("http://" + up.addr + "/direct")
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("目标恰好是上游地址也不许免检，应 403，实际 %d", resp2.StatusCode)
	}
	if seen := up.seen(); len(seen) != 1 {
		t.Fatalf("被拒的直连请求不该到达上游，实际上游收到：%v", seen)
	}
}

// TestProxyUpstreamSilentHandshakeReturns：上游接受连接后不应答，握手必须按 ctx 到期返回，
// 不能永远挂在读上（那样 goroutine 与连接会一直留到上游自己断开）。
func TestProxyUpstreamSilentHandshakeReturns(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		var held []net.Conn
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			held = append(held, c) // 只握着连接，一个字节都不回
		}
	}()
	u, err := url.Parse("http://" + ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := dialViaUpstream(ctx, u, "example.com:443")
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("不应答的上游不应建起隧道")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("上游不应答时握手没有按 ctx 返回")
	}
}

// TestProxyRejectsOriginForm 不变；补一条「400 / 502 不计入拒绝数」的对账（见下）。
func TestProxyNonRefusalErrorsNotCounted(t *testing.T) {
	p, err := NewProxy(ProxyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	// 源站形式的请求行：无从转发，400
	conn, err := net.DialTimeout("tcp", p.Addr(), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "GET /origin-form HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(line, " 400 ") {
		t.Fatalf("源站形式应 400，实际 %q", line)
	}
	if p.Refusals() != 0 {
		t.Fatalf("400 不是拒绝，不该计数，实际 %d", p.Refusals())
	}
}
