// Package lightedit contains single-document editing and recovery, independent
// of how the calling window was created. Authorization belongs to the host:
// these functions take its bound path, never an arbitrary renderer path.
package lightedit

import (
	"crypto/sha256"
	"datalens/internal/chardec"
	"datalens/internal/fileio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"
)

var ErrConflict = errors.New("文件已被外部修改、删除或替换，请比较或重新加载")

// Only the single local document chosen by the host. In particular, Windows
// device namespaces and alternate streams are not ordinary editable paths.
func localPath(path string) bool {
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return false
	}
	if runtime.GOOS != "windows" {
		return true
	}
	vol := filepath.VolumeName(path)
	if len(vol) != 2 || vol[1] != ':' {
		return false
	}
	rel := strings.TrimLeft(path[len(vol):], "\\/")
	return filepath.IsLocal(rel) && !strings.Contains(rel, ":")
}

func Key(path string) (string, error) {
	if !localPath(path) {
		return "", errors.New("请选择本地文件的绝对路径")
	}
	key, err := fileio.DocumentKey(path)
	if err != nil {
		return "", err
	}
	if !localPath(key) {
		return "", errors.New("链接目标不是本地普通文件")
	}
	return key, nil
}

// Keep the editor's original encoding and newline convention even if a save
// leaves ASCII-only bytes or a single line. The host stores this opaque token.
func token(d *fileio.FileData) string {
	return d.Version + "|" + d.Enc + "|" + d.Eol
}

func Open(path string) (*fileio.FileData, string, error) {
	if _, err := Key(path); err != nil {
		return nil, "", err
	}
	d, err := (&fileio.Files{}).OpenFile(path, "auto")
	if err != nil {
		return nil, "", err
	}
	if d.IsDir || d.Version == "" {
		return nil, "", errors.New("请选择单个文件")
	}
	return d, token(d), nil
}

// Ace normalizes line endings. Decline to edit rather than silently rewriting
// mixed line endings, lone CRs or bytes the chosen decoder cannot round-trip.
func ReadOnlyReason(d *fileio.FileData) string {
	switch {
	case d == nil || d.IsDir || d.Version == "":
		return "未载入普通文件"
	case d.Binary || d.Image || d.Audio || d.Video || d.Model || d.Pdf || d.Document != "":
		return "只读预览，请在完整界面打开"
	case d.Large:
		return "文本超过 10 MB，当前仅支持只读"
	}
	if reason := fileio.EditIssue(d); reason != "" {
		return reason
	}
	if strings.ContainsRune(d.Content, 0) || !utf8.ValidString(d.Content) {
		return "包含无法无损显示的字符，请在完整界面打开"
	}
	if strings.ContainsRune(d.Content, '\r') {
		rest := strings.ReplaceAll(d.Content, "\r\n", "")
		if strings.ContainsAny(rest, "\r\n") {
			return "包含混合换行或单独 CR，请在完整界面打开"
		}
	}
	if d.Enc != "utf-8" {
		bytes, err := chardec.BuildDocumentBytes(d.Content, d.Eol, d.HasBom, d.Enc)
		if err != nil || !strings.HasSuffix(d.Version, fmt.Sprintf(":%x", sha256.Sum256(bytes))) {
			return "原编码无法无损往返，请在完整界面选择编码"
		}
	}
	return ""
}

func Changed(path, version string) (bool, error) {
	if _, err := Key(path); err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, fileio.ErrFileChanged) {
			return true, nil
		}
		return true, err
	}
	baseline, _, ok := strings.Cut(version, "|")
	if !ok || baseline == "" {
		return true, ErrConflict
	}
	current, err := fileio.DocumentVersion(path)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, fileio.ErrFileChanged) {
		return true, nil
	}
	return err != nil || current != baseline, err
}

func Save(path, content, version string) (string, error) {
	parts := strings.Split(version, "|")
	if len(parts) != 3 || parts[0] == "" || (parts[2] != "lf" && parts[2] != "crlf") {
		return "", ErrConflict
	}
	if _, err := Key(path); err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, fileio.ErrFileChanged) {
			return "", ErrConflict
		}
		return "", err
	}
	if len(content) > 32<<20 || !utf8.ValidString(content) || strings.ContainsRune(content, 0) ||
		(strings.ContainsRune(content, '\r') && strings.ContainsRune(strings.ReplaceAll(content, "\r\n", ""), '\r')) {
		return "", errors.New("文本包含无效字符或过大，未写入")
	}
	files := &fileio.Files{}
	d, err := files.OpenFile(path, parts[1])
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, fileio.ErrFileChanged) {
		return "", ErrConflict
	}
	if err != nil {
		return "", err
	}
	if d.Version != parts[0] || d.Enc != parts[1] {
		return "", ErrConflict
	}
	if reason := ReadOnlyReason(d); reason != "" {
		return "", errors.New(reason)
	}
	raw, err := chardec.BuildDocumentBytes(content, parts[2], d.HasBom, d.Enc)
	if err != nil {
		return "", err
	}
	if len(raw) > 10<<20 || chardec.LooksBinary(raw) {
		return "", errors.New("写入后将超出可编辑文本范围，请另存副本")
	}
	// Recheck the exact source version in the same commit path as a full
	// window. A save in another window during decoding cannot pass this check.
	result, err := files.SaveFileChecked(path, content, parts[2], d.HasBom, d.Enc, d.Version)
	if err != nil {
		return "", err
	}
	if !result.OK || result.Conflict || result.Version == "" {
		return "", ErrConflict
	}
	return result.Version + "|" + d.Enc + "|" + parts[2], nil
}
