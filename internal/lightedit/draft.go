package lightedit

import (
	"crypto/sha256"
	"datalens/internal/atomfile"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

// The host resolves dir from application data, not the workspace. Limit both
// individual JSON entries and the entire store. Never evict another dirty file.
const (
	maxDraftText  = 32 << 20
	maxDraftBytes = 40 << 20
	maxDraftStore = 128 << 20
)

type draft struct {
	Path     string `json:"path"`
	Key      string `json:"key"`
	Version  string `json:"version"`
	Content  string `json:"content"`
	Checksum string `json:"checksum"`
}

var draftMu sync.Mutex

func location(dir, owner, path string) (string, string, error) {
	if !localPath(dir) || strings.ContainsRune(owner, 0) {
		return "", "", errors.New("恢复目录或归属标识无效")
	}
	key, err := Key(path)
	if err != nil {
		return "", "", err
	}
	name := fmt.Sprintf("light-%x.json", sha256.Sum256([]byte(owner+"\x00"+key)))
	return filepath.Join(dir, name), key, nil
}

func (d draft) checksum(name string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(filepath.Base(name)+"\x00"+d.Path+"\x00"+d.Key+"\x00"+d.Version+"\x00"+d.Content)))
}

func checkDir(dir string) error {
	st, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return errors.New("恢复目录不是普通目录")
	}
	return nil
}

func checkSpace(dir, name string, n int) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	total := int64(n)
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "light-") || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		stat, e := entry.Info()
		if e != nil {
			return e
		}
		if !stat.Mode().IsRegular() {
			return errors.New("恢复目录存在特殊文件，请检查")
		}
		if filepath.Base(name) != entry.Name() {
			total += stat.Size()
		}
	}
	if total > maxDraftStore {
		return errors.New("轻量编辑草稿已达 128 MB 上限，请先保存其他文档")
	}
	return nil
}

func WriteDraft(dir, owner, path, version, content string) error {
	if version == "" || len(version) > 1024 || len(content) > maxDraftText || !utf8.ValidString(content) {
		return errors.New("恢复草稿版本无效或文本超过 32 MB，原草稿已保留")
	}
	name, key, err := location(dir, owner, path)
	if err != nil {
		return err
	}
	d := draft{Path: path, Key: key, Version: version, Content: content}
	d.Checksum = d.checksum(name)
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	if len(b) > maxDraftBytes {
		return errors.New("恢复草稿编码后超过 40 MB，原草稿已保留")
	}
	draftMu.Lock()
	defer draftMu.Unlock()
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := checkDir(dir); err != nil {
		return err
	}
	if err := checkSpace(dir, name, len(b)); err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(name, b, 0600)
}

func ReadDraft(dir, owner, path string) (content, version string, ok bool, err error) {
	name, key, err := location(dir, owner, path)
	if err != nil {
		return "", "", false, err
	}
	draftMu.Lock()
	defer draftMu.Unlock()
	if err = checkDir(dir); err == nil {
		var info os.FileInfo
		info, err = os.Lstat(name)
		if err == nil && (!info.Mode().IsRegular() || info.Size() > maxDraftBytes) {
			return "", "", false, errors.New("恢复草稿文件类型或大小异常")
		}
	}
	if errors.Is(err, os.ErrNotExist) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	f, err := os.Open(name)
	if err != nil {
		return "", "", false, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxDraftBytes+1))
	if err != nil {
		return "", "", false, err
	}
	var d draft
	if len(b) > maxDraftBytes || json.Unmarshal(b, &d) != nil || d.Key != key || d.Version == "" || len(d.Content) > maxDraftText || d.Checksum != d.checksum(name) {
		return "", "", false, errors.New("恢复草稿不完整或版本不匹配，未自动覆盖")
	}
	return d.Content, d.Version, true, nil
}

func RemoveDraft(dir, owner, path string) error {
	name, _, err := location(dir, owner, path)
	if err != nil {
		return err
	}
	draftMu.Lock()
	defer draftMu.Unlock()
	if err = checkDir(dir); err == nil {
		var st os.FileInfo
		st, err = os.Lstat(name)
		if err == nil {
			if !st.Mode().IsRegular() {
				return errors.New("拒绝删除非普通草稿")
			}
			err = os.Remove(name)
		}
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
