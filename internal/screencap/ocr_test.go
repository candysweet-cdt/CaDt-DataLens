package screencap

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// ocrDeps 记录宿主被叫到的识别请求、就绪通知与失败通知。识别在后台 goroutine 里做，用通道等它。
type ocrDeps struct {
	mu     sync.Mutex
	pngs   [][]byte
	err    error
	text   string
	label  string
	ready  chan string
	failed chan error
}

func (d *ocrDeps) calls() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.pngs)
}

// newOCREnv 建一个带文字识别依赖的引擎（其余依赖与 newPinEnv 同款）。
func newOCREnv(t *testing.T) (*Engine, *ocrDeps) {
	t.Helper()
	deps := &ocrDeps{text: "识别出的文字", label: "bridge-deepseek/ocr", ready: make(chan string, 4), failed: make(chan error, 4)}
	_, eng := New(Deps{
		Logf:                func(level, format string, args ...any) { t.Logf("[%s] %s", level, fmt.Sprintf(format, args...)) },
		Platform:            &fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)},
		CallerName:          func(ctx context.Context) string { name, _ := ctx.Value(ctxName{}).(string); return name },
		EmitFrame:           func(string, CaptureFrameInfo) {},
		EmitOwner:           func(CaptureOwnerInfo) {},
		LoadSettings:        func() Settings { return DefaultSettings() },
		ClipboardWriteImage: func(data []byte) error { return nil },
		SaveDialog:          func(_ context.Context, _ string) (string, error) { return "", nil },
		SessionEnded:        func() {},
		OverlaysReady:       func() {},
		OCR: func(_ context.Context, pngData []byte) (string, error) {
			deps.mu.Lock()
			deps.pngs = append(deps.pngs, pngData)
			err, text := deps.err, deps.text
			deps.mu.Unlock()
			return text, err
		},
		OCRLabel:  func() string { return deps.label },
		OCRReady:  func(token string) { deps.ready <- token },
		OCRFailed: func(err error) { deps.failed <- err },
	})
	return eng, deps
}

func waitToken(t *testing.T, ch <-chan string) string {
	t.Helper()
	select {
	case token := <-ch:
		return token
	case <-time.After(2 * time.Second):
		t.Fatal("宿主没有收到就绪通知")
		return ""
	}
}

func TestOCRRejectsBadInput(t *testing.T) {
	eng, deps := newOCREnv(t)
	dataURL, _ := pngDataURL(t, 6, 4)
	for name, input := range map[string]string{
		"不是 data URL": "hello",
		"不是 PNG":      "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==",
		"空数据":         "data:image/png;base64,",
	} {
		if err := eng.OCR(input); err == nil {
			t.Errorf("%s：应当拒绝", name)
		}
	}
	if deps.calls() != 0 {
		t.Fatalf("被拒绝的输入不应交给宿主，calls = %d", deps.calls())
	}
	// 没注入 OCR 依赖：不支持。
	bare, _ := newPinEnv(t)
	if err := bare.OCR(dataURL); !errors.Is(err, ErrOCRUnsupported) {
		t.Fatalf("没注入 OCR 时应报 ErrOCRUnsupported，got %v", err)
	}
	if bare.OCRBackend() != "" {
		t.Fatal("没注入 OCR 时后端名应为空")
	}
}

