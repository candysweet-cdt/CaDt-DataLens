// Project maps use one managed directory. A missing directory stays absent
// until explicit creation. Source reads never follow a user supplied link.
package fileio

import (
	"crypto/sha256"
	"datalens/internal/atomfile"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

type MapRequest struct {
	WorkspaceID string `json:"workspaceId"`
	RootID      string `json:"rootId"`
	Digest      string `json:"digest"`
	Workspace   string `json:"workspace"`
	Root        string `json:"root"`
	Revision    int    `json:"revision"`
	Action      string `json:"action"`
	Name        string `json:"name"`
	Text        string `json:"text"`
	Version     string `json:"version"`
	Alias       string `json:"alias"`
	Start       int    `json:"start"`
	End         int    `json:"end"`
}

func mapName(name string) bool {
	return filepath.IsLocal(name) && filepath.Base(name) == name && !strings.ContainsAny(name, "/\\:") && strings.EqualFold(filepath.Ext(name), ".dlmap")
}

func ManagedMap(root string, r MapRequest) (any, error) {
	return managedMap(root, r, nil)
}

// ManageMapEntry only accepts a current managed file and a checked version.
// Recycling is supplied by the host, with no permanent deletion fallback.
func ManageMapEntry(root string, r MapRequest, recycle func(string) error) (any, error) {
	if r.Action != "rename" && r.Action != "recycle" {
		return nil, errors.New("不支持的逻辑图管理操作")
	}
	return managedMap(root, r, recycle)
}

func managedMap(root string, r MapRequest, recycle func(string) error) (any, error) {
	dir := filepath.Join(root, "maps")
	for _, path := range []string{root, dir} {
		info, err := os.Lstat(path)
		if errors.Is(err, fs.ErrNotExist) {
			if r.Action == "list" {
				return []string{}, nil
			}
			if r.Action != "create" {
				return nil, err
			}
			if err = os.MkdirAll(path, 0700); err != nil {
				return nil, err
			}
			info, err = os.Lstat(path)
		}
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("图目录不可用或包含链接")
		}
		real, e := filepath.EvalSymlinks(path)
		if e != nil || pathID(real) != pathID(filepath.Clean(path)) {
			return nil, errors.New("图目录不允许重定向")
		}
	}
	if r.Action == "list" {
		entries, err := os.ReadDir(dir)
		names := []string{}
		for _, e := range entries {
			if e.Type().IsRegular() && mapName(e.Name()) {
				names = append(names, e.Name())
			}
		}
		return names, err
	}
	if !mapName(r.Name) {
		return nil, errors.New("无效图文件名")
	}
	path := filepath.Join(dir, r.Name)
	if r.Action == "rename" || r.Action == "recycle" {
		return changeMapEntry(path, r, recycle)
	}
	if r.Action == "open" {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			return nil, errors.New("图文件不存在或为链接")
		}
		return (&Files{}).OpenFile(path, "utf-8")
	}
	raw := []byte(r.Text)
	var header struct {
		Format, MapID, Root string
		Version             int
	}
	if len(raw) > 2<<20 || !utf8.Valid(raw) || json.Unmarshal(raw, &header) != nil || header.Format != "dlmap" || header.Version != 1 || header.MapID == "" || header.Root == "" {
		return nil, errors.New("逻辑图格式或大小无效")
	}
	switch r.Action {
	case "create":
		if err := atomfile.CreateFileAtomic(path, raw); err != nil {
			return nil, err
		}
	case "save":
		info, err := os.Lstat(path)
		if !strings.HasPrefix(r.Version, "v1:") || err != nil || !info.Mode().IsRegular() {
			return nil, ErrFileChanged
		}
		result, err := saveChecked(path, raw, r.Version)
		if err != nil {
			return nil, err
		}
		if !result.OK {
			return nil, ErrFileChanged
		}
	default:
		return nil, errors.New("未知逻辑图操作")
	}
	now, err := readSnapshot(path, true)
	if err != nil || now.hash != sha256.Sum256(raw) {
		return nil, errors.New("保存后回读不一致，请核对磁盘版本")
	}
	return &SaveFileResult{OK: true, Version: now.version, Mtime: formatFileMtime(now.info.ModTime())}, nil
}

