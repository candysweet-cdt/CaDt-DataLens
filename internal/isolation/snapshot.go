package isolation

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
)

const (
	folder     = ".cadt/worktree"
	archives   = ".cadt/isolation-archive"
	maxFile    = 16 << 20
	maxTotal   = 256 << 20
	maxEntries = 30000
	maxChanges = 500
)

type Info struct {
	Provider string `json:"provider"`
	Name     string `json:"name"`
	Path     string `json:"path"`
	BaseRef  string `json:"baseRef"`
	Excluded int    `json:"excluded"`
	Copied   int    `json:"copied"`
}
type version struct {
	Hash string      `json:"hash"`
	Mode fs.FileMode `json:"mode"`
}
type intent struct {
	Path, PlanID         string
	Before, After, Draft version
	Temporary            string
	Published            bool `json:"published,omitempty"`
}
type manifest struct {
	Schema                                       int
	ID, Root, RootIdentity, DraftIdentity, Owner string
	Base                                         map[string]version
	Applied                                      map[string]version
	Skipped                                      int
	Pending                                      *intent
}
type approval struct {
	Root, ID string
	Files    map[string]string
	Until    time.Time
}
type Manager struct {
	mu    sync.Mutex
	home  string
	plans map[string]approval
	io    journalIO
	deps  Deps
}

// Deps 是宿主注入的依赖。
type Deps struct {
	// IgnoredFiles 仅在创建源快照时使用，草稿扫描和回灌不接受忽略规则。
	IgnoredFiles func(root string, paths []string) map[string]bool
	// DataContainer 解析工作区数据容器（追加 .cadt 即工作区数据根）。
	// A 类落点（隔离区 / 归档 / 工作区权限规则）按它走；
	// nil = 保持项目内 .cadt（项目内模式，路径逐字不变）。
	DataContainer func(workspace string) (string, error)
}

// New 构造隔离管理器；DataContainer 缺省时保持项目内 .cadt。
func New(deps Deps) *Manager {
	return &Manager{home: appdata.Root(), plans: make(map[string]approval), deps: deps}
}

// containerFor 解析工作区数据容器；宿主未注入时返回空串（= 项目内 .cadt）。
func (m *Manager) containerFor(dir string) (string, error) {
	if m.deps.DataContainer == nil {
		return "", nil
	}
	container, err := m.deps.DataContainer(dir)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(container), nil
}

// openContainer 打开工作区数据容器根（.cadt 之上的那一层）。
// 容器为空（项目内模式）时复用项目根本身——隔离区路径与改造前逐字一致；
// 外置模式开 <应用数据>/workspaces/<id>，隔离区与归档都落在它的 .cadt 之下，
// 主目录里不再产生 .cadt。
func (m *Manager) openContainer(container, projectPath string, project *os.Root, create bool) (*os.Root, string, error) {
	if container == "" {
		return project, projectPath, nil
	}
	r, e := checkedDir(container, create)
	if e != nil {
		return nil, "", e
	}
	return r, container, nil
}
func digest(data []byte) string { v := sha256.Sum256(data); return hex.EncodeToString(v[:]) }
func nonce() string             { var b [16]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }

var snapshotName = regexp.MustCompile("^snap-[0-9a-f]{32}$")

