package gitguard

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// gitguard_test.go：判定表的只读单测（不起真进程）。
// 「拦截时进程一次都没起」这条契约由 Spawn 替身计数守住；真 Node 联调见 spawn_test.go。

const scriptBody = "// fake guard\n"

type fake struct {
	spawns   []spawnCall
	result   SpawnResult
	cfg      Config
	root     string
	now      time.Time
	lookErr  error
	statOK   map[string]bool
	written  map[string][]byte
	readFail map[string]bool
	logs     []string
}

type spawnCall struct {
	node, script, payload string
	timeoutMs             int
}

func newFake() *fake {
	return &fake{
		root:     `C:\AppData\CaDt`,
		now:      time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC),
		statOK:   map[string]bool{},
		written:  map[string][]byte{},
		readFail: map[string]bool{},
	}
}

func (f *fake) service(t *testing.T) *Service {
	t.Helper()
	Embedded = fstest.MapFS{EmbeddedPath: &fstest.MapFile{Data: []byte(scriptBody)}}
	return New(Deps{
		Logf: func(level, format string, args ...any) {
			f.logs = append(f.logs, level+" "+fmt.Sprintf(format, args...))
		},
		Root:   func() string { return f.root },
		Config: func() Config { return f.cfg },
		LookPath: func(string) (string, error) {
			if f.lookErr != nil {
				return "", f.lookErr
			}
			return `C:\node\node.exe`, nil
		},
		StatFile: func(path string) (bool, error) { return f.statOK[path], nil },
		ReadScript: func(path string) ([]byte, error) {
			if data, ok := f.written[path]; ok && !f.readFail[path] {
				return data, nil
			}
			return nil, errors.New("missing")
		},
		WriteScript: func(path string, data []byte) error { f.written[path] = data; return nil },
		Spawn: func(nodeExe, script, payload string, timeoutMs int) SpawnResult {
			f.spawns = append(f.spawns, spawnCall{nodeExe, script, payload, timeoutMs})
			return f.result
		},
		Now: func() time.Time { f.now = f.now.Add(5 * time.Millisecond); return f.now },
	})
}

func TestNormalizeConfig(t *testing.T) {
	cases := []struct {
		name    string
		raw     Config
		want    Config
		wantLen int
	}{
		{"空配置回落默认超时", Config{}, Config{TimeoutMs: defaultTimeout}, 0},
		{"负数超时回落默认", Config{TimeoutMs: -5}, Config{TimeoutMs: defaultTimeout}, 0},
		{"过小超时钳到下限", Config{TimeoutMs: 10}, Config{TimeoutMs: minTimeoutMS}, 0},
		{"过大超时钳到上限", Config{TimeoutMs: 999999}, Config{TimeoutMs: maxTimeoutMS}, 0},
		{"根去空去重（大小写与分隔符同键）", Config{Roots: []string{`D:\repo`, "D:/repo/", "  ", `D:\other`}},
			Config{Roots: []string{`D:\repo`, `D:\other`}, TimeoutMs: defaultTimeout}, 2},
		{"两侧空白剥掉", Config{NodeExe: "  node  "}, Config{NodeExe: "node", TimeoutMs: defaultTimeout}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NormalizeConfig(tc.raw)
			if got.NodeExe != tc.want.NodeExe || got.TimeoutMs != tc.want.TimeoutMs {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
			if len(got.Roots) != tc.wantLen {
				t.Fatalf("roots=%v want len %d", got.Roots, tc.wantLen)
			}
			for i := range got.Roots {
				if got.Roots[i] != tc.want.Roots[i] {
					t.Fatalf("roots[%d]=%q want %q", i, got.Roots[i], tc.want.Roots[i])
				}
			}
		})
	}
}

