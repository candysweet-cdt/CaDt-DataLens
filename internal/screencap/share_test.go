package screencap

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"testing"
	"time"
)

// share_test.go：截图「发给 AI / 应用内打开」的内存仓——宿主拿到带 token 的图、页面经路由取字节、用完释放。

// shareDeps 记录宿主被叫到的两次投递与拒收开关。
type shareDeps struct {
	toAI, opened []SharedImage
	bytes        [][]byte
	// reject 让宿主拒收（没有可接收的主窗口）。
	reject error
}

func newShareEnv(t *testing.T) (*Engine, *Service, *shareDeps) {
	t.Helper()
	deps := &shareDeps{}
	svc, eng := New(Deps{
		Logf:                func(string, string, ...any) {},
		Platform:            &fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)},
		CallerName:          nameOf,
		EmitFrame:           func(string, CaptureFrameInfo) {},
		EmitOwner:           func(CaptureOwnerInfo) {},
		LoadSettings:        func() Settings { return DefaultSettings() },
		ClipboardWriteImage: func([]byte) error { return nil },
		SaveDialog:          func(context.Context, string) (string, error) { return "", nil },
		SessionEnded:        func() {},
		OverlaysReady:       func() {},
		SendToAI: func(image SharedImage, pngData []byte) error {
			deps.toAI = append(deps.toAI, image)
			deps.bytes = append(deps.bytes, pngData)
			return deps.reject
		},
		OpenImage: func(image SharedImage, pngData []byte) error {
			deps.opened = append(deps.opened, image)
			deps.bytes = append(deps.bytes, pngData)
			return deps.reject
		},
	})
	return eng, svc, deps
}

func TestShareHandsImageToHostAndServesItUntilReleased(t *testing.T) {
	eng, svc, deps := newShareEnv(t)
	dataURL, pngBytes := pngDataURL(t, 300, 200)

	if err := svc.ScreenCaptureToAI(dataURL); err != nil {
		t.Fatalf("发给 AI 受理失败：%v", err)
	}
	if len(deps.toAI) != 1 {
		t.Fatalf("宿主应被叫到一次，实际 %d", len(deps.toAI))
	}
	ai := deps.toAI[0]
	if !strings.HasPrefix(ai.Token, AITokenPrefix) || !strings.HasSuffix(ai.Name, ".png") {
		t.Fatalf("发给 AI 的图信息不对：%+v", ai)
	}
	if ai.URL != FramePrefix+ai.Token+".png" || ai.Width != 300 || ai.Height != 200 {
		t.Fatalf("路由地址 / 尺寸不对：%+v", ai)
	}
	if !bytes.Equal(deps.bytes[0], pngBytes) {
		t.Fatal("交给宿主的不是同一份 PNG 字节")
	}

	// 页面经同一条帧路由取图：字节一致；释放之后就取不到了。
	if rec := fetchFrame(t, eng, ai.URL, http.MethodGet); rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), pngBytes) {
		t.Fatalf("路由应给出这张图：状态 %d，%d 字节", rec.Code, rec.Body.Len())
	}
	if err := svc.ScreenCaptureReleaseImage(ai.Token); err != nil {
		t.Fatal(err)
	}
	if rec := fetchFrame(t, eng, ai.URL, http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("释放后路由应 404，实际 %d", rec.Code)
	}

	// 应用内打开：前缀不同，走的是另一个钩子。
	if err := svc.ScreenCaptureOpenInApp(dataURL); err != nil {
		t.Fatalf("应用内打开受理失败：%v", err)
	}
	opened := deps.opened[0]
	if !strings.HasPrefix(opened.Token, ImageTokenPrefix) || len(deps.toAI) != 1 {
		t.Fatalf("应用内打开的图信息不对：%+v", opened)
	}
	// 释放不是共享图的 token：无操作（贴图不归它管）。
	if err := svc.ScreenCaptureReleaseImage(PinTokenPrefix + "abcd"); err != nil {
		t.Fatalf("释放别的 token 应无操作：%v", err)
	}
	if data, ok := eng.pinData(opened.Token); !ok || !bytes.Equal(data, pngBytes) {
		t.Fatal("没被释放的图应还在仓里")
	}
}

