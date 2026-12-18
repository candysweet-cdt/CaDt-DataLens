package main

// cli_help_guard_test.go：CLI 开关与顶层 --help 文本双向对账（纯静态扫源码，毫秒级，
// 先例 crossplatform_guard_test.go）。
//
// 正向：CLI 相关源码里的 --xxx 开关字面量必须出现在 --help 文本（launchargs.TopLevelUsage
// / convertcli.Usage / patchcli.Usage 三段拼接）——历史上一半开关是「读源码才知道」的隐藏
// 知识（--open-settings / --ai-session / --quit 等三处文档各记一部分），新开关漏写 help 在
// 这里直接红；豁免必须登记 cliGuardExempt 并写明原因。
// 反向：help 文本提到的每个 --xxx 必须在上述源码里真实存在（防文本先行漂移）。
// 短开关（-l/-c/-g/-h/-v/-t/-o/-d/-y）按词边界断言——普通 Contains 会被长开关名的子串
// （-d⊂--dir 等）满足而形同虚设（审查 P2-2）。

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// cliGuardSourceDirs 目录级列举：包内新增文件自动进对账，不靠单文件登记。
var cliGuardSourceDirs = []string{
	"internal/launchargs",
	"internal/convertcli",
	"internal/patchcli",
	"internal/installercli",
	"internal/agentcli",
	"internal/mcpbridge",
}

// cliGuardRootFiles 根包里 CLI 开关的消费分支所在文件。
var cliGuardRootFiles = []string{
	"main.go",
	"app_core.go",
}

// cliGuardExempt 非 CLI 开关的 -- 字面量 → 原因（出现在被扫源码里但不属于命令行开关）。
var cliGuardExempt = map[string]string{
	"--disable-features":      "WebView2 feature 注入串（disableMiniMenu 的浏览器参数）",
	"--remote-debugging-port": "CADT_CDP_PORT 调试辅助注入的 WebView2 参数，不是 CLI 开关",
}

// cliGuardShortFlags 已有短开关清单（新加短开关在此登记并写进 help 文本）。
var cliGuardShortFlags = []string{"-l", "-c", "-g", "-h", "-v", "-t", "-o", "-d", "-y"}

// cliGuardSources 汇总根包文件与目录下全部非测试 .go 文件。
func cliGuardSources(t *testing.T) []string {
	t.Helper()
	out := append([]string{}, cliGuardRootFiles...)
	for _, dir := range cliGuardSourceDirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatalf("读取目录失败 %s: %v", dir, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
				continue
			}
			out = append(out, filepath.ToSlash(filepath.Join(dir, name)))
		}
	}
	return out
}

func TestCLIFlagsDocumentedInHelp(t *testing.T) {
	text := cliUsageText()
	re := regexp.MustCompile(`--[a-z][a-z0-9-]*`)
	seen := map[string]bool{}
	for _, rel := range cliGuardSources(t) {
		src, err := os.ReadFile(filepath.FromSlash(rel))
		if err != nil {
			t.Fatalf("读取源码失败 %s: %v", rel, err)
		}
		for _, flag := range re.FindAllString(string(src), -1) {
			if _, ok := cliGuardExempt[flag]; ok {
				continue
			}
			seen[flag] = true
			if !strings.Contains(text, flag) {
				t.Errorf("开关 %s（%s）未写进顶层 --help 文本：补 launchargs.TopLevelUsage / convertcli.Usage / patchcli.Usage，不要加豁免", flag, rel)
			}
		}
	}
	if len(seen) == 0 {
		t.Fatal("源码里一个开关都没扫到：对账清单或正则失效")
	}
	for _, flag := range re.FindAllString(text, -1) {
		if !seen[flag] {
			t.Errorf("help 文本提到开关 %s，但被扫源码中没有对应字面量（文本漂移或拼错）", flag)
		}
	}
}

