package agentcli

// args_test.go：参数契约的表驱动用例。路径钩子用内存表替身，不碰真盘。

import (
	"errors"
	"io/fs"
	"os"
	"strings"
	"testing"
	"time"
)

type fakeInfo struct {
	name string
	dir  bool
}

func (f fakeInfo) Name() string       { return f.name }
func (f fakeInfo) Size() int64        { return 0 }
func (f fakeInfo) Mode() fs.FileMode  { return fs.ModeDir | 0o755 }
func (f fakeInfo) ModTime() time.Time { return time.Time{} }
func (f fakeInfo) IsDir() bool        { return f.dir }
func (f fakeInfo) Sys() any           { return nil }

func testDeps(tree map[string]bool) Deps {
	return Deps{
		Getwd: func() (string, error) { return `C:\wd`, nil },
		Abs: func(p string) (string, error) {
			if len(p) >= 2 && p[1] == ':' {
				return p, nil
			}
			return `C:\wd\` + strings.TrimPrefix(p, `\`), nil
		},
		Stat: func(p string) (fs.FileInfo, error) {
			dir, ok := tree[p]
			if !ok {
				return nil, os.ErrNotExist
			}
			return fakeInfo{name: p, dir: dir}, nil
		},
	}
}

var okTree = map[string]bool{
	`C:\wd`:           true,
	`C:\repo`:         true,
	`C:\wd\sub`:       true,
	`C:\wd\file.json`: false,
}

func TestIsAgentMode(t *testing.T) {
	cases := []struct {
		args []string
		want bool
	}{
		{[]string{"agent", "hi"}, true},
		{[]string{"agent"}, true},
		{[]string{" Agent "}, false},
		{[]string{"--harness"}, false},
		{[]string{"agentx"}, false},
		{nil, false},
	}
	for _, c := range cases {
		if got := IsAgentMode(c.args); got != c.want {
			t.Errorf("IsAgentMode(%q) = %v，期望 %v", c.args, got, c.want)
		}
	}
}

func TestParseArgsOK(t *testing.T) {
	cases := []struct {
		name  string
		args  []string
		check func(t *testing.T, o *Options)
	}{
		{"位置 prompt", []string{"agent", "列出 JSON 文件"}, func(t *testing.T, o *Options) {
			if o.Prompt != "列出 JSON 文件" {
				t.Fatalf("Prompt = %q", o.Prompt)
			}
			if o.Permission != PermissionRead || o.TimeoutSecs != DefaultTimeoutSecs || o.JSONOutput() {
				t.Fatalf("默认值不符: %+v", o)
			}
			if o.Cwd != `C:\wd` {
				t.Fatalf("缺省工作区应为当前目录，得 %q", o.Cwd)
			}
		}},
		{"--stdin 单独给出", []string{"agent", "--stdin"}, func(t *testing.T, o *Options) {
			if !o.UseStdin || o.Prompt != "" {
				t.Fatalf("stdin 形态不符: %+v", o)
			}
		}},
		{"等号形态", []string{"agent", "x", "--cwd=C:\\repo", "--timeout=45", "--json"}, func(t *testing.T, o *Options) {
			if o.Cwd != `C:\repo` || o.TimeoutSecs != 45 || !o.JSONOutput() {
				t.Fatalf("等号形态未生效: %+v", o)
			}
		}},
		{"空格形态", []string{"agent", "x", "--cwd", `C:\repo`, "--timeout", "45"}, func(t *testing.T, o *Options) {
			if o.Cwd != `C:\repo` || o.TimeoutSecs != 45 {
				t.Fatalf("空格形态未生效: %+v", o)
			}
		}},
		{"相对路径收敛为绝对", []string{"agent", "x", "--cwd", "sub"}, func(t *testing.T, o *Options) {
			if o.Cwd != `C:\wd\sub` {
				t.Fatalf("Cwd = %q", o.Cwd)
			}
		}},
		{"read 档大小写不敏感", []string{"agent", "x", "--permission-mode", "READ"}, func(t *testing.T, o *Options) {
			if o.Permission != PermissionRead {
				t.Fatalf("Permission = %q", o.Permission)
			}
		}},
		{"json 两种写法不冲突", []string{"agent", "x", "--output-format", "json", "--json"}, func(t *testing.T, o *Options) {
			if !o.JSONOutput() {
				t.Fatalf("应为 JSON 输出: %+v", o)
			}
		}},
		{"text 显式", []string{"agent", "x", "--output-format", "TEXT"}, func(t *testing.T, o *Options) {
			if o.JSONOutput() {
				t.Fatalf("应为 text 输出: %+v", o)
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			opts, isAgent, err := ParseArgs(c.args, testDeps(okTree))
			if err != nil {
				t.Fatalf("不应报错：%v", err)
			}
			if !isAgent {
				t.Fatal("应识别为 agent 模式")
			}
			c.check(t, opts)
		})
	}
}

func TestParseArgsInvalid(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want string
	}{
		{"缺少 prompt", []string{"agent"}, "缺少 prompt"},
		{"空白 prompt", []string{"agent", "   "}, "为空"},
		{"两种诊断", []string{"agent", "--list-models", "--show-config"}, "不能同时"},
		{"查询误带 stdin", []string{"agent", "--list-models", "--stdin"}, "不能同时"},
		{"取值误吞另一开关", []string{"agent", "--show-config", "--cwd", "--version"}, "缺少取值"},
		{"重复参数", []string{"agent", "x", "--model=a", "--model", "b"}, "重复参数"},
		{"多个位置参数", []string{"agent", "a", "b"}, "位置参数只能有一个"},
		{"prompt 与 stdin 同时", []string{"agent", "x", "--stdin"}, "二选一"},
		{"stdin 重复", []string{"agent", "--stdin", "--stdin"}, "重复"},
		{"未知开关", []string{"agent", "x", "--nope"}, "未知参数"},
		{"未知带值开关", []string{"agent", "x", "--nope=1"}, "未知参数"},
		{"短开关", []string{"agent", "x", "-z"}, "未知参数"},
		{"cwd 缺值", []string{"agent", "x", "--cwd"}, "缺少取值"},
		{"cwd 空值", []string{"agent", "x", "--cwd="}, "不能为空"},
		{"cwd 不存在", []string{"agent", "x", "--cwd", `C:\nope`}, "不存在"},
		{"cwd 是文件", []string{"agent", "x", "--cwd", `C:\wd\file.json`}, "不是目录"},
		{"timeout 非整数", []string{"agent", "x", "--timeout", "abc"}, "整数秒"},
		{"timeout 为零", []string{"agent", "x", "--timeout", "0"}, "1..86400"},
		{"timeout 越界", []string{"agent", "x", "--timeout", "90000"}, "1..86400"},
		{"非 read 档", []string{"agent", "x", "--permission-mode", "write"}, "仅支持 read"},
		{"输出格式非法", []string{"agent", "x", "--output-format", "yaml"}, "仅支持 text / json"},
		{"json 与 text 冲突（先 json）", []string{"agent", "x", "--json", "--output-format", "text"}, "冲突"},
		{"json 与 text 冲突（先 text）", []string{"agent", "x", "--output-format", "text", "--json"}, "冲突"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, isAgent, err := ParseArgs(c.args, testDeps(okTree))
			if err == nil {
				t.Fatalf("应报错，实际 isAgent=%v", isAgent)
			}
			if !isAgent {
				t.Fatal("agent 模式下的参数错误仍应报告 isAgent=true")
			}
			if !InvalidArgs(err) {
				t.Errorf("错误应可被 InvalidArgs 判定为参数契约失败：%v", err)
			}
			if !strings.Contains(err.Error(), c.want) {
				t.Errorf("错误应包含 %q，实际：%v", c.want, err)
			}
			// Usage 文本必须随参数错误一起给出（用户在终端里看得到正确用法）。
			if !strings.Contains(err.Error(), "CaDt-DataLens.exe agent") {
				t.Errorf("参数错误未附 Usage：%v", err)
			}
		})
	}
}

func TestValidatePrompt(t *testing.T) {
	if err := ValidatePrompt("  \n\t "); err == nil {
		t.Error("空白正文应判空")
	} else if !InvalidArgs(err) {
		t.Errorf("应归为参数契约失败：%v", err)
	}
	if err := ValidatePrompt("真正的 prompt"); err != nil {
		t.Errorf("正常正文不应报错：%v", err)
	}
}

func TestParseArgsNotAgentMode(t *testing.T) {
	opts, isAgent, err := ParseArgs([]string{"--harness", "D:\\a.json"}, testDeps(okTree))
	if isAgent || err != nil || opts != nil {
		t.Fatalf("普通 GUI 启动参数不得被 agent 分支吃掉：opts=%v isAgent=%v err=%v", opts, isAgent, err)
	}
}

func TestParseArgsUsesDefaultsWhenDepsEmpty(t *testing.T) {
	// 注入缺省时走 DefaultDeps（真实文件系统）：只断言不会 panic 且错误类型仍是参数契约。
	_, _, err := ParseArgs([]string{"agent", "x", "--cwd", `Z:\确定不存在的目录`}, Deps{})
	if err == nil || !InvalidArgs(err) {
		t.Fatalf("缺省 Deps 下仍应拒绝不存在的目录，实际 err=%v", err)
	}
	if !strings.Contains(err.Error(), "不存在") && !strings.Contains(err.Error(), "校验失败") {
		t.Errorf("错误文案应指向目录问题：%v", err)
	}
	if !errors.Is(err, ErrInvalidArgs) {
		t.Error("ErrInvalidArgs 哨兵应可被 errors.Is 命中")
	}
}

// —— 档位阶梯、模型引用与列模型（2026-12-07 二批）——

func depsWithEnv(tree map[string]bool, env map[string]string) Deps {
	d := testDeps(tree)
	d.LookupEnv = func(k string) (string, bool) { v, ok := env[k]; return v, ok }
	return d
}

func TestPermissionLadder(t *testing.T) {
	cases := []struct {
		name       string
		args       []string
		env        map[string]string
		wantErr    bool
		confirm    bool
		permission string
	}{
		{"read 无需确认", []string{"agent", "x", "--permission-mode", "read"}, nil, false, false, "read"},
		{"edit（无头不可用）", []string{"agent", "x", "--permission-mode", "edit"}, nil, true, false, ""},
		{"auto 带短确认", []string{"agent", "x", "--permission-mode", "auto", "-y"}, nil, false, false, "auto"},
		{"full 未开环境变量", []string{"agent", "x", "--permission-mode", "full", "--yes"}, nil, true, true, ""},
		{"full 开了环境变量", []string{"agent", "x", "--permission-mode", "full", "--yes"},
			map[string]string{EnvAllowFull: "1"}, false, false, "full"},
		{"full 环境变量值不对", []string{"agent", "x", "--permission-mode", "full", "--yes"},
			map[string]string{EnvAllowFull: "0"}, true, true, ""},
		{"未知档位", []string{"agent", "x", "--permission-mode", "write", "--yes"}, nil, true, false, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			opts, _, err := ParseArgs(c.args, depsWithEnv(okTree, c.env))
			if c.wantErr {
				if err == nil {
					t.Fatalf("应报错，实际 %+v", opts)
				}
				if NeedsConfirmation(err) != c.confirm {
					t.Errorf("确认类判定 = %v，期望 %v（err=%v）", NeedsConfirmation(err), c.confirm, err)
				}
				if c.confirm && InvalidArgs(err) {
					t.Error("确认缺失不该被判成参数错误（两者退出码不同）")
				}
				return
			}
			if err != nil {
				t.Fatalf("不应报错：%v", err)
			}
			if opts.Permission != c.permission {
				t.Errorf("Permission = %q，期望 %q", opts.Permission, c.permission)
			}
		})
	}
}

func TestModelFlags(t *testing.T) {
	opts, _, err := ParseArgs([]string{"agent", "x", "--profile", "deepseek", "--model", "deepseek-chat"}, testDeps(okTree))
	if err != nil {
		t.Fatal(err)
	}
	if opts.Profile != "deepseek" || opts.Model != "deepseek-chat" {
		t.Errorf("模型参数未落： %+v", opts)
	}
	if _, _, err := ParseArgs([]string{"agent", "x", "--profile", "a", "--model", "a|b"}, testDeps(okTree)); err == nil {
		t.Error("给了完整 ref 又给 --profile 应报歧义")
	} else if !InvalidArgs(err) {
		t.Errorf("歧义属参数错误：%v", err)
	}
	if _, _, err := ParseArgs([]string{"agent", "x", "--model", "  "}, testDeps(okTree)); err == nil {
		t.Error("空模型引用应被拒")
	}
}

func TestListModelsNeedsNoPrompt(t *testing.T) {
	opts, isAgent, err := ParseArgs([]string{"agent", "--list-models"}, testDeps(okTree))
	if err != nil || !isAgent {
		t.Fatalf("列模型不该报参数错：%v", err)
	}
	if !opts.ListModels {
		t.Error("ListModels 未置位")
	}
	if opts.Cwd != "" {
		t.Errorf("列模型不应被迫解析工作区：%+v", opts)
	}
}

func TestYesAndAllowCommands(t *testing.T) {
	opts, _, err := ParseArgs([]string{"agent", "x", "--yes", "--allow-commands"}, testDeps(okTree))
	if err != nil {
		t.Fatal(err)
	}
	if !opts.Yes || !opts.AllowCommand {
		t.Errorf("确认开关未落：%+v", opts)
	}
}

func TestToolAllowlistPerTier(t *testing.T) {
	cases := []struct {
		scope       string
		command     bool
		want        int
		wantBounded bool
	}{
		{PermissionRead, false, 3, true},
		{PermissionEdit, false, 3, true},
		{PermissionAuto, false, 5, true},
		{PermissionAuto, true, 6, true},
		{PermissionFull, true, 6, false},
	}
	for _, c := range cases {
		got := ToolAllowlist(c.scope, c.command)
		if len(got) != c.want {
			t.Errorf("%s(command=%v) 工具数 = %d，期望 %d：%v", c.scope, c.command, len(got), c.want, got)
		}
		for _, name := range got {
			if name == "" {
				t.Errorf("%s 档白名单里有空工具名", c.scope)
			}
		}
		if RootBounded(c.scope) != c.wantBounded {
			t.Errorf("%s 档根边界判定 = %v，期望 %v", c.scope, RootBounded(c.scope), c.wantBounded)
		}
	}
	// 副本语义：调用方改动不得污染下一次取值
	list := ToolAllowlist(PermissionRead, false)
	list[0] = "被改坏了"
	if ToolAllowlist(PermissionRead, false)[0] == "被改坏了" {
		t.Error("白名单必须是每次新建的副本")
	}
}

func TestConfirmationExitCode(t *testing.T) {
	if StatusConfirmationRequired.ExitCode() != 4 {
		t.Errorf("确认缺失应占退出码 4，实得 %d", StatusConfirmationRequired.ExitCode())
	}
	if !StatusConfirmationRequired.Known() {
		t.Error("新终态必须登记在协议内")
	}
}

// P3 · --resume / --fork-session
func TestResumeFlags(t *testing.T) {
	t.Run("指定会话 id 续跑仍需要 prompt", func(t *testing.T) {
		opts, _, err := ParseArgs([]string{"agent", "继续上次", "--resume", "sess-1_2.3"}, testDeps(okTree))
		if err != nil {
			t.Fatalf("合法组合不该报错：%v", err)
		}
		if opts.Resume != "sess-1_2.3" {
			t.Fatalf("resume=%q", opts.Resume)
		}
		if opts.Fork {
			t.Error("没给 --fork-session 不该分叉")
		}
		if opts.Prompt != "继续上次" {
			t.Fatalf("prompt=%q", opts.Prompt)
		}
		if _, _, e2 := ParseArgs([]string{"agent", "--resume", "sess-1"}, testDeps(okTree)); e2 == nil {
			t.Error("续跑仍要给新 prompt：缺 prompt 必须报错")
		}
	})
	t.Run("latest 归一化（大小写不敏感）", func(t *testing.T) {
		for _, raw := range []string{"latest", "LATEST", " Latest "} {
			opts, _, err := ParseArgs([]string{"agent", "x", "--resume", raw}, testDeps(okTree))
			if err != nil || opts.Resume != ResumeLatest {
				t.Fatalf("raw=%q got %q err %v", raw, opts.Resume, err)
			}
		}
	})
	t.Run("fork 需要 resume 源", func(t *testing.T) {
		_, _, err := ParseArgs([]string{"agent", "x", "--fork-session"}, testDeps(okTree))
		if !InvalidArgs(err) {
			t.Fatalf("--fork-session 没有源会话时必须报参数错：%v", err)
		}
		if err != nil && !strings.Contains(err.Error(), "--resume") {
			t.Fatalf("错误要指出缺的是 --resume：%v", err)
		}
	})
	t.Run("取值带路径分隔符直接拒", func(t *testing.T) {
		for _, bad := range []string{`..\sess`, `a/b`, `C:\x`} {
			if _, _, err := ParseArgs([]string{"agent", "x", "--resume", bad}, testDeps(okTree)); !InvalidArgs(err) {
				t.Fatalf("bad=%q 应被拒", bad)
			}
		}
	})
	t.Run("与不跑回合的开关互斥", func(t *testing.T) {
		for _, args := range [][]string{
			{"agent", "--resume", "s1", "--list-models"},
			{"agent", "--resume", "s1", "--show-config"},
			{"agent", "--resume", "s1", "--fork-session", "--show-config"},
		} {
			if _, _, err := ParseArgs(args, testDeps(okTree)); !InvalidArgs(err) {
				t.Fatalf("%v 应报互斥错", args)
			}
		}
	})
	t.Run("空取值按既有规则报错", func(t *testing.T) {
		if _, _, err := ParseArgs([]string{"agent", "x", "--resume", "   "}, testDeps(okTree)); !InvalidArgs(err) {
			t.Fatal("--resume 空白取值必须报错")
		}
	})
	t.Run("续跑仍受档位确认约束", func(t *testing.T) {
		if _, _, err := ParseArgs([]string{"agent", "x", "--resume", "s1", "--permission-mode", "auto"}, testDeps(okTree)); !NeedsConfirmation(err) {
			t.Fatal("auto 档续跑同样要 --yes（档位宽窄是前端再判的另一个问题）")
		}
	})
}

func TestSessionBusyStatusContract(t *testing.T) {
	if !StatusSessionBusy.Known() {
		t.Fatal("session_busy 必须是协议内终态")
	}
	if got := StatusSessionBusy.ExitCode(); got != 6 {
		t.Fatalf("exit=%d want 6（需要人工处理那一档）", got)
	}
}
