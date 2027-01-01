package main

// arch_policy_test.go：Go 侧分层与依赖契约的守卫（对应前端 test/core/arch-policy.test.mjs）。
//
// 前端靠 tier + 基线管住「分区不互相乱穿」，Go 侧此前只有绑定面基线，
// 引擎之间的依赖边、引擎是否认识 Wails、包级注入钩子有多少——全靠人记。
// 三条规则都是「只减不增」：存量登记在基线里，新增即红。
//
//   R1 未登记分区：internal/ 下每个包必须在 L0 叶子表或引擎表里出现一次。
//   R2 反向依赖：internal 包不许 import 根包（datalens）或 Wails——引擎不认识 UI。
//   R3 跨域边：引擎包之间的 import 边必须已登记在 testdata/go_arch_baseline.txt。
//   R4 包级钩子：internal 下的包级函数型变量（宿主注入点）必须已登记在
//      testdata/go_hooks_baseline.txt；迁移到构造函数 Deps 的域要从基线里删行。
//
// 编译期循环依赖由 Go 编译器保证（import cycle 直接编译失败），这里不重复检测；
// 真正管不住的是「经根壳中转的运行时双向调用」，它靠 R3 的边登记间接可见。
//
// 更新基线（改完必须人工核对差集，并在提交信息里说明）：
//
//	UPDATE_GO_ARCH_BASELINE=1 go test -run TestGoArchPolicy .
//
// 基线文件一行一条，已排序；# 开头是注释。

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"

	"sort"
	"strings"
	"testing"
)

// goLeafPackages 是 L0 叶子包：纯函数/常量/路径拼接，允许被任何引擎使用。
// 往里加包的判据只有一条——它不 import 任何其他 internal 包，也不持可变状态。
var goLeafPackages = map[string]bool{
	"appdata":      true, // 应用数据路径拼接
	"onboarding":   true, // 首次启动向导的完成记录（AppData/onboarding.json）：只做读写与归一，不碰 UI
	"atomfile":     true, // 原子替换 + 残行修复
	"chardec":      true, // GBK/GB18030 编解码
	"configdiag":   true, // 配置诊断报告与覆盖计算
	"executil":     true, // 防黑窗 / 杀进程树
	"keyaccel":     true, // 全局热键加速器写法归一（screencap 与 hotkeys 共用）
	"pathkey":      true, // 路径比对键（windowreg / cognition 共用）
	"procctl":      true, // 进程取消表
	"redact":       true, // 敏感串脱敏
	"recycle":      true, // 回收站
	"runtimehint":  true, // 缺本机运行时时的统一提示与获取途径（纯常量 + 文案渲染，不 import 任何 internal 域）
	"shellpath":    true, // Git Bash / pwsh 探测
	"toolconfig":   true, // 外部工具配置 v3 的纯数据模型（不 import 任何 internal 域）
	"mcpauth":      true, // MCP 远程来源的 OAuth 2.1 协议引擎（仅 stdlib，不 import internal 域）
	"vercmp":       true, // 版本比较
	"runtimeguard": true, // /wails/runtime 来源校验（仅 stdlib；节流状态在 New 的闭包里，包内无全局）
}

