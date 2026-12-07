// Package crashrecovery 崩溃检测标记：GUI 会话启动时写下「活着」标记，优雅退出摘除；
// 异常退出（panic / 强杀 / 断电）时标记遗留，下次启动据此执行崩溃自愈清理。
// 两阶段自愈流程在本包 recovery.go，归档 / 清理 / 日志经 Deps 由宿主注入；
// 背景事故见 docs/reports/incident-2026-11-23-search-panic-crash.md。
//
// 标记按会话一文件放在 appdata/session-alive/ 下：多实例（不同 exe 副本）与调试控制台等
// 辅助进程各有各的文件，互不覆盖、互不误删。只做检测，不做清理——清理要动 storage 与
// 工作区，留在壳层。
package crashrecovery

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"datalens/internal/appdata"
)

// markerDirName 存活标记目录（appdata 下）。
const markerDirName = "session-alive"

// markerFreshWindow 刚写下的标记可能还没写完（WriteFile 非原子），
// 这么新的残缺文件不判定为垃圾，留给下一轮。
const markerFreshWindow = time.Minute

// Marker 一个 GUI 会话的存活标记。
type Marker struct {
	PID       int    `json:"pid"`
	Exe       string `json:"exe"`
	Mode      string `json:"mode"`      // main / float / debug
	StartedAt string `json:"startedAt"` // RFC3339Nano
	Log       string `json:"log"`       // 本次会话运行日志路径，排障用
}

// ownSession 本会话标记的身份（MarkExited 只摘自己写的文件）。
var ownSession struct {
	pid       int
	startedAt string
}

// processAliveFn 存活探针，测试可替换。接收完整 Marker 以便校验进程身份（防 PID 复用）。
var processAliveFn = processAlive

// processIdentitySlack 进程创建时间与标记 StartedAt 的容差：StartedAt 是写标记时的
// time.Now()，正常略晚于进程创建时间；容差只吸收时钟精度，远小于 PID 复用间隔。
const processIdentitySlack = 2 * time.Second

// sameProcess 判断一个「仍活着」的进程是否与标记身份一致：进程创建时间明显晚于
// StartedAt 说明旧 PID 已被另一个进程占用，该标记其实属于早已退出的会话。
func sameProcess(created, started time.Time) bool {
	return !created.After(started.Add(processIdentitySlack))
}

// MarkAlive 登记本次 GUI 会话存活。appdata 不可用或写失败时返回错误，
// 调用方降级处理（无标记 = 该次崩溃不会触发自愈，功能不受影响）。
func MarkAlive(mode, logPath string) error {
	return markAliveAt(appdata.Root(), mode, logPath)
}

// MarkExited 优雅退出：只摘本会话自己的标记；别的实例的文件不动。
// MarkAlive 未成功时无事可做。
func MarkExited() {
	if ownSession.pid == 0 || ownSession.startedAt == "" {
		return
	}
	markExitedAt(appdata.Root(), ownSession.pid, ownSession.startedAt)
}

// TakeAbandoned 启动时清点遗留标记：属主进程已不在的按「上次异常退出」取走
// （删文件并返回内容），属主还活着的是另一实例在跑，原样保留。
// 幂等；多实例并发启动时最多一个实例拿到同一标记。
func TakeAbandoned() (*Marker, bool) {
	return takeAbandonedAt(appdata.Root())
}

func markAliveAt(root, mode, logPath string) error {
	if root == "" {
		return errors.New("crashrecovery: appdata 根不可用")
	}
	dir := markerDir(root)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	startedAt := time.Now().Format(time.RFC3339Nano)
	m := Marker{
		PID:       os.Getpid(),
		Exe:       os.Args[0],
		Mode:      mode,
		StartedAt: startedAt,
		Log:       logPath,
	}
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	// 文件名里的时刻用纯数字（RFC3339 带冒号，Windows 文件名不允许）
	name := fmt.Sprintf("pid-%d-%d.json", m.PID, time.Now().UnixNano())
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
		return err
	}
	ownSession.pid = m.PID
	ownSession.startedAt = startedAt
	return nil
}

func markExitedAt(root string, pid int, startedAt string) {
	entries, err := os.ReadDir(markerDir(root))
	if err != nil {
		return
	}
	for _, e := range entries {
		m, ok := readMarker(filepath.Join(markerDir(root), e.Name()))
		if !ok || m.PID != pid || m.StartedAt != startedAt {
			continue
		}
		_ = os.Remove(filepath.Join(markerDir(root), e.Name()))
	}
}

func takeAbandonedAt(root string) (*Marker, bool) {
	if root == "" {
		return nil, false
	}
	dir := markerDir(root)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, false
	}
	for _, e := range entries {
		p := filepath.Join(dir, e.Name())
		m, ok := readMarker(p)
		if !ok {
			// 残缺文件：刚写下的留给写它的进程，超时的顺手清掉避免永久堆积
			if freshEnough(p) {
				continue
			}
			_ = os.Remove(p)
			continue
		}
		if markerProcessAlive(m) {
			continue
		}
		if err := os.Remove(p); err != nil {
			continue
		}
		return &m, true
	}
	return nil, false
}

// markerProcessAlive 判断标记的属主进程是否真的还在运行。
// 探针返回 (是否找到进程, 进程创建时间)；创建时间用于识别 PID 复用。
// StartedAt 解析失败（老版本标记字段异常）时退化为「只信进程存在」，不误杀活实例。
func markerProcessAlive(m Marker) bool {
	found, created := processAliveFn(m.PID)
	if !found {
		return false
	}
	started, err := time.Parse(time.RFC3339Nano, m.StartedAt)
	if err != nil || created.IsZero() {
		return true // 拿不到身份信息：保守当作活着，不误清别人的标记
	}
	return sameProcess(created, started)
}

func markerDir(root string) string {
	return filepath.Join(root, markerDirName)
}

func readMarker(path string) (Marker, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Marker{}, false
	}
	var m Marker
	if json.Unmarshal(data, &m) != nil || m.PID <= 0 {
		return Marker{}, false
	}
	return m, true
}

// freshEnough 文件是否新到「可能还在写」——残缺但新鲜的标记不当垃圾清。
func freshEnough(path string) bool {
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	return time.Since(info.ModTime()) < markerFreshWindow
}