func changeMapEntry(path string, r MapRequest, recycle func(string) error) (any, error) {
	if !strings.HasPrefix(r.Version, "v1:") {
		return nil, ErrFileChanged
	}
	lock := documentLock(path)
	lock.Lock()
	defer lock.Unlock()
	target, err := physicalPath(path)
	if err != nil || pathID(target) != pathID(path) {
		return nil, ErrFileChanged
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0222 == 0 {
		return nil, errors.New("只能管理可写的普通图文件")
	}
	now, err := snapshotLimit(path, true, 2<<20)
	if err != nil || !now.single || now.version != r.Version {
		return nil, ErrFileChanged
	}
	if r.Action == "rename" {
		if !mapName(r.Text) || strings.EqualFold(r.Name, r.Text) || strings.TrimSpace(r.Text) != r.Text {
			return nil, errors.New("请指定不同的逻辑图文件名")
		}
		dest := filepath.Join(filepath.Dir(path), r.Text)
		if err := atomfile.RenameFileExclusive(path, dest); err != nil {
			return nil, err
		}
		return r.Text, nil
	}
	if recycle == nil {
		return nil, errors.New("回收站不可用")
	}
	if err := recycle(path); err != nil {
		return nil, err
	}
	return r.Name, nil
}

func CheckMapSource(name string) error {
	r := MapRequest{Name: name}
	deny := errors.New("仅允许工作区内普通源码文件")
	if !fs.ValidPath(r.Name) || strings.ContainsAny(r.Name, "\\:") || !filepath.IsLocal(filepath.FromSlash(r.Name)) {
		return deny
	}
	for _, part := range strings.Split(strings.ToLower(r.Name), "/") {
		if strings.HasPrefix(part, ".") || strings.TrimRight(part, " .") != part {
			return deny
		}
		switch part {
		case "node_modules", "dist", "vendor", "build", "target", "credentials", "secrets":
			return deny
		}
	}
	switch strings.ToLower(filepath.Ext(r.Name)) {
	case ".ts", ".tsx", ".js", ".jsx", ".mjs", ".go", ".py", ".rs", ".java", ".c", ".cpp", ".h", ".cs", ".md", ".css", ".html", ".vue", ".rb", ".php", ".kt", ".swift", ".sql", ".sh", ".ps1":
	default:
		return deny
	}
	return nil
}
func MapExcerpt(root string, r MapRequest) (any, error) {
	handle, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	defer handle.Close()
	raw, err := mapSourceText(handle, r.Name)
	if err != nil {
		return nil, err
	}
	return MapLines(raw, r)
}

func mapSourceText(handle *os.Root, path string) (string, error) {
	if err := CheckMapSource(path); err != nil {
		return "", err
	}
	deny := errors.New("不允许链接")
	name := filepath.FromSlash(path)
	for p := name; p != "."; p = filepath.Dir(p) {
		info, e := handle.Lstat(p)
		if e != nil {
			return "", e
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", deny
		}
	}
	s, err := snapshotFrom(handle.Stat, handle.Open, name, true, 1<<20)
	if err != nil {
		return "", err
	}
	if !s.single {
		return "", deny
	}
	return string(s.raw), nil
}

func MapLines(text string, r MapRequest) (any, error) {
	if !utf8.ValidString(text) || strings.ContainsRune(text, 0) || len(text) > 1<<20 {
		return nil, errors.New("仅支持 1 MiB 内 UTF-8 文本")
	}
	lines := strings.Split(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(strings.TrimPrefix(text, "\ufeff")), "\n")
	if r.Start < 1 || r.End < r.Start || r.End-r.Start >= len(lines) {
		return nil, errors.New("引用行段已失效")
	}
	width := r.End - r.Start + 1
	start := r.Start
	digest := func(at int) string {
		part := strings.Join(lines[at-1:at-1+width], "\n")
		return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(part)))
	}
	// Bound worst-case cost; a partial scan never proves uniqueness.
	if r.Digest != "" && (r.End > len(lines) || digest(start) != r.Digest) && width <= 128 && len(lines) < 50000 && len(text)*width <= 32<<20 {
		found := 0
		for i := 1; i <= len(lines)-width+1; i++ {
			if digest(i) != r.Digest {
				continue
			}
			if found != 0 {
				return nil, errors.New("原片段多处匹配，请手动定位")
			}
			found = i
		}
		if found != 0 {
			start = found
		}
	}
	if start > len(lines)-width+1 {
		return nil, errors.New("引用行段已失效")
	}
	snippet := strings.Join(lines[start-1:start-1+width], "\n")
	return map[string]any{"text": snippet, "digest": digest(start), "start": start, "end": start + width - 1}, nil
}