// goEnginePackages 是引擎包登记表：新增 internal 包必须在这里登记，
// 逼一次「它属于哪一层」的判断，而不是让包自己悄悄长出来。
// isolation 与 peerchat 一样属于有状态的引擎，不可登记成免检的叶子。
// gitinfo 的绑定签名公开 isolation 的 DTO；隔离的权限规则路径和进程锁复用
// aipermissions / sessionlock；管家复用 aitransport 的流、模型与工具协议。
var goEnginePackages = map[string]bool{
	"wsconn":          true, // 独占租约、连接回收与读写，不依赖具体上层协议
	"remoteworkspace": true, // 远程只读协议的有状态合成引擎（默认关闭；无 App/监听绑定）
	"activity":        true, "agentcli": true, "aiartifact": true, "aibacking": true, "aicatalog": true, "presetcatalog": true,
	"aichat": true, "aiconfig": true, "aigen": true, "aigroups": true,
	"aiimagepolicy": true, "aimemory": true, "aipermissions": true, "aischedule": true,
	"aitimer": true, "aitransport": true, "aiusage": true, "aiworklog": true,
	"autostart": true, "appconfig": true, "applog": true, "appservices": true, "bridgembox": true, "browser": true,
	"capability": true, // 外部工具能力槽的直调器：零状态，读配置 / 列工具 / 调工具全经 Deps 注入（只 import 叶子 toolconfig）
	"clipboard":  true, "cmdbridge": true, "cognition": true, "convertcli": true,
	"crashrecovery": true, "dbclient": true, "debugconsole": true, "desktopmcp": true,
	"dpapi": true, "envvars": true, "eventowner": true, "filehash": true,
	"fileio": true, "fsops": true, "gitguard": true, "gitinfo": true, "httpclient": true,
	"hotkeys":      true, // 进程级全局快捷键引擎（配置归一、注册状态机、设置视图）
	"imageinfo":    true,
	"installercli": true, "integration": true, "isolation": true, "launchargs": true, "lightedit": true, "mavenproject": true,
	"mcp": true, "mcpbridge": true, "mcpauth": true, "mcpregistry": true, "mcpsamples": true, "mcpserver": true, "memo": true, "netguard": true,
	"notify": true, "oauthquota": true, "orchestration": true, "patch": true, "peerchat": true,
	"patchcli": true, "plugins": true, "previewassets": true, "reading": true,
	"resourcelease": true, "run": true, "runproject": true, "sandbox": true,
	"screencap":  true, // 屏幕截图引擎：显示器枚举 / 抓帧 / 帧路由 / 遮罩握手，持会话与缓冲池，有状态故不是叶子
	"screenshot": true, "search": true, "secondinstance": true, "sessionindex": true,
	"sessionlock": true, "sessionstore": true, "shellexec": true, "skills": true,
	"sqlview": true, "storage": true, "structuredir": true, "terminal": true,
	"turnreview": true, // private bounded evidence store; sessionstore calls it, it uses existing session locks and Windows DPAPI.
	"toolchain":  true, "toolsettings": true, "tray": true, "update": true, "usagestats": true,
	"watch": true, "webmt": true, "webtools": true, "windowgeom": true, "windowreg": true,
	"winutil": true, "wipeguard": true, "workspacemark": true, "workspaceprofile": true,
}

const (
	goArchBaselinePath  = "testdata/go_arch_baseline.txt"
	goHooksBaselinePath = "testdata/go_hooks_baseline.txt"
)

// goImports 是 internal/<pkg> 的 import 集合（只解析 import，不解析函数体）。
type goPkgImports struct {
	name       string
	imports    map[string]bool // internal 包名
	mainImport bool            // import 了根包 datalens
	wails      bool            // import 了 Wails
}

func scanInternalImports(t *testing.T) map[string]*goPkgImports {
	t.Helper()
	out := map[string]*goPkgImports{}
	fset := token.NewFileSet()
	entries, err := os.ReadDir("internal")
	if err != nil {
		t.Fatalf("读 internal 目录失败：%v", err)
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pkg := e.Name()
		info := &goPkgImports{name: pkg, imports: map[string]bool{}}
		files, _ := filepath.Glob(filepath.Join("internal", pkg, "*.go"))
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			af, err := parser.ParseFile(fset, f, nil, parser.ImportsOnly)
			if err != nil {
				t.Fatalf("解析 %s 失败：%v", f, err)
			}
			for _, spec := range af.Imports {
				path := strings.Trim(spec.Path.Value, `"`)
				switch {
				case path == "datalens":
					info.mainImport = true
				case strings.HasPrefix(path, "github.com/wailsapp/wails/"):
					info.wails = true
				case strings.HasPrefix(path, "datalens/internal/"):
					target := strings.TrimPrefix(path, "datalens/internal/")
					if target != pkg {
						info.imports[target] = true
					}
				}
			}
		}
		out[pkg] = info
	}
	return out
}

