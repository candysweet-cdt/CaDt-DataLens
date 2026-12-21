// download.go：内置更新下载器——把 Gitee Release 附带的安装包直接下到本机，
// 带进度事件、可取消、落盘后做体积与 PE 头校验，最后拉起安装程序。
//
// 为什么下载放在引擎侧而不是前端 fetch：安装包有几十 MB，WebView 里下大文件要自己管
// 内存/Blob 与落盘，落地目录还得走应用数据真源；Go 侧流式写盘一次到位。
//
// 边界：本文件只负责「下到本地 + 启动安装程序」，不负责退出自己——安装程序（NSIS 的
// ensure_app_closed）会先请求运行中的实例 `--quit` 优雅退出，再继续安装向导。
package update

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"datalens/internal/appdata"
)

// UpdateProgressEvent 是下载进度事件名。应用级广播：任何一个窗口改了下载状态，
// 别的窗口的更新面板也要跟着走（前端 core/event-scope.ts 登记为 app 范围）。
const UpdateProgressEvent = "app-update-progress"

const (
	updateDirName = "updates"
	// 安装包体积区间：小于 1 MB 不可能是安装包；上限 512 MB 兜底，防异常资产把磁盘写满。
	minInstallerBytes = 1 << 20
	maxInstallerBytes = 512 << 20
	// 下载总超时：40 MB 在慢网下也要够用，但必须有上限（ctx 是取消与兜底的唯一来源，
	// HTTP 客户端本身不设总超时——设了就会在中途把大文件下载掐断）。
	downloadTimeout = 30 * time.Minute
	// 进度事件节流：每 250ms 或每累积 512 KB 推一条，别让几十 MB 的下载刷出上千条事件。
	progressEmitEvery = 250 * time.Millisecond
	progressEmitBytes = 512 << 10
	// 校验用的 PE 头；只判前两字节，具体内容由安装程序自己负责。
	peMagic = "MZ"
)

// 下载状态（与前端 UpdateDownloadState 字段一一对应；前端按 state 分支渲染）。
const (
	UpdateStateIdle        = "idle"
	UpdateStateDownloading = "downloading"
	UpdateStateDone        = "done"
	UpdateStateError       = "error"
	UpdateStateCanceled    = "canceled"
)

// UpdateDownloadState 是下载状态快照（GetUpdateDownload 返回值，同时是进度事件 payload）。
type UpdateDownloadState struct {
	State    string `json:"state"`
	Version  string `json:"version,omitempty"`
	FileName string `json:"fileName,omitempty"`
	Path     string `json:"path,omitempty"`
	Received int64  `json:"received"`
	Total    int64  `json:"total"`
	Percent  int    `json:"percent"`
	Message  string `json:"message,omitempty"`
}

// downloadState 是 Service 上的下载状态（字段在 service.go 的 Service 里声明）。
type downloadState struct {
	mu         sync.Mutex
	current    UpdateDownloadState
	cancel     context.CancelFunc
	inflight   bool
	installing bool // 安装交接进行中或已成功启动；阻止重复点击/延迟回调再次启动
}

func (s *Service) logf(level, format string, args ...any) {
	if s.deps.Logf != nil {
		s.deps.Logf(level, format, args...)
	}
}

// snapshot 返回当前状态副本（并发安全）。
func (s *Service) snapshot() UpdateDownloadState {
	s.dl.mu.Lock()
	defer s.dl.mu.Unlock()
	return s.dl.current
}

// emitState 先落状态再广播（回调里不会再持锁，避免前端同步 reconcile 时互锁）。
func (s *Service) emitState(st UpdateDownloadState) {
	s.dl.mu.Lock()
	s.dl.current = st
	s.dl.mu.Unlock()
	if s.deps.Emit != nil {
		s.deps.Emit(UpdateProgressEvent, st)
	}
}

// GetUpdateDownload 读状态走 service.go 的绑定方法（内部即 snapshot），这里不再暴露同名导出函数。

