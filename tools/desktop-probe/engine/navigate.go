//go:build windows

package engine

// navigate.go：App(mode=navigate)。三个模型实测都在 Chrome 地址栏上耗掉二三十次调用——
// 点击、输入、回车各一步，任何一步的焦点或形态变化都会被打回重来。这里用键盘快捷键
// 聚焦地址栏（Ctrl+L），一次完成：找到或启动浏览器 → 聚焦地址栏 → 输入网址 → 提交 →
// 等页面就绪并核对。仍然是真实桌面输入，不引入 CDP 或其他浏览器依赖。只接受 http / https。

import (
	"fmt"
	"strings"
	"time"
)

// browserExes 是已知浏览器的进程名。
var browserExes = map[string]bool{
	"chrome.exe": true, "msedge.exe": true, "firefox.exe": true, "quark.exe": true,
	"brave.exe": true, "vivaldi.exe": true, "opera.exe": true,
}

// appAliases：常见应用的简称 → 进程名与完整名称。只做精确展开，不做模糊匹配。
var appAliases = map[string][2]string{
	"chrome": {"chrome.exe", "Google Chrome"}, "google chrome": {"chrome.exe", "Google Chrome"}, "谷歌浏览器": {"chrome.exe", "Google Chrome"},
	"edge": {"msedge.exe", "Microsoft Edge"}, "微软浏览器": {"msedge.exe", "Microsoft Edge"},
	"firefox": {"firefox.exe", "Mozilla Firefox"}, "火狐浏览器": {"firefox.exe", "Mozilla Firefox"},
	"quark": {"quark.exe", "夸克浏览器"}, "夸克": {"quark.exe", "夸克浏览器"}, "夸克浏览器": {"quark.exe", "夸克浏览器"},
	"brave": {"brave.exe", "Brave"}, "opera": {"opera.exe", "Opera"}, "vivaldi": {"vivaldi.exe", "Vivaldi"},
	"notepad": {"notepad.exe", "记事本"}, "记事本": {"notepad.exe", "记事本"},
	"explorer": {"explorer.exe", "文件资源管理器"}, "资源管理器": {"explorer.exe", "文件资源管理器"},
}

// resolveAppAlias 把简称展开成进程名与完整名称；不是别名时两个返回值都为空。
func resolveAppAlias(name string) (exe, full string) {
	key := strings.ToLower(strings.TrimSpace(name))
	key = strings.TrimSuffix(key, ".exe")
	pair, ok := appAliases[key]
	if !ok {
		return "", ""
	}
	return pair[0], pair[1]
}

// aliasWindow 按进程名取最前面的可见窗口。浏览器常有多个窗口，简称指的就是当前最前面的那个。
func aliasWindow(exe string) (windowInfo, bool) {
	for _, w := range listWindows() {
		if adapterProcess(w.PID) == exe {
			return w, true
		}
	}
	return windowInfo{}, false
}

// findAppWindow 是 ensure / launch 之后的窗口查找：别名按进程，其余按标题片段且必须唯一。
func findAppWindow(name string) (windowInfo, error) {
	if exe, _ := resolveAppAlias(name); exe != "" {
		w, ok := aliasWindow(exe)
		if !ok {
			return windowInfo{}, nil
		}
		return w, nil
	}
	return appCandidate(listWindows(), name)
}

