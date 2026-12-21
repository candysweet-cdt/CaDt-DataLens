// Package memo：快捷便签 面板的磁盘存储。工作区 <ws>/.cadt/memo/ 与全局
// <appdata>/memo/ 两个作用域各一份 memo.json（真源）+ img/ 贴图目录。
// 写入是单文件整份原子替换（atomfile），另带 mtime CAS：多窗口是多进程，
// 靠文件系统时间戳协调，冲突时让前端重载，不做合并。
// 结构级上限（块/条目/文本长度）由前端归一化统一执行，这里只卡总量与图片字节。
package memo

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"datalens/internal/atomfile"
	"datalens/internal/resourcelease"
)

const (
	scopeWorkspace = "workspace"
	scopeGlobal    = "global"

	docLimitBytes   = 512 << 10    // memo.json 总量上限
	imageLimitBytes = 16 << 20     // 单张贴图上限，与会话附图同口径
	mtimeSlackMs    = 2000         // FAT 类文件系统秒级时间戳粒度的放宽（只对「文件更旧」方向生效）
	conflictPrefix  = "conflict: " // SaveResult.Error 前缀：冲突错误（前端据此重载）
)

// ErrBusy 表示快捷便签正被另一个窗口编辑（跨进程写权被占）。
// 前端按字符串前缀 memo-busy: 识别；SaveResult.Busy 是结构化版本。
var ErrBusy = errors.New("memo-busy: 快捷便签正在另一窗口编辑")

// ===== 依赖与结果类型 =====
// Deps 外部动作注入：全局作用域落在应用数据目录；OwnerForCall 从绑定 ctx 取
// 调用方窗口名（多窗口写权租约的归属者）。
type Deps struct {
	AppDataDir func() string
	// DataContainer returns the host-resolved directory whose ".cadt" child is
	// this workspace's data root. nil keeps the legacy in-project path.
	DataContainer func(workspace string) (string, error)
	Logf          func(format string, args ...any)
	OwnerForCall  func(ctx context.Context) string
	// CallerKeyForCall 返回调用方窗口实例键（真实绑定由宿主从 ctx 的窗口对象取，
	// 同名窗关闭重开后是新实例）；nil 时退回 OwnerForCall 的窗口名（小测试/旧单桶）。
	CallerKeyForCall func(ctx context.Context) string
}

// SaveResult 保存结果：Conflict 为真表示别的窗口先写了，前端应重载后重试；
// Busy 为真表示写权被另一个窗口持有（前端应保留 dirty，不要当冲突重载）；
// MtimeMs 是写入后文件的新修改时间，前端直接更新缓存，省一次 Load。
type SaveResult struct {
	OK           bool   `json:"ok"`
	RecoveryFile string `json:"recoveryFile,omitempty"`
	Conflict     bool   `json:"conflict,omitempty"`
	Busy         bool   `json:"busy,omitempty"`
	Error        string `json:"error,omitempty"`
	MtimeMs      int64  `json:"mtimeMs,omitempty"`
}

// LeaseStatus 是便签写权租约的获取/探测结果。
type LeaseStatus struct {
	Acquired bool                `json:"acquired"` // 本进程是否持有
	Busy     bool                `json:"busy"`     // 是否被其它进程持有
	Owner    resourcelease.Owner `json:"owner,omitempty"`
}

type leaseHolder struct {
	name  string // 窗口名：ReleaseLeaseByOwner 与展示用；不参与实例身份判定
	count int    // 同窗口实例重入计数
}

type memoLeaseEntry struct {
	lease *resourcelease.Lease
	// holders 显式租约持有者，按调用方实例键分桶（key = 窗口实例键；无注入时 =
	// 窗口名）：同实例重入 +1，跨窗口/错实例直接拒绝。
	holders map[string]*leaseHolder
	owner   resourcelease.Owner
	// activeWrites 正在持租约写盘的调用数；最后持有者退出时若仍有在途写，先标
	// releasePending 并保留内核锁，写完才释放——避免「检查在写前、换租在写间」。
	activeWrites   int
	releasePending bool
	// transient 是无窗口身份旧调用的临时占位（不共享、不允许他人取得）。
	transient bool
}

