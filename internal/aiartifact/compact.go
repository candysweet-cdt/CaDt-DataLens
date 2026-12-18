package aiartifact

// 会话正文不放入向工具全局放行的 ai-artifacts 子树；走 session_history
// 的本会话参数读取。现有 binding 不扩张。清理只触及这个功能自己的文件。
import (
	"datalens/internal/appdata"
	"datalens/internal/atomfile"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

const compactDirName = "ai-compact-history"

var compactKey = regexp.MustCompile("^compact-history-[a-z0-9]{1,18}-[0-9a-f]{8}$")
var compactMu sync.Mutex

func compactDirectory(id string) string {
	base := appdata.Root()
	parts := strings.Split(id, "::")
	if base == "" || len(parts) > 2 {
		return ""
	}
	d := filepath.Join(base, compactDirName)
	for _, part := range parts {
		if part == "" || part != sanitize(part, 64) {
			return ""
		}
		d = filepath.Join(d, part)
	}
	return d
}
func compactFile(id, name string) (string, error) {
	d := compactDirectory(id)
	if d == "" || !compactKey.MatchString(name) {
		return "", errors.New("无效的会话归档键")
	}
	return filepath.Join(d, name+".txt"), nil
}
func writeCompact(id, name, body string) (string, error) {
	p, err := compactFile(id, name)
	if err != nil {
		return "", err
	}
	if len(body) > MaxBytes {
		return "", ErrTooLarge
	}
	compactMu.Lock()
	defer compactMu.Unlock()
	d := filepath.Dir(p)
	if err = os.MkdirAll(d, 0700); err != nil {
		return "", err
	}
	if err = atomfile.WriteFileAtomicMode(p, []byte(body), 0600); err != nil {
		return "", err
	}
	entries, err := os.ReadDir(d)
	if err != nil {
		return "", err
	}
	var keys []os.FileInfo
	for _, e := range entries {
		if e.Name() == filepath.Base(p) || !strings.HasSuffix(e.Name(), ".txt") || !compactKey.MatchString(strings.TrimSuffix(e.Name(), ".txt")) || !e.Type().IsRegular() {
			continue
		}
		info, eerr := e.Info()
		if eerr != nil {
			return "", eerr
		}
		keys = append(keys, info)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].ModTime().Equal(keys[j].ModTime()) {
			return keys[i].Name() > keys[j].Name()
		}
		return keys[i].ModTime().After(keys[j].ModTime())
	})
	for i := 4; i < len(keys); i++ {
		if err = os.Remove(filepath.Join(d, keys[i].Name())); err != nil && !os.IsNotExist(err) {
			return "", err
		}
	}
	return p, nil
}
func readCompact(id, name string) (string, error) {
	p, err := compactFile(id, name)
	if err != nil {
		return "", err
	}
	f, err := os.Lstat(p)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !f.Mode().IsRegular() || f.Size() > MaxBytes {
		return "", ErrTooLarge
	}
	b, err := os.ReadFile(p)
	return string(b), err
}
