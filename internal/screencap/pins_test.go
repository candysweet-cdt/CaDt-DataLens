package screencap

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// pinCall 是宿主被叫到的一次建窗。
type pinCall struct {
	token      string
	x, y, w, h int
	data       []byte
}

// pinDeps 记录宿主被调到的三类窗口动作（建窗 / 显示 / 缩放）与剪贴板、对话框。
type pinDeps struct {
	images []pinCall
	shown  []string
	zooms  map[string]float64
	clip   [][]byte
	dialog string
	// hostErr 让宿主的建窗失败。
	hostErr error
}

// newPinEnv 建一个带钉在桌面依赖的引擎（其余依赖与 newEnv 同款）。
func newPinEnv(t *testing.T) (*Engine, *pinDeps) {
	t.Helper()
	deps := &pinDeps{zooms: map[string]float64{}}
	_, eng := New(Deps{
		Logf:                func(level, format string, args ...any) { t.Logf("[%s] %s", level, fmt.Sprintf(format, args...)) },
		Platform:            &fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)},
		CallerName:          func(ctx context.Context) string { name, _ := ctx.Value(ctxName{}).(string); return name },
		EmitFrame:           func(string, CaptureFrameInfo) {},
		EmitOwner:           func(CaptureOwnerInfo) {},
		LoadSettings:        func() Settings { return DefaultSettings() },
		ClipboardWriteImage: func(data []byte) error { deps.clip = append(deps.clip, data); return nil },
		SaveDialog: func(_ context.Context, _ string) (string, error) {
			return deps.dialog, nil
		},
		SessionEnded:  func() {},
		OverlaysReady: func() {},
		PinImage: func(_ context.Context, token string, pngData []byte, x, y, width, height int) error {
			deps.images = append(deps.images, pinCall{token: token, x: x, y: y, w: width, h: height, data: pngData})
			return deps.hostErr
		},
		PinShown: func(windowName string) { deps.shown = append(deps.shown, windowName) },
		PinZoom: func(windowName string, factor float64) error {
			deps.zooms[windowName] = factor
			return nil
		},
	})
	return eng, deps
}

// pngDataURL 给出 width×height 的纯色 PNG 的 data URL；pngBytes 是它的原始字节。
func pngDataURL(t *testing.T, width, height int) (dataURL string, pngBytes []byte) {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, width, height))); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), buf.Bytes()
}

func TestPinZoomed(t *testing.T) {
	// 窗口 (100,50) 300×200，光标在窗内的中点 (250,150)：放大 2 倍后光标还在中点。
	got := PinZoomed(Rect{X: 100, Y: 50, Width: 300, Height: 200}, 250, 150, 2)
	if got != (Rect{X: -50, Y: -50, Width: 600, Height: 400}) {
		t.Fatalf("放大 2 倍 = %+v，want {-50 -50 600 400}", got)
	}
	// 缩回一半：回到原位原尺寸（倍率互逆时不漂）。
	if back := PinZoomed(got, 250, 150, 0.5); back != (Rect{X: 100, Y: 50, Width: 300, Height: 200}) {
		t.Fatalf("缩回 = %+v，want 原矩形", back)
	}
	// 光标在左上角：缩放时左上角不动。
	if at := PinZoomed(Rect{X: 100, Y: 50, Width: 300, Height: 200}, 100, 50, 1.5); at != (Rect{X: 100, Y: 50, Width: 450, Height: 300}) {
		t.Fatalf("锚在左上角 = %+v", at)
	}
	// 缩到最小边长就停：再缩也不变（宽高同乘一个倍率，所以先到头的那个把整个倍率拦住）。
	small := Rect{X: 0, Y: 0, Width: 60, Height: 40}
	for i := 0; i < 6; i++ {
		small = PinZoomed(small, 0, 0, 1/1.1)
	}
	if small.Height != PinMinSize || small.Width != PinMinSize*3/2 {
		t.Fatalf("缩到最小 = %+v，want 高 %d、宽 %d（比例 3:2 不变）", small, PinMinSize, PinMinSize*3/2)
	}
	// 面积封顶：单帧上限（不会放大出一张贴不满任何屏幕的窗），比例照旧。
	area := PinZoomed(Rect{X: 0, Y: 0, Width: 4000, Height: 3000}, 0, 0, PinZoomMax)
	if int64(area.Width)*int64(area.Height) > maxPixels || area.Width-area.Height*4/3 > 2 || area.Height*4/3-area.Width > 2 {
		t.Fatalf("面积封顶后比例或面积不对：%+v", area)
	}
}