// downloadUpdate 检查最新 Release 并下载其中的安装包。
// 已在下下载时直接返回当前状态（幂等）；此前已下好同一版本时复用本地副本。
func (s *Service) downloadUpdate() (*UpdateDownloadState, error) {
	dir := strings.TrimSpace(s.deps.DataDir)
	if dir == "" {
		return nil, appdata.ErrNoRoot
	}
	s.dl.mu.Lock()
	if s.dl.inflight {
		cur := s.dl.current
		s.dl.mu.Unlock()
		return &cur, nil
	}
	s.dl.mu.Unlock()

	info, err := s.check()
	if err != nil {
		return nil, err
	}
	if info == nil || !info.HasUpdate {
		return nil, fmt.Errorf("当前已是最新版本 %s", strings.TrimSpace(s.deps.Version))
	}
	rawURL := strings.TrimSpace(info.DownloadUrl)
	if err := validateDownloadURL(rawURL); err != nil {
		return nil, err
	}
	name := safeInstallerName(info.DownloadName)
	if name == "" {
		return nil, errors.New("发布信息里的安装包文件名不可用")
	}
	// 缓存按版本分目录：Gitee 资产名跨版本固定（CaDt-DataLens-amd64-installer.exe），
	// 只用资产名当缓存路径会命中上一版留下的旧安装包——点了下载却直接装上旧版。
	target, updatesRoot, versionDir, err := installerTargetPath(dir, info.LatestVersion, name)
	if err != nil {
		return nil, err
	}

	// 上次已经下完同一版本（重试 / 关了面板重开）：直接复用，不再走网络。
	if isInstallerFile(target) {
		st := UpdateDownloadState{
			State: UpdateStateDone, Version: info.LatestVersion,
			FileName: name, Path: target, Percent: 100,
		}
		if fi, statErr := os.Stat(target); statErr == nil {
			st.Received, st.Total = fi.Size(), fi.Size()
		}
		s.emitState(st)
		pruneOldUpdateCaches(updatesRoot, versionDir)
		return &st, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), downloadTimeout)
	st := UpdateDownloadState{
		State: UpdateStateDownloading, Version: info.LatestVersion,
		FileName: name, Path: target,
	}
	s.dl.mu.Lock()
	s.dl.inflight = true
	s.dl.cancel = cancel
	s.dl.mu.Unlock()
	s.emitState(st)
	go s.runDownload(ctx, cancel, rawURL, target, updatesRoot, versionDir, st)
	return &st, nil
}

// cancelUpdateDownload：用户主动取消（关面板 / 点取消）。真正的状态收尾在 runDownload 里。
func (s *Service) cancelUpdateDownload() UpdateDownloadState {
	s.dl.mu.Lock()
	cancel := s.dl.cancel
	s.dl.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return s.snapshot()
}

// runDownload 是后台下载体：落盘到 .part 再改名，任何失败都收敛成 error 状态。
func (s *Service) runDownload(ctx context.Context, cancel context.CancelFunc, rawURL, target, updatesRoot, versionDir string, base UpdateDownloadState) {
	defer cancel()
	finish := func(st UpdateDownloadState) {
		s.dl.mu.Lock()
		s.dl.inflight = false
		s.dl.cancel = nil
		s.dl.mu.Unlock()
		s.emitState(st)
	}

	onProgress := func(received, total int64) {
		st := base
		st.State = UpdateStateDownloading
		st.Received, st.Total = received, total
		st.Percent = percentOf(received, total)
		s.emitState(st)
	}
	err := downloadInstaller(ctx, rawURL, target, s.deps.Version, onProgress)
	if err != nil {
		finish(UpdateDownloadState{
			State: UpdateStateCanceled, Version: base.Version, FileName: base.FileName,
			Path: base.Path, Message: "已取消下载",
		})
		if ctx.Err() != nil {
			s.logf("info", "更新下载已取消：%v", err)
			return
		}
		finish(UpdateDownloadState{
			State: UpdateStateError, Version: base.Version, FileName: base.FileName,
			Path: base.Path, Message: err.Error(),
		})
		s.logf("warn", "更新下载失败：%v", err)
		return
	}
	fi, statErr := os.Stat(target)
	size := int64(0)
	if statErr == nil {
		size = fi.Size()
	}
	finish(UpdateDownloadState{
		State: UpdateStateDone, Version: base.Version, FileName: base.FileName,
		Path: target, Received: size, Total: size, Percent: 100,
	})
	// 新版本已落盘，顺手清掉旧版本缓存（包括旧版客户端留下的平铺安装包）。
	pruneOldUpdateCaches(updatesRoot, versionDir)
	s.logf("info", "更新下载完成：%s（%d 字节）", target, size)
}

