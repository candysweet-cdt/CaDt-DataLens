package gitinfo

// The existing embedded Wails service is only a binding host here. Snapshot
// operations never invoke Git. The legacy GitWorktree* API remains unchanged.
import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"datalens/internal/isolation"
)

// Inspect markers and PATH, never run a probe process. New, unborn, nested
// ordinary folders default to a snapshot. An existing session keeps its type.
func (s *Service) IsolationMode(dir string) string {
	marker := filepath.Join(dir, ".git")
	fi, e := os.Lstat(marker)
	if e != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || isReparsePoint(marker) {
		return "snapshot"
	}
	if _, e = exec.LookPath("git"); e != nil {
		return "snapshot"
	}
	head := filepath.Join(marker, "HEAD")
	hfi, e := os.Lstat(head)
	if e != nil || !hfi.Mode().IsRegular() || hfi.Size() > 4096 || isReparsePoint(head) {
		return "snapshot"
	}
	h, e := os.ReadFile(head)
	if e != nil {
		return "snapshot"
	}
	ref := strings.TrimSpace(string(h))
	if shaRe.MatchString(ref) {
		return "git"
	}
	ref, ok := strings.CutPrefix(ref, "ref: ")
	if !ok || !strings.HasPrefix(ref, "refs/") || !filepath.IsLocal(ref) {
		return "snapshot"
	}
	if _, e = os.Stat(filepath.Join(marker, ref)); e == nil {
		return "git"
	}
	if _, e = os.Stat(filepath.Join(marker, "packed-refs")); e == nil {
		return "git"
	}
	return "snapshot"
}
func (s *Service) IsolationCreate(dir, owner string) (isolation.Info, error) {
	return s.snapshots.Create(dir, owner)
}
func (s *Service) IsolationList(dir string) ([]isolation.Info, error) {
	return s.snapshots.List(dir)
}
func (s *Service) IsolationStatus(dir, id string) (isolation.Preview, error) {
	return s.snapshots.Status(dir, id)
}
func (s *Service) IsolationPreview(dir, id string) (isolation.Preview, error) {
	return s.snapshots.Preview(dir, id)
}
func (s *Service) IsolationApply(dir, id, plan string, paths []string) (isolation.Result, error) {
	return s.snapshots.Apply(dir, id, plan, paths)
}
func (s *Service) IsolationArchive(dir, id string) (string, error) {
	return s.snapshots.Archive(dir, id)
}
func (s *Service) IsolationDetail(dir, id, path string) (string, error) {
	return s.snapshots.Detail(dir, id, path)
}
