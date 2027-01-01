package search

import (
	"datalens/internal/appdata"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewAncestorStillReturnsPublicMatches(t *testing.T) {
	base := t.TempDir()
	t.Setenv("APPDATA", base)
	t.Setenv("HOME", base)
	t.Setenv("XDG_CONFIG_HOME", base)
	private := filepath.Join(appdata.Root(), appdata.TurnReviewDir)
	public := filepath.Join(base, "project", appdata.TurnReviewDir)
	for _, d := range []string{private, public} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for path, v := range map[string]string{filepath.Join(private, "private-secret.txt"): "needle private evidence", filepath.Join(public, "ordinary.txt"): "needle public text"} {
		if e := os.WriteFile(path, []byte(v), 0600); e != nil {
			t.Fatal(e)
		}
	}
	s := &Searcher{}
	result, e := s.SearchWorkspace(base, "needle", false, 30)
	if e != nil {
		t.Fatal(e)
	}
	b, _ := json.Marshal(result)
	if !strings.Contains(string(b), "ordinary.txt") || strings.Contains(string(b), "private-secret") {
		t.Fatal(string(b))
	}
	found, e := s.FindFiles(base, "**/*.txt", 30)
	if e != nil {
		t.Fatal(e)
	}
	b, _ = json.Marshal(found)
	if !strings.Contains(string(b), "ordinary.txt") || strings.Contains(string(b), "private-secret") {
		t.Fatal(string(b))
	}
	dirs, err := s.FindFiles(base, appdata.TurnReviewDir+"/", 30)
	if err != nil || len(dirs.Directories) != 1 || dirs.Directories[0] != "project/"+appdata.TurnReviewDir+"/" {
		t.Fatalf("directory search leaked private review or skipped public directory: %+v, %v", dirs, err)
	}
	if _, err := s.FindFiles(private, "*/", 30); err == nil {
		t.Fatal("direct private directory search allowed")
	}
	if _, e := s.SearchWorkspace(private, "needle", false, 30); e == nil {
		t.Fatal("direct private search allowed")
	}
}