// installUpdate 校验已下载安装包，并由宿主在同一套设置/便签退出预检成功且提交前
// 复核通过后启动安装程序。预检否决/超时不调用 start；启动失败保留已下载包可重试；
// 成功启动一次后同一 Service 不再重复启动。
func (s *Service) installUpdate() error {
	s.dl.mu.Lock()
	if s.dl.installing {
		s.dl.mu.Unlock()
		return errors.New("安装程序正在启动或已启动，请勿重复操作")
	}
	st := s.dl.current
	if st.State != UpdateStateDone || strings.TrimSpace(st.Path) == "" {
		s.dl.mu.Unlock()
		return errors.New("还没有下载完成的安装包")
	}
	if !isInstallerFile(st.Path) {
		s.dl.mu.Unlock()
		return errors.New("安装包校验失败，请重新下载")
	}
	handler := s.deps.InstallAfterReview
	if handler == nil {
		s.dl.mu.Unlock()
		return errors.New("当前宿主未接入退出预检，未启动安装程序")
	}
	path := st.Path
	s.dl.installing = true
	s.dl.mu.Unlock()

	launched := false
	start := func() error {
		if launched {
			return errors.New("安装程序已启动")
		}
		if !isInstallerFile(path) {
			return errors.New("安装包校验失败，请重新下载")
		}
		launch := s.deps.StartInstaller
		if launch == nil {
			launch = startInstallerProcess
		}
		if err := launch(path); err != nil {
			return fmt.Errorf("启动安装程序失败：%w", err)
		}
		launched = true
		s.logf("info", "已启动更新安装程序：%s", path)
		return nil
	}
	if err := handler(start); err != nil {
		s.dl.mu.Lock()
		if !launched {
			s.dl.installing = false
		}
		s.dl.mu.Unlock()
		return err
	}
	if !launched {
		s.dl.mu.Lock()
		s.dl.installing = false
		s.dl.mu.Unlock()
		return errors.New("退出预检未执行安装启动")
	}
	return nil
}

// startInstallerProcess 启动安装程序并回收子进程句柄；安装程序是独立进程，
// 父进程退出后继续运行。
func startInstallerProcess(path string) error {
	cmd := installerCommand(path)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// installerCommand 构造「启动已下载安装包」的命令：只设工作目录，不设任何窗口/控制台标志。
//
// 安装程序是 GUI 进程，绝不能套 executil.HideCommandWindow：那会把 STARTF_USESHOWWINDOW
// 置成 SW_HIDE（它本来是给控制台子进程防黑窗用的），NSIS 向导按这个值显示自己，结果是
// 进程起来了、窗口建出来了、IsWindowVisible 却恒为 false——用户看到「安装程序已启动」，
// 桌面上什么都没有（实测两个安装器进程存活且向导窗口不可见）。
// 子进程本来就不随本进程退出而终止（不在任何 Job 里），不需要额外标志。
func installerCommand(path string) *exec.Cmd {
	cmd := exec.Command(path)
	cmd.Dir = filepath.Dir(path)
	return cmd
}

// downloadInstaller 流式下载到 target（先写 .part，成功校验后改名）。
func downloadInstaller(ctx context.Context, rawURL, target, version string, onProgress func(received, total int64)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return fmt.Errorf("下载请求构造失败：%w", err)
	}
	req.Header.Set("Accept", "application/octet-stream")
	req.Header.Set("User-Agent", "CaDt-DataLens/"+strings.TrimPrefix(version, "v"))
	// 不走 updateHTTPClient：它的 12s 总超时对大文件下载是硬伤（会在中途掐断）。
	client := &http.Client{}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("无法连接下载地址：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载地址返回 HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > maxInstallerBytes {
		return fmt.Errorf("安装包过大（%d 字节），已拒绝下载", resp.ContentLength)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return fmt.Errorf("无法创建下载目录：%w", err)
	}
	part := target + ".part"
	_ = os.Remove(part)
	file, err := os.Create(part)
	if err != nil {
		return fmt.Errorf("无法写入下载目录：%w", err)
	}
	written, copyErr := copyWithProgress(file, resp.Body, resp.ContentLength, onProgress)
	closeErr := file.Close()
	if copyErr != nil {
		_ = os.Remove(part)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(part)
		return fmt.Errorf("写入安装包失败：%w", closeErr)
	}
	if written < minInstallerBytes {
		_ = os.Remove(part)
		return fmt.Errorf("下载内容过小（%d 字节），不是有效安装包", written)
	}
	if err := os.Rename(part, target); err != nil {
		_ = os.Remove(part)
		return fmt.Errorf("保存安装包失败：%w", err)
	}
	if !isInstallerFile(target) {
		_ = os.Remove(target)
		return errors.New("下载内容不是 Windows 可执行文件")
	}
	return nil
}

