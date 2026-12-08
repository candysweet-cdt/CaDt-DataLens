package search

import (
	"os/exec"
	"path/filepath"
	"testing"
)

// 通用降权信号：只认 gitignore / 归档命名 / 产物 / 过程文件 / 深路径，
// 不认任何工作区专属目录名（.cadt 只是被前两个信号自然打中）。
func TestSearchPathTierSignals(t *testing.T) {
	cases := []struct {
		name       string
		rel        string
		gitIgnored bool
		want       int
	}{
		{"普通源码", "internal/search/search.go", false, tierSource},
		{"普通文档", "README.md", false, tierSource},
		{"产物目录", "frontend/dist/assets/index.js", false, tierArtifact},
		{"产物后缀", "docs/app.min.js", false, tierArtifact},
		{"过程文件不足以切档", "notes/change.patch", false, tierSource},
		{"归档目录", "backup/2024/notes.md", false, tierArtifact},
		{"日期段", "patches/20261119-025342-4317/a.js", false, tierArtifact},
		{"gitignore 忽略", ".cadt/memory/fact.md", true, tierArchive},
		{"gitignore 计划文档", "docs/unfinished-plans/x.md", true, tierArchive},
		{"深路径不单独切档", "a/b/c/d/e/f/g/x.go", false, tierSource},
		{"忽略 + 备份命名", ".cadt/patches/backup/20261119-025342-4317/003-main.js", true, tierArchive},
		// 工作区里常见但**不该**被降权的名字，防止表越加越宽
		{"old 不是归档词", "src/old/render.ts", false, tierSource},
		{"copy 不是归档词", "src/copy/index.ts", false, tierSource},
		{"mapping 不是产物后缀", "notes.mapping", false, tierSource},
	}
	for _, tc := range cases {
		if got := searchPathTier(tc.rel, tc.gitIgnored); got != tc.want {
			t.Errorf("%s: searchPathTier(%q, %v) = %d, want %d", tc.name, tc.rel, tc.gitIgnored, got, tc.want)
		}
	}
}

// 单个 gitignore 命中就足以进归档档；产物 + 归档命名叠加也不会溢出成别的档。
func TestSearchPathPenaltyWeights(t *testing.T) {
	if got := pathPenalty("src/main.go", false); got != 0 {
		t.Fatalf("clean source penalty = %d, want 0", got)
	}
	if got := pathPenalty(".cadt/memory/fact", true); got != penaltyGitIgnored {
		t.Fatalf("gitignored penalty = %d, want %d", got, penaltyGitIgnored)
	}
	if got := pathPenalty("frontend/dist/app.js", false); got != penaltyArtifact {
		t.Fatalf("artifact penalty = %d, want %d", got, penaltyArtifact)
	}
	if got := pathPenalty("docs/x.patch", false); got != penaltyLowValueExt {
		t.Fatalf("low-value ext penalty = %d, want %d", got, penaltyLowValueExt)
	}
	if got := pathPenalty("CHANGELOG.md", false); got != penaltyDocExt {
		t.Fatalf("doc ext penalty = %d, want %d", got, penaltyDocExt)
	}
	if got := pathPenalty("frontend/index.html", false); got != penaltyOtherExt {
		t.Fatalf("other-text ext penalty = %d, want %d", got, penaltyOtherExt)
	}
	// 深路径惩罚封顶
	if got := pathPenalty("a/b/c/d/e/f/g/h/i/j/k/x.go", false); got != penaltyDeepMax {
		t.Fatalf("deep path penalty = %d, want cap %d", got, penaltyDeepMax)
	}
}

// 同档内文档排在实现代码之后：根目录的大文档不能靠命中多占满首屏。
func TestSearchDocsAfterSource(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "CHANGELOG.md"), "needle\nneedle\nneedle\nneedle\n")
	writeSearchFile(t, filepath.Join(dir, "src", "a.ts"), "needle\n")

	res, err := (&Searcher{}).SearchWorkspace(dir, "needle", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Hits) != 5 {
		t.Fatalf("expected 5 hits, got %d: %+v", len(res.Hits), res.Hits)
	}
	if res.Hits[0].Name != "a.ts" {
		t.Fatalf("source hit expected first, got %+v", res.Hits)
	}
}

