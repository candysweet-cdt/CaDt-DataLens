package netguard

// proxy.go：只放行公网地址的本地回环 HTTP 代理。
//
// 用途：WebView2 不走 Go 的拨号器，宿主拿不到它实际连接的 IP。给它传
// --proxy-server=127.0.0.1:<端口>，页面发出的全部请求就都交给这里，由这里用
// 带 Control 的拨号器出网——这才是在「拨号期」校验实际 IP 的一层（方案
// docs/finished-plans/ai-hidden-webview.md §3.2）。HTTP 走绝对 URI 转发，
// HTTPS / WebSocket 走 CONNECT 隧道；两者都只能经本包的拨号器出网。

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// proxyMaxConns 是单个代理同时在途的连接上限（普通连接与隧道各算一份）。浏览器对同源有并发上限，
	// 但跨主机没有；没有这道闸，一个页面可以把连接数堆到吃光文件句柄。上限取得宽：Chromium 的预连接
	// 与 30 秒空闲保活都占槽，重页面（大量第三方域名）轻松过百，压太低会把子资源掐掉、读出残缺正文。
	proxyMaxConns = 256
	// proxyDialTimeout 是出网拨号上限。
	proxyDialTimeout = 15 * time.Second
	// proxyReadHeaderTimeout / proxyIdleTimeout 是浏览器侧连接的读请求头与保活上限。
	proxyReadHeaderTimeout = 15 * time.Second
	proxyIdleTimeout       = 30 * time.Second
	// proxyResponseHeaderTimeout 是等源站响应头的上限：源站一直不回也不能长期占着连接槽。
	proxyResponseHeaderTimeout = 30 * time.Second
)

// 代理合成响应的正文。调用方（隐藏浏览器）靠它们把「被代理拒绝 / 无法转发」与页面正文区分开，
// 所以是导出常量、文案不能随手改（internal/browser 的测试钉住两侧一致）。
const (
	// ProxyRefusalBody 是 403 的正文：目标不是公网地址。
	ProxyRefusalBody = "blocked by netguard"
	// ProxyErrorBody 是 400 / 502 的正文：请求无法转发（域名解析不了、源站连不上、请求行不合规）。
	ProxyErrorBody = "netguard proxy error"
)

type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// Proxy 是只放行公网地址的本地回环 HTTP 代理。零值不可用，经 NewProxy 构造。
// 生命周期跟着使用它的浏览器实例走：实例存活期间必须在，实例回收时 Close。
type Proxy struct {
	ln   net.Listener
	srv  *http.Server
	dial dialFunc // 直连拨号：带 Control，校验实际要连的 IP
	// 两张 Transport 严格分开：拨目标的一律带 Control，拨上游的一律走普通拨号器（上游多半在本机 / 内网）。
	// 以前是一张 Transport 按「地址像不像上游」豁免 Control——目标恰好是上游地址时两道校验都会被跳过。
	plain    *net.Dialer
	upstream func(*http.Request) (*url.URL, error)
	lookup   func(ctx context.Context, host string) ([]net.IP, error)
	tr       *http.Transport // 直连出网
	trUp     *http.Transport // 经上游出网
	rp       *httputil.ReverseProxy
	rpUp     *httputil.ReverseProxy

	baseCtx    context.Context // Close 时取消：在途拨号与预检随实例一起收尾，不在后台空转
	baseCancel context.CancelFunc

	mu       sync.Mutex
	tunnels  map[net.Conn]struct{} // 被 Hijack 的隧道连接：http.Server 不再跟踪它们，Close 时要自己收
	conns    int32                 // 在途普通连接数（ConnState 计数；隧道另计在 tunnels 里）
	refusals atomic.Int64          // 已发出的 403 数：调用方据此判断「页面没出来」是不是因为被拒

	refusedMu sync.Mutex
	refused   map[string]int64 // 拒绝数按目标主机（小写）另记一份：归因到主文档要看它，不看总数

	closeOne sync.Once
}

