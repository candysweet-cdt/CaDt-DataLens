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

// ocrDeps 记录宿主被叫到的识别请求（含「先试哪一家」）、就绪通知与失败通知。识别在后台 goroutine 里做，用通道等它。
type ocrDeps struct {
	mu      sync.Mutex
	pngs    [][]byte
	prefers []string
	err     error
	text    string
	// settings 是引擎每次读到的截图设置（默认 DefaultSettings）。
	settings Settings
	// backends 是宿主那边 ocr 槽里配置的后端（按槽内顺序）；空 = 没配置。
	backends []OCRBackend
	// labelBlank 为真时宿主报空白的后端名（外部工具被全局禁用时就是这样）。
	labelBlank bool
	ready      chan string
	failed     chan error
}

func (d *ocrDeps) calls() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.pngs)
}

// info 模拟宿主的 OCRInfo：prefer 在槽里就是它，否则是槽里的第一个。
func (d *ocrDeps) info(prefer string) OCRInfo {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.backends) == 0 {
		return OCRInfo{}
	}
	choice := d.backends[0]
	for _, backend := range d.backends {
		if backend.Name == prefer {
			choice = backend
			break
		}
	}
	label := choice.Label
	if d.labelBlank {
		label = "   "
	}
	return OCRInfo{Choice: choice.Name, Label: label, Backends: append([]OCRBackend(nil), d.backends...)}
}

