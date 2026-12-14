package gitinfo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// parseRepoProbe 按行取值、不按退出码一刀切（实测口径，见函数注释）。
func TestParseRepoProbe(t *testing.T) {
	cases := []struct {
		name          string
		out           string
		code          int
		root, branch  string
		notInWorkTree bool
	}{
		{name: "正常仓库", out: "true\nC:/repo\nmain\n", code: 0, root: "C:/repo", branch: "main"},
		{name: "游离 HEAD：分支显示为 HEAD", out: "true\nC:/repo\nHEAD\n", code: 0, root: "C:/repo", branch: "HEAD"},
		// 一次提交都没有：--abbrev-ref HEAD 先打印 HEAD 再以 128 退出。旧口径此时分支留空。
		{name: "没有任何提交：仓库根照取，分支留空", out: "true\nC:/repo\nHEAD\n", code: 128, root: "C:/repo", branch: ""},
		{name: "不在仓库里：什么都没打印", out: "", code: 128, notInWorkTree: true},
		{name: "裸仓库 / .git 目录本身", out: "false\n", code: 128, notInWorkTree: true},
		{name: "行尾带 CR 也不影响", out: "true\nC:/repo\r\nmain\r\n", code: 0, root: "C:/repo", branch: "main"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			root, branch, reason := parseRepoProbe(c.out, c.code)
			if c.notInWorkTree {
				if reason != "不在 git 仓库内" {
					t.Fatalf("reason = %q，期望 不在 git 仓库内", reason)
				}
				return
			}
			if reason != "" || root != c.root || branch != c.branch {
				t.Fatalf("parseRepoProbe = (%q, %q, %q)，期望 (%q, %q, \"\")", root, branch, reason, c.root, c.branch)
			}
		})
	}
}

func TestIsRenameScore(t *testing.T) {
	for _, ok := range []string{"R100", "C75", "C075", "R1"} {
		if !isRenameScore(ok) {
			t.Fatalf("%q 应被认成相似度字段", ok)
		}
	}
	for _, no := range []string{"", "R", "X100", "R1000", "renamed", "R10a", "R 10"} {
		if isRenameScore(no) {
			t.Fatalf("%q 不该被认成相似度字段", no)
		}
	}
}

// v2 的 '.' 对应 v1 的空格；其余字母两版一致——同一仓库状态下两套解析必须给出同一个角标状态。
func TestBadgeStateV1V2Equivalent(t *testing.T) {
	letters := []byte{' ', '.', 'M', 'T', 'A', 'D', 'R', 'C', 'U'}
	fold := func(b byte) byte {
		if b == '.' {
			return ' '
		}
		return b
	}
	for _, x := range letters {
		for _, y := range letters {
			want := gitBadgeState(fold(x), fold(y))
			if got := badgeStateV2(string([]byte{x, y})); got != want {
				t.Fatalf("badgeStateV2(%c%c) = %q，v1 口径是 %q", x, y, got, want)
			}
		}
	}
}

func TestParsePorcelainV2(t *testing.T) {
	raw := strings.Join([]string{
		"# branch.oid 0123abcd",
		"# branch.head main",
		"# branch.upstream origin/main",
		"1 .M N... 100644 100644 100644 hH hI src/a b.txt", // 路径带空格
		"1 M. N... 100644 100644 100644 hH hI staged.txt",
		"1 .D N... 100644 100644 100644 hH hI gone.txt",
		// 改名（新版 git：路径前多一个独立的相似度字段）；后随一个 NUL 字段是原路径
		"2 R. N... 100644 100644 100644 hH hI R100 renamed new.txt",
		"old name.txt",
		// 未合并
		"u UU N... 100644 100644 100644 100644 h1 h2 h3 keep this.txt",
		"? untracked file.txt",
		"! ignored.log", // 没要 --ignored 时不会出现；出现了也不该被当成条目
		"",              // 结尾的 NUL 产生空段
	}, "\x00") + "\x00"
	head, entries := parsePorcelainV2(raw, "R")
	if head != "0123abcd" {
		t.Fatalf("head = %q", head)
	}
	want := []GitFileState{
		{Path: "R/src/a b.txt", State: "modified"},
		{Path: "R/staged.txt", State: "modified"},
		{Path: "R/gone.txt", State: "deleted"},
		{Path: "R/renamed new.txt", State: "renamed"},
		{Path: "R/keep this.txt", State: "conflict"},
		{Path: "R/untracked file.txt", State: "untracked"},
	}
	if !reflect.DeepEqual(entries, want) {
		t.Fatalf("条目 = %#v\n期望 %#v", entries, want)
	}
}

