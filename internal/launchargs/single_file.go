package launchargs

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func dedicatedLaunchFlag(args []string, allowNewWindow bool) string {
	for _, arg := range args {
		key, _, _ := strings.Cut(arg, "=")
		switch key {
		case "--new-window":
			if !allowNewWindow {
				return key
			}
		case "--open-settings", "--ai-session", "--memo", "--ai-float", "--debug-console", "--harness", "--quit":
			return key
		}
	}
	return ""
}

// pathAt does not change the process CWD. For Windows drive-relative paths,
// the sender only forwards its current directory, not other drives' CWDs.
func pathAt(name, workingDir string) (string, bool) {
	if workingDir == "" || filepath.IsAbs(name) {
		return name, true
	}
	if name == "" || !filepath.IsAbs(workingDir) {
		return name, false
	}
	if runtime.GOOS == "windows" {
		baseVolume := filepath.VolumeName(workingDir)
		if volume := filepath.VolumeName(name); volume != "" {
			if !strings.EqualFold(volume, baseVolume) {
				return name, false
			}
			name = name[len(volume):]
		} else if os.IsPathSeparator(name[0]) {
			return filepath.Clean(baseVolume + name), true
		}
	}
	return filepath.Join(workingDir, name), true
}

func localSinglePath(path string) bool {
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return false
	}
	if runtime.GOOS != "windows" {
		return true
	}
	volume := filepath.VolumeName(path)
	if len(volume) != 2 || volume[1] != ':' {
		return false // UNC and device namespaces aren't light editor targets.
	}
	rest := strings.TrimLeft(path[len(volume):], "\\/")
	if strings.Contains(rest, ":") || !filepath.IsLocal(rest) {
		return false
	}
	for _, part := range strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' || r == '/' }) {
		// Win32 DOS devices are not files even with ordinary extensions.
		stem, _, _ := strings.Cut(strings.ToUpper(part), ".")
		stem = strings.TrimRight(stem, " ")
		switch stem {
		case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
			return false
		}
		if tail, ok := strings.CutPrefix(stem, "COM"); ok && dosPortNumber(tail) {
			return false
		}
		if tail, ok := strings.CutPrefix(stem, "LPT"); ok && dosPortNumber(tail) {
			return false
		}
	}
	return true
}

func dosPortNumber(tail string) bool {
	return tail != "" && strings.Contains("123456789¹²³", tail) && len([]rune(tail)) == 1
}

// LightTarget chooses an actual regular local file, honoring one-shot flags
// and leaving dedicated commands, folders and multiple targets to the host.
func LightTarget(args []string, workingDir, defaultMode string) (OpenTarget, bool, error) {
	if err := validateGUIFlags(args); err != nil {
		return OpenTarget{}, false, err
	}
	return selectLightTarget(args, workingDir, defaultMode)
}

func selectLightTarget(args []string, workingDir, defaultMode string) (OpenTarget, bool, error) {
	explicit := HasFlag(args, "--light")
	if !explicit && (defaultMode != "light" || HasFlag(args, "--full") || dedicatedLaunchFlag(args, false) != "") {
		return OpenTarget{}, false, nil
	}
	invalid := func() (OpenTarget, bool, error) {
		if explicit {
			return OpenTarget{}, false, fmt.Errorf("--light 仅接受一个已存在的本地普通文件")
		}
		return OpenTarget{}, false, nil
	}
	if workingDir == "" {
		workingDir, _ = os.Getwd()
	}
	if !filepath.IsAbs(workingDir) {
		return invalid()
	}
	targets := parseOpenTargetsAt(args, workingDir, true)
	if len(targets) != 1 {
		return invalid()
	}
	target := targets[0]
	if !localSinglePath(target.Path) {
		return invalid()
	}
	resolved, err := filepath.EvalSymlinks(target.Path)
	if err != nil || !localSinglePath(resolved) {
		return invalid()
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return invalid()
	}
	return target, true, nil
}
