package netguard

// proxy_upstream.go：回环代理串上游代理（系统代理）出网。
//
// 为什么是「串」而不是「直连」：用户开着系统代理（Clash / 企业代理）时，很多站点只有经代理才
// 可达；web_fetch 在系统代理下同样把请求交给上游（此时拨号期 IP 校验让位于域名的连接前预检）。
// 隐藏浏览器对齐这一口径（维护者 2026-12-06 拍板），并把「预检」保留在本地代理这一侧：
// 每个经上游的请求先由本包解析一遍目标域名，非公网一律拒绝。
//
// 支持的上游形态：http / https（CONNECT 隧道，可带 Basic 认证）与 socks5（RFC 1928 / 1929，
// 域名交给上游解析——socks5h 语义）。Windows 的 ProxyServer 注册表项只会产生这两种。

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// proxyUpstreamDialTimeout 是连上游代理的超时。
const proxyUpstreamDialTimeout = 15 * time.Second

// dialViaUpstream 经上游代理连到 target（"host:port"），返回已建立的隧道连接。
func dialViaUpstream(ctx context.Context, upstream *url.URL, target string) (net.Conn, error) {
	switch strings.ToLower(upstream.Scheme) {
	case "http", "https":
		return dialHTTPProxyTunnel(ctx, upstream, target)
	case "socks5", "socks5h":
		return dialSOCKS5Tunnel(ctx, upstream, target)
	default:
		return nil, fmt.Errorf("不支持的上游代理协议：%s", upstream.Scheme)
	}
}

func upstreamPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch {
	case strings.EqualFold(u.Scheme, "https"):
		return "443"
	case strings.EqualFold(u.Scheme, "socks5"), strings.EqualFold(u.Scheme, "socks5h"):
		return "1080"
	}
	return "80"
}

func dialPlain(ctx context.Context, addr string) (net.Conn, error) {
	d := &net.Dialer{Timeout: proxyUpstreamDialTimeout}
	return d.DialContext(ctx, "tcp", addr)
}

// bindHandshakeToCtx 让握手期的读写受 ctx 约束：ctx 超时或代理 Close 时把连接的 deadline 拨到当下，
// 挂在读写上的 goroutine 立刻带着超时错误返回。裸连接的读不受 ctx 影响——不这样做的话，上游接受
// 连接后不应答，goroutine 与连接就一直挂到上游自己断开，Close() 也关不到（隧道表要到 Hijack 之后才登记）。
// 返回的函数在握手结束后调用：解除绑定并清掉超时（隧道数据不再受握手期限约束）。
func bindHandshakeToCtx(ctx context.Context, conn net.Conn) func() {
	stop := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Now()) })
	return func() {
		stop()
		_ = conn.SetDeadline(time.Time{})
	}
}

// dialHTTPProxyTunnel 向上游 HTTP 代理发 CONNECT，成功返回隧道；非 200 返回错误。
func dialHTTPProxyTunnel(ctx context.Context, upstream *url.URL, target string) (net.Conn, error) {
	conn, err := dialPlain(ctx, net.JoinHostPort(upstream.Hostname(), upstreamPort(upstream)))
	if err != nil {
		return nil, err
	}
	defer bindHandshakeToCtx(ctx, conn)()
	if strings.EqualFold(upstream.Scheme, "https") {
		tlsConn := tls.Client(conn, &tls.Config{ServerName: upstream.Hostname(), MinVersion: tls.VersionTLS12})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("上游代理 TLS 握手失败：%w", err)
		}
		conn = tlsConn
	}
	var b strings.Builder
	b.WriteString("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n")
	if user := upstream.User; user != nil {
		pass, _ := user.Password()
		b.WriteString("Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(user.Username()+":"+pass)) + "\r\n")
	}
	b.WriteString("\r\n")
	if _, err := io.WriteString(conn, b.String()); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("上游代理 CONNECT 响应无效：%w", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = conn.Close()
		return nil, fmt.Errorf("上游代理拒绝 CONNECT：HTTP %d", resp.StatusCode)
	}
	return &bufferedConn{Conn: conn, r: br}, nil
}