// 旧版 git 的改名记录没有相似度字段，路径直接接在表头后面。
func TestParsePorcelainV2RenameWithoutScore(t *testing.T) {
	raw := strings.Join([]string{
		"2 R. N... 100644 100644 100644 hH hI renamed new.txt",
		"old name.txt",
		"2 R. N... 100644 100644 100644 hH hI plain.txt",
		"old.txt",
	}, "\x00") + "\x00"
	_, entries := parsePorcelainV2(raw, "R")
	want := []GitFileState{
		{Path: "R/renamed new.txt", State: "renamed"},
		{Path: "R/plain.txt", State: "renamed"},
	}
	if !reflect.DeepEqual(entries, want) {
		t.Fatalf("条目 = %#v，期望 %#v", entries, want)
	}
}

func TestParseIgnoredList(t *testing.T) {
	got := parseIgnoredList("build/\x00.cadt/\x00sub/trace.log\x00\x00", "R")
	want := []GitFileState{
		{Path: "R/build", State: "ignored"},
		{Path: "R/.cadt", State: "ignored"},
		{Path: "R/sub/trace.log", State: "ignored"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("忽略项 = %#v，期望 %#v", got, want)
	}
}

func TestParseIgnoredListLimited(t *testing.T) {
	got, total := parseIgnoredListLimited("build/\x00.cadt/\x00sub/trace.log\x00", "R", 2)
	if total != 3 || len(got) != 2 {
		t.Fatalf("total = %d, len = %d，期望 3 / 2", total, len(got))
	}
	if got[0].Path != "R/build" || got[1].Path != "R/.cadt" {
		t.Fatalf("截断后保留的应是前两条：%#v", got)
	}
}

// 条目上限：超出上限的不进 entries，但总数仍是完整的；未跟踪与已跟踪分别限额。
func TestParsePorcelainV2WithLimits(t *testing.T) {
	raw := strings.Join([]string{
		"# branch.oid abc123",
		"1 .M N... 100644 100644 100644 hH hI c1.txt",
		"1 .M N... 100644 100644 100644 hH hI c2.txt",
		"1 .M N... 100644 100644 100644 hH hI c3.txt",
		"? u1.txt",
		"? u2.txt",
		"? u3.txt",
		"? u4.txt",
		"! ignored.log",
		"",
	}, "\x00") + "\x00"
	head, entries, changesTotal, untrackedTotal, truncated := parsePorcelainV2WithLimits(raw, "R", 2, 1)
	if head != "abc123" || changesTotal != 3 || untrackedTotal != 4 || !truncated {
		t.Fatalf("head=%q changes=%d untracked=%d truncated=%v", head, changesTotal, untrackedTotal, truncated)
	}
	want := []GitFileState{
		{Path: "R/c1.txt", State: "modified"},
		{Path: "R/c2.txt", State: "modified"},
		{Path: "R/u1.txt", State: "untracked"},
	}
	if !reflect.DeepEqual(entries, want) {
		t.Fatalf("条目 = %#v\n期望 %#v", entries, want)
	}

	// 上限为 0 / 足够大时不截断（parsePorcelainV2 走这条）
	head, entries, changesTotal, untrackedTotal, truncated = parsePorcelainV2WithLimits(raw, "R", 0, 0)
	if truncated || len(entries) != 7 || changesTotal != 3 || untrackedTotal != 4 || head != "abc123" {
		t.Fatalf("不限流时结果不对：len=%d changes=%d untracked=%d truncated=%v", len(entries), changesTotal, untrackedTotal, truncated)
	}
	if _, entries := parsePorcelainV2(raw, "R"); len(entries) != 7 {
		t.Fatalf("parsePorcelainV2 必须保持不限流语义，实际 %d 条", len(entries))
	}
}

func TestStatusRev(t *testing.T) {
	base := func() *GitTreeStatus {
		return &GitTreeStatus{Available: true, Root: "r", Branch: "b", Head: "h", Entries: []GitFileState{{Path: "a", State: "modified"}}}
	}
	if statusRev(base()) != statusRev(base()) {
		t.Fatal("同一份内容两次计算的指纹必须稳定")
	}
	mutate := map[string]func(st *GitTreeStatus){
		"根变了":       func(st *GitTreeStatus) { st.Root = "r2" },
		"分支变了":      func(st *GitTreeStatus) { st.Branch = "b2" },
		"HEAD 变了":   func(st *GitTreeStatus) { st.Head = "h2" },
		"条目状态变了":    func(st *GitTreeStatus) { st.Entries[0].State = "deleted" },
		"条目路径变了":    func(st *GitTreeStatus) { st.Entries[0].Path = "a2" },
		"多了一个条目":    func(st *GitTreeStatus) { st.Entries = append(st.Entries, GitFileState{Path: "c", State: "untracked"}) },
		"路径相同只差分隔符": func(st *GitTreeStatus) { st.Entries[0].Path = "a\\" },
		"总数变了":      func(st *GitTreeStatus) { st.ChangesTotal = 9999 },
		"截断标记变了":    func(st *GitTreeStatus) { st.Truncated = true },
	}
	// 无关字段不进指纹：过期标记不该让「内容没变」的结果看起来变了
	for name, change := range mutate {
		st := base()
		change(st)
		if statusRev(st) == statusRev(base()) {
			t.Fatalf("%s 之后指纹没变", name)
		}
	}
	plain := base()
	stale := base()
	stale.Stale = true
	if statusRev(stale) != statusRev(plain) {
		t.Fatal("Stale 不参与内容指纹")
	}
}

// legacyStatus 是改造前的 StatusFor 口径（v1 --ignored + ls-files --others），留作对账基准。
func legacyStatus(t *testing.T, dir string) *GitTreeStatus {
	t.Helper()
	status := &GitTreeStatus{Entries: []GitFileState{}, Root: dir}
	raw, code, err := gitRun(dir, []string{"status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored"}, 10000)
	if err != nil || code != 0 {
		t.Fatalf("旧口径 status 失败：code=%d err=%v", code, err)
	}
	parts := strings.Split(raw, "\x00")
	for i := 0; i < len(parts); i++ {
		part := parts[i]
		if len(part) < 4 {
			continue
		}
		x, y := part[0], part[1]
		path := part[3:]
		if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			i++
		}
		if x == '?' || y == '?' {
			continue
		}
		status.Entries = append(status.Entries, GitFileState{
			Path:  filepath.ToSlash(filepath.Join(status.Root, filepath.FromSlash(strings.TrimSuffix(path, "/")))),
			State: gitBadgeState(x, y),
		})
	}
	out, code, err := gitRun(dir, []string{"ls-files", "--others", "--exclude-standard", "-z"}, 10000)
	if err != nil || code != 0 {
		t.Fatalf("旧口径 ls-files 失败：code=%d err=%v", code, err)
	}
	for _, p := range strings.Split(out, "\x00") {
		if p == "" {
			continue
		}
		status.Entries = append(status.Entries, GitFileState{
			Path:  filepath.ToSlash(filepath.Join(status.Root, filepath.FromSlash(p))),
			State: "untracked",
		})
	}
	return status
}