func TestMatchRoot(t *testing.T) {
	roots := []string{`D:\repo`, `D:\repo\sub`}
	cases := []struct {
		name  string
		paths []string
		want  string
	}{
		{"完全相同", []string{`D:\repo`}, `D:\repo`},
		{"子目录命中", []string{`D:\repo\a\b`}, `D:\repo`},
		{"嵌套登记取最深", []string{`D:\repo\sub\pkg`}, `D:\repo\sub`},
		{"尾斜杠等价", []string{`D:\repo/`}, `D:\repo`},
		{"大小写等价", []string{`d:\REPO`}, `D:\repo`},
		{"未登记的兄弟目录不命中", []string{`D:\other`}, ""},
		{"前缀相似但不含分隔符不命中", []string{`D:\repo2`}, ""},
		{"多路径取任一命中（会话根兜底）", []string{``, `D:\repo\x`}, `D:\repo`},
		{"全空", []string{"", "  "}, ""},
		{"盘符根 C: 不当根用", []string{`C:`}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := MatchRoot(roots, tc.paths...); got != tc.want {
				t.Fatalf("MatchRoot(%v)=%q want %q", tc.paths, got, tc.want)
			}
		})
	}
	t.Run("盘符根 C:\\ 命中其下路径", func(t *testing.T) {
		if got := MatchRoot([]string{`C:\`}, `C:\Users\x`); got != `C:` {
			t.Fatalf("got %q", got)
		}
	})
}

func TestCheckSkippedWhenNotEnabled(t *testing.T) {
	f := newFake()
	v := f.service(t).check(`D:\other`, `D:\other`, "run_command", "git checkout -- a.txt")
	if v.Action != ActionSkipped || !v.Allowed {
		t.Fatalf("未启用时应跳过检查并放行，got %+v", v)
	}
	if len(f.spawns) != 0 {
		t.Fatalf("未命中启用根却起了进程：%+v", f.spawns)
	}
}

func TestCheckBlocked(t *testing.T) {
	f := newFake()
	f.cfg = Config{Roots: []string{`D:\repo`}}
	f.result = SpawnResult{Code: 2, Stderr: "⛔ 已阻止：整文件回退类 git 命令\n\n命中的是：git checkout\n被拦的命令：git checkout -- secret-token.txt\n"}
	svc := f.service(t)
	v := svc.check(`D:\repo\pkg`, `D:\repo`, "run_command", "git checkout -- secret-token.txt")
	if v.Allowed || v.Action != ActionBlocked || v.Category != CategoryBlocked {
		t.Fatalf("got %+v", v)
	}
	if v.Root != `D:\repo` {
		t.Fatalf("root=%q", v.Root)
	}
	// 契约：命令原文与逐字 stderr 不进模型上下文——脚本回显的那行含原文，必须挡掉。
	if strings.Contains(v.Message, "secret-token.txt") {
		t.Fatalf("拒绝文案泄漏了命令原文：%q", v.Message)
	}
	if !strings.Contains(v.Message, "命中规则：git checkout") || !strings.Contains(v.Message, "git switch") {
		t.Fatalf("拒绝文案缺少固定类别与替代做法：%q", v.Message)
	}
	if len(f.spawns) != 1 {
		t.Fatalf("spawns=%d", len(f.spawns))
	}
	call := f.spawns[0]
	if call.node != `C:\node\node.exe` || !strings.HasSuffix(call.script, scriptFileName) {
		t.Fatalf("spawn call=%+v", call)
	}
	if call.timeoutMs != defaultTimeout {
		t.Fatalf("timeout=%d", call.timeoutMs)
	}
	// 负载形状必须与脚本现用的 hook 约定一致（tool_name + tool_input.command）。
	for _, want := range []string{`"hook_event_name":"PreToolUse"`, `"tool_name":"run_command"`, `"command":"git checkout -- secret-token.txt"`} {
		if !strings.Contains(call.payload, want) {
			t.Fatalf("payload 缺少 %s：%s", want, call.payload)
		}
	}
	if !strings.Contains(strings.Join(f.logs, "\n"), "Git 守卫拦截") {
		t.Fatalf("拦截要留日志，got %v", f.logs)
	}
}

func TestCheckAllow(t *testing.T) {
	f := newFake()
	f.cfg = Config{Roots: []string{`D:\repo`}}
	f.result = SpawnResult{Code: 0}
	v := f.service(t).check(`D:\repo`, ``, "run_command", "go test ./...")
	if !v.Allowed || v.Action != ActionAllow {
		t.Fatalf("got %+v", v)
	}
	if v.ElapsedMs <= 0 {
		t.Fatalf("elapsed=%d", v.ElapsedMs)
	}
}

func TestCheckUnavailableCategories(t *testing.T) {
	cases := []struct {
		name     string
		setup    func(f *fake)
		wantCat  string
		wantText string
	}{
		{"PATH 里没有 node", func(f *fake) { f.lookErr = errors.New("not found") }, CategoryNodeMissing, "找不到 node"},
		{"配置的 node 不存在", func(f *fake) {
			f.cfg.NodeExe = `C:\nope\node.exe`
			f.statOK[f.cfg.NodeExe] = false
		}, CategoryNodeMissing, "配置的 Node 不存在"},
		{"超时", func(f *fake) { f.result = SpawnResult{TimedOut: true} }, CategoryTimeout, "超时"},
		{"进程起不来", func(f *fake) { f.result = SpawnResult{Err: errors.New("拒绝访问")} }, CategoryGuardError, "未能启动"},
		{"异常退出码", func(f *fake) { f.result = SpawnResult{Code: 1, Stderr: "SyntaxError: bad"} }, CategoryGuardError, "退出码 1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFake()
			f.cfg = Config{Roots: []string{`D:\repo`}}
			tc.setup(f)
			v := f.service(t).check(`D:\repo`, ``, "run_command", "git restore x")
			if v.Allowed || v.Action != ActionUnavailable || v.Category != tc.wantCat {
				t.Fatalf("got %+v want cat=%s", v, tc.wantCat)
			}
			if !strings.Contains(v.Message, tc.wantText) || !strings.Contains(v.Message, "gitGuard.roots") {
				t.Fatalf("拒绝文案缺少原因或修法：%q", v.Message)
			}
			wantSpawns := 1
			if tc.wantCat == CategoryNodeMissing {
				wantSpawns = 0
			}
			if len(f.spawns) != wantSpawns {
				t.Fatalf("spawns=%d want %d", len(f.spawns), wantSpawns)
			}
		})
	}
}

func TestCheckScriptReleaseAndHeal(t *testing.T) {
	f := newFake()
	f.cfg = Config{Roots: []string{`D:\repo`}}
	f.result = SpawnResult{Code: 0}
	svc := f.service(t)
	path := f.root + `\guards\` + scriptFileName
	svc.check(`D:\repo`, ``, "run_command", "ls")
	if string(f.written[path]) != scriptBody {
		t.Fatalf("首次检查应释放脚本，got %q", f.written[path])
	}
	// 被改坏（例如模型用自己的写工具改了守卫文件）后必须自愈，否则这道闸形同虚设。
	f.written[path] = []byte("// tampered\n")
	svc.check(`D:\repo`, ``, "run_command", "ls")
	if string(f.written[path]) != scriptBody {
		t.Fatalf("守卫脚本被改后未自愈：%q", f.written[path])
	}
	// 内容没变就不该重复写盘（一次命令一次文件写入是白扔 IO）。
	before := len(f.logs)
	svc.check(`D:\repo`, ``, "run_command", "ls")
	if len(f.logs) != before {
		t.Fatalf("脚本未变却重新落盘并记日志：%v", f.logs[before:])
	}
}

func TestCheckMissingEmbedded(t *testing.T) {
	f := newFake()
	f.cfg = Config{Roots: []string{`D:\repo`}}
	svc := f.service(t)
	Embedded = fstest.MapFS{} // service() 之后覆盖：模拟内嵌资源缺失（异常构建）
	v := svc.check(`D:\repo`, ``, "run_command", "ls")
	if v.Category != CategoryScriptFailed || v.Allowed {
		t.Fatalf("got %+v", v)
	}
	if len(f.spawns) != 0 {
		t.Fatalf("脚本缺失时不许起进程")
	}
}

func TestCheckEmptyAppDataRoot(t *testing.T) {
	f := newFake()
	f.root = ""
	f.cfg = Config{Roots: []string{`D:\repo`}}
	v := f.service(t).check(`D:\repo`, ``, "run_command", "ls")
	if v.Category != CategoryScriptFailed || len(f.spawns) != 0 {
		t.Fatalf("got %+v spawns=%d", v, len(f.spawns))
	}
}

func TestCheckIgnoresBlankCommand(t *testing.T) {
	f := newFake()
	f.cfg = Config{Roots: []string{`D:\repo`}}
	v := f.service(t).check(`D:\repo`, ``, "run_command", "   ")
	if v.Action != ActionSkipped || len(f.spawns) != 0 {
		t.Fatalf("got %+v spawns=%d", v, len(f.spawns))
	}
}

func TestNewRequiresDeps(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("缺 Root 必须启动期就炸")
		}
	}()
	New(Deps{Config: func() Config { return Config{} }})
}

func TestFirstLineAndRuleLabel(t *testing.T) {
	stderr := "\n⛔ 已阻止：整文件回退类 git 命令\n\n命中的是：git restore\n被拦的命令：git restore --worktree secret.txt\n"
	if got := firstLine(stderr); got != "⛔ 已阻止：整文件回退类 git 命令" {
		t.Fatalf("firstLine=%q", got)
	}
	if got := blockedRuleLabel(stderr); got != "git restore" {
		t.Fatalf("rule=%q", got)
	}
	if got := blockedRuleLabel("命中的是：something-else"); got != "整文件回退" {
		t.Fatalf("未登记取值应回落通用说法，got %q", got)
	}
	if got := blockedRuleLabel("no marker here"); got != "整文件回退" {
		t.Fatalf("缺标记应回落通用说法，got %q", got)
	}
	if got := firstLine(""); got != "" {
		t.Fatalf("got %q", got)
	}
	// 回显原文的那行绝不能成为 firstLine 的返回值（脚本把它放在第 5 行）。
	if strings.Contains(firstLine(stderr), "secret.txt") {
		t.Fatal("firstLine 取了含命令原文的行")
	}
}

func TestCleanDiagnostic(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"空串", "", ""},
		{"多行压成一行", "第一行\n第二行\r\n第三行", "第一行 第二行 第三行"},
		{"制表与换行", "a\tb\nc", "a b c"},
		{"剥 ANSI 转义", "\x1b[31m红色\x1b[0m收尾", "红色收尾"},
		{"控制字符", "a\x00b\x07c", "a b c"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := cleanDiagnostic(tc.in); got != tc.want {
				t.Fatalf("got %q want %q", got, tc.want)
			}
		})
	}
	t.Run("中文限长不劈码位", func(t *testing.T) {
		long := strings.Repeat("汉", maxDiagRunes+50)
		got := cleanDiagnostic(long)
		if !strings.HasSuffix(got, "…") {
			t.Fatalf("超长应带截断标记：%q", got)
		}
		body := strings.TrimSuffix(got, "…")
		if len([]rune(body)) != maxDiagRunes {
			t.Fatalf("截断后 rune 数=%d want %d", len([]rune(body)), maxDiagRunes)
		}
	})
}

func TestItoa(t *testing.T) {
	for _, tc := range []struct {
		in   int
		want string
	}{{0, "0"}, {7, "7"}, {120, "120"}, {-3, "-3"}} {
		if got := itoa(tc.in); got != tc.want {
			t.Fatalf("itoa(%d)=%q want %q", tc.in, got, tc.want)
		}
	}
}