// leaseCaller 是写路径/租约路径的调用方身份：key 用于持有者分桶，name 用于窗口
// 关闭按名释放与展示。真正的绑定调用由宿主注入 ctx 派生，前端无法伪造。
type leaseCaller struct {
	key  string
	name string
}

func legacyCaller(owner string) leaseCaller {
	owner = strings.TrimSpace(owner)
	return leaseCaller{key: owner, name: owner}
}

var (
	memoLeaseMu sync.Mutex
	memoLeases  = map[string]*memoLeaseEntry{}
)

// envelope Load 的返回信封：data 是 memo.json 原文，mtimeMs 用于写回时 CAS。
type envelope struct {
	Data    string `json:"data"`
	MtimeMs int64  `json:"mtimeMs"`
}

// ===== 加载与路径 =====
func defaultDoc() string {
	return `{"version":1,"updatedAt":0,"blocks":[]}`
}

// Load 读 memo.json。文件缺失返回空文档；坏 JSON 兜底成默认结构（不动原文件，
// 等 CAS 保存自然覆盖），避免用户手改坏后面板永远打不开。
func Load(d Deps, scope, workspace string) (string, error) {
	root, err := resolveRoot(d, scope, workspace)
	if err != nil {
		return "", err
	}
	path := docPath(root)
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return envelopeJSON(defaultDoc(), 0), nil
		}
		return "", fmt.Errorf("读取快捷便签 失败：%s", err.Error())
	}
	if info.Size() > docLimitBytes {
		return "", fmt.Errorf("快捷便签 文件超过上限（%d KB），拒绝加载", docLimitBytes>>10)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("读取快捷便签 失败：%s", err.Error())
	}
	data := string(raw)
	if !json.Valid(raw) {
		if d.Logf != nil {
			d.Logf("memo: %s 不是合法 JSON，返回默认结构（原文件未动）", path)
		}
		data = defaultDoc()
	}
	return envelopeJSON(data, info.ModTime().UnixMilli()), nil
}

// RootPath 返回作用域根目录（Worktree/资源监听用）；scope/workspace 校验与 Load/Save 共用 resolveRoot。
func RootPath(d Deps, scope, workspace string) (string, error) {
	return resolveRoot(d, scope, workspace)
}

// LeasePath 返回作用域对应的写权租约文件路径。
// 锁文件在被保护的 memo 目录之外（<root>.lock）：目录被移动/回收时不失效，
// 新写者仍会撞同一把锁。
func LeasePath(d Deps, scope, workspace string) (string, error) {
	root, err := resolveRoot(d, scope, workspace)
	if err != nil {
		return "", err
	}
	return root + ".lock", nil
}

// leaseStoreKey 与 resourcelease 内部同口径的进程内规范键（Windows 大小写/尾斜杠
// 不同拼写落到同一桶，避免同目录写成两格互相绕过）。
func leaseStoreKey(lockPath string) string {
	if key, err := resourcelease.CanonicalKey(lockPath); err == nil {
		return key
	}
	return lockPath
}

// ===== 租约管理 =====
// AcquireLease 取便签写权（面板打开期间持有；同窗口重入走计数，跨窗口 Busy）。
// owner 是归属者（v3 = 调用方窗口实例键；空串 = 兼容测试的单桶语义）。
func AcquireLease(d Deps, scope, workspace, label, owner string) (LeaseStatus, error) {
	return acquireLease(d, scope, workspace, label, legacyCaller(owner))
}

