//go:build windows

package apppolicy

import (
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
)

// Only Microsoft's exact package IDs and system-installed utilities. Never
// infer trust from an executable basename, a display name or a window title.
func Defaults() Rules {
	r := Rules{Block: []string{}, Allow: []string{
		"Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
		"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
		"Microsoft.Paint_8wekyb3d8bbwe!App",
	}}
	if dir, err := windows.GetSystemDirectory(); err == nil {
		for _, name := range []string{"notepad.exe", "calc.exe", "mspaint.exe"} {
			path := filepath.Join(dir, name)
			if info, e := os.Stat(path); e == nil && info.Mode().IsRegular() {
				r.Allow = append(r.Allow, path)
			}
		}
	}
	return r
}