// ProxyOptions 是回环代理的可选配置。
type ProxyOptions struct {
	// Upstream 决定某个请求是否经上游代理出网：根壳注入 aitransport.SystemProxy()（系统代理）。
	// nil 或返回 nil = 直连（拨号期校验实际 IP）；返回非 nil 时该请求（含 CONNECT）转给上游，
	// 目标域名回落为「本地解析一遍」的预检——与 web_fetch 在系统代理下的口径一致。
	Upstream func(*http.Request) (*url.URL, error)
	// Lookup 是预检用的域名解析：nil = netguard.LookupPublicIPs。只给测试换掉 DNS。
	Lookup func(ctx context.Context, host string) ([]net.IP, error)
}

// NewProxy 在 127.0.0.1 的随机端口上起代理并开始监听。
func NewProxy(opts ProxyOptions) (*Proxy, error) {
	d := Dialer()
	d.Timeout = proxyDialTimeout
	d.KeepAlive = 30 * time.Second
	return newProxy(d.DialContext, opts)
}

// newProxy 是带拨号器接缝的构造函数：生产用 Dialer()，测试换成映射到本机靶机的假拨号器。
func newProxy(dial dialFunc, opts ProxyOptions) (*Proxy, error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("监听回环代理端口失败：%w", err)
	}
	p := &Proxy{
		ln:       ln,
		dial:     dial,
		plain:    &net.Dialer{Timeout: proxyDialTimeout},
		upstream: opts.Upstream,
		lookup:   opts.Lookup,
		tunnels:  map[net.Conn]struct{}{},
		refused:  map[string]int64{},
	}
	if p.lookup == nil {
		p.lookup = LookupPublicIPs
	}
	p.baseCtx, p.baseCancel = context.WithCancel(context.Background())
	p.tr = &http.Transport{
		DialContext:           p.withBase(p.dial),
		MaxIdleConns:          16,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: proxyResponseHeaderTimeout,
	}
	p.trUp = &http.Transport{
		Proxy:                 func(req *http.Request) (*url.URL, error) { return p.upstream(req) },
		DialContext:           p.withBase(p.plain.DialContext),
		MaxIdleConns:          8,
		IdleConnTimeout:       30 * time.Second,
		ResponseHeaderTimeout: proxyResponseHeaderTimeout,
	}
	p.rp, p.rpUp = p.newReverseProxy(p.tr), p.newReverseProxy(p.trUp)
	p.srv = &http.Server{
		Handler:           http.HandlerFunc(p.serveHTTP),
		ReadHeaderTimeout: proxyReadHeaderTimeout,
		IdleTimeout:       proxyIdleTimeout,
		ConnState:         p.connState,
		// http.Server 默认把 Accept / TLS 握手错误写进标准 logger：GUI 进程里没人看，测试里会污染输出。
		ErrorLog: log.New(io.Discard, "", 0),
	}
	go func() { _ = p.srv.Serve(ln) }()
	return p, nil
}

// newReverseProxy 造一张转发器（直连与经上游各一张，只差 Transport）。
func (p *Proxy) newReverseProxy(tr http.RoundTripper) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Transport: tr,
		// 入站请求本来就是绝对 URI（代理请求），目标就是它自己；用 Rewrite 而不是 Director，
		// 这样不会给源站加 X-Forwarded-For（代理链路信息不该外泄，也免得被源站当爬虫特征）。
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme = pr.In.URL.Scheme
			pr.Out.URL.Host = pr.In.URL.Host
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, ErrBlocked) {
				p.noteRefusal(r.URL.Hostname())
				writeProxyReject(w, http.StatusForbidden)
				return
			}
			writeProxyReject(w, http.StatusBadGateway)
		},
	}
}

func writeProxyReject(w http.ResponseWriter, code int) {
	body := ProxyErrorBody
	if code == http.StatusForbidden {
		body = ProxyRefusalBody
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Connection", "close")
	w.WriteHeader(code)
	_, _ = io.WriteString(w, body)
}

// withBase 把拨号器包一层：ctx 在代理 Close 时一起取消（否则关实例后还有十几秒的拨号在后台空转，
// Chromium 关闭时会等这些请求收尾，进程组迟迟不退）。
func (p *Proxy) withBase(dial dialFunc) dialFunc {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		ctx, cancel := p.withBaseContext(ctx)
		defer cancel()
		return dial(ctx, network, addr)
	}
}

