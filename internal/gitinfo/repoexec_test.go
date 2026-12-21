package gitinfo

// repoexec_test.go：宿主受控执行口的表驱动测试。
//
// 全程只用 t.TempDir() 里的临时工作树 + **本地 bare 远端**，绝不连真实远端、
// 不碰开发仓库。断言重点：
//   · 推送目标必须显式：远端 / 分支缺失一律拒绝，**不回落到上游**；
//   · 不做 force 推送（非快进被拒时提交保留、推送失败）；
//   · 没纳入本次提交的其它改动如实带出来；
//   · 远端状态可核实（用于「网络中断后先核实再决定重试」）。

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// repoFixture 是一个临时工作树 + 它的本地 bare 远端。
type repoFixture struct {
	work string
	bare string
}

func newRepoFixture(t *testing.T, name string) repoFixture {
	t.Helper()
	base := t.TempDir()
	bare := filepath.Join(base, name+".git")
	work := filepath.Join(base, name)
	if err := os.MkdirAll(bare, 0o755); err != nil {
		t.Fatal(err)
	}
	gitTestCmd(t, bare, "init", "--bare", "-b", "main")
	gitTestCmd(t, base, "clone", bare, work)
	gitTestCmd(t, work, "config", "user.email", "test@example.invalid")
	gitTestCmd(t, work, "config", "user.name", "CaDt Test")
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitTestCmd(t, work, "add", "a.txt")
	gitTestCmd(t, work, "commit", "-m", "init")
	gitTestCmd(t, work, "push", "-u", "origin", "main")
	return repoFixture{work: work, bare: bare}
}

func (f repoFixture) write(t *testing.T, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.work, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f repoFixture) head(t *testing.T) string {
	t.Helper()
	return strings.TrimSpace(gitTestCmd(t, f.work, "rev-parse", "HEAD"))
}

func (f repoFixture) remoteHead(t *testing.T, branch string) string {
	t.Helper()
	return strings.TrimSpace(gitTestCmd(t, f.bare, "rev-parse", branch))
}

func (f repoFixture) count(t *testing.T) int {
	t.Helper()
	out := strings.TrimSpace(gitTestCmd(t, f.work, "rev-list", "--count", "HEAD"))
	n := 0
	for _, ch := range out {
		if ch < '0' || ch > '9' {
			t.Fatalf("rev-list --count 返回异常：%q", out)
		}
		n = n*10 + int(ch-'0')
	}
	return n
}

func requireGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过宿主受控执行测试")
	}
}

func TestCommitAndPushToExplicitTarget(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	f.write(t, "b.txt", "b\n")

	res, err := CommitAndPushTo(f.work, "feat: 新增 b", []string{"b.txt"}, "origin", "main")
	if err != nil {
		t.Fatalf("提交并推送失败：%v", err)
	}
	if !res.Success || !res.Committed || !res.PushSucceeded {
		t.Fatalf("回执不对：%#v", res)
	}
	if res.CommitSHA == "" || res.CommitSHA != f.head(t) {
		t.Fatalf("提交 SHA 不对：%q vs %q", res.CommitSHA, f.head(t))
	}
	if res.Remote != "origin" || res.Branch != "main" {
		t.Fatalf("推送目标没如实回报：%#v", res)
	}
	if !res.RemoteHeadKnown || res.RemoteHeadSHA != f.head(t) {
		t.Fatalf("远端状态没核实到：%#v", res)
	}
	if f.remoteHead(t, "main") != f.head(t) {
		t.Fatalf("远端分支没有前进")
	}
	if len(res.CommittedPaths) != 1 || res.CommittedPaths[0] != "b.txt" {
		t.Fatalf("提交路径不对：%v", res.CommittedPaths)
	}
}

func TestCommitAndPushToRejectsInvalidTarget(t *testing.T) {
	requireGit(t)
	cases := []struct {
		name   string
		remote string
		branch string
	}{
		{"远端为空", "", "main"},
		{"分支为空", "origin", ""},
		{"远端未配置", "nosuch", "main"},
		{"分支名非法", "origin", "bad..name"},
		{"分支名以横线开头", "origin", "-main"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newRepoFixture(t, "web")
			f.write(t, "b.txt", "b\n")
			before := f.head(t)
			res, err := CommitAndPushTo(f.work, "feat: 新增 b", []string{"b.txt"}, tc.remote, tc.branch)
			if err == nil {
				t.Fatalf("目标非法时必须拒绝，却成功了：%#v", res)
			}
			if !errors.Is(err, ErrInvalidPushTarget) {
				t.Fatalf("错误类型不对：%v", err)
			}
			if f.head(t) != before {
				t.Fatalf("目标非法时不得产生提交")
			}
			if f.remoteHead(t, "main") != before {
				t.Fatalf("目标非法时不得推送")
			}
		})
	}
}

