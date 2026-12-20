package runtimeguard

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMiddleware(t *testing.T) {
	cases := []struct {
		name, method, path, host, origin, site string
		want                                   int
		reached                                bool
	}{
		{"同源 POST 放行", "POST", runtimePath, "wails.localhost", "http://wails.localhost", "same-origin", 200, true},
		{"同源 POST 不带 Fetch Metadata 也放行", "POST", runtimePath, "wails.localhost", "http://wails.localhost", "", 200, true},
		{"dev 模式带端口", "POST", runtimePath, "wails.localhost:34115", "http://wails.localhost:34115", "same-origin", 200, true},
		{"沙箱 iframe 的 null Origin", "POST", runtimePath, "wails.localhost", "null", "cross-site", 403, false},
		{"只带跨站 Fetch Metadata", "POST", runtimePath, "wails.localhost", "", "cross-site", 403, false},
		{"同站子域", "POST", runtimePath, "wails.localhost", "", "same-site", 403, false},
		{"外域 Origin", "POST", runtimePath, "wails.localhost", "http://evil.test", "", 403, false},
		{"Origin 与主机不同端口", "POST", runtimePath, "wails.localhost:34115", "http://wails.localhost", "", 403, false},
		{"POST 缺 Origin 没有可验证来源", "POST", runtimePath, "wails.localhost", "", "", 403, false},
		{"GET 回退读 query 参数", "GET", runtimePath + "?object=0&method=0&args=[]", "wails.localhost", "", "same-origin", 405, false},
		{"带 Origin 的 GET 一样拒绝", "GET", runtimePath, "wails.localhost", "http://wails.localhost", "same-origin", 405, false},
		{"预检 OPTIONS", "OPTIONS", runtimePath, "wails.localhost", "null", "cross-site", 403, false},
		{"主机前缀伪造", "POST", runtimePath, "wails.localhost.evil.test", "http://wails.localhost.evil.test", "same-origin", 403, false},
		{"Origin 指向别的主机名", "POST", runtimePath, "wails.localhost", "http://localhost", "", 403, false},
		{"非法 Origin", "POST", runtimePath, "wails.localhost", "://", "", 403, false},
		{"运行时脚本同源 GET", "GET", "/wails/runtime.js", "wails.localhost", "", "same-origin", 200, true},
		{"运行时脚本无 Fetch Metadata", "GET", "/wails/runtime.js", "wails.localhost", "", "", 200, true},
		{"跨站取运行时脚本", "GET", "/wails/runtime.js", "wails.localhost", "", "cross-site", 403, false},
		{"本地预览资源不受影响", "GET", "/__local/abc/x.png", "wails.localhost", "null", "cross-site", 200, true},
		{"应用页面与静态资源不受影响", "GET", "/assets/app.js", "wails.localhost", "null", "cross-site", 200, true},
		// /wails/ 前缀下其余的 Wails 内部端点：不是绑定入口，只做主机与 Origin 核对
		{"事件载荷同源 GET", "GET", "/wails/eventpayload/abc", "wails.localhost", "http://wails.localhost", "same-origin", 200, true},
		{"流轮询无 Origin", "GET", "/wails/stream/", "wails.localhost", "", "", 200, true},
		{"流轮询来自 null Origin", "GET", "/wails/stream/", "wails.localhost", "null", "cross-site", 403, false},
		{"事件载荷来自外域", "GET", "/wails/eventpayload/abc", "wails.localhost", "http://evil.test", "", 403, false},
		{"主机大小写不敏感", "POST", runtimePath, "Wails.LocalHost:34115", "http://wails.localhost:34115", "", 200, true},
		{"Sec-Fetch-Site none 不是页面发起的请求", "POST", runtimePath, "wails.localhost", "http://wails.localhost", "none", 403, false},
		{"运行时端点带尾斜杠不按运行时规则放行到绑定", "POST", runtimePath + "/", "wails.localhost", "", "", 200, true},
		{"路径大小写不同不是运行时端点", "POST", "/Wails/Runtime", "wails.localhost", "", "", 200, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			reached := false
			next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reached = true
				w.WriteHeader(http.StatusOK)
			})
			var logged int
			mw := New(Deps{Logf: func(level, format string, args ...any) { logged++ }})
			r := httptest.NewRequest(c.method, "http://"+c.host+c.path, strings.NewReader("{}"))
			r.Header.Set("Origin", c.origin)
			r.Header.Set("Sec-Fetch-Site", c.site)
			rec := httptest.NewRecorder()
			mw(next).ServeHTTP(rec, r)

			if rec.Code != c.want || reached != c.reached {
				t.Fatalf("status=%d reached=%v，期望 %d / %v", rec.Code, reached, c.want, c.reached)
			}
			if c.want == http.StatusMethodNotAllowed && rec.Header().Get("Allow") != http.MethodPost {
				t.Fatalf("405 必须带 Allow: POST，实际 %q", rec.Header().Get("Allow"))
			}
			if logged > 1 {
				t.Fatalf("单次请求最多记一条日志，实际 %d", logged)
			}
		})
	}
}

func TestRejectedLoggingThrottled(t *testing.T) {
	var logged int
	mw := New(Deps{Logf: func(level, format string, args ...any) {
		if level != "warn" || !strings.Contains(format, "runtimeguard") {
			t.Errorf("意外的日志 %q %q", level, format)
		}
		logged++
	}})
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("不应放行") })
	for i := 0; i < 5; i++ {
		r := httptest.NewRequest("POST", "http://wails.localhost"+runtimePath, nil)
		r.Header.Set("Origin", "null")
		mw(next).ServeHTTP(httptest.NewRecorder(), r)
	}
	if logged != 1 {
		t.Fatalf("连续拒绝只应记一条日志，实际 %d", logged)
	}
}

func TestNilLogf(t *testing.T) {
	mw := New(Deps{})
	reached := false
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true })
	r := httptest.NewRequest("POST", "http://wails.localhost"+runtimePath, nil)
	r.Header.Set("Origin", "null")
	rec := httptest.NewRecorder()
	mw(next).ServeHTTP(rec, r)
	if rec.Code != http.StatusForbidden || reached {
		t.Fatalf("不配日志也必须拒绝：status=%d reached=%v", rec.Code, reached)
	}
}
