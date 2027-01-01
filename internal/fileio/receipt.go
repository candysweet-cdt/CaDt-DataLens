package fileio

// Optional evidence from the ordinary version-checked write. This is not a
// lock over arbitrary OS writers and is not an API for reversing mutations.
import (
	"bytes"
	"datalens/internal/appdata"
	"datalens/internal/chardec"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const receiptLimit = 256 << 10

var ErrReceiptUnavailable = errors.New("turn review unavailable before write")

type WriteReceipt struct {
	Before, After, BeforeVersion, AfterVersion string
	BeforeExists                               bool
}
type receiptCapture struct {
	absent  bool
	observe bool
	valid   func() bool
	receipt *WriteReceipt
}

func receiptText(raw []byte) bool { return utf8.Valid(raw) && bytes.IndexByte(raw, 0) < 0 }

// CheckedTextWrite 的版本条件、写权和可选回执彼此独立。仅 Go 调用，不接受前端提供的前态。
type CheckedTextWrite struct {
	Path, Content, EOL, Encoding, Expected string
	BOM, Absent, Observe                   bool
}

func SaveTurnText(w CheckedTextWrite, valid func() bool) (*SaveFileResult, *WriteReceipt, error) {
	if appdata.BlocksTurnReview(w.Path, false) {
		return nil, nil, appdata.ErrPrivateReview
	}
	if valid == nil || w.Absent != (strings.TrimSpace(w.Expected) == "") {
		return nil, nil, errors.New("缺少写入版本条件或写权")
	}
	raw, err := chardec.BuildDocumentBytes(w.Content, w.EOL, w.BOM, w.Encoding)
	if err != nil {
		return nil, nil, err
	}
	observe := w.Observe && (w.Absent || strings.HasPrefix(w.Expected, "v1:")) && len(raw) <= receiptLimit && receiptText(raw)
	switch strings.ToLower(strings.TrimSpace(w.Encoding)) {
	case "", "auto", "utf-8", "utf8", "us-ascii":
	default:
		observe = false
	}
	capture := receiptCapture{absent: w.Absent, observe: observe, valid: valid}
	saved, err := saveCheckedReceipt(w.Path, raw, w.Expected, &capture)
	return saved, capture.receipt, err
}

// DirectoryReviewKey binds persisted reviews to a real directory, not just a
// recycled pathname. Aliased workspace roots intentionally degrade to no capture.
func DirectoryReviewKey(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", ErrReceiptUnavailable
	}
	real, err := physicalPath(path)
	if err != nil || pathID(real) != pathID(filepath.Clean(path)) {
		return "", ErrReceiptUnavailable
	}
	f, err := os.Open(real)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.IsDir() {
		return "", ErrReceiptUnavailable
	}
	id, _, err := fileIdentity(f, info)
	if err != nil {
		return "", err
	}
	return pathID(real) + "|" + id, nil
}