// 上游存在也不许回落：GitPushFor 那种「没有上游就 push -u origin」的行为在这里必须没有。
func TestCommitAndPushToNeverFallsBackToUpstream(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	f.write(t, "b.txt", "b\n")
	before := f.head(t)
	if strings.TrimSpace(gitTestCmd(t, f.work, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")) != "origin/main" {
		t.Fatalf("前置条件不成立：仓库应当有上游 origin/main")
	}
	if _, err := CommitAndPushTo(f.work, "feat: 新增 b", []string{"b.txt"}, "", ""); err == nil {
		t.Fatalf("目标为空时必须拒绝（不得回落到上游）")
	}
	if f.head(t) != before {
		t.Fatalf("被拒后不得留下提交")
	}
}

func TestCommitOnlyRejectsEmptyPathList(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	f.write(t, "b.txt", "b\n")
	before := f.head(t)
	res, err := CommitOnly(f.work, "feat: 新增 b", nil)
	if err == nil {
		t.Fatalf("路径列表为空时必须拒绝：%#v", res)
	}
	if !errors.Is(err, ErrInvalidCommitScope) {
		t.Fatalf("错误类型不对：%v", err)
	}
	if f.head(t) != before {
		t.Fatalf("被拒后不得留下提交")
	}
}

func TestCommitOnlyRejectsEmptyMessage(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	f.write(t, "b.txt", "b\n")
	if _, err := CommitOnly(f.work, "   ", []string{"b.txt"}); err == nil {
		t.Fatalf("提交信息为空时必须拒绝")
	}
}

// 没纳入本次提交的其它改动要如实带出来（不许偷偷全量提交）。
func TestCommitAndPushToReportsUncommittedPaths(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	f.write(t, "b.txt", "b\n")
	f.write(t, "c.txt", "c\n")

	res, err := CommitAndPushTo(f.work, "feat: 只提交 b", []string{"b.txt"}, "origin", "main")
	if err != nil {
		t.Fatalf("提交并推送失败：%v", err)
	}
	if len(res.CommittedPaths) != 1 || res.CommittedPaths[0] != "b.txt" {
		t.Fatalf("只应提交 b.txt：%v", res.CommittedPaths)
	}
	found := false
	for _, p := range res.UncommittedPaths {
		if p == "c.txt" {
			found = true
		}
	}
	if !found {
		t.Fatalf("未纳入本次提交的改动必须如实带出：%v", res.UncommittedPaths)
	}
	// c.txt 不得被带进这次提交。
	names := strings.TrimSpace(gitTestCmd(t, f.work, "show", "--name-only", "--format=", "HEAD"))
	if strings.Contains(names, "c.txt") {
		t.Fatalf("c.txt 不该被这次提交带上：%s", names)
	}
}

// 非快进时推送必须失败（不做 force），并且**已产生的提交要保留**。
func TestPushToRejectsNonFastForward(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	// 远端先多一个提交，本地再提交 —— 推送就是非快进。
	f.write(t, "remote.txt", "remote\n")
	gitTestCmd(t, f.work, "add", "remote.txt")
	gitTestCmd(t, f.work, "commit", "-m", "remote ahead")
	gitTestCmd(t, f.work, "push", "origin", "main")

	gitTestCmd(t, f.work, "reset", "--hard", "HEAD~1")
	f.write(t, "local.txt", "local\n")
	gitTestCmd(t, f.work, "add", "local.txt")
	gitTestCmd(t, f.work, "commit", "-m", "local diverged")

	before := f.head(t)
	res, err := PushTo(f.work, "origin", "main")
	if err != nil {
		t.Fatalf("推送失败应当以回执表达，而不是错误：%v", err)
	}
	if res.Success || res.PushSucceeded {
		t.Fatalf("非快进推送必须失败（不许 force）：%#v", res)
	}
	if f.head(t) != before {
		t.Fatalf("推送失败不得改动本地提交")
	}
	if f.remoteHead(t, "main") == before {
		t.Fatalf("远端不得被非快进推送改写")
	}
}

func TestRemoteBranchHead(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	sha, err := RemoteBranchHead(f.work, "origin", "main")
	if err != nil {
		t.Fatalf("核实远端失败：%v", err)
	}
	if sha != f.remoteHead(t, "main") {
		t.Fatalf("远端 SHA 不对：%q vs %q", sha, f.remoteHead(t, "main"))
	}
	// 远端还没有这个分支：空串 + 不报错（不是「读不到」）。
	sha, err = RemoteBranchHead(f.work, "origin", "feature/new")
	if err != nil {
		t.Fatalf("远端没有该分支不应报错：%v", err)
	}
	if sha != "" {
		t.Fatalf("远端没有该分支时 SHA 应为空：%q", sha)
	}
	// 目标非法仍然拒绝。
	if _, err := RemoteBranchHead(f.work, "", "main"); !errors.Is(err, ErrInvalidPushTarget) {
		t.Fatalf("远端为空时必须拒绝：%v", err)
	}
}

func TestChangedPaths(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	f.write(t, "b.txt", "b\n")
	if err := os.MkdirAll(filepath.Join(f.work, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	f.write(t, "sub/c.txt", "c\n")

	paths, err := ChangedPaths(f.work)
	if err != nil {
		t.Fatalf("读取改动路径失败：%v", err)
	}
	set := map[string]bool{}
	for _, p := range paths {
		set[p] = true
	}
	if !set["b.txt"] || !set["sub/c.txt"] {
		t.Fatalf("改动路径不对：%v", paths)
	}
	for _, p := range paths {
		if filepath.IsAbs(p) {
			t.Fatalf("改动路径必须是仓库相对路径：%q", p)
		}
	}
}

// 工作树顶层的约束：子目录必须被拒（提交 / 推送都以整个工作树为单位）。
func TestRequiresWorkTreeRoot(t *testing.T) {
	requireGit(t)
	f := newRepoFixture(t, "web")
	if err := os.MkdirAll(filepath.Join(f.work, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	f.write(t, "sub/c.txt", "c\n")
	sub := filepath.Join(f.work, "sub")
	if _, err := CommitOnly(sub, "feat: 子目录", []string{"c.txt"}); err == nil {
		t.Fatalf("子目录必须被拒（工作树顶层才是操作范围）")
	}
	if _, err := PushTo(sub, "origin", "main"); err == nil {
		t.Fatalf("子目录必须被拒")
	}
	if _, err := ChangedPaths(sub); err == nil {
		t.Fatalf("子目录必须被拒")
	}
}