func statusEntryMap(st *GitTreeStatus) map[string]string {
	m := map[string]string{}
	for _, e := range st.Entries {
		m[filepath.ToSlash(e.Path)] = e.State
	}
	return m
}

// 新口径（3 次调用）与改造前（5 次调用）在同一份工作区上逐项对账：已跟踪变更与未跟踪
// 文件必须完全一致；忽略项只允许是旧口径的超集（多出来的只能是旧口径折叠掉的目录内部文件与空目录）。
func TestStatusForMatchesLegacyPipeline(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过状态集成测试")
	}
	dir := t.TempDir()
	write := func(rel, content string) {
		t.Helper()
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	g := func(args ...string) { t.Helper(); gitTestCmd(t, dir, args...) }
	g("init")
	g("symbolic-ref", "HEAD", "refs/heads/main")
	g("config", "user.email", "test@example.com")
	g("config", "user.name", "Test")
	g("config", "core.autocrlf", "false")
	g("config", "commit.gpgsign", "false")
	write(".gitignore", "build/\nnode_modules/\n*.log\n")
	for name, content := range map[string]string{
		"keep.txt": "same\n", "renamed-old.txt": "same\n", "deleted.txt": "same\n",
		"sp ace.txt": "same\n", "ünïcode.txt": "same\n", "bin.dat": "\x00\x01\x02\xff\xfe",
	} {
		write(name, content)
	}
	write("sub/a.txt", "a\n")
	write("sub/deep/b.txt", "b\n")
	g("add", "-A")
	g("commit", "-q", "-m", "init")

	// 全部状态组合：暂存新增 / 暂存改名（新名带空格）/ 未暂存删除 / 未暂存修改 /
	// 暂存后又改 / 各类未跟踪 / 各类忽略
	write("added.txt", "staged\n")
	g("add", "added.txt")
	g("mv", "renamed-old.txt", "renamed new.txt")
	if err := os.Remove(filepath.Join(dir, "deleted.txt")); err != nil {
		t.Fatal(err)
	}
	write("sub/a.txt", "modified\n")
	write("sub/deep/b.txt", "staged\n")
	g("add", "sub/deep/b.txt")
	write("sub/deep/b.txt", "staged + unstaged\n")
	write("untracked/a.txt", "u\n")
	write("untracked/nested/deep/b.txt", "u\n")
	write("loose untracked.txt", "u\n")
	write("onlyignored/x.log", "x\n") // 目录本身没被规则命中，里面只有被忽略文件
	write("build/out.o", "x\n")
	write("node_modules/pkga/index.js", "x\n")
	write("sub/trace.log", "x\n") // 已跟踪目录里的被忽略文件
	write(".git/info/exclude", "excluded-by-info/\n")
	write("excluded-by-info/z.txt", "z\n")

	got, err := StatusFor(dir)
	if err != nil {
		t.Fatal(err)
	}
	legacy := legacyStatus(t, dir)
	if !got.Available || got.Branch != "main" {
		t.Fatalf("仓库应可用且在 main：%#v", got)
	}
	if !strings.EqualFold(filepath.ToSlash(got.Root), filepath.ToSlash(dir)) {
		t.Fatalf("仓库根 = %q，期望 %q", got.Root, dir)
	}
	if len(got.Head) != 40 || got.Stale || got.IgnoredMissing || got.Rev == "" {
		t.Fatalf("HEAD / 过期标记 / 指纹不对：%#v", got)
	}
	gotMap, legacyMap := statusEntryMap(got), statusEntryMap(legacy)
	for path, state := range gotMap {
		if state == "ignored" {
			continue
		}
		if legacyMap[path] != state {
			t.Fatalf("条目 %q 新口径 = %q，旧口径 = %q", path, state, legacyMap[path])
		}
	}
	for path, state := range legacyMap {
		if state == "ignored" {
			continue
		}
		if gotMap[path] != state {
			t.Fatalf("条目 %q 旧口径 = %q，新口径缺失或不同：%q", path, state, gotMap[path])
		}
	}
	// 样本自检：对账用的组合都得出现在结果里，否则上面的循环是空转
	abs := func(rel string) string { return filepath.ToSlash(filepath.Join(dir, filepath.FromSlash(rel))) }
	for path, want := range map[string]string{
		abs("added.txt"): "added", abs("renamed new.txt"): "renamed", abs("deleted.txt"): "deleted",
		abs("sub/a.txt"): "modified", abs("sub/deep/b.txt"): "modified",
		abs("untracked/nested/deep/b.txt"): "untracked", abs("loose untracked.txt"): "untracked",
	} {
		if gotMap[path] != want {
			t.Fatalf("条目 %q = %q，期望 %q", path, gotMap[path], want)
		}
	}
	if _, ok := gotMap[abs("sp ace.txt")]; ok {
		t.Fatalf("已跟踪且未改动的文件不该出现在条目里：%v", gotMap[abs("sp ace.txt")])
	}
	ignoredLegacy, ignoredGot := map[string]bool{}, map[string]bool{}
	for path, state := range legacyMap {
		if state == "ignored" {
			ignoredLegacy[path] = true
		}
	}
	for path, state := range gotMap {
		if state == "ignored" {
			ignoredGot[path] = true
		}
	}
	for path := range ignoredLegacy {
		if !ignoredGot[path] {
			t.Fatalf("旧口径灰显的 %q 在新口径里丢了", path)
		}
	}
	if !ignoredGot[abs("build")] || !ignoredGot[abs("node_modules")] || !ignoredGot[abs("sub/trace.log")] || !ignoredGot[abs("excluded-by-info")] {
		t.Fatalf("忽略项不全：%v", ignoredGot)
	}
	for path := range ignoredGot {
		if strings.Contains(path, "/build/") || strings.Contains(path, "/node_modules/") {
			t.Fatalf("被忽略目录必须保持折叠，不展开内部文件：%q", path)
		}
	}

	// 工作区是仓库子目录时结果相同（status 的路径口径是仓库根相对，与 cwd 无关）
	sub, err := StatusFor(filepath.Join(dir, "sub"))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(statusEntryMap(sub), gotMap) || sub.Head != got.Head || sub.Branch != got.Branch {
		t.Fatalf("从子目录查询的结果应与从仓库根查询一致")
	}
}

