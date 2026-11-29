// Package filehash：文件哈希计算（候选功能路线图 §4.5）。
//
// 纯引擎包：不 import main、不碰 Wails。Service 只暴露一个绑定 ComputeFileHash——
// 前端文件树右键「计算哈希」经它拿到 MD5 / SHA-1 / SHA-256 / SHA-512。
// 流式读取（io.Copy 32KB 缓冲），大文件不全量进内存；只读源文件，不修改任何字节。
package filehash

import (
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Service 只放需要暴露给前端的导出方法（服务化嵌入约定，见 AGENTS.md）。
type Service struct{}

// Result 是 ComputeFileHash 的返回形状（前端直接按 JSON 字段消费）。
type Result struct {
	Path      string            `json:"path"`
	Size      int64             `json:"size"`
	ElapsedMs int64             `json:"elapsedMs"`
	Hashes    map[string]string `json:"hashes"` // 归一化后的算法名（小写）→ 十六进制摘要
}

// algorithms 返回支持的算法清单（小写、稳定顺序）。包内私有：前端自维护同序清单，
// 导出版本无消费方（审查发现：死导出 API）。
func algorithms() []string {
	return []string{"md5", "sha1", "sha256", "sha512"}
}

// newHasher 按算法名造 hash 实例；未知算法返回错误（调用方已先行校验，这里兜底）。
func newHasher(algorithm string) (hash.Hash, error) {
	switch algorithm {
	case "md5":
		return md5.New(), nil
	case "sha1":
		return sha1.New(), nil
	case "sha256":
		return sha256.New(), nil
	case "sha512":
		return sha512.New(), nil
	default:
		return nil, fmt.Errorf("不支持的算法 %q（可用 %s）", algorithm, strings.Join(algorithms(), " / "))
	}
}

// normalizeAlgorithms 归一化算法清单：trim + 小写、去重、保序；空清单默认 SHA-256
// （路线图 §4.5「默认推荐 SHA-256」）；未知算法返回错误。
func normalizeAlgorithms(requested []string) ([]string, error) {
	supported := map[string]bool{}
	for _, name := range algorithms() {
		supported[name] = true
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(requested))
	for _, raw := range requested {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" || seen[name] {
			continue
		}
		if !supported[name] {
			return nil, fmt.Errorf("不支持的算法 %q（可用 %s）", raw, strings.Join(algorithms(), " / "))
		}
		seen[name] = true
		out = append(out, name)
	}
	if len(out) == 0 {
		return []string{"sha256"}, nil
	}
	return out, nil
}

// ComputeFileHash 一次读盘同时计算多种算法的摘要。
// 空算法清单默认 SHA-256；路径是目录、文件不存在、算法未知都返回明确错误。
func (s *Service) ComputeFileHash(path string, algorithms []string) (*Result, error) {
	names, err := normalizeAlgorithms(algorithms)
	if err != nil {
		return nil, err
	}
	cleanPath := strings.TrimSpace(path)
	if cleanPath == "" {
		return nil, fmt.Errorf("路径为空")
	}
	info, err := os.Stat(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取文件 %s: %w", filepath.Base(cleanPath), err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("%s 是目录，仅支持文件哈希", filepath.Base(cleanPath))
	}
	hashers := make([]hash.Hash, 0, len(names))
	writers := make([]io.Writer, 0, len(names))
	for _, name := range names {
		h, err := newHasher(name)
		if err != nil {
			return nil, err
		}
		hashers = append(hashers, h)
		writers = append(writers, h)
	}
	started := time.Now()
	file, err := os.Open(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("无法打开文件 %s: %w", filepath.Base(cleanPath), err)
	}
	defer file.Close() //nolint:errcheck // 只读句柄，关闭失败无数据影响
	if _, err := io.Copy(io.MultiWriter(writers...), file); err != nil {
		return nil, fmt.Errorf("读取文件失败: %w", err)
	}
	hashes := make(map[string]string, len(names))
	for i, name := range names {
		hashes[name] = hex.EncodeToString(hashers[i].Sum(nil))
	}
	return &Result{
		Path:      cleanPath,
		Size:      info.Size(),
		ElapsedMs: time.Since(started).Milliseconds(),
		Hashes:    hashes,
	}, nil
}
