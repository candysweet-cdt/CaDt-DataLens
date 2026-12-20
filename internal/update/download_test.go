package update

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// fakeInstallerPayload 造一个「像安装包」的最小字节流：MZ 头 + 填充到恰好过下限。
func fakeInstallerPayload(size int) []byte {
	body := make([]byte, size)
	copy(body, peMagic)
	for i := len(peMagic); i < size; i++ {
		body[i] = byte(i % 251)
	}
	return body
}

func TestSafeInstallerName(t *testing.T) {
	cases := []struct{ in, want string }{
		{"CaDt-DataLens-amd64-installer.exe", "CaDt-DataLens-amd64-installer.exe"},
		{"../../evil.exe", "evil.exe"},
		{`C:\temp\setup.exe`, "setup.exe"},
		{"CaDt 数据 1.2.0.exe", "CaDt----1.2.0.exe"},
		{"release", "release.exe"},
		{"", ""},
		{"...", ""},
	}
	for _, c := range cases {
		if got := safeInstallerName(c.in); got != c.want {
			t.Errorf("safeInstallerName(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestSafeVersionSegment(t *testing.T) {
	cases := []struct{ in, want string }{
		{"v1.4.6", "v1.4.6"},
		{"  v1.4.6  ", "v1.4.6"},
		{"v1.4.6-beta 1", "v1.4.6-beta-1"},
		{"../evil", "evil"},
		{"", ""},
		{"...", ""},
	}
	for _, c := range cases {
		if got := safeVersionSegment(c.in); got != c.want {
			t.Errorf("safeVersionSegment(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestInstallerTargetPathIsVersionScoped 钉死「不同版本的缓存互不覆盖」：
// 资产名跨版本固定，缓存若只按资产名落盘，点下载会直接复用上一版安装包。
func TestInstallerTargetPathIsVersionScoped(t *testing.T) {
	root := t.TempDir()
	name := "CaDt-DataLens-amd64-installer.exe"
	oldTarget, _, oldDir, err := installerTargetPath(root, "v1.4.0", name)
	if err != nil {
		t.Fatal(err)
	}
	newTarget, _, newDir, err := installerTargetPath(root, "v1.6.0", name)
	if err != nil {
		t.Fatal(err)
	}
	if oldDir == newDir || oldTarget == newTarget {
		t.Fatalf("不同版本应落到不同缓存路径：%q vs %q", oldTarget, newTarget)
	}
	if oldTarget != filepath.Join(root, updateDirName, "v1.4.0", name) {
		t.Fatalf("缓存路径不符：%q", oldTarget)
	}
	if _, _, _, err := installerTargetPath(root, "...", name); err == nil {
		t.Fatal("版本号不可用时应当报错")
	}
}

func TestPruneOldUpdateCaches(t *testing.T) {
	updatesRoot := filepath.Join(t.TempDir(), updateDirName)
	keep := filepath.Join(updatesRoot, "v1.4.6")
	oldDir := filepath.Join(updatesRoot, "v1.4.0")
	for _, dir := range []string{keep, oldDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	keepFile := filepath.Join(keep, "CaDt-DataLens-amd64-installer.exe")
	oldFile := filepath.Join(oldDir, "CaDt-DataLens-amd64-installer.exe")
	legacy := filepath.Join(updatesRoot, "CaDt-DataLens-amd64-installer.exe")
	for _, path := range []string{keepFile, oldFile, legacy} {
		if err := os.WriteFile(path, []byte("MZ"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pruneOldUpdateCaches(updatesRoot, "v1.4.6")
	if _, err := os.Stat(keepFile); err != nil {
		t.Fatalf("当前版本的缓存不应被清理：%v", err)
	}
	if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
		t.Fatalf("旧版本目录应被清理：%v", err)
	}
	if _, err := os.Stat(legacy); !os.IsNotExist(err) {
		t.Fatalf("旧版遗留的平铺安装包应被清理：%v", err)
	}
}

func TestValidateDownloadURL(t *testing.T) {
	ok := []string{
		"https://gitee.com/candysweet-cdt/CaDt-DataLens/releases/download/v1.3.7/a.exe",
		"https://api.gitee.com/x",
	}
	for _, raw := range ok {
		if err := validateDownloadURL(raw); err != nil {
			t.Errorf("expected %q to pass, got %v", raw, err)
		}
	}
	bad := []string{
		"",
		"http://gitee.com/x.exe",
		"https://example.com/x.exe",
		"https://gitee.com.evil.test/x.exe",
		"ftp://gitee.com/x.exe",
	}
	for _, raw := range bad {
		if err := validateDownloadURL(raw); err == nil {
			t.Errorf("expected %q to be rejected", raw)
		}
	}
}

func TestPercentOf(t *testing.T) {
	if got := percentOf(50, 100); got != 50 {
		t.Fatalf("percentOf(50,100) = %d", got)
	}
	if got := percentOf(200, 100); got != 100 {
		t.Fatalf("percentOf over total should clamp to 100, got %d", got)
	}
	if got := percentOf(10, 0); got != -1 {
		t.Fatalf("unknown total should be -1, got %d", got)
	}
}

func TestIsInstallerFile(t *testing.T) {
	dir := t.TempDir()
	good := filepath.Join(dir, "good.exe")
	if err := os.WriteFile(good, fakeInstallerPayload(minInstallerBytes+1024), 0o644); err != nil {
		t.Fatal(err)
	}
	if !isInstallerFile(good) {
		t.Fatal("expected fake payload to be accepted")
	}
	small := filepath.Join(dir, "small.exe")
	if err := os.WriteFile(small, []byte("MZ"), 0o644); err != nil {
		t.Fatal(err)
	}
	if isInstallerFile(small) {
		t.Fatal("tiny file must be rejected")
	}
	notPE := filepath.Join(dir, "text.exe")
	if err := os.WriteFile(notPE, make([]byte, minInstallerBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}
	if isInstallerFile(notPE) {
		t.Fatal("file without MZ header must be rejected")
	}
	if isInstallerFile(filepath.Join(dir, "missing.exe")) {
		t.Fatal("missing file must be rejected")
	}
}

func TestDownloadInstaller(t *testing.T) {
	payload := fakeInstallerPayload(minInstallerBytes + 700*1024)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if ua := r.Header.Get("User-Agent"); !strings.HasPrefix(ua, "CaDt-DataLens/") {
			t.Errorf("unexpected User-Agent: %q", ua)
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	target := filepath.Join(t.TempDir(), updateDirName, "installer.exe")
	var lastReceived, lastTotal int64
	err := downloadInstaller(context.Background(), srv.URL, target, "v1.3.7", func(received, total int64) {
		lastReceived, lastTotal = received, total
	})
	if err != nil {
		t.Fatalf("downloadInstaller failed: %v", err)
	}
	if _, err := os.Stat(target + ".part"); !os.IsNotExist(err) {
		t.Fatal(".part 临时文件应当已改名，不应残留")
	}
	stored, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored) != len(payload) {
		t.Fatalf("落盘大小不符：%d != %d", len(stored), len(payload))
	}
	if lastReceived != int64(len(payload)) || lastTotal != int64(len(payload)) {
		t.Fatalf("进度回调最终值不符：received=%d total=%d", lastReceived, lastTotal)
	}
	if !isInstallerFile(target) {
		t.Fatal("下载完成后应当通过安装包校验")
	}
}

func TestDownloadInstallerRejectsTinyBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("MZ too small"))
	}))
	defer srv.Close()

	target := filepath.Join(t.TempDir(), "installer.exe")
	err := downloadInstaller(context.Background(), srv.URL, target, "v1.3.7", nil)
	if err == nil {
		t.Fatal("过小的下载内容应当报错")
	}
	if _, statErr := os.Stat(target); !os.IsNotExist(statErr) {
		t.Fatal("校验失败时不应留下目标文件")
	}
}

func TestDownloadInstallerHTTPError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	if err := downloadInstaller(context.Background(), srv.URL, filepath.Join(t.TempDir(), "x.exe"), "v1", nil); err == nil {
		t.Fatal("HTTP 404 应当报错")
	}
}

// TestInstallerCommandDoesNotHideWindow 钉死「启动安装程序不要设窗口标志」：
// HideWindow(SW_HIDE) 会让 NSIS 向导进程起来了却始终不可见（2026-12-10 事故）。
func TestInstallerCommandDoesNotHideWindow(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "CaDt-DataLens-amd64-installer.exe")
	cmd := installerCommand(target)
	if cmd.SysProcAttr != nil {
		t.Fatalf("启动安装程序不应设置 SysProcAttr（HideWindow=SW_HIDE 会让向导不可见），实际为 %+v", cmd.SysProcAttr)
	}
	if cmd.Path != target {
		t.Fatalf("Path = %q，期望 %q", cmd.Path, target)
	}
	if cmd.Dir != dir {
		t.Fatalf("Dir = %q，期望 %q", cmd.Dir, dir)
	}
}
