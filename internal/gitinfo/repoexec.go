package gitinfo

// repoexec.go：宿主受控的「提交 + 推送到显式目标」执行引擎（L1 引擎，不认识 App 与 Wails）。
//
// 为什么必须有显式目标：GitPushFor 只能推到当前分支的上游，没有上游时它自作主张
// `push -u origin <branch>`。多仓库快捷流程里「推到哪个远端的哪个分支」是用户在
// 选择界面确认过、宿主冻结过的计划，不允许引擎临场替用户决定，因此这里另开一条
// **必须显式给出 remote + branch** 的执行口：
//
//   · remote / branch 为空 → 拒绝（ErrInvalidPushTarget），绝不回落到上游；
//   · 推送一律 `git push <remote> HEAD:refs/heads/<branch>`，**不带 force**；
//   · 远端名必须已配置（`git remote get-url`），分支名必须过
//     `git check-ref-format --branch`（顺带挡掉以 `-` 开头的参数注入）。
//
// 返回值带远端核实字段（RemoteHeadSHA / RemoteHeadKnown）：网络中断后前端能先问
// 「远端到底有没有收到这次提交」，再决定要不要重试推送，避免盲目重推。
//
// 引擎层只认「工作树顶层」：dir 必须是仓库根本身（不是子目录），提交与推送都发生
// 在这里，不按文件夹拆分提交历史。