// scanPackageHooks 收集 internal 下的包级注入钩子。
// 判据（AST，不是正则——分组 var (...) 里的钩子也要算）：
//   - 包级 var 且类型是 func（宿主注入的能力）；
//   - 包级 var 且初值是空串（`var Version = ""` 这种「等宿主填」的哑变量）；
//   - 包级 var 且初值是函数字面量；
//   - 包级 var 且类型是本包的结构体、初值是 selector（var deps Deps / var PatchRecycle = recycle.Move）；
//   - 包级导出函数 SetDeps（包级单例的注入入口，与上面的 var 是同一件事的两半）。
//
// Err* 哨兵错误、表驱动常量、*Engine 这类单例指针都不算钩子。
func scanPackageHooks(t *testing.T) []string {
	t.Helper()
	var out []string
	fset := token.NewFileSet()
	entries, _ := os.ReadDir("internal")
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		for _, f := range goFilesOf(t, filepath.Join("internal", e.Name())) {
			af, err := parser.ParseFile(fset, f, nil, 0)
			if err != nil {
				t.Fatalf("解析 %s 失败：%v", f, err)
			}
			for _, decl := range af.Decls {
				gen, ok := decl.(*ast.GenDecl)
				if !ok || gen.Tok != token.VAR {
					continue
				}
				for _, spec := range gen.Specs {
					vs, ok := spec.(*ast.ValueSpec)
					if !ok {
						continue
					}
					if !isInjectionHook(vs) {
						continue
					}
					for _, n := range vs.Names {
						if n.Name == "_" || !ast.IsExported(n.Name) {
							continue
						}
						out = append(out, e.Name()+"."+n.Name)
					}
				}
			}
			// 包级 SetDeps(func) 是「包级单例 + 注入」的另一半：变量本身不导出，
			// 导出的是这个 setter，所以按函数名单独判一次（memo/structuredir 的旧形态）。
			for _, decl := range af.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Recv != nil || fn.Body == nil {
					continue
				}
				if fn.Name == nil || fn.Name.Name != "SetDeps" {
					continue
				}
				out = append(out, e.Name()+".SetDeps")
			}
		}
	}
	sort.Strings(out)
	return out
}

// isInjectionHook 判断单个 var 声明是不是「等宿主注入」的钩子。
func isInjectionHook(vs *ast.ValueSpec) bool {
	if _, ok := vs.Type.(*ast.FuncType); ok {
		return true
	}
	if len(vs.Values) == 0 {
		return false
	}
	if _, ok := vs.Values[0].(*ast.FuncLit); ok {
		return true
	}
	if lit, ok := vs.Values[0].(*ast.BasicLit); ok && lit.Kind == token.STRING && lit.Value == `""` {
		return true
	}
	// 以下两类是 2026-12 审查实测逃过旧判据的形态（「钩子已清零」因此名不副实）：
	//   var deps Deps            —— 显式类型是「注入用的结构体」（memo / structuredir 的 SetDeps）
	//   var PatchRecycle = recycle.Move —— 初值是 selector，等价于函数值注入面（测试会整体替换它）
	// 判据保持窄：只认「本包内定义的类型」与「selector 初值」，免得把 *Engine 单例指针、
	// 常量结构体也误记（它们不可被宿主替换，不是注入面）。
	if _, ok := vs.Type.(*ast.SelectorExpr); ok {
		return false
	}
	if _, ok := vs.Type.(*ast.StarExpr); ok {
		return false // 指针单例（*Engine / *Store）不是注入面
	}
	if _, ok := vs.Type.(*ast.Ident); ok {
		return true // var deps Deps / var hooks Hooks
	}
	if _, ok := vs.Values[0].(*ast.SelectorExpr); ok {
		return true // var PatchRecycle = recycle.Move
	}
	return false
}

// goFilesOf 返回目录下的非测试 .go 文件。
func goFilesOf(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*.go"))
	if err != nil {
		t.Fatalf("列 %s 失败：%v", dir, err)
	}
	out := files[:0]
	for _, f := range files {
		if !strings.HasSuffix(f, "_test.go") {
			out = append(out, f)
		}
	}
	return out
}

func loadBaselineLines(t *testing.T, path string) ([]string, bool) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false
		}
		t.Fatalf("读基线 %s 失败：%v", path, err)
	}
	var out []string
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		out = append(out, line)
	}
	return out, true
}

func writeBaseline(t *testing.T, path string, header string, lines []string) {
	t.Helper()
	sort.Strings(lines)
	body := header + "\n" + strings.Join(lines, "\n") + "\n"
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatalf("写基线 %s 失败：%v", path, err)
	}
}

