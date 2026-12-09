// bridgembox：跨 harness 消息信箱的纯引擎（方案见 docs/unfinished-plans/cross-harness-session-bridge.md）。
//
// 只做三件事：把「文件契约」认领成消息、把回执写回去、把开关与周期扫描管理好。
// 不 import main、不碰 App、不 import internal/watch（目录监听经 DirWatcher 窄接口注入），
// 也不 import internal/atomfile——消息文件必须用 link 落地，rename 会覆盖同 id（P0-④ 实测）。
package bridgembox

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Kind 是 ResourceWatcher 的监听类型，前端按它过滤 resource-changed。
const Kind = "bridge-mailbox"

// 契约目录名（相对共享根）。
const (
	boxDirName   = "bridge-mailbox"
	inboxDirName = "inbox"
	cadtDirName  = "cadt"
	outboxName   = "outbox"
	claimsName   = ".claims"
)

// 回执状态。ok = 本端已接收并负责投递（不代表会话已处理）。
const (
	StatusOK          = "ok"
	StatusExpired     = "expired"
	StatusUnsupported = "unsupported"
	StatusFull        = "full"
	StatusDuplicate   = "duplicate"
	StatusNotFound    = "not_found"
	StatusRejected    = "rejected"
)

var (
	// ErrDisabled 开关关闭（或被这轮禁用）时所有读写都返回它。
	ErrDisabled = errors.New("跨 harness 消息桥接未启用")
	// ErrDuplicate 目标消息文件已存在（写侧去重）。
	ErrDuplicate = errors.New("同 id 的消息已存在")
	// ErrInvalid 路径 token / 长度 / 字段不合法。
	ErrInvalid = errors.New("消息不合法")
	// ErrUnknownVersion 不认识的协议版本。
	ErrUnknownVersion = errors.New("不支持的协议版本")
	// ErrKindRejected v1 不接受的消息类型（kind:'user'）。
	ErrKindRejected = errors.New("v1 只接受 reference 类型的消息")
)

// DirWatcher 是 ResourceWatcher 的窄接口：只暴露本包需要的两个方法。
type DirWatcher interface {
	Watch(owner, kind, key, dir string) error
	Unwatch(owner, kind, key string)
}

// Config 由根壳注入。Root 是共享根，本包自己拼 <Root>/bridge-mailbox。
type Config struct {
	Root     string
	MaxBytes int   // 单条正文上限，默认 32 KiB
	MaxAgeMs int64 // 投递截止期，默认 30s
	ClaimTTL int64 // 孤儿 claim 回收阈值，默认 5 分钟
	BatchMax int   // 单次 Take 上限，默认 20
	SweepMs  int64 // 周期扫描间隔，默认 10s；<=0 = 不起；会被钳到 MaxAgeMs/2

	Watcher DirWatcher             // nil = 不监听（非 Windows），消费退回周期扫描
	Emit    func(kind, key string) // 扫描命中待处理消息时广播唤醒事件
	Logf    func(level, format string, args ...any)
	Now     func() time.Time // 测试注入时钟；nil = time.Now
}

// Message 是契约里的一条消息（一个文件）。
type Message struct {
	V       int    `json:"v"`
	ID      string `json:"id"`
	From    string `json:"from"`
	To      string `json:"to"`
	TS      int64  `json:"ts"`
	Kind    string `json:"kind"`
	Content string `json:"content"`
	ReplyTo string `json:"replyTo"`
	// FromSession 是出站消息的来源会话 id（入站方向恒空）：适配器据此把回答投回正确的会话。
	// 没有它，出站只能单向——适配器拿到一条我方消息却不知道该回到哪个会话。
	FromSession string `json:"fromSession,omitempty"`
}

type claimRecord struct {
	SID string `json:"sid"`
	ID  string `json:"id"`
	At  int64  `json:"at"`
}

type ackRecord struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	TS     int64  `json:"ts"`
}

