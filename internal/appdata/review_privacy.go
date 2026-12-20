package appdata

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Review bodies are private application state. Tool tier "full" is not a
// grant to read another chat's saved receipts via ordinary filesystem APIs.
const TurnReviewDir = "ai-turn-review"

var ErrPrivateReview = errors.New("private turn-review storage is not accessible here")

func reviewComparePath(p string) string {
	if runtime.GOOS == "windows" {
		lower := strings.ToLower(p)
		if strings.HasPrefix(lower, "\\\\?\\unc\\") {
			return "\\\\" + p[8:]
		}
		if strings.HasPrefix(lower, "\\\\?\\") && len(p) > 6 && p[5] == ':' {
			return p[4:]
		}
	}
	return p
}
func pathContains(parent, child string) bool {
	parent, child = reviewComparePath(parent), reviewComparePath(child)
	rel, err := filepath.Rel(parent, child)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}
func resolveReviewPath(p string) (string, error) {
	p, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	var tail []string
	for {
		real, e := filepath.EvalSymlinks(p)
		if e == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				real = filepath.Join(real, tail[i])
			}
			return real, nil
		}
		if !errors.Is(e, os.ErrNotExist) {
			return "", e
		}
		if _, le := os.Lstat(p); le == nil {
			return "", e
		} // dangling link: don't reconstruct as a regular future path
		next := filepath.Dir(p)
		if next == p {
			return "", e
		}
		tail = append(tail, filepath.Base(p))
		p = next
	}
}

// Covers exact subtree reads and scans/copies from an ancestor. A project
// directory with the same basename remains ordinary. No workspace traversal.
func BlocksTurnReview(path string, tree bool) bool {
	base := Root()
	if base == "" || path == "" {
		return false
	}
	private := filepath.Join(base, TurnReviewDir)
	abs, err := filepath.Abs(path)
	if err != nil {
		return true
	}
	if pathContains(private, abs) {
		return true
	}
	if _, e := os.Lstat(private); errors.Is(e, os.ErrNotExist) {
		return false
	}
	pr, err := filepath.EvalSymlinks(private)
	if err != nil {
		return true
	}
	if tree && pathContains(abs, private) {
		return true
	}
	target, err := resolveReviewPath(abs)
	if err != nil {
		return true
	}
	return pathContains(pr, target) || (tree && pathContains(target, pr))
}

// TurnReviewScanMask lets a scan of home or a drive continue, while pruning
// only the private directory. WalkDir does not descend links. Resolving the
// starting directory also handles scans started from a junction. Positive
// masks compare directory identity as well as path so a same-name project
// folder remains searchable. Nil = no private descendant on this path.
func TurnReviewScanMask(root string) func(string, os.DirEntry) bool {
	base := Root()
	if base == "" || root == "" {
		return nil
	}
	private := filepath.Join(base, TurnReviewDir)
	abs, e := filepath.Abs(root)
	if e != nil {
		return nil
	}
	real, re := resolveReviewPath(abs)
	pr, pe := resolveReviewPath(private)
	var protected []string
	if pathContains(abs, private) {
		protected = append(protected, private)
	}
	if re == nil && pe == nil && pathContains(real, pr) {
		if rel, err := filepath.Rel(reviewComparePath(real), reviewComparePath(pr)); err == nil {
			protected = append(protected, filepath.Join(abs, rel))
		}
	}
	if len(protected) == 0 {
		return nil
	}
	pi, _ := os.Stat(private)
	return func(path string, entry os.DirEntry) bool {
		if entry == nil {
			return false
		}
		for _, x := range protected {
			if pathContains(x, path) {
				return true
			}
		}
		if pi != nil && entry.IsDir() {
			if info, e := entry.Info(); e != nil || os.SameFile(pi, info) {
				return true
			}
		}
		return false
	}
}