// archEdges 返回所有「引擎 → 非叶子引擎」的跨域依赖边，形如 "a -> b"。
func archEdges(pkgs map[string]*goPkgImports) []string {
	var out []string
	for name, info := range pkgs {
		for target := range info.imports {
			if goLeafPackages[target] {
				continue
			}
			out = append(out, name+" -> "+target)
		}
	}
	sort.Strings(out)
	return out
}

func TestGoArchPolicy(t *testing.T) {
	pkgs := scanInternalImports(t)

	var unknown []string
	for name := range pkgs {
		if !goLeafPackages[name] && !goEnginePackages[name] {
			unknown = append(unknown, name)
		}
	}
	sort.Strings(unknown)
	if len(unknown) > 0 {
		t.Fatalf("出现未登记的 internal 分区：%s\n请判断它属于 L0 叶子（goLeafPackages）还是引擎（goEnginePackages），登记后再跑", strings.Join(unknown, ", "))
	}

	for name, info := range pkgs {
		if info.mainImport {
			t.Errorf("internal/%s import 了根包 datalens——引擎不认识 App，宿主能力请走构造函数注入", name)
		}
		if info.wails {
			t.Errorf("internal/%s import 了 Wails——引擎不碰 UI，事件/窗口能力请走注入钩子", name)
		}
	}

	// L0 叶子不允许反向 import 引擎（否则它就不是叶子了）。
	for name, info := range pkgs {
		if !goLeafPackages[name] {
			continue
		}
		for target := range info.imports {
			if !goLeafPackages[target] {
				t.Errorf("L0 叶子 internal/%s import 了引擎 internal/%s——叶子只放纯函数，请把共用逻辑下沉", name, target)
			}
		}
	}

	edges := archEdges(pkgs)
	baseline, exists := loadBaselineLines(t, goArchBaselinePath)
	if os.Getenv("UPDATE_GO_ARCH_BASELINE") == "1" || !exists {
		writeBaseline(t, goArchBaselinePath, goArchBaselineHeader, edges)
		if !exists {
			t.Fatalf("基线 %s 不存在，已按当前状态生成；请人工核对后重跑", goArchBaselinePath)
		}
		t.Logf("已更新 %s（%d 条边）", goArchBaselinePath, len(edges))
		return
	}
	assertNoNewEntries(t, "跨域依赖边", edges, baseline, goArchBaselinePath)
}

func TestGoHookBudget(t *testing.T) {
	hooks := scanPackageHooks(t)
	baseline, exists := loadBaselineLines(t, goHooksBaselinePath)
	if os.Getenv("UPDATE_GO_ARCH_BASELINE") == "1" || !exists {
		writeBaseline(t, goHooksBaselinePath, goHooksBaselineHeader, hooks)
		if !exists {
			t.Fatalf("基线 %s 不存在，已按当前状态生成；请人工核对后重跑", goHooksBaselinePath)
		}
		t.Logf("已更新 %s（%d 个钩子）", goHooksBaselinePath, len(hooks))
		return
	}
	assertNoNewEntries(t, "包级注入钩子", hooks, baseline, goHooksBaselinePath)
}

// assertNoNewEntries 双向比对：新增即红；已收敛的条目允许留在基线里
// （提示删行，但不判失败，避免多会话并行时互相等着改同一个基线文件）。
func assertNoNewEntries(t *testing.T, kind string, actual, baseline []string, path string) {
	t.Helper()
	known := make(map[string]bool, len(baseline))
	for _, b := range baseline {
		known[b] = true
	}
	now := make(map[string]bool, len(actual))
	for _, a := range actual {
		now[a] = true
	}
	var added []string
	for _, a := range actual {
		if !known[a] {
			added = append(added, a)
		}
	}
	if len(added) > 0 {
		t.Fatalf("新增%s未登记（%s）：\n  %s\n确属必要请跑 UPDATE_GO_ARCH_BASELINE=1 go test -run TestGoArchPolicy . 并人工核对差集",
			kind, path, strings.Join(added, "\n  "))
	}
	var stale []string
	for _, b := range baseline {
		if !now[b] {
			stale = append(stale, b)
		}
	}
	if len(stale) > 0 {
		t.Logf("提示：%s 里有 %d 条已不存在的%s，可以删掉：\n  %s", path, len(stale), kind, strings.Join(stale, "\n  "))
	}
}

