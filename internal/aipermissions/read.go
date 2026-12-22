package aipermissions

// read.go：设置窗受限只读通道（项目规则 .cadt/permissions.json）。
// 目标由宿主按真实调用窗口 + 设置路由代次解析；不接受页面传入路径，不跨根读取。
// 与写通道同源（同一 DataContainer + PathInContainer），只返回 UI 所需字段。

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// MaxRulesReadBytes 项目规则只读通道的单文件上限（256 KiB）。
const MaxRulesReadBytes = 256 << 10

// RulesReadResult 是设置窗读取项目规则所需的最小字段集（不含绝对路径）。
type RulesReadResult struct {
	Exists      bool   `json:"exists"`
	Text        string `json:"text"`
	Size        int64  `json:"size"`
	DisplayPath string `json:"displayPath"`
}

func foldPath(p string) string {
	p = filepath.Clean(p)
	p = strings.ReplaceAll(p, "\\", "/")
	return strings.ToLower(p)
}

func pathWithin(base, target string) bool {
	b, t := foldPath(base), foldPath(target)
	return t == b || strings.HasPrefix(t, strings.TrimRight(b, "/")+"/")
}

func sameFoldedPath(a, b string) bool {
	return foldPath(a) == foldPath(b)
}

// readRules 在已解析的数据容器内读取规则文件：拒绝符号链接/目录联接越界、
// 非普通文件、非法 UTF-8 与超限文件。文件不存在返回 Exists=false。
func readRules(base, file string) (RulesReadResult, error) {
	result := RulesReadResult{DisplayPath: ".cadt/permissions.json"}
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return result, err
	}
	cadtDir := filepath.Dir(file)
	if !pathWithin(baseAbs, cadtDir) {
		return result, errors.New("权限规则目录不在工作区数据根内")
	}
	baseInfo, err := os.Lstat(baseAbs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return result, fmt.Errorf("读取工作区数据目录失败：%w", err)
	}
	if !baseInfo.IsDir() {
		return result, errors.New("工作区数据目录不可用")
	}
	cadtInfo, err := os.Lstat(cadtDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return result, fmt.Errorf("读取权限规则目录失败：%w", err)
	}
	if cadtInfo.Mode()&os.ModeSymlink != 0 {
		return result, errors.New("权限规则目录不能是符号链接或目录联接")
	}
	if !cadtInfo.IsDir() {
		return result, errors.New("权限规则路径不是目录")
	}
	realBase, err := filepath.EvalSymlinks(baseAbs)
	if err != nil {
		return result, fmt.Errorf("解析工作区数据目录失败：%w", err)
	}
	realCadt, err := filepath.EvalSymlinks(cadtDir)
	if err != nil {
		return result, fmt.Errorf("解析权限规则目录失败：%w", err)
	}
	if !sameFoldedPath(realCadt, filepath.Join(realBase, DirName)) {
		return result, errors.New("权限规则目录已越出工作区数据根")
	}
	info, err := os.Lstat(file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return result, fmt.Errorf("读取权限规则文件失败：%w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return result, errors.New("权限规则文件不能是符号链接")
	}
	if !info.Mode().IsRegular() {
		return result, errors.New("权限规则文件不是普通文件")
	}
	if info.Size() > MaxRulesReadBytes {
		return result, fmt.Errorf("权限规则文件过大（%d 字节，上限 %d），无法读取", info.Size(), MaxRulesReadBytes)
	}
	realFile, err := filepath.EvalSymlinks(file)
	if err != nil {
		return result, fmt.Errorf("解析权限规则文件失败：%w", err)
	}
	if !sameFoldedPath(realFile, filepath.Join(realCadt, FileName)) {
		return result, errors.New("权限规则文件已越出工作区数据根")
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return result, fmt.Errorf("读取权限规则文件失败：%w", err)
	}
	if len(raw) > MaxRulesReadBytes {
		return result, fmt.Errorf("权限规则文件过大（%d 字节，上限 %d），无法读取", len(raw), MaxRulesReadBytes)
	}
	if !utf8.Valid(raw) {
		return result, errors.New("权限规则文件不是有效的 UTF-8 文本")
	}
	result.Exists = true
	result.Size = int64(len(raw))
	result.Text = string(raw)
	return result, nil
}

// AIProjectRulesRead 读取当前设置窗所属工作区的项目规则（只读）。
// generation 由设置窗口路由下发；宿主据此复核调用窗口实例、来源窗与工作区。
func (s *Service) AIProjectRulesRead(ctx context.Context, generation string) (RulesReadResult, error) {
	if s.deps.ResolveSettings == nil {
		return RulesReadResult{}, errors.New("当前版本不支持读取项目规则")
	}
	root, err := s.deps.ResolveSettings(ctx, generation)
	if err != nil {
		return RulesReadResult{}, err
	}
	container := ""
	if s.deps.DataContainer != nil {
		resolved, err := s.deps.DataContainer(root)
		if err != nil {
			return RulesReadResult{}, err
		}
		container = resolved
	}
	base := filepath.Clean(root)
	if container != "" {
		base = filepath.Clean(container)
	}
	file, err := PathInContainer(root, container)
	if err != nil {
		return RulesReadResult{}, err
	}
	return readRules(base, file)
}