// 一次提交都没有的新仓库：可用、分支留空（旧口径）、HEAD 为 (initial)、未跟踪文件照常列出。
func TestStatusForUnbornHead(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过状态集成测试")
	}
	dir := t.TempDir()
	gitTestCmd(t, dir, "init")
	if err := os.WriteFile(filepath.Join(dir, "new.txt"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, err := StatusFor(dir)
	if err != nil {
		t.Fatal(err)
	}
	m := statusEntryMap(st)
	if !st.Available || st.Branch != "" || st.Head != unbornHead || st.Stale {
		t.Fatalf("新仓库状态不对：%#v", st)
	}
	if m[filepath.ToSlash(filepath.Join(dir, "new.txt"))] != "untracked" {
		t.Fatalf("未跟踪文件缺失：%v", m)
	}
	if missing, _ := StatusFor(filepath.Join(dir, "missing")); missing.Available || missing.Reason == "" {
		t.Fatalf("目录不存在应给出原因且不可用：%#v", missing)
	}
}

// 未跟踪文件超过上限时：entries 截断到上限，但 UntrackedTotal 仍是精确总数、Truncated 为真。
func TestStatusForTruncatesUntrackedList(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过状态集成测试")
	}
	dir := t.TempDir()
	gitTestCmd(t, dir, "init")
	const total = maxStatusUntracked + 5
	for i := 0; i < total; i++ {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("u-%04d.txt", i)), []byte("x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	st, err := StatusFor(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Available || !st.Truncated || st.ChangesTotal != 0 || st.UntrackedTotal != total {
		t.Fatalf("截断元数据不对：available=%v truncated=%v changes=%d untracked=%d",
			st.Available, st.Truncated, st.ChangesTotal, st.UntrackedTotal)
	}
	untracked := 0
	for _, e := range st.Entries {
		if e.State == "untracked" {
			untracked++
		}
	}
	if untracked != maxStatusUntracked {
		t.Fatalf("未跟踪条目 = %d，期望截断到 %d", untracked, maxStatusUntracked)
	}
}

