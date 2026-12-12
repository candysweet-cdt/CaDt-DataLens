// applog：按次运行的应用日志 —— 文件创建与轮转保留、分级写入、开发者模式开关与 Wails 日志适配。
package applog

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"datalens/internal/appconfig"
	"datalens/internal/appdata"
)

// keep 是日志目录里保留的最近文件数。
const keep = 20

var (
	mu       sync.Mutex // 只保护 filePath 这类短字符串状态
	fileRef  atomic.Pointer[os.File]
	filePath string
	devMode  atomic.Bool
)

// Dir 返回日志目录（应用数据根目录不可用时返回空串）。
func Dir() string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "logs")
}

// Start 为本次运行创建日志文件。GUI 可传入系统 stderr 的兜底绑定。
func Start(bindRuntimeStderr func(*os.File) (bool, error)) {
	// wails build 生成绑定时会临时运行同名程序，不产生运行日志。
	if exe, err := os.Executable(); err == nil && strings.Contains(strings.ToLower(filepath.Base(exe)), "wailsbindings") {
		return
	}
	path, err := OpenAt(Dir())
	if err != nil {
		return
	}
	devMode.Store(appconfig.Read().DeveloperMode)
	if f := currentFile(); f != nil {
		log.SetFlags(log.LstdFlags | log.Lmicroseconds)
		configureRunOutput(f, bindRuntimeStderr)
		debug.SetTraceback("all")
	}
	Write("info", "日志文件：%s", path)
	Write("info", "开发者模式：%s", OnOff(devMode.Load()))
}

func configureRunOutput(f *os.File, bindRuntimeStderr func(*os.File) (bool, error)) {
	if bindRuntimeStderr != nil {
		bound, err := bindRuntimeStderr(f)
		if err != nil {
			Write("warn", "绑定系统标准错误流失败：%v", err)
		} else if bound {
			// Windows 原生异常可能只走系统 stderr。两个出口已指向同一份日志，
			// 标准日志直接写文件，也无需让 SetCrashOutput 再复制一份 Go 堆栈。
			log.SetOutput(f)
			return
		}
	}
	log.SetOutput(standardLogWriter{file: f, stderr: os.Stderr})
	if err := debug.SetCrashOutput(f, debug.CrashOptions{}); err != nil {
		Write("warn", "启用 Go 崩溃堆栈落盘失败：%v", err)
	}
}

// standardLogWriter 始终尝试写日志文件和控制台。Windows GUI 无控制台时 stderr
// 的句柄可能无效，只要日志文件写入成功就可以确认这条诊断信息已保留。
type standardLogWriter struct {
	file   io.Writer
	stderr io.Writer
}

func (w standardLogWriter) Write(p []byte) (int, error) {
	n, err := w.file.Write(p)
	_, stderrErr := w.stderr.Write(p)
	if err != nil {
		return n, errors.Join(err, stderrErr)
	}
	return n, nil
}

// Stop 写入退出标记并关闭当前日志文件。
func Stop() {
	Write("info", "应用退出")
	Close()
}

// OpenAt 在指定目录创建本次运行日志文件并轮转旧文件，返回文件路径。
//
// 只应由 Start 调用一次：崩溃输出绑定的是启动时打开的日志。
// 重开文件不会重绑系统 stderr 或 debug.SetCrashOutput。
func OpenAt(dir string) (string, error) {
	if dir == "" {
		return "", errors.New("无法定位日志目录")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	base := time.Now().Format("2006-01-02_15-04-05")
	path := filepath.Join(dir, base+".txt")
	for i := 2; ; i++ {
		if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
			break
		}
		path = filepath.Join(dir, fmt.Sprintf("%s-%d.txt", base, i))
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return "", err
	}
	old := fileRef.Swap(f)
	mu.Lock()
	filePath = path
	mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	prune(dir, keep)
	return path, nil
}

// Close 关闭当前日志文件并清空路径（Close 后 GetLogPath 返回空串）。
func Close() {
	f := fileRef.Swap(nil)
	mu.Lock()
	filePath = ""
	mu.Unlock()
	if f != nil {
		_ = f.Close()
	}
}

func currentFile() *os.File {
	return fileRef.Load()
}