func TestPinStoresImageAndHostsWindow(t *testing.T) {
	eng, deps := newPinEnv(t)
	dataURL, pngBytes := pngDataURL(t, 6, 4)
	if err := eng.Pin(withName("capture"), dataURL, -800, 100, 6, 4); err != nil {
		t.Fatalf("Pin: %v", err)
	}
	if len(deps.images) != 1 {
		t.Fatalf("宿主建窗次数 = %d，want 1", len(deps.images))
	}
	call := deps.images[0]
	if !strings.HasPrefix(call.token, PinTokenPrefix) || len(call.token) <= len(PinTokenPrefix) {
		t.Fatalf("token = %q，应带前缀 %q 与随机串", call.token, PinTokenPrefix)
	}
	if call.x != -800 || call.y != 100 || call.w != 6 || call.h != 4 || !bytes.Equal(call.data, pngBytes) {
		t.Fatalf("建窗参数 = %+v，want (-800,100,6,4) 与原图", call)
	}
	// 宿主登记窗口名之后，页面才认得出自己是哪张贴图。
	eng.AttachPin(call.token, "pin")
	if _, ok := eng.pinWindows["pin"]; !ok {
		t.Fatal("AttachPin 没登记上")
	}
	// 路由：贴图与帧同一条，按 token 分流。
	url := FramePrefix + call.token + ".png"
	rec := fetchFrame(t, eng, url, http.MethodGet)
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), pngBytes) {
		t.Fatalf("GET 贴图 = %d，body %d 字节（want 原图 %d 字节）", rec.Code, rec.Body.Len(), len(pngBytes))
	}
	if head := fetchFrame(t, eng, url, http.MethodHead); head.Code != http.StatusOK || head.Body.Len() != 0 {
		t.Fatalf("HEAD 贴图 = %d，body %d 字节", head.Code, head.Body.Len())
	}
	if post := fetchFrame(t, eng, url, http.MethodPost); post.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST 贴图 = %d，want 405", post.Code)
	}
	if missing := fetchFrame(t, eng, FramePrefix+PinTokenPrefix+"deadbeef.png", http.MethodGet); missing.Code != http.StatusNotFound {
		t.Fatalf("不存在的贴图 = %d，want 404", missing.Code)
	}
	if frame := fetchFrame(t, eng, FramePrefix+"0123456789abcdef.png", http.MethodGet); frame.Code != http.StatusNotFound {
		t.Fatalf("没有会话时帧形状的 token = %d，want 404", frame.Code)
	}
}

func TestPinRejectsBadInput(t *testing.T) {
	// 没有注入宿主（非 Windows / 测试环境）：不支持。
	_, plain := New(Deps{
		Logf:                func(string, string, ...any) {},
		Platform:            &fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)},
		CallerName:          func(context.Context) string { return "x" },
		EmitFrame:           func(string, CaptureFrameInfo) {},
		EmitOwner:           func(CaptureOwnerInfo) {},
		LoadSettings:        DefaultSettings,
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil },
		SessionEnded:        func() {},
		OverlaysReady:       func() {},
	})
	if err := plain.Pin(context.Background(), "data:image/png;base64,AAAA", 0, 0, 2, 2); !errors.Is(err, ErrPinUnsupported) {
		t.Fatalf("没注入宿主 = %v，want ErrPinUnsupported", err)
	}
	eng, deps := newPinEnv(t)
	tiny, _ := pngDataURL(t, 2, 2)
	cases := []struct {
		name, dataURL string
		w, h          int
	}{
		{"不是 data URL", "hello", 2, 2},
		{"不是 PNG", "data:image/png;base64,AAAA", 2, 2},
		{"尺寸与图像不一致", tiny, 3, 3},
		{"尺寸无效", tiny, 0, 2},
		{"面积越过单帧上限", tiny, maxPixels, 2},
	}
	for _, c := range cases {
		if err := eng.Pin(withName("capture"), c.dataURL, 0, 0, c.w, c.h); err == nil {
			t.Fatalf("%s：应当报错", c.name)
		}
	}
	if len(deps.images) != 0 {
		t.Fatalf("坏输入也建了 %d 扇窗", len(deps.images))
	}
}

func TestPinHostFailureReleasesImage(t *testing.T) {
	eng, deps := newPinEnv(t)
	deps.hostErr = errors.New("应用正在退出")
	pngURL, _ := pngDataURL(t, 2, 2)
	if err := eng.Pin(withName("capture"), pngURL, 0, 0, 2, 2); err == nil || len(deps.images) != 1 {
		t.Fatalf("Pin = %v，建窗尝试 %d 次", err, len(deps.images))
	}
	// 宿主失败后图没被留下（路由查不到）。
	if rec := fetchFrame(t, eng, FramePrefix+deps.images[0].token+".png", http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("宿主失败后路由 = %d，want 404", rec.Code)
	}
}

