//go:build !windows

package engine

import (
	"fmt"
	"os"
)

func ProbeCLI() {
	fmt.Fprintln(os.Stderr, "desktop-probe 只支持 Windows。")
	os.Exit(1)
}

func RunDesktopWorker() error { return fmt.Errorf("desktop worker 仅支持 Windows") }

func StartDesktopOverlay() (func(), func(string, int32, int32), error) {
	return nil, nil, fmt.Errorf("桌面反馈层仅支持 Windows")
}

func DesktopWorkerSchema() ([]byte, error) {
	return nil, fmt.Errorf("desktop worker 仅支持 Windows")
}