// copyWithProgress 是 io.Copy 的进度版：按时间/字节双重节流回调。
func copyWithProgress(dst io.Writer, src io.Reader, total int64, onProgress func(received, total int64)) (int64, error) {
	buf := make([]byte, 256<<10)
	var received int64
	lastEmit := time.Now()
	var lastBytes int64
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, err := dst.Write(buf[:n]); err != nil {
				return received, fmt.Errorf("写入安装包失败：%w", err)
			}
			received += int64(n)
			if onProgress != nil && (received-lastBytes >= progressEmitBytes || time.Since(lastEmit) >= progressEmitEvery) {
				onProgress(received, total)
				lastEmit, lastBytes = time.Now(), received
			}
			if received > maxInstallerBytes {
				return received, fmt.Errorf("安装包超过 %d MB 上限，已中止下载", maxInstallerBytes>>20)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return received, fmt.Errorf("下载中断：%w", readErr)
		}
	}
	if onProgress != nil {
		onProgress(received, total)
	}
	return received, nil
}

// percentOf 计算百分比；总长度未知（chunked）时返回 -1，前端按「未知总量」渲染。
func percentOf(received, total int64) int {
	if total <= 0 {
		return -1
	}
	p := int(received * 100 / total)
	if p > 100 {
		p = 100
	}
	if p < 0 {
		p = 0
	}
	return p
}

// validateDownloadURL 只接受 Gitee 的 https 直链：安装包地址来自 Release 元数据
// （外部数据），不能被一条伪造的 http 或第三方域链接牵着走。
func validateDownloadURL(raw string) error {
	if raw == "" {
		return errors.New("发布未附带安装包")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("安装包地址无效：%w", err)
	}
	if u.Scheme != "https" {
		return errors.New("安装包地址不是 https，已拒绝下载")
	}
	host := strings.ToLower(u.Hostname())
	if host != "gitee.com" && !strings.HasSuffix(host, ".gitee.com") {
		return fmt.Errorf("安装包地址不是 Gitee 域名（%s），已拒绝下载", host)
	}
	return nil
}

// safeInstallerName 把 Release 里的资产名收敛成安全的本地文件名。
// 只留字母数字与 . _ -（中文/空格等一律替换成 -），强制 .exe 结尾，绝不带路径。
func safeInstallerName(raw string) string {
	base := filepath.Base(strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/")))
	var b strings.Builder
	for _, r := range base {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	name := strings.Trim(b.String(), ".-")
	if name == "" {
		return ""
	}
	if !strings.HasSuffix(strings.ToLower(name), ".exe") {
		name += ".exe"
	}
	return name
}

// installerTargetPath 计算某个版本的安装包缓存路径：<DataDir>/updates/<version>/<assetName>。
// 资产名跨版本固定，版本号必须进路径，否则上一版的缓存会被当成最新版复用。
func installerTargetPath(dataDir, version, name string) (target, updatesRoot, versionDir string, err error) {
	versionDir = safeVersionSegment(version)
	if versionDir == "" {
		return "", "", "", errors.New("发布信息里的版本号不可用")
	}
	updatesRoot = filepath.Join(dataDir, updateDirName)
	target = filepath.Join(updatesRoot, versionDir, name)
	return target, updatesRoot, versionDir, nil
}

// safeVersionSegment 把 Release tag 收敛成安全的缓存目录名（与 safeInstallerName 同口径，
// 但不强制后缀）。收不回来（空 / 全是分隔符）时返回空串，调用方报错而不是落回公共目录。
func safeVersionSegment(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), ".-")
}

// pruneOldUpdateCaches 清掉 updates 根目录下不属于当前版本的缓存（旧版本目录与旧客户端
// 留下的平铺安装包 / .part）。尽力而为：正在运行的旧安装程序删不掉就留着，不报错。
func pruneOldUpdateCaches(updatesRoot, keepVersion string) {
	entries, err := os.ReadDir(updatesRoot)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() == keepVersion {
			continue
		}
		_ = os.RemoveAll(filepath.Join(updatesRoot, entry.Name()))
	}
}

// isInstallerFile 判断本地文件像不像一个可执行的安装包（体积区间 + PE 头）。
func isInstallerFile(path string) bool {
	fi, err := os.Stat(path)
	if err != nil || fi.IsDir() || fi.Size() < minInstallerBytes || fi.Size() > maxInstallerBytes {
		return false
	}
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	head := make([]byte, len(peMagic))
	if _, err := io.ReadFull(file, head); err != nil {
		return false
	}
	return string(head) == peMagic
}
