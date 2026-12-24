package run

import (
	"bytes"
	"context"
	"os/exec"
	"path/filepath"
	"time"

	"datalens/internal/executil"
)

const cadtRuntimeMarker = "cadt.runtime-diagnostics/1\n"

type markerOutput struct {
	data  []byte
	extra bool
}

func (out *markerOutput) Write(p []byte) (int, error) {
	n := len(p)
	remain := len(cadtRuntimeMarker) - len(out.data)
	if n > remain {
		out.extra = true
		p = p[:remain]
	}
	out.data = append(out.data, p...)
	return n, nil
}

// CaDtRuntimeDiagnostics is a bounded probe of the exact compiler selected for
// this run. A missing/malformed marker or unsuccessful probe is not support.
func (r *Runner) CaDtRuntimeDiagnostics(exe string) bool {
	if !filepath.IsAbs(exe) {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "runtime-diagnostics", "--capability")
	cmd.WaitDelay = 250 * time.Millisecond
	executil.HideCommandWindow(cmd)
	var out markerOutput
	cmd.Stdout = &out
	return cmd.Run() == nil && !out.extra && bytes.Equal(out.data, []byte(cadtRuntimeMarker))
}