func IsSnapshot(name string) bool { return snapshotName.MatchString(name) }
func privateName(s string) bool {
	switch strings.ToLower(s) {
	case ".git", ".hg", ".svn", ".cadt", "node_modules", ".venv", "venv", "__pycache__", ".gradle", ".cache", ".next", "dist", "target", ".ssh", ".gnupg", ".aws", ".npmrc", ".pypirc", ".kube", ".docker", ".netrc", "id_rsa", "id_ed25519", "id_ecdsa", "credentials", "credentials.json", "secrets.json", ".git-credentials", ".env", "desktop.ini", "thumbs.db":
		return true
	}
	s = strings.ToLower(s)
	return strings.HasPrefix(s, ".env.") || strings.HasPrefix(s, ".datalens-tmp-") || strings.HasSuffix(s, ".pem") || strings.HasSuffix(s, ".key") || strings.HasSuffix(s, ".pfx") || strings.HasSuffix(s, ".p12")
}
func validRel(rel string) bool {
	if !fs.ValidPath(rel) || rel == "." || !filepath.IsLocal(filepath.FromSlash(rel)) || !utf8.ValidString(rel) || strings.ContainsAny(rel, "\\:\r\n\x00") {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if strings.TrimRight(part, ". ") != part || privateName(part) {
			return false
		}
	}
	return true
}
func contains(a, b string) bool {
	rel, e := filepath.Rel(a, b)
	return e == nil && (rel == "." || filepath.IsLocal(rel))
}

// Reject rather than follow link-like entries at a trust boundary. All file
// operations in a project below also use os.Root, including final writes.
func checkedDir(dir string, create bool) (*os.Root, error) {
	if !filepath.IsAbs(dir) || !localVolume(dir) {
		return nil, errors.New("目录快照需要本地绝对路径（Windows 限固定 NTFS 卷）")
	}
	dir = filepath.Clean(dir)
	vol := filepath.VolumeName(dir) + string(filepath.Separator)
	if dir == vol {
		return nil, errors.New("不能对磁盘根目录创建快照")
	}
	rest, e := filepath.Rel(vol, dir)
	if e != nil || !filepath.IsLocal(rest) {
		return nil, errors.New("目录路径无效")
	}
	cur := vol
	for _, part := range strings.Split(rest, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		fi, e := os.Lstat(cur)
		if errors.Is(e, fs.ErrNotExist) && create {
			if e = os.Mkdir(cur, 0700); e != nil && !errors.Is(e, fs.ErrExist) {
				return nil, e
			}
			fi, e = os.Lstat(cur)
		}
		if e != nil {
			return nil, e
		}
		if !fi.IsDir() || unsafeEntry(fi) {
			return nil, fmt.Errorf("目录包含链接或重解析点：%s", cur)
		}
	}
	return os.OpenRoot(dir)
}

func (m *Manager) roots(dir string, create bool) (*os.Root, *os.Root, error) {
	if m.home == "" {
		return nil, nil, appdata.ErrNoRoot
	}
	if contains(dir, m.home) || contains(m.home, dir) {
		return nil, nil, errors.New("隔离工作区不能覆盖应用私有数据")
	}
	for _, seg := range strings.Split(filepath.ToSlash(filepath.Clean(dir)), "/") {
		if privateName(seg) {
			return nil, nil, errors.New("不能套建内部目录")
		}
	}
	r, e := checkedDir(dir, false)
	if e != nil {
		return nil, nil, e
	}
	storage, e := checkedDir(filepath.Join(m.home, "isolation", "v1", digest([]byte(filepath.Clean(dir)))), create)
	if e != nil {
		r.Close()
		return nil, nil, e
	}
	return r, storage, nil
}

func guard(r *os.Root, rel string, parents bool) error {
	if !validRel(rel) {
		return fmt.Errorf("超出快照范围：%s", rel)
	}
	parts := strings.Split(rel, "/")
	for i := range parts {
		sub := strings.Join(parts[:i+1], "/")
		fi, e := r.Lstat(sub)
		if errors.Is(e, fs.ErrNotExist) {
			if i < len(parts)-1 && parents {
				if err := r.Mkdir(sub, 0755); err != nil && !errors.Is(err, fs.ErrExist) {
					return err
				}
				fi, e = r.Lstat(sub)
			} else {
				return nil
			}
		}
		if e != nil {
			return e
		}
		if unsafeEntry(fi) || i < len(parts)-1 && !fi.IsDir() || i == len(parts)-1 && !fi.Mode().IsRegular() {
			return fmt.Errorf("路径类型异常或包含链接：%s", sub)
		}
	}
	return nil
}