func acquireLease(d Deps, scope, workspace, label string, c leaseCaller) (LeaseStatus, error) {
	path, err := LeasePath(d, scope, workspace)
	if err != nil {
		return LeaseStatus{}, err
	}
	key := leaseStoreKey(path)
	fileLabel := leaseOwnerLabel(label, c.name)
	memoLeaseMu.Lock()
	if entry := memoLeases[key]; entry != nil {
		if !entry.transient && !entry.releasePending {
			if h := entry.holders[c.key]; h != nil {
				h.count++
				st := LeaseStatus{Acquired: true, Owner: entry.owner}
				memoLeaseMu.Unlock()
				return st, nil
			}
		}
		st := LeaseStatus{Busy: true, Owner: entry.owner}
		memoLeaseMu.Unlock()
		return st, nil
	}
	memoLeaseMu.Unlock()

	fileOwner := resourcelease.Owner{PID: os.Getpid(), Label: fileLabel}
	lease, err := resourcelease.Acquire(path, fileOwner)
	if err != nil {
		if resourcelease.IsBusy(err) {
			return LeaseStatus{Busy: true, Owner: resourcelease.BusyOwner(err)}, nil
		}
		return LeaseStatus{}, fmt.Errorf("获取快捷便签写锁失败：%w", err)
	}
	// 双检：并发 Acquire 可能已经入表；只有同实例才合并计数，否则还回本次 ref 报 Busy。
	memoLeaseMu.Lock()
	if entry := memoLeases[key]; entry != nil {
		if !entry.transient && !entry.releasePending {
			if h := entry.holders[c.key]; h != nil {
				h.count++
				st := LeaseStatus{Acquired: true, Owner: entry.owner}
				memoLeaseMu.Unlock()
				lease.Release()
				return st, nil
			}
		}
		busyOwner := entry.owner
		memoLeaseMu.Unlock()
		lease.Release()
		return LeaseStatus{Busy: true, Owner: busyOwner}, nil
	}
	memoLeases[key] = &memoLeaseEntry{
		lease:   lease,
		holders: map[string]*leaseHolder{c.key: &leaseHolder{name: c.name, count: 1}},
		owner:   fileOwner,
	}
	memoLeaseMu.Unlock()
	return LeaseStatus{Acquired: true, Owner: fileOwner}, nil
}

// leaseOwnerLabel 把窗口名并进横幅 label：同进程多窗口下 PID 相同，
// 只有窗口名能区分「谁在编辑」（审查第 2 项口径）。
func leaseOwnerLabel(label, owner string) string {
	label = strings.TrimSpace(label)
	if owner == "" {
		if label == "" {
			return "memo"
		}
		return label
	}
	if label == "" {
		return "窗口 " + owner
	}
	return label + " · 窗口 " + owner
}

// ReleaseLease 释放指定归属者对便签写权的引用；最后一个持有者退出才真正解锁。
func ReleaseLease(d Deps, scope, workspace, owner string) error {
	return releaseLease(d, scope, workspace, legacyCaller(owner))
}

func releaseLease(d Deps, scope, workspace string, c leaseCaller) error {
	path, err := LeasePath(d, scope, workspace)
	if err != nil {
		return err
	}
	key := leaseStoreKey(path)
	var release *resourcelease.Lease
	memoLeaseMu.Lock()
	entry := memoLeases[key]
	if entry == nil {
		memoLeaseMu.Unlock()
		return nil
	}
	h := entry.holders[c.key]
	if h == nil {
		memoLeaseMu.Unlock()
		return nil
	}
	if h.count > 1 {
		h.count--
		memoLeaseMu.Unlock()
		return nil
	}
	delete(entry.holders, c.key)
	if len(entry.holders) > 0 || entry.transient {
		memoLeaseMu.Unlock()
		return nil
	}
	if entry.activeWrites > 0 {
		entry.releasePending = true
	} else if memoLeases[key] == entry {
		delete(memoLeases, key)
		release = entry.lease
	}
	memoLeaseMu.Unlock()
	if release != nil {
		release.Release()
	}
	return nil
}