func (p *Proxy) withBaseContext(ctx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(p.baseCtx, cancel)
	return ctx, func() {
		stop()
		cancel()
	}
}

// preCheck 是「经上游代理」时的目标预检并处理结果：被拒回 403 并按目标主机记一次拒绝。
// 解析失败 / 超时 / 取消不是「被拒」——回 502，与直连模式的分类一致（以前一律 403，调用方会把
// 「域名解析不了」报成「该地址被公网校验拒绝」）。返回 false 表示响应已经写完。
func (p *Proxy) preCheck(w http.ResponseWriter, ctx context.Context, host string) bool {
	if err := p.preCheckTarget(ctx, host); err != nil {
		if errors.Is(err, ErrBlocked) {
			p.noteRefusal(host)
			writeProxyReject(w, http.StatusForbidden)
		} else {
			writeProxyReject(w, http.StatusBadGateway)
		}
		return false
	}
	return true
}

// preCheckTarget 是「经上游代理」时的目标预检：上游自己解析域名，拨号期校验无从下手，
// 这里先在本地解析一遍（与 web_fetch 在系统代理下的预检同口径）。
// 返回的错误分两类：包着 ErrBlocked 的是「目标不是公网地址」，其余是「解析不了」。
func (p *Proxy) preCheckTarget(ctx context.Context, host string) error {
	ctx, cancel := p.withBaseContext(ctx)
	defer cancel()
	if host == "" {
		return fmt.Errorf("%w：缺少主机名", ErrBlocked)
	}
	if ip := net.ParseIP(host); ip != nil {
		if !IsPublicIP(ip) {
			return fmt.Errorf("%w：拒绝连接 %s", ErrBlocked, host)
		}
		return nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	ips, err := p.lookup(lookupCtx, host)
	if err != nil {
		return err
	}
	if len(ips) == 0 {
		// fail-closed：解析器给了空答案也不能当「没查到问题」放过去
		return fmt.Errorf("%w（%s 没有解析结果）", ErrBlocked, host)
	}
	for _, ip := range ips {
		if !IsPublicIP(ip) {
			return fmt.Errorf("%w（%s 解析到内网或保留地址）", ErrBlocked, host)
		}
	}
	return nil
}

func (p *Proxy) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		if r.URL.Host == "" {
			// 只接受绝对 URI 的代理请求：直接拿代理端口当源站的请求无从转发，也不该有
			writeProxyReject(w, http.StatusBadRequest)
			return
		}
		// 走上游的请求没有拨号期校验，先本地预检一遍（Upstream 报错按直连处理：直连有拨号期校验）
		if p.upstream != nil {
			if u, err := p.upstream(r); err == nil && u != nil {
				if !p.preCheck(w, r.Context(), r.URL.Hostname()) {
					return
				}
				p.rpUp.ServeHTTP(w, r)
				return
			}
		}
		p.rp.ServeHTTP(w, r)
		return
	}
	// CONNECT 的目标在 URL.Host；个别实现只给 Host 头，两者兜着取
	host := r.URL.Host
	if host == "" {
		host = r.Host
	}
	p.tunnel(w, host)
}