func read(r *os.Root, path string) ([]byte, version, error) {
	return readVersion(r, path, false)
}

// Only pending publication/recovery can have a temporary second link in the
// same directory. No linked file can enter a baseline, draft or fresh plan.
func readVersion(r *os.Root, path string, recovering bool) ([]byte, version, error) {
	if e := guard(r, path, false); e != nil {
		return nil, version{}, e
	}
	f, e := r.Open(path)
	if errors.Is(e, fs.ErrNotExist) {
		return nil, version{}, nil
	}
	if e != nil {
		return nil, version{}, e
	}
	defer f.Close()
	first, e := f.Stat()
	if e != nil {
		return nil, version{}, e
	}
	if !first.Mode().IsRegular() || unsafeEntry(first) {
		return nil, version{}, fmt.Errorf("[SNAPSHOT_SPECIAL_FILE] 不支持特殊文件：%s", path)
	}
	if !recovering && !singleLink(f) {
		return nil, version{}, fmt.Errorf("[SNAPSHOT_LINK] 不支持硬链接：%s", path)
	}
	if first.Size() > maxFile {
		return nil, version{}, fmt.Errorf("[SNAPSHOT_FILE_TOO_LARGE] 文件超过 16 MiB（%d 字节）：%s", first.Size(), path)
	}
	b, e := io.ReadAll(io.LimitReader(f, maxFile+1))
	if e != nil {
		return nil, version{}, e
	}
	last, e := r.Lstat(path)
	if e != nil || !os.SameFile(first, last) || unsafeEntry(last) || last.Size() != int64(len(b)) || last.Size() != first.Size() || !last.ModTime().Equal(first.ModTime()) || len(b) > maxFile {
		return nil, version{}, fmt.Errorf("[SNAPSHOT_CHANGED] 读取时文件有变化：%s", path)
	}
	return b, version{Hash: digest(b), Mode: first.Mode().Perm()}, nil
}
func exclusive(r *os.Root, path string, data []byte, mode fs.FileMode) error {
	return journalIO{}.exclusive(r, path, data, mode)
}

// Journal I/O has no global test switches. Fixtures can interrupt one manager
// deterministically, including a short write, without exhausting a real disk.
type journalIO struct {
	boundary func(string) error
	write    func(*os.File, []byte) (int, error)
}

func (j journalIO) at(step string) error {
	if j.boundary != nil {
		return j.boundary(step)
	}
	return nil
}
func (j journalIO) exclusive(r *os.Root, path string, data []byte, mode fs.FileMode) error {
	f, e := r.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if e != nil {
		return e
	}
	created, e := f.Stat()
	if e == nil {
		writer := j.write
		if writer == nil {
			writer = (*os.File).Write
		}
		n, err := writer(f, data)
		e = err
		if e == nil && n != len(data) {
			e = io.ErrShortWrite
		}
		if e == nil {
			e = f.Sync()
		}
	}
	e = errors.Join(e, f.Close())
	if e != nil && created != nil {
		// Never leave a truncated, hash-named blob poisoning the next try.
		// Only unlink the file we created, not a replacement at the same name.
		if fi, err := r.Lstat(path); err == nil && os.SameFile(fi, created) {
			e = errors.Join(e, r.Remove(path))
		}
	}
	return e
}