// dialSOCKS5Tunnel 走 SOCKS5（RFC 1928；有账号密码时走 RFC 1929）建立到 target 的连接。
func dialSOCKS5Tunnel(ctx context.Context, upstream *url.URL, target string) (net.Conn, error) {
	conn, err := dialPlain(ctx, net.JoinHostPort(upstream.Hostname(), upstreamPort(upstream)))
	if err != nil {
		return nil, err
	}
	defer bindHandshakeToCtx(ctx, conn)()
	fail := func(format string, args ...any) (net.Conn, error) {
		_ = conn.Close()
		return nil, fmt.Errorf(format, args...)
	}
	host, portText, err := net.SplitHostPort(target)
	if err != nil {
		return fail("上游 SOCKS5：目标地址无效（%s）", target)
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port <= 0 || port > 65535 {
		return fail("上游 SOCKS5：目标端口无效（%s）", target)
	}
	// 问候：版本 5；方法 0x00（无认证），有账号密码时再加 0x02
	methods := []byte{0x00}
	useAuth := upstream.User != nil && upstream.User.Username() != ""
	if useAuth {
		methods = append(methods, 0x02)
	}
	if _, err := conn.Write(append([]byte{0x05, byte(len(methods))}, methods...)); err != nil {
		return fail("上游 SOCKS5：写问候失败：%v", err)
	}
	head := make([]byte, 2)
	if _, err := io.ReadFull(conn, head); err != nil {
		return fail("上游 SOCKS5：读方法选择失败：%v", err)
	}
	if head[0] != 0x05 {
		return fail("上游 SOCKS5：不是 SOCKS5 服务（版本 %d）", head[0])
	}
	switch head[1] {
	case 0x00:
		// 无认证
	case 0x02:
		pass, _ := upstream.User.Password()
		user := upstream.User.Username()
		if len(user) > 255 || len(pass) > 255 {
			return fail("上游 SOCKS5：账号或密码过长")
		}
		auth := []byte{0x01, byte(len(user))}
		auth = append(auth, user...)
		auth = append(auth, byte(len(pass)))
		auth = append(auth, pass...)
		if _, err := conn.Write(auth); err != nil {
			return fail("上游 SOCKS5：写认证失败：%v", err)
		}
		if _, err := io.ReadFull(conn, head); err != nil {
			return fail("上游 SOCKS5：读认证结果失败：%v", err)
		}
		if head[1] != 0x00 {
			return fail("上游 SOCKS5：认证被拒绝")
		}
	case 0xff:
		return fail("上游 SOCKS5：不接受任何认证方法")
	default:
		return fail("上游 SOCKS5：不支持的方法 0x%02x", head[1])
	}
	// CONNECT 请求
	req := []byte{0x05, 0x01, 0x00}
	if ip := net.ParseIP(host); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			req = append(req, 0x01)
			req = append(req, v4...)
		} else {
			req = append(req, 0x04)
			req = append(req, ip.To16()...)
		}
	} else {
		if len(host) > 255 {
			return fail("上游 SOCKS5：域名过长")
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	req = append(req, byte(port>>8), byte(port&0xff))
	if _, err := conn.Write(req); err != nil {
		return fail("上游 SOCKS5：写请求失败：%v", err)
	}
	reply := make([]byte, 4)
	if _, err := io.ReadFull(conn, reply); err != nil {
		return fail("上游 SOCKS5：读应答失败：%v", err)
	}
	if reply[0] != 0x05 || reply[1] != 0x00 {
		return fail("上游 SOCKS5：连接被拒绝（rep=0x%02x）", reply[1])
	}
	// 消费绑定地址 + 端口；同时把多读的字节（如果对端已经开始发数据）交给 bufferedConn
	br := bufio.NewReader(conn)
	var addrLen int
	switch reply[3] {
	case 0x01:
		addrLen = 4
	case 0x04:
		addrLen = 16
	case 0x03:
		l, err := br.ReadByte()
		if err != nil {
			return fail("上游 SOCKS5：读绑定域名长度失败：%v", err)
		}
		addrLen = int(l)
	default:
		return fail("上游 SOCKS5：应答地址类型未知（0x%02x）", reply[3])
	}
	if _, err := br.Discard(addrLen + 2); err != nil {
		return fail("上游 SOCKS5：读绑定地址失败：%v", err)
	}
	return &bufferedConn{Conn: conn, r: br}, nil
}

// bufferedConn 把 bufio 里可能多读的字节接在连接前面（握手后对端可能已经发来数据）。
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(b []byte) (int, error) { return c.r.Read(b) }

// upstreamURLFor 用一段假请求问「这个 target 要不要走上游」。
func upstreamURLFor(upstream func(*http.Request) (*url.URL, error), host string) *url.URL {
	if upstream == nil || host == "" {
		return nil
	}
	probe := &http.Request{Method: http.MethodConnect, URL: &url.URL{Scheme: "https", Host: host}, Host: host}
	u, err := upstream(probe)
	if err != nil {
		return nil
	}
	return u
}