// Service 是引擎实例，根壳持有一个、按窗口 owner 注册监听。
type Service struct {
	cfg Config

	enabled atomic.Bool

	mu         sync.Mutex
	owners     map[string]struct{}
	sweepStop  chan struct{}
	sweepAlive bool
}

// New 构造实例并补齐默认值。
func New(cfg Config) *Service {
	if cfg.MaxBytes <= 0 {
		cfg.MaxBytes = 32 << 10
	}
	if cfg.MaxAgeMs <= 0 {
		cfg.MaxAgeMs = 30_000
	}
	if cfg.ClaimTTL <= 0 {
		cfg.ClaimTTL = 300_000
	}
	if cfg.BatchMax <= 0 {
		cfg.BatchMax = 20
	}
	if cfg.SweepMs <= 0 {
		cfg.SweepMs = 10_000
	}
	clamped := false
	if half := cfg.MaxAgeMs / 2; cfg.SweepMs > half && half > 0 {
		// 扫描比截止期还慢的话，它扫到的只会是已经过期的消息（§5.4 记录的反例）。
		cfg.SweepMs = half
		clamped = true
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, string, ...any) {}
	}
	if cfg.Emit == nil {
		cfg.Emit = func(string, string) {}
	}
	svc := &Service{cfg: cfg, owners: map[string]struct{}{}}
	if clamped {
		svc.logf("warn", "SweepMs 超过 MaxAgeMs/2，已钳到 %d ms", cfg.SweepMs)
	}
	return svc
}

/* ---------- 路径与开关 ---------- */

func (s *Service) boxRoot() string   { return filepath.Join(s.cfg.Root, boxDirName) }
func (s *Service) inboxDir() string  { return filepath.Join(s.boxRoot(), inboxDirName) }
func (s *Service) cadtDir() string   { return filepath.Join(s.inboxDir(), cadtDirName) }
func (s *Service) outboxDir() string { return filepath.Join(s.boxRoot(), outboxName) }
func (s *Service) claimsDir() string { return filepath.Join(s.boxRoot(), claimsName) }
func (s *Service) nowMs() int64      { return s.cfg.Now().UnixMilli() }

func (s *Service) ensureDirs() error {
	for _, d := range []string{s.cadtDir(), s.outboxDir(), s.claimsDir()} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return fmt.Errorf("创建信箱目录 %s: %w", filepath.Base(d), err)
		}
	}
	return nil
}

// Enabled 报告当前开关（绑定层据此硬拒绝）。
func (s *Service) Enabled() bool { return s.enabled.Load() }

// SetEnabled 切开关：建目录 + 为 owner 注册/注销监听 + 起停周期扫描。不落盘。
func (s *Service) SetEnabled(enabled bool, owner string) error {
	if enabled {
		if err := s.ensureDirs(); err != nil {
			return err
		}
		if s.cfg.Watcher != nil {
			// Watch 内部先 os.Stat，所以上面必须先建目录。
			if err := s.cfg.Watcher.Watch(owner, Kind, inboxDirName, s.inboxDir()); err != nil {
				return fmt.Errorf("注册信箱监听: %w", err)
			}
		}
		s.mu.Lock()
		s.owners[owner] = struct{}{}
		s.startSweepLocked()
		s.enabled.Store(len(s.owners) > 0)
		s.mu.Unlock()
		return nil
	}

	if s.cfg.Watcher != nil {
		s.cfg.Watcher.Unwatch(owner, Kind, inboxDirName)
	}
	s.mu.Lock()
	delete(s.owners, owner)
	// 开关是全局的，但「关」按 owner 收敛：还有一个窗口持有监听就仍然算启用，
	// 全部窗口都撤掉之后才真正停（否则先关的窗口会把后开窗口的 mailbox 一起停掉）。
	if len(s.owners) == 0 {
		s.stopSweepLocked()
	}
	s.enabled.Store(len(s.owners) > 0)
	s.mu.Unlock()
	return nil
}