// ReleaseLeaseByOwner 归属者（窗口）关闭时释放它名下的全部写权引用；
// 最后一个持有者退出才解锁。返回触及的作用域条数。
func ReleaseLeaseByOwner(owner string) int {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return 0
	}
	memoLeaseMu.Lock()
	paths := make([]string, 0, 2)
	releases := make([]*resourcelease.Lease, 0, 2)
	for key, entry := range memoLeases {
		if entry.transient {
			continue
		}
		touched := false
		for hk, h := range entry.holders {
			if h != nil && h.name == owner {
				delete(entry.holders, hk)
				touched = true
			}
		}
		if !touched {
			continue
		}
		paths = append(paths, key)
		if len(entry.holders) == 0 {
			if entry.activeWrites > 0 {
				entry.releasePending = true
			} else if memoLeases[key] == entry {
				delete(memoLeases, key)
				releases = append(releases, entry.lease)
			}
		}
	}
	memoLeaseMu.Unlock()
	for _, lease := range releases {
		lease.Release()
	}
	return len(paths)
}

// LeaseStatusFor 探测便签写权：本进程持有 -> Acquired；别的进程持有 -> Busy + Owner；
// 空闲 -> 两者都 false。只用于 UI 提示，不用于写决策。
func LeaseStatusFor(d Deps, scope, workspace string) (LeaseStatus, error) {
	path, err := LeasePath(d, scope, workspace)
	if err != nil {
		return LeaseStatus{}, err
	}
	key := leaseStoreKey(path)
	memoLeaseMu.Lock()
	if entry := memoLeases[key]; entry != nil {
		if !entry.transient && !entry.releasePending && len(entry.holders) > 0 {
			st := LeaseStatus{Acquired: true, Owner: entry.owner}
			memoLeaseMu.Unlock()
			return st, nil
		}
		st := LeaseStatus{Busy: true, Owner: entry.owner}
		memoLeaseMu.Unlock()
		return st, nil
	}
	memoLeaseMu.Unlock()
	owner, busy, err := resourcelease.Probe(path)
	if err != nil {
		return LeaseStatus{}, err
	}
	return LeaseStatus{Busy: busy, Owner: owner}, nil
}

// LockForClear 供存储清理取便签独占写权；同进程面板持有时直接报忙（不能因为
// refcount 共享就把面板正在编辑的目录删掉）。返回的 release 必须 defer 执行。
func LockForClear(d Deps, scope, workspace string) (func(), error) {
	path, err := LeasePath(d, scope, workspace)
	if err != nil {
		return nil, err
	}
	key := leaseStoreKey(path)
	memoLeaseMu.Lock()
	entry := memoLeases[key]
	busy := entry != nil && (entry.transient || entry.releasePending || len(entry.holders) > 0 || entry.activeWrites > 0)
	memoLeaseMu.Unlock()
	if busy {
		return nil, fmt.Errorf("%w（本窗口正在编辑）", ErrBusy)
	}
	lease, err := resourcelease.AcquireNoShare(path, resourcelease.Owner{
		PID:   os.Getpid(),
		Label: "storage-clear",
	})
	if err != nil {
		if resourcelease.IsBusy(err) {
			if owner := resourcelease.BusyOwner(err); owner.PID > 0 {
				return nil, fmt.Errorf("%w（另一窗口 PID %d 正在编辑）", ErrBusy, owner.PID)
			}
			return nil, fmt.Errorf("%w（另一窗口正在编辑）", ErrBusy)
		}
		return nil, err
	}
	return func() { lease.Release() }, nil
}