func TestCLIShortFlagsDocumentedInHelp(t *testing.T) {
	text := cliUsageText()
	for _, flag := range cliGuardShortFlags {
		// 词边界：短开关两侧不能是字母/数字/连字符——防「--dir 的子串」假命中。
		re := regexp.MustCompile(`(^|[^a-z0-9-])` + regexp.QuoteMeta(flag) + `([^a-z0-9-]|$)`)
		if !re.MatchString(text) {
			t.Errorf("短开关 %s 未按独立词出现在顶层 --help 文本（如「--dir / -d」并列写法）", flag)
		}
	}
}

// The startup cases below exercise the actual root dispatcher. The isolated
// child process lets main exit normally without opening a window or using a
// real configuration directory.
func TestDispatchHelpDoesNotConsumePayload(t *testing.T) {
	for _, args := range [][]string{{"agent", "--", "--help"}, {"agent", "--", "--quit"}, {"agent", "--model", "--help"}, {"--convert", "bad", "--help"}, {"mcp-bridge", "--config", "--help"}, {"--apply-patch", "--dir", "--help"}} {
		if cliHelp(args) != "" {
			t.Errorf("payload consumed: %v", args)
		}
	}
}

func TestCLIStartupProcess(t *testing.T) {
	cases := []struct {
		args []string
		code int
		out  string
	}{
		{[]string{"--version"}, 0, "CaDt-DataLens "},
		{[]string{"-h"}, 0, "headless"},
		{[]string{"--convert", "--help"}, 0, "--stdout"},
		{[]string{"agent", "--help"}, 0, "--list-models"},
		{[]string{"--convert", "--bogus", "--help"}, 2, "--bogus"},
		{[]string{"mcp-bridge", "--config", "x", "--help"}, 0, "--config"},
		{[]string{"agent", "--timeout", "bad", "--json"}, 2, "invalid_args"},
		{[]string{"agent", "--list-models", "--json"}, 3, "config_error"},
	}
	if v := os.Getenv("CADT_TEST_CLI_STARTUP_CASE"); v != "" {
		i, e := strconv.Atoi(v)
		if e != nil || i < 0 || i >= len(cases) {
			os.Exit(99)
		}
		root := os.Getenv("CADT_TEST_CLI_STARTUP_ROOT")
		rel, err := filepath.Rel(root, appDataRoot())
		if err != nil || !filepath.IsLocal(rel) {
			fmt.Fprintln(os.Stderr, "test profile not isolated")
			os.Exit(98)
		}
		os.Args = append([]string{"CaDt-DataLens.exe"}, cases[i].args...)
		main()
		os.Exit(0)
	}
	for i, c := range cases {
		t.Run(strconv.Itoa(i), func(t *testing.T) {
			root := t.TempDir()
			path, e := os.Executable()
			if e != nil {
				t.Fatal(e)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, path, "-test.run=^TestCLIStartupProcess$")
			cmd.Dir = root
			cmd.Env = append(os.Environ(), "APPDATA="+root, "LOCALAPPDATA="+root, "XDG_CONFIG_HOME="+root, "HOME="+root, "USERPROFILE="+root, "CADT_TEST_CLI_STARTUP_CASE="+strconv.Itoa(i), "CADT_TEST_CLI_STARTUP_ROOT="+root)
			b, e := cmd.CombinedOutput()
			code := 0
			if e != nil {
				if x, ok := e.(*exec.ExitError); ok {
					code = x.ExitCode()
				} else {
					t.Fatal(e)
				}
			}
			if code != c.code || !strings.Contains(string(b), c.out) {
				t.Fatalf("%v => %d %s", c.args, code, b)
			}
			if e = filepath.WalkDir(root, func(p string, d os.DirEntry, e error) error {
				if e != nil {
					return e
				}
				if d.Name() == "mcp-server.json" {
					t.Error("non-GUI command wrote GUI MCP endpoint")
				}
				return nil
			}); e != nil {
				t.Fatal(e)
			}
		})
	}
}
