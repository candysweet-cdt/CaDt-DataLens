package sessionstore

import (
	"context"
	"crypto/sha256"
	"datalens/internal/fileio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func reviewTokenID(v string) bool {
	if v == "" || len(v) > 160 || v == "." || v == ".." {
		return false
	}
	for _, c := range v {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("._:-", c)) {
			return false
		}
	}
	return true
}

// Read/seal look up the original session's recorded workspace; caller input does
// not grant access. Unbound sessions and aliased roots fail closed.
//
// The window's currently viewed workspace is deliberately NOT consulted: in a
// multi-workspace window the workspace view can be switched at any time without
// changing any session's binding or any write target (writes use the session's
// own root). Comparing against the viewport workspace used to turn a normal
// workspace switch into a mid-turn revocation of every write in the turn.
func (s *Service) reviewAccess(ctx context.Context, id, workspace string) (scope, root string, err error) {
	if s.reviews == nil || s.owner(ctx) == "" || !ValidSessionID(id) {
		return "", "", errReviewDenied
	}
	store, e := s.store()
	if e != nil {
		return "", "", e
	}
	recorded, e := store.ResolveSessionWorkspace(id)
	if e != nil {
		return "", "", errReviewDenied
	}
	key, e := fileio.DirectoryReviewKey(recorded)
	if e != nil {
		return "", "", errReviewDenied
	}
	if k, e := fileio.DirectoryReviewKey(workspace); e != nil || k != key {
		return "", "", errReviewDenied
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(key))), filepath.Clean(recorded), nil
}

func reviewCandidate(root, rel, private string) (string, bool) {
	if len(rel) > 1024 || !filepath.IsLocal(rel) || strings.ContainsAny(rel, ":\x00") || strings.Contains(rel, "\\") {
		return "", false
	}
	clean := filepath.ToSlash(filepath.Clean(rel))
	if clean != filepath.ToSlash(rel) {
		return "", false
	}
	parts := strings.Split(strings.ToLower(clean), "/")
	for _, p := range parts {
		if strings.HasPrefix(p, ".") || strings.HasSuffix(p, ".") || strings.HasSuffix(p, " ") || p == "node_modules" || p == "appdata" || p == "cognition" || p == "private" || p == "auth" || p == "cookies" || p == "passwords" || strings.Contains(p, "secret") || strings.Contains(p, "credential") || strings.Contains(p, "passwd") || strings.Contains(p, "token") || strings.Contains(p, "api-key") || strings.Contains(p, "apikey") || strings.HasPrefix(p, "id_rsa") || strings.HasPrefix(p, "id_ed25519") {
			return "", false
		}
	}
	ext := strings.ToLower(filepath.Ext(clean))
	switch ext {
	case ".go", ".cdt", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".css", ".scss", ".less", ".py", ".rs", ".java", ".kt", ".kts", ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".swift", ".lua", ".rb", ".dart", ".md", ".txt", ".html", ".xml", ".json", ".yaml", ".yml", ".toml", ".sql", ".sh", ".ps1", ".bat", ".cmd":
	default:
		return "", false
	}
	path := filepath.Join(root, filepath.FromSlash(clean))
	real, err := fileio.DocumentKey(path)
	if err != nil {
		return "", false
	}
	// Reject all links or junctions even inside the same project (unstable identity).
	expected, _ := filepath.Abs(path)
	if !sameReviewPath(real, expected) {
		return "", false
	}
	if private != "" {
		base, e := fileio.DocumentKey(filepath.Dir(private))
		if e != nil {
			return "", false
		}
		rel, e := filepath.Rel(base, real)
		if e == nil && (rel == "." || filepath.IsLocal(rel)) {
			return "", false
		}
	}
	if info, e := os.Lstat(path); e == nil && !info.Mode().IsRegular() {
		return "", false
	}
	return path, true
}

func sameReviewPath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

// A directory replaced at the same spelling must not inherit its old receipt namespace.
func matchesReviewRoot(root, scope string) bool {
	k, e := fileio.DirectoryReviewKey(root)
	return e == nil && fmt.Sprintf("%x", sha256.Sum256([]byte(k))) == scope
}