// 后台状态查询不许写回 .git/index：默认的 git status 会顺手刷新索引并持有 index.lock，
// 与用户同时跑的 add / commit 相撞。对照组用不带该选项的 status，证明这个断言测得到写入。
func TestStatusForDoesNotWriteIndex(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过状态集成测试")
	}
	dir := t.TempDir()
	gitTestCmd(t, dir, "init")
	gitTestCmd(t, dir, "config", "user.email", "test@example.com")
	gitTestCmd(t, dir, "config", "user.name", "Test")
	gitTestCmd(t, dir, "config", "core.autocrlf", "false")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitTestCmd(t, dir, "add", "a.txt")
	gitTestCmd(t, dir, "commit", "-m", "init")
	index := filepath.Join(dir, ".git", "index")
	touch := func() {
		t.Helper()
		future := time.Now().Add(3 * time.Second)
		if err := os.Chtimes(filepath.Join(dir, "a.txt"), future, future); err != nil {
			t.Fatal(err)
		}
	}
	mtime := func() int64 {
		t.Helper()
		fi, err := os.Stat(index)
		if err != nil {
			t.Fatal(err)
		}
		return fi.ModTime().UnixNano()
	}

	touch()
	before := mtime()
	if _, err := StatusFor(dir); err != nil {
		t.Fatal(err)
	}
	if after := mtime(); after != before {
		t.Fatalf("StatusFor 写回了 .git/index（%d → %d）", before, after)
	}
	// 对照：不带 --no-optional-locks 的 status 会刷新索引并写回
	touch()
	before = mtime()
	if _, _, err := gitRun(dir, []string{"status", "--porcelain=v1"}, 10000); err != nil {
		t.Fatal(err)
	}
	if after := mtime(); after == before {
		t.Skip("对照组没有写回 index（本机 git 配置禁用了索引刷新），无法验证断言")
	}
}