// tunnel 接管一条 CONNECT 连接：直连时由拨号器在连接期校验实际 IP，非公网目标在这里被拒；
// 走上游代理时上游自己解析域名，所以先本地解析预检一遍（与 web_fetch 同口径）。
func (p *Proxy) tunnel(w http.ResponseWriter, host string) {
	ctx, cancel := context.WithTimeout(p.baseCtx, proxyDialTimeout)
	defer cancel()
	var up net.Conn
	var err error
	if u := upstreamURLFor(p.upstream, host); u != nil {
		hostOnly, _, splitErr := net.SplitHostPort(host)
		if splitErr != nil {
			hostOnly = host
		}
		if !p.preCheck(w, ctx, hostOnly) {
			return
		}
		up, err = dialViaUpstream(ctx, u, host)
	} else {
		up, err = p.dial(ctx, "tcp", host)
	}
	if err != nil {
		if errors.Is(err, ErrBlocked) {
			p.noteRefusal(hostOnlyOf(host))
			writeProxyReject(w, http.StatusForbidden)
			return
		}
		writeProxyReject(w, http.StatusBadGateway)
		return
	}
	defer up.Close()
	if ctx.Err() != nil {
		return // 拨号完成时预算已用完或代理已关闭：别再去接管连接
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		return
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	if !p.trackTunnel(conn, true) {
		_ = conn.Close() // 超过在途连接上限
		return
	}
	defer p.trackTunnel(conn, false)
	_, _ = conn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	// 客户端 → 源站：rw 带着 Hijack 前已读入缓冲的数据（TLS ClientHello 常与 CONNECT 同包到达）。
	// 这一方向结束就关掉源站连接，另一侧的拷贝才会返回——否则对端不主动断开时隧道会一直挂着。
	go func() {
		_, _ = io.Copy(up, rw)
		_ = up.Close()
	}()
	// 源站 → 客户端
	_, _ = io.Copy(conn, up)
}

func hostOnlyOf(host string) string {
	if h, _, err := net.SplitHostPort(host); err == nil {
		return h
	}
	return host
}

// trackTunnel 登记一条隧道连接（Close 时要自己收）；在途隧道超过上限时拒绝登记，返回 false。
func (p *Proxy) trackTunnel(c net.Conn, add bool) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !add {
		delete(p.tunnels, c)
		return true
	}
	if len(p.tunnels) >= proxyMaxConns {
		return false
	}
	p.tunnels[c] = struct{}{}
	return true
}

func (p *Proxy) connState(c net.Conn, state http.ConnState) {
	switch state {
	case http.StateNew:
		if atomic.AddInt32(&p.conns, 1) > proxyMaxConns {
			_ = c.Close() // 超限：立刻关掉；服务循环读到错误后退出，状态走到 Closed 完成计数
		}
	case http.StateHijacked, http.StateClosed:
		atomic.AddInt32(&p.conns, -1)
	}
}

// Addr 返回代理监听地址（127.0.0.1:端口），拼进浏览器参数 --proxy-server=。
func (p *Proxy) Addr() string { return p.ln.Addr().String() }

// refusalHostKey 把主机名归一成计数键：小写、去掉端口、去掉 IPv6 字面量的方括号。
func refusalHostKey(host string) string {
	host = strings.ToLower(hostOnlyOf(host))
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	return host
}

// noteRefusal 记一次拒绝：总数加一，并按目标主机另记一份。
func (p *Proxy) noteRefusal(host string) {
	p.refusals.Add(1)
	key := refusalHostKey(host)
	p.refusedMu.Lock()
	p.refused[key]++
	p.refusedMu.Unlock()
}

// Refusals 返回代理至今拒绝了多少个「目标不是公网地址」的请求（HTTP 403 与 CONNECT 拒绝都算）。
func (p *Proxy) Refusals() int64 { return p.refusals.Load() }

// RefusalsFor 是 Refusals 里目标主机为 host 的那一部分（带不带端口、方括号都认）。总数是全代理范围的：
// 页面里指向内网的子资源被拒也会加一，把「主文档没出来」归因到「被拒」必须看目标主机自己的计数。
func (p *Proxy) RefusalsFor(host string) int64 {
	p.refusedMu.Lock()
	defer p.refusedMu.Unlock()
	return p.refused[refusalHostKey(host)]
}

// Close 关闭监听与全部在途连接（含隧道）。可重复调用。
func (p *Proxy) Close() error {
	var err error
	p.closeOne.Do(func() {
		err = p.srv.Close()
		p.mu.Lock()
		for c := range p.tunnels {
			_ = c.Close()
		}
		p.mu.Unlock()
		p.tr.CloseIdleConnections()
		p.trUp.CloseIdleConnections()
		if p.baseCancel != nil {
			p.baseCancel()
		}
	})
	return err
}