// newOCREnv 建一个带文字识别依赖的引擎（其余依赖与 newPinEnv 同款）：槽里配了两家，没指定时用第一家。
func newOCREnv(t *testing.T) (*Engine, *ocrDeps) {
	t.Helper()
	deps := &ocrDeps{
		text: "识别出的文字", settings: DefaultSettings(), ready: make(chan string, 4), failed: make(chan error, 4),
		backends: []OCRBackend{{Name: "backend-1", Label: "bridge-deepseek/ocr"}, {Name: "backend-2", Label: "local-paddle/ocr"}},
	}
	_, eng := New(Deps{
		Logf:                func(level, format string, args ...any) { t.Logf("[%s] %s", level, fmt.Sprintf(format, args...)) },
		Platform:            &fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)},
		CallerName:          func(ctx context.Context) string { name, _ := ctx.Value(ctxName{}).(string); return name },
		EmitFrame:           func(string, CaptureFrameInfo) {},
		EmitOwner:           func(CaptureOwnerInfo) {},
		LoadSettings: func() Settings {
			deps.mu.Lock()
			defer deps.mu.Unlock()
			return deps.settings
		},
		ClipboardWriteImage: func(data []byte) error { return nil },
		SaveDialog:          func(_ context.Context, _ string) (string, error) { return "", nil },
		SessionEnded:        func() {},
		OverlaysReady:       func() {},
		OCR: func(_ context.Context, prefer string, pngData []byte) (string, error) {
			deps.mu.Lock()
			deps.pngs = append(deps.pngs, pngData)
			deps.prefers = append(deps.prefers, prefer)
			err, text := deps.err, deps.text
			deps.mu.Unlock()
			return text, err
		},
		OCRInfo:   func(prefer string) OCRInfo { return deps.info(prefer) },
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

// ocrInfoEmpty 判后端信息是不是全空（OCRInfo 带切片，不能直接比较）。
func ocrInfoEmpty(info OCRInfo) bool {
	return info.Choice == "" && info.Label == "" && len(info.Backends) == 0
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
	if !ocrInfoEmpty(bare.OCRInfo()) {
		t.Fatal("没注入 OCR 时后端信息应为空")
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
	if got := eng.OCRInfo().Label; got != "bridge-deepseek/ocr" {
		t.Fatalf("没指定时应用槽里的第一家，Label = %q", got)
	}
	if view := eng.settingsView(); view.OcrBackend != "bridge-deepseek/ocr" || view.OcrChoice != "backend-1" || len(view.OcrBackends) != 2 {
		t.Fatalf("设置视图里的文字识别 = %q / 选中 %q / %d 家", view.OcrBackend, view.OcrChoice, len(view.OcrBackends))
	}
	deps.mu.Lock()
	prefer := deps.prefers[0]
	deps.mu.Unlock()
	if prefer != "" {
		t.Fatalf("没指定时不应向宿主指名后端，prefer = %q", prefer)
	}
	// 绑定面跟着引擎走。
	svc := &Service{engine: eng}
	if _, err := svc.ScreenCaptureOCRText(token); err != nil {
		t.Fatalf("ScreenCaptureOCRText: %v", err)
	}
}

// TestOCRUsesChosenBackend 设置页下拉选了哪家，识别时就向宿主指名哪家；视图回显选中的那家。
// 选的那家已经不在槽里（外部工具页删了）：照旧把名字传给宿主（由它按槽排序），视图回显落到槽里的第一个。
func TestOCRUsesChosenBackend(t *testing.T) {
	eng, deps := newOCREnv(t)
	deps.mu.Lock()
	deps.settings = DefaultSettings()
	deps.settings.OCRChoice = " backend-2 "
	deps.mu.Unlock()
	dataURL, _ := pngDataURL(t, 6, 4)
	if err := eng.OCR(dataURL); err != nil {
		t.Fatalf("OCR: %v", err)
	}
	waitToken(t, deps.ready)
	deps.mu.Lock()
	prefer := deps.prefers[0]
	deps.mu.Unlock()
	if prefer != "backend-2" {
		t.Fatalf("prefer = %q，应把设置里的后端名（已去空白）传给宿主", prefer)
	}
	if info := eng.OCRInfo(); info.Choice != "backend-2" || info.Label != "local-paddle/ocr" {
		t.Fatalf("选中第二家后的现状 = %+v", info)
	}
	if view := eng.settingsView(); view.OcrChoice != "backend-2" || view.OcrBackend != "local-paddle/ocr" {
		t.Fatalf("设置视图应回显选中的那家：%+v", view)
	}

	deps.mu.Lock()
	deps.settings.OCRChoice = "ghost"
	deps.mu.Unlock()
	if info := eng.OCRInfo(); info.Choice != "backend-1" || info.Label != "bridge-deepseek/ocr" || len(info.Backends) != 2 {
		t.Fatalf("选中的后端不在槽里时应落到第一家：%+v", info)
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

// TestOCRBackendEmptyWhenLabelMissing 槽里没配置后端：可读名、选中项、候选全空（工具条不出「文字识别」）。
func TestOCRBackendEmptyWhenLabelMissing(t *testing.T) {
	eng, deps := newOCREnv(t)
	deps.mu.Lock()
	deps.backends = nil
	deps.mu.Unlock()
	if got := eng.OCRInfo(); !ocrInfoEmpty(got) {
		t.Fatalf("槽里没配置后端时 OCRInfo = %+v，want 全空", got)
	}
	if view := eng.settingsView(); view.OcrBackend != "" || view.OcrChoice != "" || len(view.OcrBackends) != 0 {
		t.Fatalf("设置视图里的文字识别应为空：%+v", view)
	}
	// 宿主报了空白的后端名（外部工具被全局禁用）：可读名是空的，候选照列——设置页照常可选，工具条不出按钮。
	deps.mu.Lock()
	deps.backends = []OCRBackend{{Name: "backend-1", Label: "bridge-deepseek/ocr"}}
	deps.labelBlank = true
	deps.mu.Unlock()
	if got := eng.OCRInfo(); got.Label != "" || got.Choice != "backend-1" || len(got.Backends) != 1 {
		t.Fatalf("后端名为空白时 OCRInfo = %+v", got)
	}
	// 只注入识别函数、没给后端信息：工具条不出现，但识别本身仍可用（宿主可能用默认后端）。
	eng.deps.OCRInfo = nil
	if got := eng.OCRInfo(); !ocrInfoEmpty(got) {
		t.Fatalf("没给后端信息时 OCRInfo = %+v", got)
	}
}