// scanRootGlobals 收集根壳（package main）的包级可变状态名。
//
// 为什么单独管：组合根的价值在于「只有一个地方装配」，根上升出一个新的
// `var storageService` 之类，装配就会悄悄分裂成两处（组合根要避免的状态）。
// 根壳允许的全局只剩宿主持有的运行时句柄（wailsApp / mainWin / winReg 等），
// 其余一律登记在这里，只减不增。
func scanRootGlobals(t *testing.T) []string {
	t.Helper()
	var out []string
	fset := token.NewFileSet()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("读根目录失败：%v", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		af, err := parser.ParseFile(fset, e.Name(), nil, 0)
		if err != nil {
			t.Fatalf("解析 %s 失败：%v", e.Name(), err)
		}
		for _, decl := range af.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok || gen.Tok != token.VAR {
				continue
			}
			for _, spec := range gen.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for _, n := range vs.Names {
					if n.Name != "_" {
						out = append(out, n.Name)
					}
				}
			}
		}
	}
	sort.Strings(out)
	return out
}

func TestRootGlobalBudget(t *testing.T) {
	globals := scanRootGlobals(t)
	baseline, exists := loadBaselineLines(t, goRootGlobalsBaselinePath)
	if os.Getenv("UPDATE_GO_ARCH_BASELINE") == "1" || !exists {
		writeBaseline(t, goRootGlobalsBaselinePath, goRootGlobalsHeader, globals)
		if !exists {
			t.Fatalf("基线 %s 不存在，已按当前状态生成；请人工核对后重跑", goRootGlobalsBaselinePath)
		}
		t.Logf("已更新 %s（%d 个包级状态）", goRootGlobalsBaselinePath, len(globals))
		return
	}
	assertNoNewEntries(t, "根壳包级可变状态", globals, baseline, goRootGlobalsBaselinePath)
}

// TestRuntimeGuardWired：/wails/runtime 的来源校验是 AI 活 HTML 卡与 HTML 分屏预览的明确边界。
// 摘掉接线不会让任何别的测试变红（当前 WebView2 上浏览器自身也拦），只会把「内嵌 frame
// 盲调不到绑定」重新交给浏览器版本决定，所以钉住 main.go 里的资产中间件那一段。
func TestRuntimeGuardWired(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	start := strings.Index(string(src), "Assets: application.AssetOptions{")
	if start < 0 {
		t.Fatal("main.go 里找不到 Assets: application.AssetOptions{")
	}
	block := string(src[start:])
	if end := strings.Index(block, "\n\t\t},"); end > 0 {
		block = block[:end]
	}
	if !strings.Contains(block, "runtimeguard.New(") || !strings.Contains(block, "(previewassets.Middleware(next))") {
		t.Fatal("Assets.Middleware 必须是 runtimeguard.New(...)(previewassets.Middleware(next))：\n" +
			"runtimeguard 在链首挡跨源请求，previewassets 再拦 /__local/；少了前者，内嵌 frame 盲调不到绑定就只靠浏览器版本保证")
	}
}

// goFuncSource 取源文件里某个顶层函数从头到下一个顶层声明之间的文本（够做文本断言用，不做语法分析）。
func goFuncSource(t *testing.T, file, header string) string {
	t.Helper()
	src, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	start := strings.Index(string(src), header)
	if start < 0 {
		t.Fatalf("%s 里找不到 %q", file, header)
	}
	rest := string(src[start:])
	if end := strings.Index(rest[1:], "\nfunc "); end >= 0 {
		rest = rest[:end+1]
	}
	return rest
}