// 内置路径：源码 → 产物 → 归档三档，归档档里的命中仍然存在（降权不是排除）。
func TestSearchArchiveTierLast(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, ".gitignore"), ".cadt/\n")
	writeSearchFile(t, filepath.Join(dir, "src", "main.go"), "needle\n")
	writeSearchFile(t, filepath.Join(dir, "dist", "bundle.js"), "needle\n")
	writeSearchFile(t, filepath.Join(dir, ".cadt", "patches", "backup", "20261119-025342-4317", "003-main.js"), "needle\n")

	res, err := (&Searcher{}).SearchWorkspace(dir, "needle", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Hits) != 3 {
		t.Fatalf("expected 3 hits (source + artifact + archive), got %d: %+v", len(res.Hits), res.Hits)
	}
	want := []string{"main.go", "bundle.js", "003-main.js"}
	for i, name := range want {
		if res.Hits[i].Name != name {
			t.Fatalf("hit %d = %q, want %q (all: %+v)", i, res.Hits[i].Name, name, res.Hits)
		}
	}
	if res.ArtifactSkipped {
		t.Fatalf("all tiers ran, ArtifactSkipped must stay false")
	}
}

// 文件名兜底命中也要跟着档位走：归档目录里的精确文件名命中不能压过源码内容命中。
func TestSearchNameOnlyStaysInTier(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, ".gitignore"), ".cadt/\n")
	writeSearchFile(t, filepath.Join(dir, ".cadt", "plan", "needle.md"), "nothing here\n")
	writeSearchFile(t, filepath.Join(dir, "src", "main.go"), "see needle.md here\n")

	res, err := (&Searcher{}).SearchWorkspace(dir, "needle.md", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Hits) != 2 {
		t.Fatalf("expected 2 hits, got %d: %+v", len(res.Hits), res.Hits)
	}
	if res.Hits[0].Name != "main.go" || res.Hits[0].NameOnly {
		t.Fatalf("content hit expected first, got %+v", res.Hits[0])
	}
	if res.Hits[1].Name != "needle.md" || !res.Hits[1].NameOnly || !res.Hits[1].nameExact {
		t.Fatalf("archived exact-name hit expected last, got %+v", res.Hits[1])
	}
}

// .gitignore 的 ! 取反同样作用于打分：被重新包含的路径回到源码档。
func TestSearchGitIgnoreNegateStaysSource(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, ".gitignore"), ".cadt/\n!.cadt/keep.md\n")
	writeSearchFile(t, filepath.Join(dir, ".cadt", "keep.md"), "needle\n")
	writeSearchFile(t, filepath.Join(dir, ".cadt", "drop.md"), "needle\n")

	res, err := (&Searcher{}).SearchWorkspace(dir, "needle", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Hits) != 2 {
		t.Fatalf("expected 2 hits, got %d: %+v", len(res.Hits), res.Hits)
	}
	if res.Hits[0].Name != "keep.md" {
		t.Fatalf("re-included file should stay in source tier, got %+v", res.Hits)
	}
}

// rg 路径：三条扫描与内置路径同一套档位口径（没装 rg 时跳过）。
func TestSearchRgArchiveTierLast(t *testing.T) {
	if _, err := exec.LookPath("rg"); err != nil {
		t.Skip("未安装 ripgrep，跳过 rg 路径")
	}
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, ".gitignore"), ".cadt/\n")
	writeSearchFile(t, filepath.Join(dir, "src", "main.go"), "needle\n")
	writeSearchFile(t, filepath.Join(dir, "dist", "bundle.js"), "needle\n")
	writeSearchFile(t, filepath.Join(dir, ".cadt", "patches", "backup", "20261119-025342-4317", "003-main.js"), "needle\n")

	res, err := (&Searcher{}).SearchWorkspace(dir, "needle", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Hits) != 3 {
		t.Fatalf("expected 3 rg hits, got %d: %+v", len(res.Hits), res.Hits)
	}
	want := []string{"main.go", "bundle.js", "003-main.js"}
	for i, name := range want {
		if res.Hits[i].Name != name {
			t.Fatalf("rg hit %d = %q, want %q (all: %+v)", i, res.Hits[i].Name, name, res.Hits)
		}
	}
}