// webURL 只放行完整的 http / https 网址，不含空白和控制字符。
func webURL(raw string) bool {
	if raw == "" || len(raw) > 2048 {
		return false
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	lower := strings.ToLower(raw)
	rest := ""
	switch {
	case strings.HasPrefix(lower, "https://"):
		rest = raw[len("https://"):]
	case strings.HasPrefix(lower, "http://"):
		rest = raw[len("http://"):]
	default:
		return false
	}
	host := rest
	if i := strings.IndexAny(host, "/?#"); i >= 0 {
		host = host[:i]
	}
	if i := strings.LastIndex(host, "@"); i >= 0 {
		host = host[i+1:]
	}
	if i := strings.LastIndex(host, ":"); i >= 0 && !strings.Contains(host[i:], "]") {
		host = host[:i]
	}
	return strings.TrimSpace(host) != ""
}

// hostOf 取网址的主机部分（去掉协议、路径与端口），用于宽松核对。
func hostOf(url string) string {
	bare := strings.TrimPrefix(strings.TrimPrefix(strings.ToLower(url), "https://"), "http://")
	if i := strings.IndexAny(bare, "/?#"); i >= 0 {
		bare = bare[:i]
	}
	if i := strings.LastIndex(bare, "@"); i >= 0 {
		bare = bare[i+1:]
	}
	if i := strings.LastIndex(bare, ":"); i >= 0 && !strings.Contains(bare[i:], "]") {
		bare = bare[:i]
	}
	return bare
}

// addressMatches：读回的地址可能与输入不完全相同（补全协议、内联补全）。包含输入或至少包含同一主机才算对上。
func addressMatches(value, url string) bool {
	v := strings.ToLower(strings.TrimSpace(value))
	if strings.Contains(v, strings.ToLower(url)) {
		return true
	}
	host := hostOf(url)
	return host != "" && strings.Contains(v, host)
}

// browserFor 找到要导航的浏览器窗口，必要时启动一次。没给名称时，前台已是浏览器就用前台，否则用 Chrome。
func (s *probeServer) browserFor(name string, closeWithWorker bool) (windowInfo, bool, error) {
	if name == "" {
		if w, err := inspectWindow(foregroundWindow()); err == nil && browserExes[adapterProcess(w.PID)] {
			return w, false, nil
		}
		name = "chrome"
	}
	if exe, full := resolveAppAlias(name); exe != "" {
		if w, ok := aliasWindow(exe); ok {
			return w, false, nil
		}
		if !workerActive.Load() {
			return windowInfo{}, false, fmt.Errorf("浏览器 %s 没有在运行；启动应用仅内置执行器支持", name)
		}
		if _, err := launchApp(full, closeWithWorker); err != nil {
			return windowInfo{}, false, err
		}
		deadline := time.Now().Add(8 * time.Second)
		for time.Now().Before(deadline) {
			if w, ok := aliasWindow(exe); ok {
				return w, true, nil
			}
			time.Sleep(100 * time.Millisecond)
		}
		return windowInfo{}, true, fmt.Errorf("已发出启动请求，8 秒内没有看到 %s 的窗口，请检查，勿重复启动", full)
	}
	w, err := appCandidate(listWindows(), name)
	if err != nil {
		return windowInfo{}, false, err
	}
	if w.HWND == 0 {
		return windowInfo{}, false, fmt.Errorf("没有标题包含 %q 的窗口；浏览器请用简称（chrome / edge / firefox / quark）", name)
	}
	if !browserExes[adapterProcess(w.PID)] {
		return windowInfo{}, false, fmt.Errorf("%q 不是浏览器窗口，导航只支持浏览器", name)
	}
	return w, false, nil
}

// awaitAddressBar：Ctrl+L 之后等焦点落到输入框上。
func (c *uiaClient) awaitAddressBar(wait time.Duration) (Node, error) {
	deadline := time.Now().Add(wait)
	for {
		n, err := c.focusedRow()
		if err != nil {
			return Node{}, err
		}
		if n.Role == "edit" {
			return n, nil
		}
		if time.Now().After(deadline) {
			return n, fmt.Errorf("焦点在 %s 上", describe(n))
		}
		time.Sleep(40 * time.Millisecond)
	}
}

// pageURL 读前台网页 Document 的地址（Chromium 把网址放在 Document 的 Value 里）。读不到返回空串。
func (c *uiaClient) pageURL(w windowInfo) string {
	var url string
	process := adapterProcess(w.PID)
	c.walkTree(w.HWND, walkOpts{MaxDepth: 24, Done: func() bool { return url != "" }}, func(e obj, n Node) (bool, error) {
		if n.Role != "document" || n.Offscreen || n.Rect.Empty() || !webDocument(process, "", "") {
			return false, nil
		}
		if p, ok := e.pattern(patValue, &iidValuePattern); ok {
			defer p.release()
			if v, err := p.stringProp(sPatternFirst + 1); err == nil && strings.Contains(v, "://") {
				url = truncate(v, 2048)
			}
		}
		return false, nil
	})
	return url
}

func (s *probeServer) toolNavigate(args map[string]any) callResult {
	url := strings.TrimSpace(strArg(args, "url"))
	if !webURL(url) {
		return errResult("url 必须是 http:// 或 https:// 开头的完整网址，例如 https://example.com/path")
	}
	for key := range args {
		switch key {
		case "mode", "name", "url", "after", "timeout", "text", "close_with_worker":
		default:
			return errResult("navigate 不接受参数 " + key)
		}
	}
	closeWithWorker := boolArg(args, "close_with_worker")
	timeout := 10.0
	if args["timeout"] != nil {
		timeout = floatArg(args, "timeout")
		if timeout <= 0 || timeout > 25 {
			return errResult("timeout 必须在 (0,25] 秒内")
		}
	}
	want := strings.TrimSpace(strArg(args, "text"))
	c, err := s.client()
	if err != nil {
		return errResult(err.Error())
	}
	name := ""
	if args["name"] != nil {
		name = strings.TrimSpace(strArg(args, "name"))
	}
	win, launched, err := s.browserFor(name, closeWithWorker)
	if err != nil {
		return errResult(err.Error())
	}
	if err := ensureForeground(win.HWND); err != nil {
		return errResult(err.Error())
	}
	if lease := workerInput.Load(); lease != nil && workerActive.Load() {
		if err := checkAppWindow(foregroundWindow()); err != nil {
			return appBlocked(err.Error())
		}
		lease.foreground = win.HWND
		lease.app = activeApp.Load()
	}
	if err := checkLease(); err != nil {
		return errResult(err.Error())
	}
	if err := sendKeyChord("ctrl+l"); err != nil {
		return errResult("聚焦地址栏失败：" + err.Error())
	}
	if _, err := c.awaitAddressBar(900 * time.Millisecond); err != nil {
		return navigateFail("focus_mismatch", "未能聚焦地址栏（%v），未输入网址；可改用分步操作", err)
	}
	if err := sendKeyChord("ctrl+a"); err != nil {
		return navigateFail("input_mismatch", "选中地址栏失败：%s", err.Error())
	}
	if err := typeText(url); err != nil {
		return navigateFail("input_mismatch", "输入网址失败：%s", err.Error())
	}
	// 提交之前读回一次：输入法或自动补全可能改写了内容。先等输入落定，紧跟着读会只读到前半截。
	if value, ok := c.awaitFocusedValue(url, 1500*time.Millisecond); ok && !addressMatches(value, url) {
		return navigateFail("input_mismatch", "地址栏里的内容与网址不一致，未提交。读回：%q", truncate(strings.TrimSpace(value), 120))
	}
	if err := sendKeyChord("enter"); err != nil {
		return navigateFail("result_unknown", "提交网址失败：%s（网址可能已填入地址栏，请 Observe 核对）", err.Error())
	}
	started := time.Now()
	if _, err := c.waitFor(waitForOpts{Condition: "document_ready", Timeout: timeout, Interval: .2, bound: &win}); err != nil {
		return navigateFail("wait_timeout", "网址已提交，但页面没有在限时内就绪：%s", err.Error())
	}
	current, err := inspectWindow(win.HWND)
	if err != nil || !sameWindow(current, win) {
		return navigateFail("target_changed", "网址已提交，但浏览器窗口已变化，未能核对结果")
	}
	if want != "" && !containsFold(current.Title, want) {
		left := timeout - time.Since(started).Seconds()
		if _, err := c.waitFor(waitForOpts{Condition: "title_contains", Text: want, Timeout: max(left, .5), Interval: .2, bound: &current}); err != nil {
			return navigateFail("title_mismatch", "页面已加载，但标题是 %q，不含 %q；请 Observe 核对当前页面", truncate(current.Title, 80), want)
		}
		current, _ = inspectWindow(win.HWND)
	}
	page := c.pageURL(current)
	checked := "未能读回页面地址"
	if page != "" {
		checked = "页面地址 " + page
		if host := hostOf(url); host != "" && !strings.Contains(strings.ToLower(page), host) {
			checked += "（与目标主机不同，请核对）"
		}
	}
	note := ""
	if launched {
		note = " launched=true"
	}
	// 页面就绪（要求了标题时连同标题）已经确认：按已验证记，回执是 verified。
	r := textResult(fmt.Sprintf("Navigated：title=%q；%s；用时 %.1fs%s verified=true", truncate(current.Title, 80), checked, time.Since(started).Seconds(), note))
	r.verified = true
	return r
}

// navigateFail：导航各阶段的失败带上明确类别。前面几步已经发过按键，回执会按发送过的失败
// 记成结果不明；类别让前端知道该换做法（等前台、切输入法）还是只读核实。
func navigateFail(code, format string, args ...any) callResult {
	res := errResult(fmt.Sprintf(format, args...))
	res.code = code
	return res
}