func prune(dir string, keep int) {
	if keep <= 0 {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".txt") {
			names = append(names, entry.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	if len(names) <= keep {
		return
	}
	for _, name := range names[keep:] {
		_ = os.Remove(filepath.Join(dir, name))
	}
}

// Write 写一条分级日志；多行消息按行加时间戳。文件未打开时静默丢弃。
//
// **不持全局锁做磁盘 IO**：日志是全应用（含 Wails、各引擎）的公共出口，持锁写盘时
// 一次杀软扫描 / 网络盘抖动就会让所有写日志的 goroutine 排队——那正是
// docs/reports 里 B 类「静默停摆」的候选形态（memory: crash-silent-exit-signatures）。
// 做法：整块先拼成一个 []byte，再一次 Write 出去。os.File 的并发安全由内部 fdmu 保证，
// 单次 Write 不会被别的块切断（只可能整块重排，行不会串），所以不需要外层互斥。
func Write(level, format string, args ...any) {
	message := strings.TrimRight(fmt.Sprintf(format, args...), "\r\n")
	if message == "" {
		return
	}
	if len(message) > 64<<10 {
		message = message[:64<<10] + "\n…（内容过长已截断）"
	}
	tag := strings.ToUpper(strings.TrimSpace(level))
	if tag == "" {
		tag = "INFO"
	}
	f := fileRef.Load()
	if f == nil {
		return
	}
	stamp := time.Now().Format("2006-01-02 15:04:05.000")
	var b strings.Builder
	for _, line := range strings.Split(message, "\n") {
		b.WriteString(stamp)
		b.WriteString(" [")
		b.WriteString(tag)
		b.WriteString("] ")
		b.WriteString(line)
		b.WriteByte('\n')
	}
	_, _ = f.WriteString(b.String())
}

// FilePath 返回本次运行日志文件路径（未打开时为空串）。
func FilePath() string {
	mu.Lock()
	defer mu.Unlock()
	return filePath
}

// DevMode 返回开发者模式开关（调试级日志门控）。
func DevMode() bool {
	return devMode.Load()
}

// SetDevMode 更新开发者模式开关。
func SetDevMode(enabled bool) {
	devMode.Store(enabled)
}

// OnOff 把开关值渲染成中文标签（日志文案用）。
func OnOff(enabled bool) string {
	if enabled {
		return "开启"
	}
	return "关闭"
}

// ==================== 崩溃现场归档 ====================

// crashDirName 崩溃现场归档目录名（appdata 下）。
const crashDirName = "crash"

// CrashDir 返回崩溃现场日志的归档目录（appdata/crash；根目录不可用时返回空串）。
// 刻意不放进 logs/：logs 本身是可清理缓存（storage 的 app-logs 条目按 *.txt 清直接
// 子项，日志轮转 prune 也按同名规则删旧文件），归档必须活过任何一轮清理。
func CrashDir() string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, crashDirName)
}

// PreserveCrashedLog 把上次崩溃会话的运行日志复制进归档目录，返回归档路径。
//
// 复制而不是移动：源文件此刻可能还被残留进程占着，移动失败会把现场一起丢掉；
// 归档成功与否都不影响调用方继续清理。源文件不存在时返回的错误可
// errors.Is(err, os.ErrNotExist) 判定（属正常情形：上次会话没留日志）。
func PreserveCrashedLog(src string) (string, error) {
	return PreserveCrashedLogAt(CrashDir(), src)
}

// PreserveCrashedLogAt 是 PreserveCrashedLog 的目录注入版（测试用，对齐 OpenAt）。
// 目标同名文件已存在时不覆盖，改用 -2/-3 后缀另存——更早的现场比新的更值钱。
func PreserveCrashedLogAt(dir, src string) (string, error) {
	if dir == "" {
		return "", errors.New("无法定位崩溃归档目录")
	}
	src = strings.TrimSpace(src)
	if src == "" {
		return "", errors.New("崩溃日志路径为空")
	}
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer in.Close()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	name := filepath.Base(src)
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for i := 1; i <= 100; i++ {
		target := name
		if i > 1 {
			target = fmt.Sprintf("%s-%d%s", stem, i, ext)
		}
		out := filepath.Join(dir, target)
		f, err := os.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		_, copyErr := io.Copy(f, in)
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			// 半截归档比没有更误导：写完之前失败就撤掉，别让下次排查读到一个截断的堆栈。
			_ = os.Remove(out)
			if copyErr != nil {
				return "", copyErr
			}
			return "", closeErr
		}
		return out, nil
	}
	return "", errors.New("崩溃日志归档重名过多（同名文件已超 100 份）")
}

// WailsLogger 把 Wails 内部日志写入本次运行日志。
type WailsLogger struct{}

func (WailsLogger) Print(message string)   { Write("info", "%s", message) }
func (WailsLogger) Trace(message string)   { Write("debug", "%s", message) }
func (WailsLogger) Debug(message string)   { Write("debug", "%s", message) }
func (WailsLogger) Info(message string)    { Write("info", "%s", message) }
func (WailsLogger) Warning(message string) { Write("warn", "%s", message) }
func (WailsLogger) Error(message string)   { Write("error", "%s", message) }
func (WailsLogger) Fatal(message string) {
	Write("error", "%s", message)
	os.Exit(1)
}
