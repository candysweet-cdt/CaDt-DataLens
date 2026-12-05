// gitexe.go：gitRun 直接执行哪个可执行文件。
//
// Git for Windows 的 Git\cmd\git.exe 是个 launcher：它只负责拉起 mingw64\bin\git.exe 里的真 git，
// 再把退出码转发回来。GUI 进程从 PATH 解析到的正是 launcher，于是每次调用多一个进程
// （launcher → 真 git → conhost 三个变两个）、多约 25 ms（实测 --version：69 ms → 46 ms）。
// 确认是这套布局时直接调真 git。
//
// 等价性实测（与应用相同的进程形态 + 「PATH 里只有 Git\cmd」的 GUI 式环境，临时仓库里跑）：
// 别名 !sh -c、sh 钩子、stash、别名子进程、ls-remote http（git-remote-http 要加载 mingw64\bin
// 里的 libcurl）、ls-remote ssh（找得到 ssh）、中文 / emoji / 空格路径的 status 输出、失败路径的
// 退出码与 stderr——经 launcher 与直接调逐项一致。
//
// 识别很严，任何一步拿不准都回落到 PATH 上的 git：
//
//	① PATH 解析到的确实是 <root>\cmd\git.exe，且 <root>\mingw64\bin\git.exe 存在；
//	② 经 launcher 问到的 exec-path 正是 <root>\mingw64\libexec\git-core（证明它转发的是同一棵树）；
//	③ 两边 --version 输出一致。
//
// 环境变量 CADT_GIT_USE_LAUNCHER=1 强制走 launcher——万一遇到这里没覆盖到的安装形态，用户有退路。
package gitinfo

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"datalens/internal/executil"
)

// gitDefaultExe 是回落值：按 PATH 解析，行为与改造前完全一致。
const gitDefaultExe = "git"

var (
	gitExeOnce sync.Once
	gitExePath string
)

// gitExe 返回应当直接执行的 git 可执行文件。解析一次记下来：它是环境探针的结果，进程内不变。
func gitExe() string {
	gitExeOnce.Do(func() { gitExePath = resolveGitExe(os.Getenv) })
	return gitExePath
}

// resolveGitExe 判断能不能绕过 launcher；判定步骤见文件头。
func resolveGitExe(getenv func(string) string) string {
	if getenv("CADT_GIT_USE_LAUNCHER") == "1" {
		return gitDefaultExe
	}
	launcherPath, err := exec.LookPath("git")
	if err != nil {
		return gitDefaultExe
	}
	real := realGitBeside(launcherPath)
	if real == "" {
		return gitDefaultExe
	}
	root := filepath.Dir(filepath.Dir(launcherPath))
	execPath, err := gitProbe(launcherPath, "--exec-path")
	if err != nil || !samePath(execPath, filepath.Join(root, "mingw64", "libexec", "git-core")) {
		return gitDefaultExe
	}
	launcherVersion, errLauncher := gitProbe(launcherPath, "--version")
	realVersion, errReal := gitProbe(real, "--version")
	if errLauncher != nil || errReal != nil || launcherVersion == "" || launcherVersion != realVersion {
		return gitDefaultExe
	}
	return real
}

// realGitBeside：path 是 <root>\cmd\git.exe 且 <root>\mingw64\bin\git.exe 存在时返回后者，否则空串
// （bash / Scoop shim / 非 Windows 上解析到的本来就不是这套布局）。
func realGitBeside(path string) string {
	dir := filepath.Dir(path)
	if !strings.EqualFold(filepath.Base(path), "git.exe") || !strings.EqualFold(filepath.Base(dir), "cmd") {
		return ""
	}
	real := filepath.Join(filepath.Dir(dir), "mingw64", "bin", "git.exe")
	info, err := os.Stat(real)
	if err != nil || info.IsDir() {
		return ""
	}
	return real
}

// gitProbe 跑一条只读的 git 命令取 stdout（与 gitRun 同款进程形态）。整个进程生命周期里只跑两次。
func gitProbe(exe, arg string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, arg)
	executil.HideCommandWindow(cmd)
	applyGitCancel(cmd)
	cmd.Env = sanitizeGitEnv(os.Environ())
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// samePath 比较两个路径是否指向同一处（分隔符与大小写不敏感）。
func samePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}