// TestDownloadGuardWired 钉住「应用窗口一律取消 WebView2 下载」的接线。
//
// 三处缺一不可：建窗总入口无条件调用（包进某个 if 就只保护了一部分窗口形态）；Windows 实现必须同时
// 有「建窗后试挂」与「导航完成后补挂」两条路（前者兜运行期建的窗口，后者兜启动期窗口与控制器重建后的
// 新核心），且都经 InvokeAsync 到 UI 线程；非 Windows 桩必须同名，否则交叉编译红。
func TestDownloadGuardWired(t *testing.T) {
	factory := goFuncSource(t, "window_factory.go", "func (a *App) createRegisteredWindow(")
	// 一层缩进 = 函数体顶层；缩进更深就说明被包进了条件分支
	if !strings.Contains(factory, "\n\tattachDownloadGuard(win, spec.Name)\n") {
		t.Fatal("createRegisteredWindow 必须在函数体顶层调用 attachDownloadGuard(win, spec.Name)：\n" +
			"它管所有窗口形态的下载取消，放进条件分支就只保护了一部分窗口")
	}
	glue := goFuncSource(t, "platform_windows.go", "func attachDownloadGuard(")
	for _, needle := range []string{
		"chromiumOf(w)",
		"browser.GuardDownloads(",
		"events.Windows.WebViewNavigationCompleted",
	} {
		if !strings.Contains(glue, needle) {
			t.Fatalf("attachDownloadGuard 里找不到 %q：\n下载闸必须经 internal/browser 的 GuardDownloads 挂（与内置浏览器共用同一个处理器），并在每次导航完成后补挂", needle)
		}
	}
	if strings.Count(glue, "InvokeAsync(install)") < 2 {
		t.Fatal("attachDownloadGuard 的两条挂载路径（建窗后、导航完成后）都必须经 InvokeAsync 跳到 UI 线程：里面是 COM 调用")
	}
	if strings.Contains(glue, "InvokeSync") {
		t.Fatal("attachDownloadGuard 不许用 InvokeSync：应用 Run 之前 dispatchOnMainThread 只入队不执行，它会永远等下去")
	}
	goFuncSource(t, "platform_other.go", "func attachDownloadGuard(")
}

// TestRootGoFileAllowlist 是「根目录不许随手加 Go 文件」的守卫。
//
// 背景：根包（package main）能 import 一切，internal 包却反过来不许认识它——
// 一个塞在根的 xxx.go 等于给「随手写、随手下沉」开了个不经过分层判断的口子。
// 判据按 AGENTS.md：根目录只留四类（应用核心与生命周期 / 宿主接线 / 窗口宿主 /
// 平台 glue 成对文件），加上第五类守卫测试（只读静态扫的用例），其余一律分包
// internal/<域>。
//
// 授权口径：确有必要新增根文件时，必须**先问用户**、**一个文件一次授权**，并在
// testdata/go_root_files_baseline.txt 追加一行「文件名<TAB>类别 + 一句话职责」。
//
// 与另外三份基线刻意不同的两点：
//   - **没有 UPDATE_* 全量重生成开关**：`ls *.go` 批量 dump 出来的清单等于零授权，
//     而「理由为空」会直接红，所以只允许一行一行手工追加（每行都是那次人工判断的痕迹）；
//   - **条目多出来也红**（其它基线只提示）：根文件被删掉后旧行还留着，等于给
//     「删了再按原样建回来」预授权，而这正是要拦的那条路。
//
// 边界：这是绊线不是安全边界——理由栏挡不住有意绕过的人。它的价值在于把
// 「往根目录加文件」变成必须先在对话里说清楚、再在 diff 里留痕的动作。
func TestRootGoFileAllowlist(t *testing.T) {
	actual := scanRootGoFiles(t)
	raw, err := os.ReadFile(goRootFilesBaselinePath)
	if err != nil {
		t.Fatalf("读根文件白名单失败：%v\n（缺失时按存量生成一份，再逐行人工确认：见 %s 头部说明）", err, goRootFilesBaselinePath)
	}
	allowed := parseRootGoFilesBaseline(t, string(raw))
	if len(allowed) == 0 {
		t.Fatalf("%s 没有任何有效条目——白名单被清空了，根目录会重新变成无主之地", goRootFilesBaselinePath)
	}

	onDisk := make(map[string]bool, len(actual))
	for _, name := range actual {
		onDisk[name] = true
	}

	var added []string
	for _, name := range actual {
		if _, ok := allowed[name]; !ok {
			added = append(added, name)
		}
	}
	if len(added) > 0 {
		t.Fatalf(`根目录出现 %d 个未授权的 .go 文件：
  %s

根目录不是放新代码的地方。按 AGENTS.md，只有这五类可以留在根：
  ① 应用核心与生命周期   ② 宿主接线（embed/引擎 deps 注入）   ③ 窗口宿主
  ④ 平台 glue（*_windows.go / *_other.go 成对，或同 build tag 合并）
  ⑤ 守卫测试（只读静态扫的 *_guard_test.go 这类用例）
其余一律分包到 internal/<域>：
  · 纯引擎下沉 internal/<域>，外部动作经 Deps 钩子注入，根壳只留 *_app.go 的服务化薄壳
  · 平台相关的 engine 侧代码同样进 internal（成对文件的 glue 才留根）

确实必须新增根文件时，**先问用户**（说明它属于哪一类、为什么下沉不了），得到明确同意后
才在 %s 追加**一行**（一个文件一次授权，别把整份清单重生成）：

  %s<TAB>类别 + 为什么它能留在根
`,
			len(added), strings.Join(added, "\n  "),
			goRootFilesBaselinePath, added[0])
	}

	var gone []string
	for name := range allowed {
		if !onDisk[name] {
			gone = append(gone, name)
		}
	}
	if len(gone) > 0 {
		sort.Strings(gone)
		t.Errorf("%s 里有 %d 条条目在磁盘上已不存在（根文件删掉后必须同步删行——留着旧行等于给「删了再建」预授权）：\n  %s",
			goRootFilesBaselinePath, len(gone), strings.Join(gone, "\n  "))
	}
}

