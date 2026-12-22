package aimemory

// read.go: restricted settings-window memory listing and read-only preview.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	MaxPreviewBytes  = 256 << 10
	maxMemoryEntries = 500
	memoryTokenTTL   = 10 * time.Minute
)

type MemoryTarget struct {
	Dir      string
	Scope    string
	ScopeKey string
}

type Deps struct {
	ResolveSettings func(ctx context.Context, generation string) (MemoryTarget, error)
}

type Service struct {
	deps   Deps
	mu     sync.Mutex
	tokens map[string]memoryEntryToken
}

func New(deps Deps) *Service { return &Service{deps: deps} }

type memoryEntryToken struct {
	Name     string
	Scope    string
	ScopeKey string
	Expires  time.Time
}

type MemoryEntry struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"`
	TooLarge bool   `json:"tooLarge"`
}

type MemoryListResult struct {
	Scope   string        `json:"scope"`
	Entries []MemoryEntry `json:"entries"`
}

type MemoryReadResult struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Text     string `json:"text"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"`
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

func (s *Service) resolveTarget(ctx context.Context, generation string) (MemoryTarget, error) {
	if s == nil || s.deps.ResolveSettings == nil {
		return MemoryTarget{}, errors.New("当前版本不支持读取记忆目录")
	}
	target, err := s.deps.ResolveSettings(ctx, generation)
	if err != nil {
		return MemoryTarget{}, err
	}
	dir, err := resolveMemoryDir(target.Dir)
	if err != nil {
		return MemoryTarget{}, err
	}
	if target.Scope != "workspace" && target.Scope != "app" {
		return MemoryTarget{}, errors.New("记忆目录作用域无效")
	}
	if strings.TrimSpace(target.ScopeKey) == "" {
		return MemoryTarget{}, errors.New("记忆目录作用域标识缺失")
	}
	target.Dir = dir
	return target, nil
}

func (s *Service) cleanupTokensLocked(now time.Time) {
	for id, token := range s.tokens {
		if !now.Before(token.Expires) {
			delete(s.tokens, id)
		}
	}
}

func (s *Service) tokenForLocked(target MemoryTarget, name string, now time.Time) (string, error) {
	for id, token := range s.tokens {
		if token.Name == name && token.Scope == target.Scope && token.ScopeKey == target.ScopeKey && now.Before(token.Expires) {
			return id, nil
		}
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("生成记忆条目标识失败：%w", err)
	}
	id := hex.EncodeToString(raw)
	if s.tokens == nil {
		s.tokens = make(map[string]memoryEntryToken)
	}
	s.tokens[id] = memoryEntryToken{Name: name, Scope: target.Scope, ScopeKey: target.ScopeKey, Expires: now.Add(memoryTokenTTL)}
	return id, nil
}

func (s *Service) tokenValid(id, scopeKey, scope string, now time.Time) (memoryEntryToken, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupTokensLocked(now)
	token, ok := s.tokens[id]
	if !ok || token.ScopeKey != scopeKey || token.Scope != scope || !now.Before(token.Expires) {
		return memoryEntryToken{}, false
	}
	return token, true
}

func checkEntryFile(dir, file string) (os.FileInfo, error) {
	info, err := os.Lstat(file)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("记忆文件不能是符号链接")
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("记忆条目不是普通文件")
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, fmt.Errorf("无法解析记忆目录：%w", err)
	}
	realFile, err := filepath.EvalSymlinks(file)
	if err != nil {
		return nil, fmt.Errorf("无法解析记忆文件：%w", err)
	}
	expected := filepath.Join(realDir, filepath.Base(file))
	if foldPath(realFile) != foldPath(expected) || !pathWithin(realDir, realFile) {
		return nil, errors.New("记忆文件已越出记忆目录")
	}
	return info, nil
}

// AIMemoryList lists single-level .md entries of the memory directory for the
// current settings window scope. Missing directory returns an empty list.
func (s *Service) AIMemoryList(ctx context.Context, generation string) (MemoryListResult, error) {
	result := MemoryListResult{Entries: []MemoryEntry{}}
	target, err := s.resolveTarget(ctx, generation)
	if err != nil {
		return result, err
	}
	result.Scope = target.Scope
	info, err := os.Lstat(target.Dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return result, fmt.Errorf("读取记忆目录失败：%w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return result, errors.New("记忆目录不能是符号链接或目录联接")
	}
	if !info.IsDir() {
		return result, errors.New("记忆路径不是目录")
	}
	entries, err := os.ReadDir(target.Dir)
	if err != nil {
		return result, fmt.Errorf("读取记忆目录失败：%w", err)
	}
	type row struct {
		name     string
		size     int64
		modified int64
		tooLarge bool
	}
	var rows []row
	for _, entry := range entries {
		name := entry.Name()
		if _, err := resolveMemoryFile(target.Dir, name); err != nil {
			continue
		}
		file := filepath.Join(target.Dir, name)
		fi, err := checkEntryFile(target.Dir, file)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return result, err
		}
		rows = append(rows, row{name: name, size: fi.Size(), modified: fi.ModTime().UnixMilli(), tooLarge: fi.Size() > MaxPreviewBytes})
	}
	if len(rows) > maxMemoryEntries {
		return result, fmt.Errorf("记忆目录条目过多（上限 %d）", maxMemoryEntries)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].name < rows[j].name })
	now := time.Now()
	s.mu.Lock()
	s.cleanupTokensLocked(now)
	s.mu.Unlock()
	for _, item := range rows {
		s.mu.Lock()
		id, err := s.tokenForLocked(target, item.name, now)
		s.mu.Unlock()
		if err != nil {
			return result, err
		}
		result.Entries = append(result.Entries, MemoryEntry{ID: id, Name: item.name, Size: item.size, Modified: item.modified, TooLarge: item.tooLarge})
	}
	return result, nil
}

// AIMemoryRead previews one entry by the opaque ID issued for this scope.
func (s *Service) AIMemoryRead(ctx context.Context, generation string, id string) (MemoryReadResult, error) {
	result := MemoryReadResult{}
	target, err := s.resolveTarget(ctx, generation)
	if err != nil {
		return result, err
	}
	if strings.TrimSpace(id) == "" {
		return result, errors.New("缺少记忆条目标识")
	}
	token, ok := s.tokenValid(id, target.ScopeKey, target.Scope, time.Now())
	if !ok {
		return result, errors.New("记忆条目已失效或不属于当前工作区，请重新打开记忆列表")
	}
	file, err := resolveMemoryFile(target.Dir, token.Name)
	if err != nil {
		return result, err
	}
	fi, err := checkEntryFile(target.Dir, file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, errors.New("记忆文件不存在或已被移除")
		}
		return result, err
	}
	if fi.Size() > MaxPreviewBytes {
		return result, fmt.Errorf("记忆文件过大（%d 字节，上限 %d），无法预览", fi.Size(), MaxPreviewBytes)
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return result, fmt.Errorf("读取记忆文件失败：%w", err)
	}
	if len(raw) > MaxPreviewBytes {
		return result, fmt.Errorf("记忆文件过大（%d 字节，上限 %d），无法预览", len(raw), MaxPreviewBytes)
	}
	if !utf8.Valid(raw) {
		return result, errors.New("记忆文件不是有效的 UTF-8 文本")
	}
	result.ID = id
	result.Name = token.Name
	result.Text = string(raw)
	result.Size = int64(len(raw))
	result.Modified = fi.ModTime().UnixMilli()
	return result, nil
}