import (
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrInvalidPushTarget 表示推送目标缺失或不合法（远端 / 分支未显式给出、远端不存在等）。
var ErrInvalidPushTarget = errors.New("推送目标无效")

// ErrInvalidCommitScope 表示提交范围不合法（路径列表为空等）。
var ErrInvalidCommitScope = errors.New("提交范围无效")

// GitRepoExecResult 是一次「宿主受控执行」的完整回执。
//
// 与 GitCommitResult 分开：后者是「面板里勾选文件提交」的老形状（只有成功与输出），
// 这里要额外表达「提交是否真的产生了新提交」「推到了哪个远端的哪个分支」
// 「远端现在到底是什么状态」，两者的字段集合差得太远，硬塞进一个结构会让老调用点
// 读到的语义变得含糊。
type GitRepoExecResult struct {
	Success bool   `json:"success"`
	Output  string `json:"output"`
	// 提交侧
	Committed       bool     `json:"committed"`
	CommitSHA       string   `json:"commitSha,omitempty"`
	ParentSHA       string   `json:"parentSha,omitempty"`
	NothingToCommit bool     `json:"nothingToCommit,omitempty"`
	CommittedPaths  []string `json:"committedPaths,omitempty"`
	// UncommittedPaths 是本次提交之后仍然留在工作区、**没有**被这次提交带走的改动
	// （仓库相对路径）。如实带出去，不偷偷 `-a` 全量提交。
	UncommittedPaths []string `json:"uncommittedPaths,omitempty"`
	// 推送侧
	PushAttempted bool   `json:"pushAttempted,omitempty"`
	PushSucceeded bool   `json:"pushSucceeded,omitempty"`
	PushOutput    string `json:"pushOutput,omitempty"`
	Remote        string `json:"remote,omitempty"`
	Branch        string `json:"branch,omitempty"`
	// RemoteHeadSHA 是推送目标分支在远端的当前 SHA；RemoteHeadKnown=false 表示
	// **没能核实**（网络不可达等），此时 RemoteHeadSHA 不可当结论用。
	RemoteHeadSHA   string `json:"remoteHeadSha,omitempty"`
	RemoteHeadKnown bool   `json:"remoteHeadKnown,omitempty"`
}

// sameGitPath 比较两个路径是否指向同一位置（Windows 下折叠大小写）。
func sameGitPath(a, b string) bool {
	ca := filepath.Clean(strings.TrimSpace(a))
	cb := filepath.Clean(strings.TrimSpace(b))
	if ca == "" || cb == "" {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// requireWorkTreeRoot 校验 dir 本身就是工作树顶层。
//
// 提交与推送都以「整个工作树」为单位（方案 §4.7：工作树是操作范围，不按文件夹拆分
// 提交历史），所以子目录必须被拒——否则同一次执行会落在不同的提交范围上。
func requireWorkTreeRoot(dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return "", fmt.Errorf("缺少目录")
	}
	root := GitRepoRoot(dir)
	if root == "" {
		return "", fmt.Errorf("目录不在 Git 仓库内：%s", dir)
	}
	if !sameGitPath(root, dir) {
		return "", fmt.Errorf("目录不是工作树顶层：%s（仓库根是 %s）", dir, root)
	}
	return root, nil
}

// validatePushTarget 校验显式推送目标：远端名 / 分支名必须给出、形状合法、远端已配置。
//
// 远端与分支都不允许以 `-` 开头（那是参数注入的入口）；分支名交给
// `git check-ref-format --branch` 判（它同时拒绝 `..`、`@{/` 等非法形状）。
func validatePushTarget(dir, remote, branch string) error {
	remote = strings.TrimSpace(remote)
	branch = strings.TrimSpace(branch)
	if remote == "" || branch == "" {
		return fmt.Errorf("%w：必须显式给出远端与分支（remote=%q branch=%q）", ErrInvalidPushTarget, remote, branch)
	}
	if strings.HasPrefix(remote, "-") {
		return fmt.Errorf("%w：远端名非法 %q", ErrInvalidPushTarget, remote)
	}
	if strings.HasPrefix(branch, "-") {
		return fmt.Errorf("%w：分支名非法 %q", ErrInvalidPushTarget, branch)
	}
	if _, code, err := gitRun(dir, []string{"remote", "get-url", remote}, 10000); err != nil || code != 0 {
		return fmt.Errorf("%w：远端 %q 未配置", ErrInvalidPushTarget, remote)
	}
	if _, code, err := gitRun(dir, []string{"check-ref-format", "--branch", branch}, 10000); err != nil || code != 0 {
		return fmt.Errorf("%w：分支名 %q 不是合法分支名", ErrInvalidPushTarget, branch)
	}
	return nil
}

// gitStageAndCommit 暂存给定路径并提交；返回新提交的 SHA 与父提交 SHA。
//
// paths 为空 → 直接拒绝（ErrInvalidCommitScope）：不提供路径列表时不提交，
// 更不做 `git commit -a` 那种「把没被选中的改动一起带走」的全量提交。
func gitStageAndCommit(dir, message string, paths []string) (sha, parent string, staged []string, output string, err error) {
	message = strings.TrimSpace(message)
	if message == "" {
		return "", "", nil, "", fmt.Errorf("提交信息不能为空")
	}
	clean := make([]string, 0, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if strings.HasPrefix(p, "-") {
			return "", "", nil, "", fmt.Errorf("%w：路径非法 %q", ErrInvalidCommitScope, p)
		}
		clean = append(clean, filepath.ToSlash(p))
	}
	if len(clean) == 0 {
		return "", "", nil, "", fmt.Errorf("%w：必须显式给出待提交路径（不提供路径列表时不提交）", ErrInvalidCommitScope)
	}
	addArgs := append([]string{"add", "--"}, clean...)
	addOut, code, runErr := gitRun(dir, addArgs, 60000)
	output += addOut
	if runErr != nil {
		return "", "", nil, output, runErr
	}
	if code != 0 {
		return "", "", nil, output, fmt.Errorf("暂存失败（git add 退出码 %d）", code)
	}
	// 暂存集合以暂存区为准：paths 里可能包含已经无改动的文件，git add 会跳过它们。
	if raw, c, e := gitRun(dir, gitReadArgs("diff", "--cached", "--name-only", "-z"), 30000); e == nil && c == 0 {
		staged = splitNullLines(raw)
	}
	if len(staged) == 0 {
		return "", "", staged, output, nil
	}
	out, code, runErr := gitRun(dir, []string{"commit", "-m", message}, 120000)
	output += "\n" + out
	if runErr != nil {
		return "", "", staged, output, runErr
	}
	if code != 0 {
		return "", "", staged, output, fmt.Errorf("提交失败（git commit 退出码 %d）", code)
	}
	if s, c, e := gitRun(dir, []string{"rev-parse", "HEAD"}, 10000); e == nil && c == 0 {
		sha = strings.TrimSpace(s)
	}
	// 首个提交没有父提交：取不到就是空串，不当成错误。
	if p, c, e := gitRun(dir, []string{"rev-parse", "HEAD^"}, 10000); e == nil && c == 0 {
		parent = strings.TrimSpace(p)
	}
	return sha, parent, staged, output, nil
}

// splitNullLines 拆 `\x00` 分隔的输出（git 的 -z 形态）。
func splitNullLines(raw string) []string {
	out := []string{}
	for _, part := range strings.Split(raw, "\x00") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

// gitPushTo 推送到显式目标：`git push <remote> HEAD:refs/heads/<branch>`（**不带 force**）。
//
// 推送后读一次远端目标分支的 SHA：读到就是「远端现在的状态」，读不到（网络不可达）
// 返回 known=false——前端据此区分「远端没收到」与「没核实到」，不盲目重推。
func gitPushTo(dir, remote, branch string) (ok bool, output string, remoteHead string, remoteHeadKnown bool, err error) {
	remote = strings.TrimSpace(remote)
	branch = strings.TrimSpace(branch)
	refspec := "HEAD:refs/heads/" + branch
	out, code, runErr := gitRun(dir, []string{"push", remote, refspec}, 180000)
	output = strings.TrimSpace(out)
	if runErr != nil {
		return false, output, "", false, runErr
	}
	// 推送失败也要读一次远端状态：回执丢了但远端其实收到了的情况很常见。
	if sha, known, headErr := gitRemoteBranchHead(dir, remote, branch); headErr == nil {
		remoteHead, remoteHeadKnown = sha, known
	}
	if code != 0 {
		return false, output, remoteHead, remoteHeadKnown, nil
	}
	return true, output, remoteHead, remoteHeadKnown, nil
}

// gitRemoteBranchHead 读远端目标分支的 SHA。
//
// 返回值：sha（远端该分支的提交；远端还没有这个分支时为空串）、
// known（是否真的读到了——false 表示远端不可达，不能当结论用）、err。
func gitRemoteBranchHead(dir, remote, branch string) (string, bool, error) {
	remote = strings.TrimSpace(remote)
	branch = strings.TrimSpace(branch)
	if remote == "" || branch == "" {
		return "", false, fmt.Errorf("%w：必须显式给出远端与分支", ErrInvalidPushTarget)
	}
	out, code, err := gitRun(dir, []string{"ls-remote", remote, "refs/heads/" + branch}, 60000)
	if err != nil {
		return "", false, err
	}
	if code != 0 {
		// 读不到就是「没核实到」，不是「远端没有」。
		return "", false, nil
	}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) >= 2 && fields[1] == "refs/heads/"+branch {
			return fields[0], true, nil
		}
	}
	return "", true, nil
}

// gitChangedPaths 列出工作区里所有待提交的路径（已跟踪改动 + 未跟踪文件，均为仓库相对路径）。
//
// 排除被忽略的项；冲突条目（未合并）也列出来——它们需要用户先处理，宿主不替用户决定。
func gitChangedPaths(dir string) ([]string, error) {
	out, code, err := gitRun(dir, gitReadArgs("status", "--porcelain", "-z", "--untracked-files=all"), 20000)
	if err != nil {
		return nil, err
	}
	if code != 0 {
		return nil, fmt.Errorf("读取工作区状态失败（git status 退出码 %d）", code)
	}
	paths := []string{}
	seen := map[string]bool{}
	records := strings.Split(out, "\x00")
	for i := 0; i < len(records); i++ {
		rec := records[i]
		if len(rec) < 4 {
			continue
		}
		// porcelain v1：`XY <path>`；重命名 / 复制是 `XY <新路径>` 后跟一条 `<旧路径>`。
		status := rec[:2]
		path := rec[3:]
		if status[0] == 'R' || status[0] == 'C' || status[1] == 'R' || status[1] == 'C' {
			i++ // 跳过旧路径那条记录
		}
		path = strings.TrimSpace(path)
		if path == "" || seen[path] {
			continue
		}
		seen[path] = true
		paths = append(paths, filepath.ToSlash(path))
	}
	return paths, nil
}

// CommitOnly 只提交不推送（宿主受控执行口："提交" 动作）。
func CommitOnly(dir string, message string, paths []string) (*GitRepoExecResult, error) {
	root, err := requireWorkTreeRoot(dir)
	if err != nil {
		return nil, err
	}
	res := &GitRepoExecResult{}
	sha, parent, staged, output, err := gitStageAndCommit(root, message, paths)
	res.Output = output
	if err != nil {
		return res, err
	}
	res.CommittedPaths = staged
	if len(staged) == 0 {
		res.NothingToCommit = true
		res.Success = true
		res.UncommittedPaths = remainingChangedPaths(root, nil)
		return res, nil
	}
	res.Committed = true
	res.CommitSHA = sha
	res.ParentSHA = parent
	res.Success = true
	res.UncommittedPaths = remainingChangedPaths(root, staged)
	return res, nil
}

// remainingChangedPaths 列出提交之后仍然留在工作区的改动（排除本次已提交的路径）。
func remainingChangedPaths(dir string, committed []string) []string {
	done := map[string]bool{}
	for _, p := range committed {
		done[filepath.ToSlash(strings.TrimSpace(p))] = true
	}
	paths, err := gitChangedPaths(dir)
	if err != nil {
		return []string{}
	}
	out := []string{}
	for _, p := range paths {
		if done[p] {
			continue
		}
		out = append(out, p)
	}
	return out
}

// PushTo 只推送到显式目标，不提交（宿主受控执行口："推送" 动作与"只重试推送"）。
func PushTo(dir string, remote string, branch string) (*GitRepoExecResult, error) {
	root, err := requireWorkTreeRoot(dir)
	if err != nil {
		return nil, err
	}
	if err := validatePushTarget(root, remote, branch); err != nil {
		return nil, err
	}
	res := &GitRepoExecResult{Remote: strings.TrimSpace(remote), Branch: strings.TrimSpace(branch), PushAttempted: true}
	ok, output, head, known, err := gitPushTo(root, res.Remote, res.Branch)
	res.PushOutput = output
	res.RemoteHeadSHA = head
	res.RemoteHeadKnown = known
	if err != nil {
		return res, err
	}
	res.PushSucceeded = ok
	res.Success = ok
	res.Output = output
	return res, nil
}

// CommitAndPushTo 提交给定路径并把结果推送到显式远端 / 分支（宿主受控执行口："提交并推送"）。
//
// 提交成功但推送失败时：提交**不回滚**（返回 Committed=true + PushSucceeded=false），
// 前端据此只重试推送、不重复提交。
func CommitAndPushTo(dir string, message string, paths []string, remote string, branch string) (*GitRepoExecResult, error) {
	root, err := requireWorkTreeRoot(dir)
	if err != nil {
		return nil, err
	}
	if err := validatePushTarget(root, remote, branch); err != nil {
		return nil, err
	}
	res := &GitRepoExecResult{Remote: strings.TrimSpace(remote), Branch: strings.TrimSpace(branch)}
	sha, parent, staged, output, err := gitStageAndCommit(root, message, paths)
	res.Output = output
	if err != nil {
		return res, err
	}
	res.CommittedPaths = staged
	if len(staged) > 0 {
		res.Committed = true
		res.CommitSHA = sha
		res.ParentSHA = parent
	}
	res.UncommittedPaths = remainingChangedPaths(root, staged)
	res.PushAttempted = true
	ok, pushOut, head, known, pushErr := gitPushTo(root, res.Remote, res.Branch)
	res.PushOutput = pushOut
	res.RemoteHeadSHA = head
	res.RemoteHeadKnown = known
	if pushErr != nil {
		return res, pushErr
	}
	res.PushSucceeded = ok
	res.Success = ok
	res.Output = strings.TrimSpace(output + "\n" + pushOut)
	return res, nil
}

// RemoteBranchHead 只读核实远端目标分支当前的 SHA（网络中断后决定要不要重推的依据）。
//
// 远端还没有这个分支时返回空串 + nil error；远端不可达时返回错误（前端据此标"待核实"）。
func RemoteBranchHead(dir string, remote string, branch string) (string, error) {
	root, err := requireWorkTreeRoot(dir)
	if err != nil {
		return "", err
	}
	if err := validatePushTarget(root, remote, branch); err != nil {
		return "", err
	}
	sha, known, err := gitRemoteBranchHead(root, remote, branch)
	if err != nil {
		return "", err
	}
	if !known {
		return "", fmt.Errorf("无法核实远端 %s/%s 的状态", remote, branch)
	}
	return sha, nil
}

// CheckExplicitPushTarget 校验显式推送目标（工作树根 / 远端名已配置 / 分支名合法 / 不带 force）。
func CheckExplicitPushTarget(dir, remote, branch string) error {
	root, err := requireWorkTreeRoot(dir)
	if err != nil {
		return err
	}
	return validatePushTarget(root, remote, branch)
}

// ChangedPaths 列出工作区待提交的路径（仓库相对路径，宿主据此构造本次提交范围）。
func ChangedPaths(dir string) ([]string, error) {
	root, err := requireWorkTreeRoot(dir)
	if err != nil {
		return nil, err
	}
	return gitChangedPaths(root)
}