// scanRootGoFiles 列出仓库根目录的全部 .go 文件（含 _test.go：新建根级守卫测试
// 同样是一次根目录扩张，一样要授权）。
func scanRootGoFiles(t *testing.T) []string {
	t.Helper()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("列根目录 .go 文件失败：%v", err)
	}
	names := make([]string, 0, len(files))
	for _, f := range files {
		names = append(names, filepath.Base(f))
	}
	sort.Strings(names)
	return names
}

// parseRootGoFilesBaseline 读授权表：每行「文件名<TAB>授权理由」（空格分隔也接受）。
// 理由为空即红——这正是拦住「批量重生成整表」的那道坎。
func parseRootGoFilesBaseline(t *testing.T, raw string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for i, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		name, reason := splitRootGoEntry(line)
		if !strings.HasSuffix(name, ".go") {
			t.Errorf("%s:%d 条目 %q 不是 .go 文件名", goRootFilesBaselinePath, i+1, name)
			continue
		}
		if reason == "" {
			t.Errorf("%s:%d 缺少授权理由：%s\n  每行必须是「文件名<TAB>类别 + 一句话职责」，一个文件一行、独立授权",
				goRootFilesBaselinePath, i+1, name)
			continue
		}
		if _, dup := out[name]; dup {
			t.Errorf("%s:%d 重复条目：%s", goRootFilesBaselinePath, i+1, name)
			continue
		}
		out[name] = reason
	}
	return out
}

// splitRootGoEntry 把一行拆成「文件名 / 理由」。文件名本身不含空白，所以在第一个
// 空白处断开即可（Tab 优先，空格写法也接受）。
func splitRootGoEntry(line string) (name string, reason string) {
	if i := strings.IndexByte(line, '\t'); i >= 0 {
		return strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:])
	}
	if i := strings.IndexAny(line, " \t"); i >= 0 {
		return line[:i], strings.TrimSpace(line[i:])
	}
	return line, ""
}

const goRootFilesBaselinePath = "testdata/go_root_files_baseline.txt"

const goRootGlobalsBaselinePath = "testdata/go_root_globals_baseline.txt"

const goRootGlobalsHeader = `# 根壳（package main）包级可变状态基线（一行一个，排序）。
# 由 arch_policy_test.go 校验，不要手改：
#   UPDATE_GO_ARCH_BASELINE=1 go test -run TestRootGlobalBudget .
# 只减不增：新服务一律在 NewApp 里装配并在 App 上持字段，不要退化成包级单例。`

const goArchBaselineHeader = `# internal 引擎之间的跨域依赖边基线（from -> to，排序，一行一条）。
# 由 arch_policy_test.go 校验，不要手改：
#   UPDATE_GO_ARCH_BASELINE=1 go test -run TestGoArchPolicy .
# 只减不增：新增跨域边必须先问「能不能走注入的窄接口，而不是 import 对方」。`

const goHooksBaselineHeader = `# internal 包级函数型变量（宿主注入钩子）基线（pkg.Name，排序，一行一条）。
# 由 arch_policy_test.go 校验，不要手改：
#   UPDATE_GO_ARCH_BASELINE=1 go test -run TestGoArchPolicy .
# 只减不增：新域一律走「构造函数 Deps」；这些是待收编的存量。`
