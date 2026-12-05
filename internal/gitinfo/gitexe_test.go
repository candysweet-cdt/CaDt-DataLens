package gitinfo

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// realGitBeside：只有「<root>\cmd\git.exe 且 <root>\mingw64\bin\git.exe 存在」才算这套布局。
// 用临时目录搭一个假布局，不依赖本机装没装 Git for Windows。
func TestRealGitBeside(t *testing.T) {
	root := t.TempDir()
	touch := func(rel string) string {
		t.Helper()
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	launcher := touch("cmd/git.exe")
	want := touch("mingw64/bin/git.exe")
	cases := []struct {
		name string
		path string
		want string
	}{
		{"标准布局 → 真 git", launcher, want},
		{"大小写不同也算", touch("CMD/GIT.EXE"), want},
		{"PATH 解析到的已经是真 git（bash / mingw64\bin 在前）", want, ""},
		{"别的目录名（Scoop shim 等）", touch("shims/git.exe"), ""},
		{"不叫 git.exe", touch("cmd/gitk.exe"), ""},
	}
	for _, c := range cases {
		if got := realGitBeside(c.path); (got == "") != (c.want == "") || (got != "" && !samePath(got, c.want)) {
			t.Fatalf("%s：realGitBeside(%q) = %q，期望 %q", c.name, c.path, got, c.want)
		}
	}
	// 真 git 不存在 / 是个目录：不算
	if err := os.Remove(want); err != nil {
		t.Fatal(err)
	}
	if got := realGitBeside(launcher); got != "" {
		t.Fatalf("真 git 不存在时不该命中：%q", got)
	}
	if err := os.MkdirAll(want, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := realGitBeside(launcher); got != "" {
		t.Fatalf("真 git 的位置是个目录时不该命中：%q", got)
	}
}

// 环境变量退路：强制走 launcher 时不做任何探测。
func TestResolveGitExeKillSwitch(t *testing.T) {
	getenv := func(key string) string {
		if key == "CADT_GIT_USE_LAUNCHER" {
			return "1"
		}
		return os.Getenv(key)
	}
	if got := resolveGitExe(getenv); got != gitDefaultExe {
		t.Fatalf("CADT_GIT_USE_LAUNCHER=1 时应回落到 PATH 上的 git，得到 %q", got)
	}
	// 别的取值不触发
	getenv = func(key string) string {
		if key == "CADT_GIT_USE_LAUNCHER" {
			return "true"
		}
		return os.Getenv(key)
	}
	if got := resolveGitExe(getenv); got != resolveGitExe(os.Getenv) {
		t.Fatalf("只有字面量 1 才算开关：得到 %q", got)
	}
}

// 本机真实环境：解析出来的可执行文件必须真的能跑，且与 PATH 上那个是同一个版本的 git。
func TestResolveGitExeOnThisMachine(t *testing.T) {
	onPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("未安装 git，跳过")
	}
	got := resolveGitExe(os.Getenv)
	if got == "" {
		t.Fatal("解析结果不该为空")
	}
	if !filepath.IsAbs(got) && got != gitDefaultExe {
		t.Fatalf("解析结果要么是 PATH 上的 git，要么是绝对路径：%q", got)
	}
	viaGot, _, _, err := gitRunOut(t.TempDir(), []string{"--version"}, 10000)
	if err != nil {
		t.Fatalf("经解析结果跑 git 失败：%v", err)
	}
	out, err := exec.Command(onPath, "--version").Output()
	if err != nil {
		t.Fatalf("经 PATH 上的 git 跑 --version 失败：%v", err)
	}
	if string(viaGot) != string(out) || len(viaGot) == 0 {
		t.Fatalf("两个可执行文件的版本不一致：解析结果 %q，PATH 上的 %q", viaGot, out)
	}
	// gitExe() 记住同一个结果
	if gitExe() != got || gitExe() != gitExe() {
		t.Fatalf("gitExe() 应与一次性解析一致：%q vs %q", gitExe(), got)
	}
}

// 标准布局 + GUI 式 PATH（Git\cmd 在前，没有 mingw64\bin / usr\bin）——GUI 进程拿到的正是
// 这种环境——必须解析到真 git。这是改动要达到的效果。
//
// 测试里临时把 PATH 换成这种形态：开发机的 Git Bash 里 PATH 上排前面的本来就是真 git
// （mingw64\bin），不换的话这条会空过——实测第一版就是这样「通过」的。
func TestResolveGitExeSkipsLauncherOnStandardLayout(t *testing.T) {
	onPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("未安装 git，跳过")
	}
	lower := strings.ToLower(onPath)
	var root string
	switch {
	case strings.HasSuffix(lower, `\mingw64\bin\git.exe`):
		root = filepath.Dir(filepath.Dir(filepath.Dir(onPath)))
	case strings.HasSuffix(lower, `\cmd\git.exe`):
		root = filepath.Dir(filepath.Dir(onPath))
	default:
		t.Skipf("PATH 上的 git 不是 Git for Windows 的标准布局：%s", onPath)
	}
	real := filepath.Join(root, "mingw64", "bin", "git.exe")
	if _, err := os.Stat(real); err != nil {
		t.Skipf("没有 %s，跳过", real)
	}
	t.Setenv("PATH", filepath.Join(root, "cmd")+`;`+os.Getenv("SystemRoot")+`\System32;`+os.Getenv("SystemRoot"))
	if got := resolveGitExe(os.Getenv); !samePath(got, real) {
		t.Fatalf("GUI 式 PATH 下应解析到真 git %q，得到 %q", real, got)
	}
	// 环境变量退路在同一种 PATH 下仍然有效
	t.Setenv("CADT_GIT_USE_LAUNCHER", "1")
	if got := resolveGitExe(os.Getenv); got != gitDefaultExe {
		t.Fatalf("CADT_GIT_USE_LAUNCHER=1 应回落到 PATH 上的 git，得到 %q", got)
	}
	// exec-path 对不上（launcher 转发的是别的树）就不绕过
	t.Setenv("CADT_GIT_USE_LAUNCHER", "")
	t.Setenv("GIT_EXEC_PATH", filepath.Join(root, "somewhere-else"))
	if got := resolveGitExe(os.Getenv); got != gitDefaultExe {
		t.Fatalf("exec-path 与安装根对不上时不应绕过 launcher，得到 %q", got)
	}
}
