package fileio

import (
	"bytes"
	"datalens/internal/appdata"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

type CaDtDiagnosticSource struct {
	File     *FileData `json:"file"`
	Line     int       `json:"line"`
	Column   int       `json:"column"`
	Length   int       `json:"length"`
	LineText string    `json:"lineText"`
}

var errCaDtDiagnostic = errors.New("CaDt 源码位置已失效或不在入口目录内，请重新运行")

func validCaDtSourceName(rel string) bool {
	if len(rel) > 1024 || !utf8.ValidString(rel) || !strings.EqualFold(filepath.Ext(rel), ".cdt") ||
		strings.ContainsAny(rel, "\\:\"<>|*?") || strings.ContainsFunc(rel, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	}) {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return false
		}
	}
	return filepath.IsLocal(filepath.FromSlash(rel))
}

// OpenCaDtDiagnosticSource is called only on a user's click. OpenRoot confines
// the read even if an intermediate link changes while navigating. The editor
// uses this validated snapshot rather than reopening an untrusted path.
func (f *Files) OpenCaDtDiagnosticSource(entry, rel string, line, scalar, start, end, qstart, qend int) (*CaDtDiagnosticSource, error) {
	if !filepath.IsAbs(entry) || !strings.EqualFold(filepath.Ext(entry), ".cdt") || !validCaDtSourceName(rel) {
		return nil, errCaDtDiagnostic
	}
	parent := filepath.Dir(entry)
	// Refuse aliases/reparse traversal; the source root is the real entry parent.
	physical, err := filepath.EvalSymlinks(parent)
	if err != nil || pathID(parent) != pathID(physical) {
		return nil, errCaDtDiagnostic
	}
	rel = filepath.FromSlash(rel)
	path := filepath.Join(physical, rel)
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || pathID(path) != pathID(resolved) ||
		appdata.BlocksTurnReview(path, false) {
		return nil, errCaDtDiagnostic
	}
	root, err := os.OpenRoot(physical)
	if err != nil {
		return nil, errCaDtDiagnostic
	}
	defer root.Close()
	s, err := snapshotFrom(root.Stat, root.Open, rel, true, heavyFileBytes)
	if err != nil || !s.single {
		return nil, errCaDtDiagnostic
	}
	result, ok := cadtSourcePosition(s.raw, line, scalar, start, end, qstart, qend)
	if !ok {
		return nil, errCaDtDiagnostic
	}
	data, err := decodeFile(path, "utf-8", s.info, s.raw)
	if err != nil || data.Binary || data.IsDir || data.Large {
		return nil, errCaDtDiagnostic
	}
	data.Version = s.version
	if s.info.Mode().Perm()&0222 == 0 {
		data.readOnly = "文件为只读"
	}
	result.File = data
	return result, nil
}

func cadtSourcePosition(raw []byte, line, scalar, start, end, qstart, qend int) (*CaDtDiagnosticSource, bool) {
	if !utf8.Valid(raw) || line < 1 || scalar < 1 || start < 0 || end <= start || end > len(raw) ||
		end-start > 512 || qstart < start || qstart >= len(raw) || qend != qstart+1 || raw[qstart] != '?' {
		return nil, false
	}
	sourceStart := 0
	if bytes.HasPrefix(raw, []byte{0xef, 0xbb, 0xbf}) {
		sourceStart = 3
	}
	if start < sourceStart || !utf8.RuneStart(raw[start]) || (end < len(raw) && !utf8.RuneStart(raw[end])) {
		return nil, false
	}
	prefix := raw[sourceStart:start]
	if bytes.Count(prefix, []byte{'\n'})+1 != line {
		return nil, false
	}
	rowStart := sourceStart
	if i := bytes.LastIndexByte(prefix, '\n'); i >= 0 {
		rowStart += i + 1
	}
	visiblePrefix := raw[rowStart:start]
	if utf8.RuneCount(visiblePrefix)+1 != scalar {
		return nil, false
	}
	rowEnd := len(raw)
	if i := bytes.IndexByte(raw[start:], '\n'); i >= 0 {
		rowEnd = start + i
	}
	if rowEnd > rowStart && raw[rowEnd-1] == '\r' {
		rowEnd--
	}
	if end > rowEnd {
		return nil, false
	}
	token := string(raw[start:end])
	if token != "?" && strings.ContainsFunc(token, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_'
	}) {
		return nil, false
	}
	utf16Units := func(s string) int { return len(utf16.Encode([]rune(s))) }
	return &CaDtDiagnosticSource{Line: line, Column: utf16Units(string(visiblePrefix)) + 1, Length: utf16Units(token), LineText: string(raw[rowStart:rowEnd])}, true
}