func TestShareRejectsBadInputAndHostRefusal(t *testing.T) {
	eng, svc, deps := newShareEnv(t)
	for _, bad := range []string{"", "data:image/png;base64,AAAA", "not a data url"} {
		if err := svc.ScreenCaptureToAI(bad); err == nil {
			t.Errorf("%q 应报错", bad)
		}
	}
	if len(deps.toAI) != 0 {
		t.Fatal("坏数据不该交给宿主")
	}
	// 宿主拒收（没有主窗口）：错误原样抛回，图不留在仓里。
	deps.reject = ErrNoWindow
	dataURL, _ := pngDataURL(t, 40, 30)
	if err := svc.ScreenCaptureToAI(dataURL); !errors.Is(err, ErrNoWindow) {
		t.Fatalf("宿主的拒收原因应原样返回：%v", err)
	}
	if len(eng.pins) != 0 {
		t.Fatalf("拒收的图不该留在仓里：%d 张", len(eng.pins))
	}
}

func TestShareUnsupportedWithoutHooks(t *testing.T) {
	settings := DefaultSettings()
	_, bare := New(minimalDeps(&fakePlatform{monitors: append([]Monitor(nil), twoMonitors...)}, &settings))
	if err := bare.ToAI(tinyPNG(t)); !errors.Is(err, ErrShareUnsupported) {
		t.Fatalf("没注入 SendToAI 应报不支持：%v", err)
	}
	if err := bare.OpenInApp(tinyPNG(t)); !errors.Is(err, ErrShareUnsupported) {
		t.Fatalf("没注入 OpenImage 应报不支持：%v", err)
	}
}

// 页面一直不来释放（主窗口在取图前被关掉、渲染进程崩溃）：到点由引擎自己把图从仓里删掉，
// 不留孤儿——两张先后入仓的图最后都不在了，路由随之 404。
func TestShareReleasesOnItsOwnWhenPageNeverDoes(t *testing.T) {
	eng, svc, _ := newShareEnv(t)
	eng.shareKeep = 60 * time.Millisecond
	dataURL, _ := pngDataURL(t, 40, 30)
	if err := svc.ScreenCaptureToAI(dataURL); err != nil {
		t.Fatal(err)
	}
	first := onlyShared(t, eng)
	time.Sleep(30 * time.Millisecond)
	if err := svc.ScreenCaptureOpenInApp(dataURL); err != nil {
		t.Fatal(err)
	}
	shared := sharedTokens(t, eng)
	if len(shared) != 2 {
		t.Fatalf("到点之前两张图都应在仓里，实际 %d 张", len(shared))
	}
	if rec := fetchFrame(t, eng, FramePrefix+first+".png", http.MethodGet); rec.Code != http.StatusOK {
		t.Fatalf("到点之前路由应照常给图，实际 %d", rec.Code)
	}

	deadline := time.Now().Add(5 * time.Second)
	for len(sharedTokens(t, eng)) != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("到点之后图应被自动释放，实际还剩 %d 张：%v", len(sharedTokens(t, eng)), sharedTokens(t, eng))
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := eng.pinData(first); ok {
		t.Fatal("到点之后先发的那张应已从仓里删除")
	}
	if rec := fetchFrame(t, eng, FramePrefix+first+".png", http.MethodGet); rec.Code != http.StatusNotFound {
		t.Fatalf("自动释放后路由应 404，实际 %d", rec.Code)
	}
}

// onlyShared 给出仓里唯一那张共享图的 token。
func onlyShared(t *testing.T, eng *Engine) string {
	t.Helper()
	shared := sharedTokens(t, eng)
	if len(shared) != 1 {
		t.Fatalf("仓里应恰有一张共享图，实际 %d 张", len(shared))
	}
	return shared[0]
}

// sharedTokens 列出仓里全部共享图（发给 AI 的与应用内打开的）的 token。
func sharedTokens(t *testing.T, eng *Engine) []string {
	t.Helper()
	eng.mu.Lock()
	defer eng.mu.Unlock()
	var out []string
	for token := range eng.pins {
		if strings.HasPrefix(token, AITokenPrefix) || strings.HasPrefix(token, ImageTokenPrefix) {
			out = append(out, token)
		}
	}
	sort.Strings(out)
	return out
}
