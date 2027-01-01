// Discovery shares the same traversal and excerpt boundaries as manual citations.
// Use standalone temporary projects, never the working checkout.
package fileio

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMapDiscovery(t *testing.T) {
	root := t.TempDir()
	for _, p := range []string{"src/context-compact.ts", "src/context-compact.test.ts", ".cadt/context.ts", "secrets/compact.ts", "dist/compact.ts", "src/.env.ts", "src/key.json"} {
		path := filepath.Join(root, p)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(strings.Repeat("// filler\r\n", 60)+"// 上下文压缩，回执丢失时回读\r\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	r := MapRequest{Text: "创建一张上下文压缩的图，回执丢失怎么办", Alias: "main"}
	value, err := MapDiscover(context.Background(), root, r)
	if err != nil {
		t.Fatal(err)
	}
	data := value.(map[string]any)
	hits := data["ranges"].([]mapHit)
	if len(hits) != 2 || len(data["files"].([]string)) != 2 {
		t.Fatal(data)
	}
	for _, h := range hits {
		got, err := MapExcerpt(root, MapRequest{Name: h.Path, Start: h.Start, End: h.End})
		if err != nil || !strings.Contains(got.(map[string]any)["text"].(string), "回执丢失") {
			t.Fatalf("%v %v", got, err)
		}
	}
	for _, p := range []string{"../", ".cadt", "dist", "src/../src", "C:/outside"} {
		r.Name = p
		if _, err := MapDiscover(context.Background(), root, r); err == nil {
			t.Fatal(p)
		}
	}
	r.Name = "src"
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := MapDiscover(ctx, root, r); err == nil {
		t.Fatal("cancel ignored")
	}
	r.Alias = "member"
	if _, err := MapDiscover(context.Background(), root, r); err == nil {
		t.Fatal("member scanned")
	}
}

func TestMapLocateMultipleAndScoped(t *testing.T) {
	root := t.TempDir()
	raw := "func commit() {\n  save()\n}"
	before, err := MapLines(raw, MapRequest{Start: 1, End: 3})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"src/new.go", "other/new.go", "secrets/key.go", "dist/dup.go", ".hidden/file.go"} {
		out := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(out), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(out, []byte("\ufeff// moved\r\n"+strings.ReplaceAll(raw, "\n", "\r\n")+"\n"+raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	r := MapRequest{Action: "locate", Alias: "main", Text: "old.go", Start: 1, End: 3, Digest: before.(map[string]any)["digest"].(string)}
	for _, c := range []struct {
		dir   string
		count int
	}{{"", 4}, {"src", 2}, {"../", -1}, {"secrets", -1}} {
		r.Name = c.dir
		value, e := MapDiscover(t.Context(), root, r)
		if c.count < 0 {
			if e == nil {
				t.Fatal(c.dir)
			}
			continue
		}
		if e != nil {
			t.Fatal(e)
		}
		hits := value.(map[string]any)["ranges"].([]mapHit)
		if len(hits) != c.count || hits[0].Start != 2 || hits[1].Start != 5 || hits[1].End != 7 {
			t.Fatal(hits)
		}
	}
	r.Name = ""
	r.End = 129
	if _, err = MapDiscover(t.Context(), root, r); err == nil {
		t.Fatal("unbounded scan")
	}
}

func TestMapMemberSearchLimits(t *testing.T) {
	r := MapRequest{Alias: "api", Action: "discover", Text: "上下文压缩"}
	read := func(name string) (string, error) {
		if name != "src/compact.ts" {
			t.Fatalf("unexpected read: %s", name)
		}
		return "上下文压缩", nil
	}
	list := func(name string) (MapDirectory, error) {
		switch name {
		case "":
			return MapDirectory{Dirs: []string{"src", "../out", ".cadt", "dist"}, Files: []string{"src/private.ts", "key.json"}}, nil
		case "src":
			return MapDirectory{Files: []string{"src/compact.ts", "src/.secret.ts", "sibling.ts"}, Truncated: true}, nil
		default:
			t.Fatalf("unexpected dir: %s", name)
			return MapDirectory{}, nil
		}
	}
	v, err := MapSearchMember(t.Context(), r, list, read)
	if err != nil {
		t.Fatal(err)
	}
	d := v.(map[string]any)
	if d["limited"] != true || len(d["ranges"].([]mapHit)) != 1 {
		t.Fatal(d)
	}
	before, _ := MapLines("上下文压缩", MapRequest{Start: 1, End: 1})
	r.Action, r.Start, r.End, r.Text, r.Digest = "locate", 1, 1, "gone.ts", before.(map[string]any)["digest"].(string)
	v, err = MapSearchMember(t.Context(), r, list, read)
	if err != nil || len(v.(map[string]any)["ranges"].([]mapHit)) != 1 {
		t.Fatal(v, err)
	}
	for _, invalid := range []string{"../", "src/..", "dist", "C:/app"} {
		r.Name = invalid
		if _, e := MapSearchMember(t.Context(), r, list, read); e == nil {
			t.Fatal(invalid)
		}
	}
}

func TestMapDiscoveryCompactEvidence(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"frontend/test/ai/session/ai-session-store.test.ts", "frontend/src/ai/session/ai-compact-flow.ts", "frontend/src/ai/session/ai-session-disk.ts", "internal/sessionstore/service.go", "frontend/src/core/conversation/conversation-scroll.ts"} {
		raw, err := os.ReadFile(filepath.Join("../..", name))
		if err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(root, name)
		if err = os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(p, raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	v, err := MapDiscover(context.Background(), root, MapRequest{Alias: "main", Text: "创建一张上下文压缩的 .dlmap，解释何时提交、回执丢失如何回读确认、回读也失败的测试依据。"})
	if err != nil {
		t.Fatal(err)
	}
	ranges := v.(map[string]any)["ranges"].([]mapHit)
	var evidence strings.Builder
	for _, r := range ranges {
		got, err := MapExcerpt(root, MapRequest{Name: r.Path, Start: r.Start, End: r.End})
		if err != nil {
			t.Fatal(err)
		}
		evidence.WriteString(got.(map[string]any)["text"].(string))
	}
	for _, want := range []string{"deps.store.ready()", "applyCompactToSession(", "await reconcile()", "backend.AISessionRead", "回执和读回都失败"} {
		if !strings.Contains(evidence.String(), want) {
			t.Errorf("missing %s, got %+v", want, ranges)
		}
	}
}
