// Package runtimeguard 给 Wails 运行时端点加来源校验：只放行应用自身源的主文档。
//
// 背景（2026-12-20 定）：桌面构建的绑定调用走 HTTP POST /wails/runtime，Wails 自己
// 不做来源校验——checkRuntimeRequest 恒放行、请求体解析不看 Content-Type、空请求体
// 还会回退读 query 参数；而 WebView2 的资源拦截对**所有 frame** 生效。也就是说应用层
// 从不确认「这条运行时请求是不是应用自己的页面发的」，内嵌 frame 里的脚本（HTML 分屏
// 预览、AI 回答里的活 HTML 卡）能不能盲调绑定，只取决于浏览器替不替我们拦。
//
// 实测（WebView2 143.0.3650.139，冒烟夹具的运行时探针）：沙箱 frame 发出的 no-cors POST、
// 预检 POST、图片 GET、fetch GET、导航 GET 五条路径都在到达应用前失败，Go 侧一条都没
// 收到。卡内能查到 local-network-access 权限，与此一致的解释是 Chromium 142 起的本地
// 网络访问检查拦住了不透明源的 frame——这是推断，没有直接读到阻断原因。那是浏览器的
// 附带行为，应用没有控制权：旧运行时、其它平台的内核、浏览器不覆盖的请求形态都不受它
// 保护。本包把这条边界变成应用自己的、与浏览器版本无关的判定，属于纵深防御，不是在修
// 一个当前运行时上可被利用的洞。
//
// 判法与 Wails 的 server 模式同源（transport_http_server.go），以 Origin 为主：WebView2
// 实测不转发 Sec-Fetch-Site（恒为空），它存在时才作辅助判据。两个头都是浏览器禁止脚本
// 伪造的；不带 allow-same-origin 的沙箱 iframe 只能发出 Origin: null。
package runtimeguard

import (
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// runtimePath 是绑定调用与事件伪造的唯一入口；runtimePrefix 下的其余路径是运行时脚本。
const (
	runtimePath   = "/wails/runtime"
	runtimePrefix = "/wails/"
	appHost       = "wails.localhost"
	logQuiet      = 5 * time.Second
)

type Deps struct {
	// Logf 诊断日志（根 host.go 的 writeAppLog）；为空表示不记日志。
	Logf func(level, format string, args ...any)
}

// New 返回资产中间件：/wails/ 前缀只放行应用自身源的主文档，其余请求原样交给 next。
// 节流状态放在闭包里，包内不留可变全局。
func New(deps Deps) func(next http.Handler) http.Handler {
	var mu sync.Mutex
	var last time.Time
	logf := deps.Logf
	rejected := func(r *http.Request, status int) {
		if logf == nil {
			return
		}
		mu.Lock()
		quiet := !last.IsZero() && time.Since(last) < logQuiet
		last = time.Now()
		mu.Unlock()
		// 页面脚本可以循环重试，同一窗口只记第一条，免得刷爆日志。
		if !quiet {
			logf("warn", "runtimeguard: 拒绝 %s %s（%d，host=%q origin=%q site=%q）", r.Method, r.URL.Path, status,
				r.Host, r.Header.Get("Origin"), r.Header.Get("Sec-Fetch-Site"))
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasPrefix(r.URL.Path, runtimePrefix) {
				next.ServeHTTP(w, r)
				return
			}
			if status, ok := check(r); !ok {
				if status == http.StatusMethodNotAllowed {
					w.Header().Set("Allow", http.MethodPost)
				}
				http.Error(w, http.StatusText(status), status)
				rejected(r, status)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// check 判定一条 /wails/ 请求能否放行，不放行时给出状态码。
func check(r *http.Request) (int, bool) {
	// Wails 用 HasPrefix(host, "wails.localhost") 判归属，wails.localhost.evil.tld 也会被
	// 交给应用资产处理器；运行时端点只认精确主机（dev 模式带端口）。
	host := r.Host
	if !strings.EqualFold(host, appHost) && !strings.HasPrefix(strings.ToLower(host), appHost+":") {
		return http.StatusForbidden, false
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return http.StatusForbidden, false
	}
	if r.URL.Path == runtimePath && r.Method != http.MethodPost {
		// 空请求体会回退读 query 参数，GET / <img> / <script src> 同样能调到绑定。
		return http.StatusMethodNotAllowed, false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		// 运行时脚本（/wails/runtime.js）是 GET 子资源，浏览器不带 Origin，上面没有跨站证据即放行；
		// 运行时端点的 POST 一定带 Origin，缺了就没有可验证的来源。
		if r.URL.Path == runtimePath {
			return http.StatusForbidden, false
		}
		return 0, true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || !strings.EqualFold(u.Host, host) {
		return http.StatusForbidden, false
	}
	return 0, true
}
