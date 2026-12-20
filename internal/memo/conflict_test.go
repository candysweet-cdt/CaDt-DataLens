package memo

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestConflictCopySurvivesReloadAndFullSlots(t *testing.T) {
	for _, scope := range []string{"global", "workspace"} {
		t.Run(scope, func(t *testing.T) {
			temp := t.TempDir()
			deps := Deps{AppDataDir: func() string { return temp }}
			root, err := RootPath(deps, scope, temp)
			if err != nil {
				t.Fatal(err)
			}
			initial := string([]byte{'{', '"', 'v', '"', ':', '0', '}'})
			if got := Save(deps, scope, temp, initial, 0); !got.OK {
				t.Fatal(got)
			}
			first := ""
			for i := 1; i <= 8; i++ {
				draft := fmt.Sprintf("{%q:%d}", "v", i)
				r := Save(deps, scope, temp, draft, 0)
				if !r.Conflict || r.OK || filepath.Dir(r.RecoveryFile) != root {
					t.Fatalf("slot %d: %+v", i, r)
				}
				raw, err := os.ReadFile(r.RecoveryFile)
				if err != nil || string(raw) != draft {
					t.Fatalf("reopen %d: %v", i, err)
				}
				if i == 1 {
					first = r.RecoveryFile
				}
			}
			if r := Save(deps, scope, temp, fmt.Sprintf("{%q:1}", "v"), 0); r.RecoveryFile != first {
				t.Fatal(r)
			}
			if r := Save(deps, scope, temp, fmt.Sprintf("{%q:9}", "v"), 0); !r.Conflict || r.RecoveryFile != "" {
				t.Fatal(r)
			}
			original, err := os.ReadFile(filepath.Join(root, "memo.json"))
			if err != nil || string(original) != initial {
				t.Fatal("authoritative note overwritten", err)
			}
		})
	}
}
