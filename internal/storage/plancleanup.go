// plancleanup.go：工作区 `.cadt/plan/` 的只读扫描与按文件名删除（设置页「计划文件」区块）。
//
// 与 clear.go 同一条纪律：**路径一律由这里从工作区根拼**，调用方只能给文件名。绑定层若接受
// 路径，路径穿越校验就被推到最外层，storage 包「表算路径」的防线等于拆掉（附录 B1）。
// 删除走回收站（KindData 口径），并且删前二次校验 mtime——扫描与删除之间文件可能被别的窗口
// 写回（同一个会话在另一窗口继续规划），变了就跳过并回报（§7 / 附录 B5）。
package storage

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

const (
	// planSubDir 计划正文目录（相对工作区 .cadt），与前端 ai-plan-file.js 的 PLAN_DIR_REL 一致。
	planSubDir = "plan"
	// planFilePrefix / planFileSuffix 固定命名 `plan-<会话 slug>.md`（planSessionSlug 的输出）。
	planFilePrefix = "plan-"
	planFileSuffix = ".md"
	// planClearMaxItems 单次清除上限：设置页一次挑几百个是正常量级，再多说明调用方不对。
	planClearMaxItems = 500
	// planNameMax 单个文件名长度上限（与 Windows 文件系统口径一致）。
	planNameMax         = 255
	planPreviewMaxBytes = 1 << 20 // 只读预览不将超大文件传到 UI
)

// PlanFileInfo 扫描出的单个文件（只读）。非 `plan-*.md` 命名的文件同样返回，
// 由前端标「未识别，未纳入」——扫描侧不替界面做取舍。
type PlanFileInfo struct {
	Name    string `json:"name"`
	MtimeMs int64  `json:"mtimeMs"`
	Size    int64  `json:"size"`
}

// PlanFileRef 删除请求：文件名 + 扫描时看到的 mtime（毫秒）。
// mtime ≤ 0 或与当前值不符一律跳过：宁可少删，也不删一份刚被改过的计划。
type PlanFileRef struct {
	Name    string `json:"name"`
	MtimeMs int64  `json:"mtimeMs"`
}

// PlanClearResult 单个文件的删除结果。status：deleted / skipped / failed。
type PlanClearResult struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// validPlanFileName 文件名一段式校验：plan- 前缀 + .md 后缀 + 不含分隔符/`..`，
// slug 只由 [A-Za-z0-9._-] 组成（planSessionSlug 的输出形态）。空 slug（plan-.md）拒绝。
func validPlanFileName(name string) bool {
	if name == "" || len(name) > planNameMax {
		return false
	}
	if strings.ContainsAny(name, "/\\") || strings.Contains(name, "..") {
		return false
	}
	if !strings.HasPrefix(name, planFilePrefix) || !strings.HasSuffix(name, planFileSuffix) {
		return false
	}
	slug := strings.TrimSuffix(strings.TrimPrefix(name, planFilePrefix), planFileSuffix)
	if slug == "" {
		return false
	}
	for _, ch := range slug {
		switch {
		case ch >= 'a' && ch <= 'z', ch >= 'A' && ch <= 'Z', ch >= '0' && ch <= '9':
		case ch == '-', ch == '_', ch == '.':
		default:
			return false
		}
	}
	return true
}

// planDir 工作区 `.cadt/plan`；未打开工作区时返回空串（复用 workspaceSubPath 的守卫）。
func (s *Service) planDir(workspaceRoot string) string {
	return s.workspaceSubPath(normalizeWorkspace(workspaceRoot), planSubDir)
}