// leaseNotHeldError 表示当前调用者不在该作用域写权持有者中（失租/错窗口/错范围）。
// 用 ErrBusy 包装保持前端 memo-busy 前缀与结构化 Busy 语义：保留草稿、转只读、
// 重新取得租约后可重试。
func leaseNotHeldError(owner resourcelease.Owner) error {
	if owner.PID > 0 {
		return fmt.Errorf("%w（当前窗口未持有写权；当前持有人 PID %d，已拒绝写入，重新取得租约后可重试）", ErrBusy, owner.PID)
	}
	return fmt.Errorf("%w（当前窗口未持有写权，已拒绝写入；重新取得租约后可重试）", ErrBusy)
}

func leaseBusyError(owner resourcelease.Owner) error {
	if owner.PID > 0 {
		return fmt.Errorf("%w（PID %d）", ErrBusy, owner.PID)
	}
	return ErrBusy
}

// memoWriter 把 Deps 与调用方身份绑在一起，供 Save/SaveImage 与 Service 绑定共用：
// 先核对「调用方是否仍持有该作用域租约」，再持写引脚落盘。
type memoWriter struct {
	Deps
	caller leaseCaller
}

// beginWrite 在 memoLeaseMu 内核对调用方身份并挂上在途写引脚；返回的 finish 必须
// 在写盘完成后调用。引脚存在期间 ReleaseLease 只标 releasePending，写完才释放内核锁。
func (w memoWriter) beginWrite(lockPath, label string) (func(), error) {
	key := leaseStoreKey(lockPath)
	for attempt := 0; attempt < 2; attempt++ {
		memoLeaseMu.Lock()
		if entry := memoLeases[key]; entry != nil {
			if entry.transient || entry.releasePending {
				owner := entry.owner
				memoLeaseMu.Unlock()
				return nil, leaseBusyError(owner)
			}
			if h := entry.holders[w.caller.key]; h == nil || h.count <= 0 {
				owner := entry.owner
				memoLeaseMu.Unlock()
				return nil, leaseNotHeldError(owner)
			}
			entry.activeWrites++
			memoLeaseMu.Unlock()
			return func() { finishWrite(key, entry) }, nil
		}
		memoLeaseMu.Unlock()
		if w.caller.key != "" {
			return nil, leaseNotHeldError(resourcelease.Owner{})
		}
		owner := resourcelease.Owner{PID: os.Getpid(), Label: label}
		lease, err := resourcelease.Acquire(lockPath, owner)
		if err != nil {
			if resourcelease.IsBusy(err) {
				return nil, leaseBusyError(resourcelease.BusyOwner(err))
			}
			return nil, err
		}
		memoLeaseMu.Lock()
		if existing := memoLeases[key]; existing != nil {
			memoLeaseMu.Unlock()
			lease.Release()
			continue
		}
		entry := &memoLeaseEntry{lease: lease, holders: map[string]*leaseHolder{}, owner: owner, activeWrites: 1, transient: true}
		memoLeases[key] = entry
		memoLeaseMu.Unlock()
		return func() { finishWrite(key, entry) }, nil
	}
	return nil, leaseBusyError(resourcelease.Owner{})
}

func finishWrite(key string, entry *memoLeaseEntry) {
	var release *resourcelease.Lease
	memoLeaseMu.Lock()
	if entry.activeWrites > 0 {
		entry.activeWrites--
	}
	if entry.activeWrites == 0 && (entry.transient || entry.releasePending) {
		entry.releasePending = false
		if memoLeases[key] == entry {
			delete(memoLeases, key)
			release = entry.lease
		}
	}
	memoLeaseMu.Unlock()
	if release != nil {
		release.Release()
	}
}

// Save 整份写 memo.json。baseMtimeMs>0 时做 CAS：文件比读入时新（哪怕毫秒级）
// 即视为其他窗口先写，返回 Conflict 让前端重载；「文件更旧」只在超出时间戳粒度
// 放宽时才算冲突。baseMtimeMs==0 表示载入时还没有文件，此时若文件已存在也报冲突。
func Save(d Deps, scope, workspace, doc string, baseMtimeMs int64) SaveResult {
	return (memoWriter{Deps: d}).save(scope, workspace, doc, baseMtimeMs)
}