func TestOCRRunsInBackgroundAndStoresText(t *testing.T) {
	eng, deps := newOCREnv(t)
	dataURL, pngBytes := pngDataURL(t, 6, 4)
	if err := eng.OCR(dataURL); err != nil {
		t.Fatalf("OCR: %v", err)
	}
	token := waitToken(t, deps.ready)
	if !strings.HasPrefix(token, OCRTokenPrefix) || len(token) <= len(OCRTokenPrefix) {
		t.Fatalf("token = %q，应带前缀 %q 与随机串", token, OCRTokenPrefix)
	}
	deps.mu.Lock()
	gotPNG := append([]byte(nil), deps.pngs[0]...)
	deps.mu.Unlock()
	if !bytes.Equal(gotPNG, pngBytes) {
		t.Fatal("交给宿主的应是原图的 PNG 字节")
	}
	text, err := eng.OCRText(token)
	if err != nil || text != "识别出的文字" {
		t.Fatalf("OCRText = %q, %v", text, err)
	}
	if got := eng.OCRBackend(); got != "bridge-deepseek/ocr" {
		t.Fatalf("OCRBackend = %q", got)
	}
	if view := eng.settingsView(); view.OcrBackend != "bridge-deepseek/ocr" {
		t.Fatalf("设置视图里的 OcrBackend = %q", view.OcrBackend)
	}
	// 绑定面跟着引擎走。
	svc := &Service{engine: eng}
	if _, err := svc.ScreenCaptureOCRText(token); err != nil {
		t.Fatalf("ScreenCaptureOCRText: %v", err)
	}
}

func TestOCRFailureNotifiesHost(t *testing.T) {
	eng, deps := newOCREnv(t)
	deps.err = errors.New("bridge/ocr：HTTP 502")
	dataURL, _ := pngDataURL(t, 6, 4)
	if err := eng.OCR(dataURL); err != nil {
		t.Fatalf("受理阶段不该失败：%v", err)
	}
	select {
	case err := <-deps.failed:
		if err == nil || !strings.Contains(err.Error(), "HTTP 502") {
			t.Fatalf("失败通知 = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("宿主没有收到失败通知")
	}
	select {
	case token := <-deps.ready:
		t.Fatalf("失败时不应通知就绪：%s", token)
	default:
	}
	if _, err := eng.OCRText(OCRTokenPrefix + "0123456789abcdef0123456789abcdef"); err == nil {
		t.Fatal("没有入仓的结果不应取得到")
	}
}

func TestOCRTextRejectsBadToken(t *testing.T) {
	eng, deps := newOCREnv(t)
	dataURL, _ := pngDataURL(t, 6, 4)
	if err := eng.OCR(dataURL); err != nil {
		t.Fatal(err)
	}
	token := waitToken(t, deps.ready)
	for name, bad := range map[string]string{"空": "", "别的种类": "pin0123456789abcdef0123456789abcdef", "不存在": OCRTokenPrefix + "ffffffffffff"} {
		if _, err := eng.OCRText(bad); err == nil {
			t.Errorf("%s 的 token 不应取到结果", name)
		}
	}
	if _, err := eng.OCRText(token); err != nil {
		t.Fatalf("有效的 token 应取得到：%v", err)
	}
}

func TestOCRKeepsRecentResultsOnly(t *testing.T) {
	eng, deps := newOCREnv(t)
	dataURL, _ := pngDataURL(t, 6, 4)
	tokens := make([]string, 0, ocrKeep+2)
	for i := 0; i < ocrKeep+2; i++ {
		deps.mu.Lock()
		deps.text = fmt.Sprintf("第 %d 份", i)
		deps.mu.Unlock()
		if err := eng.OCR(dataURL); err != nil {
			t.Fatal(err)
		}
		tokens = append(tokens, waitToken(t, deps.ready))
	}
	for i, token := range tokens {
		_, err := eng.OCRText(token)
		if kept := i >= 2; kept != (err == nil) {
			t.Fatalf("第 %d 份结果：取到 = %v，want kept=%v", i, err == nil, kept)
		}
	}
}

func TestOCRBackendEmptyWhenLabelMissing(t *testing.T) {
	eng, deps := newOCREnv(t)
	deps.label = "   "
	if got := eng.OCRBackend(); got != "" {
		t.Fatalf("后端名为空白时 OCRBackend = %q，want 空", got)
	}
	if view := eng.settingsView(); view.OcrBackend != "" {
		t.Fatalf("设置视图里的 OcrBackend = %q，want 空", view.OcrBackend)
	}
	// 只注入识别函数、没给后端名：工具条不出现，但识别本身仍可用（宿主可能用默认后端）。
	eng.deps.OCRLabel = nil
	if got := eng.OCRBackend(); got != "" {
		t.Fatalf("没给后端名时 OCRBackend = %q", got)
	}
}
