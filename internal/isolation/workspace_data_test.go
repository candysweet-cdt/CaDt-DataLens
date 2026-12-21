package isolation

// workspace_data_test.go：隔离区与归档的落点（A 类：工作区私有数据）。
//
// 项目内模式：路径与改造前逐字一致（<项目>/.cadt/worktree/<id>）。
// 外置模式：隔离区与归档落进宿主解析的数据容器，主目录里不产生 .cadt。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestIsolationDataRootModes 表驱动：容器为空 → 项目内；容器非空 → 外置数据根。
func TestIsolationDataRootModes(t *testing.T) {
	cases := []struct {
		name     string
		external bool
	}{
		{name: "项目内模式", external: false},
		{name: "外置模式", external: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, root := fixture(t)
			container := ""
			if tc.external {
				container = t.TempDir()
				m.deps.DataContainer = func(string) (string, error) { return container, nil }
			}
			info, err := m.Create(root, "session-1")
			if err != nil {
				t.Fatal(err)
			}
			base := root
			if tc.external {
				base = container
			}
			want := filepath.Join(base, ".cadt", "worktree", info.Name)
			if info.Path != want {
				t.Fatalf("隔离区路径=%q want %q", info.Path, want)
			}
			if _, err := os.Stat(want); err != nil {
				t.Fatalf("隔离区目录未落盘：%v", err)
			}
			// 外置模式：主目录里不得出现 .cadt。
			if tc.external {
				if _, err := os.Stat(filepath.Join(root, ".cadt")); !os.IsNotExist(err) {
					t.Fatalf("主目录里不该有 .cadt（stat err=%v）", err)
				}
			}
		})
	}
}

// TestIsolationArchiveFollowsDataContainer 归档也落进外置数据容器。
func TestIsolationArchiveFollowsDataContainer(t *testing.T) {
	m, root := fixture(t)
	container := t.TempDir()
	m.deps.DataContainer = func(string) (string, error) { return container, nil }

	info, err := m.Create(root, "session-1")
	if err != nil {
		t.Fatal(err)
	}
	archived, err := m.Archive(root, info.Name)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(archived, filepath.Join(container, ".cadt", "isolation-archive")) {
		t.Fatalf("归档路径应在外置数据容器下，实际 %q", archived)
	}
	if _, err := os.Stat(archived); err != nil {
		t.Fatalf("归档未落盘：%v", err)
	}
	if _, err := os.Stat(filepath.Join(root, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该有 .cadt（stat err=%v）", err)
	}
}

// TestIsolationProjectModePathUnchanged 项目内模式：Info.Path 与改造前逐字一致。
func TestIsolationProjectModePathUnchanged(t *testing.T) {
	m, root := fixture(t)
	info, err := m.Create(root, "session-1")
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(root, ".cadt", "worktree", info.Name)
	if info.Path != want {
		t.Fatalf("隔离区路径=%q want %q", info.Path, want)
	}
	items, err := m.List(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].Path != want {
		t.Fatalf("列表项=%+v", items)
	}
}
