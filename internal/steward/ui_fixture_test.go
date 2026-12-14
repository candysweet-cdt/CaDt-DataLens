package steward

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
)

// Used only by frontend/test/ai/steward/browser.mjs. This bridge uses a synthetic
// account, temporary empty projects and the fake transport; no host settings.
func TestSyntheticWindowBridge(t *testing.T) {
	if os.Getenv("CADT_STEWARD_FIXTURE") != "local-ui-test" {
		t.Skip("only for isolated browser smoke test")
	}
	f := setup(t)
	a, b := t.TempDir(), t.TempDir()
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 4096), 4<<20)
	for in.Scan() {
		var req struct {
			ID     int
			Window string
			Raw    string
		}
		if err := json.Unmarshal(in.Bytes(), &req); err != nil {
			t.Fatal(err)
		}
		var r request
		if err := json.Unmarshal([]byte(req.Raw), &r); err != nil {
			t.Fatal(err)
		}
		if r.Op == "grant" {
			if r.Value == "sample-a" {
				r.Value = a
			} else {
				r.Value = b
			}
		}
		if r.Op == "round" {
			f.model.needTool = false
			for _, job := range f.s.state.Tasks {
				if job.ID == r.ID && job.Rounds == 0 && len(job.Targets) > 0 {
					f.model.needTool = true
				}
			}
		}
		ctx := context.WithValue(context.Background(), ownerKey{}, req.Window)
		if r.Op == "ready" {
			l := f.s.leases[r.Target]
			if ClaimProfile(f.s, ctx, r.Value, l.Profile) == "" {
				t.Fatal("no profile")
			}
		}
		data, _ := json.Marshal(r)
		result, err := f.s.StewardCommand(ctx, string(data))
		problem := ""
		if err != nil {
			problem = err.Error()
		}
		encoded, _ := json.Marshal(map[string]any{"id": req.ID, "result": result, "error": problem})
		fmt.Println(string(encoded))
	}
	if err := in.Err(); err != nil {
		t.Fatal(err)
	}
}
