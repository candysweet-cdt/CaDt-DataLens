package appservices

// 服务依赖的可执行探测与版本下限（registerService 的 requires）。2026-11-29。
//
// 宿主只做**发现与诊断**：不下载、不安装运行时——与「单 exe、零依赖、系统提供引擎」
// 的产品约束一致。解析顺序固定为「插件自带的 runtime/ 目录 → PATH」，两边都没有才报错，
// 且错误带来源（插件自带 / PATH），插件作者与用户都能据此判断该装什么。
//
// 自带优先也适用于 Exe 本身：Exe 若是裸名字（不含路径分隔符）且 <pluginDir>/runtime/
// 下存在同名文件，就用那一份。这是 sidecar 型插件带便携 node 的唯一现实路径。

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"datalens/internal/vercmp"
)

const (
	runtimeDirName      = "runtime"
	maxRequirements     = 8
	versionProbeTimeout = 3 * time.Second
	versionCacheLimit   = 64
)

var (
	executableNameRule = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	versionPattern     = regexp.MustCompile(`\d+\.\d+(?:\.\d+)?`)
	minVersionRule     = regexp.MustCompile(`^v?\d+(?:\.\d+){0,2}$`)
	errVersionTooLow   = errors.New("运行时版本低于要求")
)

// Requirement 是一条运行时依赖（如 node >= 24.9）。名称只允许可执行文件名用到的字符集，
// 防止把参数或路径拼进探测命令。
type Requirement struct {
	Name       string `json:"name"`
	MinVersion string `json:"minVersion,omitempty"`
}

// runtimeRootOf 返回自带运行时的查找根：插件目录优先，没声明就退回工作目录。
func runtimeRootOf(spec Spec) string {
	if dir := strings.TrimSpace(spec.PluginDir); dir != "" {
		return dir
	}
	return strings.TrimSpace(spec.Cwd)
}

// isBareExecutableName Exe 是否是可以做「自带优先」解析的裸名字（不是路径）。
func isBareExecutableName(name string) bool {
	return name != "" && !strings.ContainsAny(name, `/\`) && !filepath.IsAbs(name)
}

// executableCandidates 同一名字的候选文件名：原名与 .exe 都试。
// 不按 GOOS 分支，省掉平台判断，也让「插件在别的系统上准备的文件」仍然可被发现。
func executableCandidates(name string) []string {
	if strings.EqualFold(filepath.Ext(name), ".exe") {
		return []string{name}
	}
	return []string{name, name + ".exe"}
}

// findInRuntimeDir 在 <root>/runtime 下找同名可执行文件；找不到返回空串。
func findInRuntimeDir(root, name string) string {
	root = strings.TrimSpace(root)
	if root == "" || !executableNameRule.MatchString(name) {
		return ""
	}
	for _, candidate := range executableCandidates(name) {
		path := filepath.Join(root, runtimeDirName, candidate)
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			return path
		}
	}
	return ""
}

// resolveServiceExecutable 解析服务的启动目标：裸名字先看自带 runtime，其次 PATH；
// 显式路径原样使用（路径写错由 cmd.Start 报错，与旧行为一致）。
func resolveServiceExecutable(spec Spec) (string, error) {
	exe := strings.TrimSpace(spec.Exe)
	if exe == "" {
		return "", fmt.Errorf("服务 %s 缺少 exe", spec.ID)
	}
	if !isBareExecutableName(exe) {
		return exe, nil
	}
	if local := findInRuntimeDir(runtimeRootOf(spec), exe); local != "" {
		return local, nil
	}
	if resolved, err := lookPath(exe); err == nil {
		return resolved, nil
	}
	// 交给 exec 自己报「不可执行」，错误文案比这里更贴近平台。
	return exe, nil
}

// checkRequirements 逐条解析依赖并校验最低版本。返回的错误可用 errors.Is 判断是否为
// 版本不足（调用方据此在 missingRuntime / versionMismatch 之间选 reason）。
func checkRequirements(reqs []Requirement, root string) error {
	for _, req := range reqs {
		name := strings.TrimSpace(req.Name)
		if name == "" {
			continue
		}
		if !executableNameRule.MatchString(name) {
			return fmt.Errorf("依赖名无效：%q", req.Name)
		}
		path := findInRuntimeDir(root, name)
		source := "插件自带"
		if path == "" {
			source = "PATH"
			resolved, err := lookPath(name)
			if err != nil {
				return fmt.Errorf("找不到 %s（插件 runtime/ 与 PATH 都没有）", name)
			}
			path = resolved
		}
		minVersion := strings.TrimSpace(req.MinVersion)
		if minVersion == "" {
			continue
		}
		version, err := probeExecutableVersionCached(path)
		if err != nil {
			return fmt.Errorf("探测 %s 版本失败（%s）：%v", name, source, err)
		}
		if vercmp.Compare(version, minVersion) < 0 {
			return fmt.Errorf("%w：需要 %s ≥ %s，实际 %s（%s）", errVersionTooLow, name, minVersion, version, source)
		}
	}
	return nil
}

type versionProbe struct {
	version string
	err     error
}

var (
	versionCacheMu sync.Mutex
	versionCache   = map[string]versionProbe{}
)

// probeExecutableVersionCached 缓存「路径 + mtime」维度的探测结果：插件更新运行时后
// mtime 变化会自动失效，避免写盘时间戳噪声导致缓存无限增长。
func probeExecutableVersionCached(path string) (string, error) {
	key := path
	if info, err := os.Stat(path); err == nil {
		key += "|" + strconv.FormatInt(info.ModTime().UnixNano(), 10)
	}
	versionCacheMu.Lock()
	if hit, ok := versionCache[key]; ok {
		versionCacheMu.Unlock()
		return hit.version, hit.err
	}
	versionCacheMu.Unlock()

	version, err := runVersionProbe(path)

	versionCacheMu.Lock()
	if len(versionCache) >= versionCacheLimit {
		versionCache = map[string]versionProbe{}
	}
	versionCache[key] = versionProbe{version: version, err: err}
	versionCacheMu.Unlock()
	return version, err
}

// runVersionProbe 执行 `<exe> --version` 取首行的第一个语义化版本号。
// 做成 var 便于单测替换（与 lookPath / procctl* 同一惯例）。
var runVersionProbe = func(path string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), versionProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--version")
	executilHideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("执行 %s --version 失败：%v", filepath.Base(path), err)
	}
	text := strings.TrimSpace(string(out))
	if idx := strings.IndexByte(text, '\n'); idx >= 0 {
		text = text[:idx]
	}
	version := versionPattern.FindString(text)
	if version == "" {
		return "", fmt.Errorf("%s --version 输出里没有版本号：%q", filepath.Base(path), truncateText(text, 60))
	}
	return version, nil
}

// truncateText 截断诊断文案，避免把整段 --version 输出塞进 lastError。
func truncateText(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return text[:limit] + "…"
}

// 便于单测替换的 indirection（与 process.go 的 procctl* 同一惯例）。
var lookPath = exec.LookPath

// resetVersionProbeCache 清空版本探测缓存（单测用：缓存以路径 + mtime 为键）。
func resetVersionProbeCache() {
	versionCacheMu.Lock()
	versionCache = map[string]versionProbe{}
	versionCacheMu.Unlock()
}