func (w memoWriter) save(scope, workspace, doc string, baseMtimeMs int64) SaveResult {
	root, err := resolveRoot(w.Deps, scope, workspace)
	if err != nil {
		return SaveResult{Error: err.Error()}
	}
	// 写盘前核对本窗口仍持有该作用域租约；失租/错范围/身份不符直接拒绝（Busy），
	// 并在写盘期间钉住宿约，避免检查后、写盘前换租。
	finish, err := w.beginWrite(root+".lock", "memo-save")
	if err != nil {
		if errors.Is(err, ErrBusy) {
			return SaveResult{Busy: true, Error: err.Error()}
		}
		return SaveResult{Error: "获取快捷便签写锁失败：" + err.Error()}
	}
	defer finish()
	doc = strings.TrimSpace(doc)
	if doc == "" {
		return SaveResult{Error: "没有可保存的内容"}
	}
	if len(doc) > docLimitBytes {
		return SaveResult{Error: fmt.Sprintf("快捷便签 内容超过上限（%d KB）", docLimitBytes>>10)}
	}
	if !json.Valid([]byte(doc)) {
		return SaveResult{Error: "内容不是合法 JSON"}
	}
	path := docPath(root)
	info, statErr := os.Stat(path)
	if baseMtimeMs > 0 {
		switch {
		case os.IsNotExist(statErr):
			// 读到的 mtime>0 说明当时文件存在，现在没了：也是别处动过
			return saveConflict(root, doc, "快捷便签 已在其他窗口删除")
		case statErr != nil:
			return SaveResult{Error: "检查快捷便签 状态失败：" + statErr.Error()}
		}
		// 文件比读入时新（毫秒级即算）：别的窗口先写了；只有比读入时旧且超出
		// 精度放宽才放过——FAT 类文件系统时间戳有秒级粒度，自家上次写入可能
		// 被记成比缓存略早的时间。
		fileMs := info.ModTime().UnixMilli()
		if fileMs > baseMtimeMs || baseMtimeMs-fileMs > mtimeSlackMs {
			return saveConflict(root, doc, "快捷便签 已在其他窗口修改")
		}
	} else if statErr == nil && info.Size() > 0 {
		// 载入时还没有文件，期间已有人写入了内容：同样让前端重载，不静默覆盖
		return saveConflict(root, doc, "快捷便签 已在其他窗口创建")
	}
	if err := atomfile.WriteFileAtomic(path, []byte(doc)); err != nil {
		return SaveResult{Error: "写入快捷便签 失败：" + err.Error()}
	}
	mtimeMs := int64(0)
	if info, err := os.Stat(path); err == nil {
		mtimeMs = info.ModTime().UnixMilli()
	}
	return SaveResult{OK: true, MtimeMs: mtimeMs}
}

// SaveImage 把贴图 data URL 解码落盘到 <root>/img/，返回相对 doc 的引用路径
// （img/xxx.png）。类型只信魔数嗅探，命名用纳秒时间戳天然防覆盖。
func SaveImage(d Deps, scope, workspace, dataURL string) (string, error) {
	return (memoWriter{Deps: d}).saveImage(scope, workspace, dataURL)
}

func (w memoWriter) saveImage(scope, workspace, dataURL string) (string, error) {
	root, err := resolveRoot(w.Deps, scope, workspace)
	if err != nil {
		return "", err
	}
	finish, err := w.beginWrite(root+".lock", "memo-image")
	if err != nil {
		if errors.Is(err, ErrBusy) {
			return "", err
		}
		return "", fmt.Errorf("获取快捷便签写锁失败：%w", err)
	}
	defer finish()
	raw, ext, err := decodeImage(dataURL)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, "img")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("创建贴图目录失败：%s", err.Error())
	}
	name := fmt.Sprintf("img-%s.%s", strconv.FormatInt(time.Now().UnixNano(), 36), ext)
	if err := os.WriteFile(filepath.Join(dir, name), raw, 0o644); err != nil {
		return "", fmt.Errorf("写入贴图失败：%s", err.Error())
	}
	return "img/" + name, nil
}