func TestPinWindowBindingsFollowCaller(t *testing.T) {
	eng, deps := newPinEnv(t)
	if err := eng.PinReady(withName("pin")); !errors.Is(err, ErrNotPin) {
		t.Fatalf("没登记过的窗口报就绪 = %v，want ErrNotPin", err)
	}
	pngURL, pngBytes := pngDataURL(t, 2, 2)
	if err := eng.Pin(withName("capture"), pngURL, 0, 0, 2, 2); err != nil {
		t.Fatal(err)
	}
	token := deps.images[0].token
	eng.AttachPin(token, "pin")
	// 就绪：宿主收到这扇窗的名字。
	if err := eng.PinReady(withName("pin")); err != nil || len(deps.shown) != 1 || deps.shown[0] != "pin" {
		t.Fatalf("PinReady = %v，shown %v", err, deps.shown)
	}
	// 缩放：倍率先在引擎里校验，合法的才转给宿主。
	if err := eng.ZoomPin(withName("pin"), PinZoomMin-0.01); err == nil {
		t.Fatal("倍率过小应当报错")
	}
	if err := eng.ZoomPin(withName("pin"), PinZoomMax+0.01); err == nil {
		t.Fatal("倍率过大应当报错")
	}
	if _, called := deps.zooms["pin"]; called {
		t.Fatal("非法倍率不该转给宿主")
	}
	if err := eng.ZoomPin(withName("pin"), 1.1); err != nil || deps.zooms["pin"] != 1.1 {
		t.Fatalf("ZoomPin = %v，zooms %v", err, deps.zooms)
	}
	if err := eng.ZoomPin(withName("pin-2"), 1.1); !errors.Is(err, ErrNotPin) {
		t.Fatalf("不是贴图窗的缩放 = %v，want ErrNotPin", err)
	}
	// 复制：写进剪贴板的就是那张 PNG。
	if err := eng.CopyPin(withName("pin")); err != nil || len(deps.clip) != 1 || !bytes.Equal(deps.clip[0], pngBytes) {
		t.Fatalf("CopyPin = %v，clip %d 份", err, len(deps.clip))
	}
	// 另存：没给路径（用户取消）→ Canceled；给路径 → 落盘。
	if out, err := eng.SavePin(withName("pin")); err != nil || out == nil || !out.Canceled {
		t.Fatalf("取消的另存 = %+v，%v", out, err)
	}
	path := filepath.Join(t.TempDir(), "pinned.png")
	deps.dialog = path
	out, err := eng.SavePin(withName("pin"))
	if err != nil || out == nil || !out.OK || out.Path != path {
		t.Fatalf("另存 = %+v，%v", out, err)
	}
	if data, err := os.ReadFile(path); err != nil || !bytes.Equal(data, pngBytes) {
		t.Fatalf("落盘内容不对：%v", err)
	}
	// 关窗：图随之释放，路由与全部绑定都不再认这扇窗。
	eng.DetachPin("pin")
	if rec := fetchFrame(t, eng, FramePrefix+token+".png", http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("关窗后路由 = %d，want 404", rec.Code)
	}
	if err := eng.CopyPin(withName("pin")); !errors.Is(err, ErrNotPin) {
		t.Fatalf("关窗后 CopyPin = %v，want ErrNotPin", err)
	}
}

func TestPinImageOutlivesWindowUntilLastDetach(t *testing.T) {
	eng, deps := newPinEnv(t)
	pngURL, _ := pngDataURL(t, 2, 2)
	if err := eng.Pin(withName("capture"), pngURL, 0, 0, 2, 2); err != nil {
		t.Fatal(err)
	}
	token := deps.images[0].token
	url := FramePrefix + token + ".png"
	// 没有任何窗口引用它：摘一次不存在的窗口名不会误删别的图。
	eng.DetachPin("pin")
	if rec := fetchFrame(t, eng, url, http.MethodGet); rec.Code != http.StatusOK {
		t.Fatalf("还没登记窗口就 DetachPin，路由 = %d，want 200（图归宿主建窗流程所有）", rec.Code)
	}
	eng.AttachPin(token, "pin")
	eng.AttachPin(token, "pin-2")
	eng.DetachPin("pin")
	if rec := fetchFrame(t, eng, url, http.MethodGet); rec.Code != http.StatusOK {
		t.Fatalf("还有一扇窗在用，路由 = %d，want 200", rec.Code)
	}
	eng.DetachPin("pin-2")
	eng.DetachPin("pin-2") // 幂等
	if rec := fetchFrame(t, eng, url, http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("全部关掉后路由 = %d，want 404", rec.Code)
	}
}
