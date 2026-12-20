//go:build windows

// Synthetic test host only: no DataLens instance or production service.
package main

import (
	"datalens/internal/aichat"
	"datalens/internal/fileio"
	"datalens/internal/runtimeguard"
	"fmt"
	"github.com/wailsapp/wails/v3/pkg/application"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type App struct {
	done   chan string
	mu     sync.Mutex
	probes map[string]int
	hits   []string
	leaks  map[string]int
}

func (a *App) FixtureDone(result string) { a.done <- result }

// LeakHits 返回夹具服务器收到的 /PRERENDER-* 请求计数：这些请求本不该有（见 checkLeakChannels）。
func (a *App) LeakHits() map[string]int {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := map[string]int{}
	for name, count := range a.leaks {
		out[name] = count
	}
	return out
}

// leakCounter 包住静态文件服务器：/PRERENDER-* 只计数、不回内容。
func (a *App) leakCounter(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/PRERENDER-") {
			next.ServeHTTP(w, r)
			return
		}
		a.mu.Lock()
		if a.leaks == nil {
			a.leaks = map[string]int{}
		}
		a.leaks[strings.TrimPrefix(r.URL.Path, "/")]++
		a.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
}

// Probe 只在夹具里用：按调用方给的 key 分别计数，验证沙箱 frame 盲调不到绑定。
func (a *App) Probe(key string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.probes == nil {
		a.probes = map[string]int{}
	}
	a.probes[key]++
	return a.probes[key]
}

// RuntimeHits 返回到达过 /wails/runtime 的请求摘要（方法 + 路径 + Origin + Sec-Fetch-Site），
// 在来源校验之前记录：用来区分「请求根本没到 Go」和「到了被拒」。
func (a *App) RuntimeHits() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.hits...)
}

func (a *App) note(r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.hits = append(a.hits, r.Method+" "+r.URL.RequestURI()+" origin="+r.Header.Get("Origin")+" site="+r.Header.Get("Sec-Fetch-Site"))
}

// Test only: the caller never controls a directory. Use real DataLens encoding,
// directory creation, checked save and byte-for-byte readback under a fresh root.
func (a *App) RoundTrip(path, contents string) bool {
	if !regexp.MustCompile("^fixture:/root/[.]cadt/answers/card-[a-z0-9-]+[.](json|svg|obj|stl|txt)$").MatchString(path) {
		return false
	}
	root, err := os.MkdirTemp(".", "workspace-")
	if err != nil {
		return false
	}
	dir := filepath.Join(root, ".cadt", "answers")
	if new(aichat.Chat).AIEnsureDir(dir) != nil {
		return false
	}
	name := filepath.Join(dir, filepath.Base(path))
	result, err := new(fileio.Files).SaveFileChecked(name, contents, "\n", false, "utf-8", "")
	if err != nil || result == nil || !result.OK || result.Conflict {
		return false
	}
	data, err := os.ReadFile(name)
	return err == nil && string(data) == contents
}
func runtimeGuardMiddleware(api *App) application.Middleware {
	guard := application.Middleware(func(next http.Handler) http.Handler { return next })
	if os.Getenv("CADT_FIXTURE_NO_GUARD") != "1" {
		guard = func(next http.Handler) http.Handler { return runtimeguard.New(runtimeguard.Deps{})(next) }
	}
	return func(next http.Handler) http.Handler {
		guarded := guard(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/wails/runtime" {
				api.note(r)
			}
			guarded.ServeHTTP(w, r)
		})
	}
}

func main() {
	root, _ := os.Getwd()
	if len(os.Args) != 2 || !strings.HasPrefix(filepath.Base(root), "cadt-widget-smoke-") || filepath.Dir(root) != os.TempDir() {
		panic("private fixture only")
	}
	mode := os.Args[1]
	count := 1
	if mode == "two" {
		count = 2
	}
	// "visible" is a rendered window placed off-screen and off the taskbar. Loading a srcdoc child
	// frame in a hidden window is unreliable (measured: usually no load within 30s), and the runtime
	// probe needs a real sandboxed iframe, so it only runs in this variant.
	visible := mode == "visible"
	args := []string{"--disable-background-networking"}
	if visible {
		args = append(args, "--disable-features=CalculateNativeWinOcclusion")
	}
	api := &App{done: make(chan string, 4)}
	app := application.New(application.Options{Name: "DataLens synthetic widgets", Services: []application.Service{application.NewService(api)},
		Assets: application.AssetOptions{Handler: api.leakCounter(http.FileServer(http.Dir(filepath.Join(root, "site")))),
			// Same chain as production main.go. CADT_FIXTURE_NO_GUARD=1 removes the guard to show which
			// layer blocks. Measured on WebView2 143: the probe passes either way, because the browser's
			// local network access checks stop sandboxed frames before the request leaves. So that switch
			// is a diagnostic, not a must-fail control; on a runtime without those checks it must fail.
			Middleware: runtimeGuardMiddleware(api)},
		Windows: application.WindowsOptions{WebviewUserDataPath: filepath.Join(root, "webview-"+mode), AdditionalBrowserArgs: args}})
	for i := 0; i < count; i++ {
		name := fmt.Sprintf("test%d", i)
		options := application.WebviewWindowOptions{Name: name, Title: "DataLens fixture", URL: "/", Hidden: !visible, Width: 900, Height: 820}
		if visible {
			options.URL = "/?visible=1"
			options.InitialPosition, options.X, options.Y = application.WindowXY, -30000, -30000
			options.Windows = application.WindowsWindow{HiddenOnTaskbar: true}
		}
		app.Window.NewWithOptions(options)
	}
	go func() {
		defer app.Quit()
		for i := 0; i < count; i++ {
			select {
			case result := <-api.done:
				fmt.Println("WIDGET_RESULT " + result)
			case <-time.After(60 * time.Second):
				fmt.Println("native timeout")
				return
			}
		}
	}()
	if err := app.Run(); err != nil {
		panic(err)
	}
}