// ScanPlanFiles 只读列出 `<工作区>/.cadt/plan/` 下的普通文件。目录不存在按空清单处理
// （没写过计划不是错误），读目录失败才报错。
func (s *Service) ScanPlanFiles(workspaceRoot string) ([]PlanFileInfo, error) {
	dir := s.planDir(workspaceRoot)
	if dir == "" {
		return []PlanFileInfo{}, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return []PlanFileInfo{}, nil
		}
		return nil, fmt.Errorf("读取计划目录失败：%w", err)
	}
	out := make([]PlanFileInfo, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue // 半删/被占用：这一轮不列，下次扫描再说
		}
		out = append(out, PlanFileInfo{Name: entry.Name(), MtimeMs: info.ModTime().UnixMilli(), Size: info.Size()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// ReadPlanFile checks the scanned entry again, then reads only bounded UTF-8 text
// through the workspace root. The renderer cannot supply an absolute file path.
func (s *Service) ReadPlanFile(workspaceRoot, name string, mtimeMs int64) (string, error) {
	ws := normalizeWorkspace(workspaceRoot)
	if !filepath.IsAbs(ws) || !validPlanFileName(name) || mtimeMs <= 0 {
		return "", fmt.Errorf("计划文件或工作区无效，请重新扫描")
	}
	base := ws
	if s.deps.DataContainer != nil {
		resolved, err := s.deps.DataContainer(ws)
		if err != nil {
			return "", fmt.Errorf("工作区数据目录不可用：%w", err)
		}
		base = resolved
	}
	root, err := os.OpenRoot(base)
	if err != nil {
		return "", fmt.Errorf("无法打开计划所在的工作区：%w", err)
	}
	defer root.Close()
	rel := filepath.Join(".cadt", planSubDir, name)
	sameSnapshot := func(info os.FileInfo) bool {
		return info.Mode().IsRegular() && info.ModTime().UnixMilli() == mtimeMs
	}
	info, err := root.Lstat(rel)
	if err != nil || !sameSnapshot(info) {
		return "", fmt.Errorf("计划文件已变化，请重新扫描")
	}
	f, err := root.Open(rel)
	if err != nil {
		return "", fmt.Errorf("无法读取计划文件：%w", err)
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !sameSnapshot(opened) || !os.SameFile(info, opened) {
		return "", fmt.Errorf("计划文件已变化，请重新扫描")
	}
	if opened.Size() > planPreviewMaxBytes {
		return "", fmt.Errorf("计划文件超过 1 MiB，无法预览")
	}
	data, err := io.ReadAll(io.LimitReader(f, planPreviewMaxBytes+1))
	if err != nil {
		return "", fmt.Errorf("读取计划文件失败：%w", err)
	}
	if len(data) > planPreviewMaxBytes {
		return "", fmt.Errorf("计划文件超过 1 MiB，无法预览")
	}
	after, err := f.Stat()
	if err != nil || !after.ModTime().Equal(opened.ModTime()) || after.Size() != opened.Size() {
		return "", fmt.Errorf("计划文件已变化，请重新扫描")
	}
	if !utf8.Valid(data) || bytes.ContainsRune(data, 0) {
		return "", fmt.Errorf("计划文件不是 UTF-8 文本")
	}
	return strings.TrimPrefix(string(data), "\uFEFF"), nil
}

// ClearPlanFiles 按文件名把计划文件送回收站。names 只认 `plan-*.md`（一段式校验，
// 无路径穿越面）；任何越界、已变化、已消失的条目都只影响自己，逐条回报。
func (s *Service) ClearPlanFiles(workspaceRoot string, items []PlanFileRef) ([]PlanClearResult, error) {
	dir := s.planDir(workspaceRoot)
	if dir == "" {
		return nil, fmt.Errorf("未打开工作区，无法清除计划文件")
	}
	if len(items) > planClearMaxItems {
		return nil, fmt.Errorf("一次最多清除 %d 个计划文件（本次 %d 个）", planClearMaxItems, len(items))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	results := make([]PlanClearResult, 0, len(items))
	for _, item := range items {
		results = append(results, s.clearPlanFile(dir, item))
	}
	return results, nil
}

func (s *Service) clearPlanFile(dir string, item PlanFileRef) PlanClearResult {
	name := strings.TrimSpace(item.Name)
	if !validPlanFileName(name) {
		return PlanClearResult{Name: item.Name, Status: "failed", Reason: "文件名不符合 plan-*.md，已拒绝"}
	}
	path := filepath.Join(dir, name)
	// 双保险：一段式校验之后仍确认拼接结果就在计划目录里（防分隔符/盘符的边角写法）。
	if filepath.Dir(path) != dir {
		return PlanClearResult{Name: name, Status: "failed", Reason: "路径越界，已拒绝"}
	}
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return PlanClearResult{Name: name, Status: "skipped", Reason: "文件已不存在"}
		}
		return PlanClearResult{Name: name, Status: "failed", Reason: "读取文件失败：" + err.Error()}
	}
	if !info.Mode().IsRegular() {
		return PlanClearResult{Name: name, Status: "skipped", Reason: "不是普通文件"}
	}
	if item.MtimeMs <= 0 || info.ModTime().UnixMilli() != item.MtimeMs {
		return PlanClearResult{Name: name, Status: "skipped", Reason: "文件在扫描后被修改，已跳过（请重新扫描）"}
	}
	if err := s.removePath(KindData, path); err != nil {
		return PlanClearResult{Name: name, Status: "failed", Reason: err.Error()}
	}
	if _, statErr := os.Lstat(path); statErr == nil {
		return PlanClearResult{Name: name, Status: "failed", Reason: "删除后文件仍在（可能被占用）"}
	}
	return PlanClearResult{Name: name, Status: "deleted"}
}