// ===== 路径与图片工具 =====
// resolveRoot 解析作用域根目录：workspace → <ws>/.cadt/memo，global → <appdata>/memo。
func resolveRoot(d Deps, scope, workspace string) (string, error) {
	switch scope {
	case scopeGlobal:
		if d.AppDataDir == nil {
			return "", fmt.Errorf("应用数据目录未就绪")
		}
		base := strings.TrimSpace(d.AppDataDir())
		if base == "" {
			return "", fmt.Errorf("应用数据目录不可用")
		}
		return filepath.Join(base, "memo"), nil
	case scopeWorkspace:
		ws := strings.TrimSpace(workspace)
		if ws == "" {
			return "", fmt.Errorf("没有打开的工作区，工作区快捷便签 不可用")
		}
		wsAbs, err := filepath.Abs(ws)
		if err != nil {
			return "", fmt.Errorf("工作区路径无效：%s", err.Error())
		}
		base := wsAbs
		if d.DataContainer != nil {
			resolved, err := d.DataContainer(wsAbs)
			if err != nil {
				return "", fmt.Errorf("工作区数据目录不可用：%w", err)
			}
			base = resolved
		}
		dir := filepath.Join(base, ".cadt", "memo")
		if checkRel, relErr := filepath.Rel(base, dir); relErr != nil ||
			checkRel == ".." || strings.HasPrefix(checkRel, ".."+string(filepath.Separator)) {
			return "", fmt.Errorf("memo 目录越出工作区")
		}
		return dir, nil
	default:
		return "", fmt.Errorf("未知作用域 %q（支持 workspace / global）", scope)
	}
}

func docPath(root string) string { return filepath.Join(root, "memo.json") }

func envelopeJSON(data string, mtimeMs int64) string {
	out, _ := json.Marshal(envelope{Data: data, MtimeMs: mtimeMs})
	return string(out)
}

// decodeImage 解 data URL：base64 解码 + 魔数嗅探定扩展名。嗅不出白名单类型一律拒绝。
func decodeImage(dataURL string) ([]byte, string, error) {
	const marker = "base64,"
	idx := strings.Index(dataURL, marker)
	if idx < 0 {
		return nil, "", fmt.Errorf("无效的图片数据")
	}
	raw, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(dataURL[idx+len(marker):]), ""))
	if err != nil {
		return nil, "", fmt.Errorf("图片 base64 解码失败：%s", err.Error())
	}
	if len(raw) == 0 {
		return nil, "", fmt.Errorf("图片数据为空")
	}
	if len(raw) > imageLimitBytes {
		return nil, "", fmt.Errorf("图片超过大小上限（%d MB）", imageLimitBytes>>20)
	}
	ext := sniffImageExt(raw)
	if ext == "" {
		return nil, "", fmt.Errorf("不支持的图片类型（只放行 png/jpg/gif/webp/bmp）")
	}
	return raw, ext, nil
}

// sniffImageExt 按魔数识别图片类型，识别不出返回空串。
func sniffImageExt(raw []byte) string {
	switch {
	case len(raw) >= 8 && raw[0] == 0x89 && raw[1] == 'P' && raw[2] == 'N' && raw[3] == 'G':
		return "png"
	case len(raw) >= 3 && raw[0] == 0xFF && raw[1] == 0xD8 && raw[2] == 0xFF:
		return "jpg"
	case len(raw) >= 6 && string(raw[:3]) == "GIF":
		return "gif"
	case len(raw) >= 12 && string(raw[:4]) == "RIFF" && string(raw[8:12]) == "WEBP":
		return "webp"
	case len(raw) >= 2 && raw[0] == 'B' && raw[1] == 'M':
		return "bmp"
	}
	return ""
}
