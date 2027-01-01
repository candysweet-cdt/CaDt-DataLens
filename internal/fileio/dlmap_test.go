// Managed maps must never replace a concurrent creation or stale version.
// Source excerpts are confined to a temporary workspace.
package fileio

import (
	"os"
	"path/filepath"
	"testing"
)

func TestManagedMap(t *testing.T) {
	root := filepath.Join(t.TempDir(), ".cadt")
	r := MapRequest{Action: "list"}
	if _, err := ManagedMap(root, r); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("listed directory created")
	}
	r = MapRequest{Action: "create", Name: "a.dlmap", Text: `{"format":"dlmap","version":1,"mapId":"x","root":"a"}`}
	a, err := ManagedMap(root, r)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = ManagedMap(root, r); err == nil {
		t.Fatal("overwritten")
	}
	r.Action = "save"
	if _, err = ManagedMap(root, r); err == nil {
		t.Fatal("no version")
	}
	r.Version = a.(*SaveFileResult).Version
	r.Text += "\n"
	if _, err = ManagedMap(root, r); err != nil {
		t.Fatal(err)
	}
	if _, err = ManagedMap(root, r); err == nil {
		t.Fatal("stale version")
	}
}
func TestManagedMapEntry(t *testing.T) {
	root := t.TempDir()
	r := MapRequest{Action: "create", Name: "first.dlmap", Text: `{"format":"dlmap","version":1,"mapId":"abc","root":"a"}`}
	result, err := ManagedMap(root, r)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = ManagedMap(root, MapRequest{Action: "create", Name: "second.dlmap", Text: r.Text}); err != nil {
		t.Fatal(err)
	}
	r.Version = result.(*SaveFileResult).Version
	r.Action = "rename"
	for _, name := range []string{"../other.dlmap", "..\\x.dlmap", "second.dlmap", "not.txt", "first.dlmap"} {
		r.Text = name
		if _, err = ManageMapEntry(root, r, nil); err == nil {
			t.Fatal(name)
		}
	}
	r.Text = "new.dlmap"
	if _, err = ManageMapEntry(root, r, nil); err != nil {
		t.Fatal(err)
	}
	r.Name = r.Text
	r.Action = "recycle"
	r.Version = "v1:stale"
	if _, err = ManageMapEntry(root, r, func(string) error { t.Fatal("stale recycle"); return nil }); err == nil {
		t.Fatal("stale")
	}
	file, err := ManagedMap(root, MapRequest{Action: "open", Name: r.Name})
	if err != nil {
		t.Fatal(err)
	}
	r.Version = file.(*FileData).Version
	if _, err = ManageMapEntry(root, r, nil); err == nil {
		t.Fatal("no recycle backend")
	}
	var moved string
	if _, err = ManageMapEntry(root, r, func(path string) error { moved = path; return nil }); err != nil || moved != filepath.Join(root, "maps", "new.dlmap") {
		t.Fatal(moved, err)
	}
}

func TestMapRelocation(t *testing.T) {
	r := MapRequest{Start: 2, End: 3}
	old, err := MapLines("\ufeffa\r\nb\rc", r)
	if err != nil {
		t.Fatal(err)
	}
	r.Digest = old.(map[string]any)["digest"].(string)
	for _, tc := range []struct {
		text string
		want int
	}{{"x\na\nb\nc", 3}, {"x\na\nb\nc\nb\nc", 0}, {"a\nu\nc", 2}} {
		data, err := MapLines(tc.text, r)
		if tc.want == 0 && err == nil {
			t.Fatal("ambiguous match")
		}
		if tc.want != 0 && (err != nil || data.(map[string]any)["start"] != tc.want) {
			t.Fatal(data, err)
		}
	}
}

func TestMapExcerpt(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.ts"), []byte("a\r\nb\rc"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../a.ts", ".cadt/a.ts", "a.ts:stream", "/a.ts", "a.ts"} {
		got, err := MapExcerpt(dir, MapRequest{Name: name, Start: 2, End: 3})
		if name == "a.ts" {
			if err != nil || got.(map[string]any)["text"] != "b\nc" {
				t.Fatal(got, err)
			}
		} else if err == nil {
			t.Fatal(name)
		}
	}
}