func (s *Service) startSweepLocked() {
	if s.cfg.SweepMs <= 0 || s.sweepAlive {
		return
	}
	stop := make(chan struct{})
	s.sweepStop = stop
	s.sweepAlive = true
	interval := time.Duration(s.cfg.SweepMs) * time.Millisecond
	go func() {
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				if !s.enabled.Load() {
					continue
				}
				s.sweepOnce()
			}
		}
	}()
}

func (s *Service) stopSweepLocked() {
	if s.sweepStop != nil {
		close(s.sweepStop)
		s.sweepStop = nil
	}
	s.sweepAlive = false
}

/* ---------- token / 落盘 ---------- */

// validToken 校验可做文件名的标识：会话 id / participant / message id 共用。
func validToken(v string) bool {
	if v == "" || len(v) > 128 || v == "." || v == ".." {
		return false
	}
	if strings.ContainsAny(v, `<>:"/\|?*`) {
		return false
	}
	for _, r := range v {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return !strings.HasSuffix(v, " ") && !strings.HasSuffix(v, ".")
}

// validLabel 校验展示用字符串（from 可以带冒号，如 harness:opencode）。
func validLabel(v string) bool {
	if v == "" || len(v) > 128 {
		return false
	}
	for _, r := range v {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func newID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("msg-%d", time.Now().UnixNano())
	}
	return "msg-" + hex.EncodeToString(b[:])
}

// writeNoReplace 用「同目录临时文件 + link」落地：目标已存在则返回 ErrDuplicate，绝不覆盖。
// 不用 os.Rename / atomfile：两者都是 temp→rename，会静默覆盖同 id（P0-④ 实测）。
func (s *Service) writeNoReplace(dir, name string, data []byte) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp := filepath.Join(dir, ".tmp-"+newID())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	defer os.Remove(tmp)
	if err := os.Link(tmp, filepath.Join(dir, name)); err != nil {
		if errors.Is(err, os.ErrExist) {
			return ErrDuplicate
		}
		return err
	}
	return nil
}

/* ---------- 周期扫描 ---------- */

// sweepOnce 做两件事：过期回收（先抢 claim）+ 有待处理消息时广播唤醒事件。
// 它不认领未过期消息——归属判定只能由持有会话的前端做（§5.4）。
func (s *Service) sweepOnce() {
	pending := 0
	dirs, err := os.ReadDir(s.cadtDir())
	if err != nil {
		return
	}
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		sid := d.Name()
		if !validToken(sid) {
			continue
		}
		files, err := os.ReadDir(filepath.Join(s.cadtDir(), sid))
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".json") {
				continue
			}
			id := strings.TrimSuffix(f.Name(), ".json")
			if !validToken(id) {
				continue
			}
			m, err := s.readMessage(filepath.Join(s.cadtDir(), sid, f.Name()))
			if err != nil {
				continue
			}
			if s.isExpired(m) {
				ok, cerr := s.claim(id, sid)
				if cerr != nil || !ok {
					continue
				}
				s.finish(id, sid, StatusExpired)
				continue
			}
			pending++
		}
	}
	// 过期回收之外，还要清掉超龄的孤儿 claim（认领者崩溃留下的）。
	s.reapClaims()
	if pending > 0 {
		s.cfg.Emit(Kind, "sweep")
	}
}

func (s *Service) reapClaims() {
	entries, err := os.ReadDir(s.claimsDir())
	if err != nil {
		return
	}
	cutoff := s.nowMs() - s.cfg.ClaimTTL
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".claim") {
			continue
		}
		info, err := e.Info()
		if err != nil || info.ModTime().UnixMilli() > cutoff {
			continue
		}
		s.logf("warn", "回收孤儿 claim：%s", e.Name())
		_ = os.Remove(filepath.Join(s.claimsDir(), e.Name()))
	}
}

func (s *Service) isExpired(m Message) bool {
	return m.TS > 0 && s.nowMs()-m.TS > s.cfg.MaxAgeMs
}

func (s *Service) logf(level, format string, args ...any) {
	s.cfg.Logf(level, format, args...)
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}