func store(r *os.Root, b []byte, v version) error {
	return journalIO{}.store(r, b, v)
}
func (j journalIO) store(r *os.Root, b []byte, v version) error {
	if v.Hash == "" {
		return nil
	}
	if digest(b) != v.Hash {
		return errors.New("基线摘要不匹配")
	}
	name := "blobs/" + v.Hash
	if _, e := r.Lstat(name); errors.Is(e, fs.ErrNotExist) {
		return j.exclusive(r, name, b, 0600)
	} else if e != nil {
		return e
	}
	_, e := blob(r, v)
	return e
}
func blob(r *os.Root, v version) ([]byte, error) {
	if v.Hash == "" {
		return nil, nil
	}
	if len(v.Hash) != 64 || !validRel(v.Hash) {
		return nil, errors.New("无效的基线摘要")
	}
	b, got, e := read(r, "blobs/"+v.Hash)
	if e != nil {
		return nil, e
	}
	if got.Hash != v.Hash {
		return nil, errors.New("私有基线已损坏；未改动主目录")
	}
	return b, nil
}
func save(r *os.Root, m *manifest) error {
	b, e := json.Marshal(m)
	if e != nil {
		return e
	}
	if len(b) > maxFile {
		return errors.New("快照清单超过上限，未发布")
	}
	return atomfile.WriteFileAtomicMode(filepath.Join(r.Name(), "manifest.json"), b, 0600)
}

// scan does not interpret an excluded entry as missing. Links are denied;
// excluded private directories never enter the baseline or other copies.
func scan(r *os.Root, visit func(string, []byte, version) error, rules scopeRules, ignore func(string, []string) map[string]bool) (map[string]version, int, error) {
	entries := map[string]version{}
	keys := map[string]string{}
	var paths []string
	total, skips, count := 0, 0, 0
	e := fs.WalkDir(r.FS(), ".", func(rel string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		count++
		if count > maxEntries {
			return errors.New("[SNAPSHOT_ENTRY_LIMIT] 超过 30000 个目录项，请缩小隔离范围")
		}
		if privateName(d.Name()) || isRecoveryName(d.Name()) {
			skips++
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if rules.denied(r.Name(), rel, "read") {
			return errors.New("[SNAPSHOT_READ_DENIED] 快照范围包含项目规则禁止读取的路径，请缩小范围")
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		if !validRel(rel) || unsafeEntry(fi) {
			return fmt.Errorf("[SNAPSHOT_UNSAFE_ENTRY] 不支持的文件名、链接或重解析点：%s", rel)
		}
		key := strings.ToLower(rel)
		if alt, ok := keys[key]; ok {
			return fmt.Errorf("[SNAPSHOT_CASE_CONFLICT] 大小写路径别名冲突：%s / %s", alt, rel)
		}
		keys[key] = rel
		if d.IsDir() {
			return nil
		}
		if !fi.Mode().IsRegular() {
			return fmt.Errorf("[SNAPSHOT_SPECIAL_FILE] 非普通文件：%s", rel)
		}
		paths = append(paths, rel)
		return nil
	})
	if e != nil {
		return nil, skips, e
	}
	var ignored map[string]bool
	if ignore != nil {
		ignored = ignore(r.Name(), paths)
	}
	for _, rel := range paths {
		if ignored[rel] {
			if err := checkExcludedFile(r, rel); err != nil {
				return nil, skips, err
			}
			skips++
			continue
		}
		b, v, err := read(r, rel)
		if err != nil {
			return nil, skips, err
		}
		if v.Hash == "" {
			return nil, skips, fmt.Errorf("[SNAPSHOT_CHANGED] 扫描中文件消失：%s", rel)
		}
		total += len(b)
		if total > maxTotal {
			return nil, skips, errors.New("[SNAPSHOT_TOTAL_LIMIT] 快照超过 256 MiB，请选择较小的工作目录")
		}
		entries[rel] = v
		if visit != nil {
			if err := visit(rel, b, v); err != nil {
				return nil, skips, err
			}
		}
	}
	return entries, skips, nil
}

// 忽略项不读内容，仍拒绝链接和特殊文件。
func checkExcludedFile(r *os.Root, rel string) error {
	if err := guard(r, rel, false); err != nil {
		return err
	}
	f, err := r.Open(rel)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() || unsafeEntry(fi) || !singleLink(f) {
		return fmt.Errorf("[SNAPSHOT_LINK] 不支持硬链接或特殊文件：%s", rel)
	}
	return nil
}
