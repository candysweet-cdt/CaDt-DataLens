package fileio

// Optional evidence from the ordinary version-checked write. This is not a
// lock over arbitrary OS writers and is not an API for reversing mutations.
import (
	"bytes"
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
	absent, attempted bool
	allowed           func() bool
	receipt           *WriteReceipt
}

func receiptText(raw []byte) bool { return utf8.Valid(raw) && bytes.IndexByte(raw, 0) < 0 }

// SaveTextWithReceipt is a Go-only entry. expectAbsent is a real no-replace
// condition, not SaveFileChecked's legacy empty-string unconditional save.
// Only ErrReceiptUnavailable guarantees that no mutation was attempted.
func SaveTextWithReceipt(path, content, eol string, bom bool, encoding, expected string, expectAbsent bool, allowed func() bool) (*SaveFileResult, *WriteReceipt, error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "auto", "utf-8", "utf8", "us-ascii":
	default:
		return nil, nil, ErrReceiptUnavailable
	}
	if allowed == nil || (!expectAbsent && !strings.HasPrefix(expected, "v1:")) || (expectAbsent && expected != "") || len(content) > receiptLimit || !allowed() {
		return nil, nil, ErrReceiptUnavailable
	}
	raw, err := chardec.BuildDocumentBytes(content, eol, bom, encoding)
	if err != nil {
		return nil, nil, err
	}
	if len(raw) > receiptLimit || !receiptText(raw) {
		return nil, nil, ErrReceiptUnavailable
	}
	capture := receiptCapture{absent: expectAbsent, allowed: allowed}
	saved, err := saveCheckedReceipt(path, raw, expected, &capture)
	if capture.attempted && errors.Is(err, ErrReceiptUnavailable) {
		return nil, nil, errors.New("write outcome unconfirmed")
	}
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
