// pins.go：钉在桌面——把一张截图（连同标注）开成桌面上的置顶贴图窗。
//
// 引擎只管图像仓与路由：图像按不可猜的 token 存在内存里，贴图页经 /__capture/<token>.png 取图
// （与帧同一条路由，靠 PinTokenPrefix 分流）；建立 / 显示 / 缩放 / 销毁窗口是宿主的事
// （New(Deps) 注入，没注入的平台与测试环境一律报 ErrPinUnsupported）。图像在最后一扇引用
// 它的贴图窗关闭时释放——窗口名与 token 的对应关系由宿主在建窗后 AttachPin、关窗时 DetachPin。
package screencap

import (
	"bytes"
	"context"
	"errors"
	"image/png"
	"math"
	"strings"
	"time"
)

// PinTokenPrefix 是贴图 token 的前缀（后面跟十六进制随机串）。
const PinTokenPrefix = "pin"

// 贴图窗缩放的倍率范围：一次滚轮是 1.1 或 1/1.1，页面连发也在这个范围里。
const (
	PinZoomMin = 0.2
	PinZoomMax = 5
	// PinMinSize 是贴图窗缩放后的最小边长（物理像素）。
	PinMinSize = 24
)

var (
	// ErrPinUnsupported 当前宿主不支持钉在桌面。
	ErrPinUnsupported = errors.New("当前不支持钉在桌面")
	// ErrNotPin 当前窗口不是贴图窗。
	ErrNotPin = errors.New("当前窗口不是贴图窗")
)

// pinImage 是一张钉在桌面的图（PNG 字节，与它的像素尺寸）。
type pinImage struct {
	data          []byte
	width, height int
}

// Pin 把 dataURL（PNG）钉到虚拟桌面的 (x, y, width, height)（物理像素）：校验 → 存图 → 通知宿主开窗。
// 宿主开窗失败时把图还回去，不留孤儿。
func (e *Engine) Pin(ctx context.Context, dataURL string, x, y, width, height int) error {
	if e.deps.PinImage == nil {
		return ErrPinUnsupported
	}
	if width < 1 || height < 1 || int64(width)*int64(height) > maxPixels {
		return errors.New("贴图尺寸无效")
	}
	pngData, imgW, imgH, err := decodePNG(dataURL)
	if err != nil {
		return err
	}
	if imgW != width || imgH != height {
		return errors.New("贴图尺寸与图像不一致")
	}
	token := PinTokenPrefix + newToken(12)
	e.mu.Lock()
	e.pins[token] = &pinImage{data: pngData, width: width, height: height}
	e.mu.Unlock()
	if err := e.deps.PinImage(ctx, token, pngData, x, y, width, height); err != nil {
		e.releasePin(token)
		return err
	}
	e.logf("info", "已钉在桌面：%dx%d", width, height)
	return nil
}

// decodePNG 解码 data URL 并读出 PNG 的像素尺寸：必须是完整的 PNG，面积不超过单帧上限。
func decodePNG(dataURL string) (pngData []byte, width, height int, err error) {
	pngData, err = DecodeDataURL(dataURL)
	if err != nil {
		return nil, 0, 0, err
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(pngData))
	if err != nil {
		return nil, 0, 0, errors.New("不是有效的 PNG")
	}
	if cfg.Width < 1 || cfg.Height < 1 || int64(cfg.Width)*int64(cfg.Height) > maxPixels {
		return nil, 0, 0, errors.New("图像尺寸无效")
	}
	return pngData, cfg.Width, cfg.Height, nil
}

// AttachPin 登记宿主刚建好的贴图窗（窗口名 → token）。
func (e *Engine) AttachPin(token, windowName string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, ok := e.pins[token]; !ok {
		return
	}
	e.pinWindows[windowName] = token
}

// DetachPin 摘掉一扇已经关闭的贴图窗；没有别的窗口引用它的图时把图释放。
func (e *Engine) DetachPin(windowName string) {
	e.mu.Lock()
	token := e.pinWindows[windowName]
	delete(e.pinWindows, windowName)
	e.mu.Unlock()
	if token != "" {
		e.releasePin(token)
	}
}

// releasePin 没有窗口再引用这张图时把它删掉（调用方不在锁里）。
func (e *Engine) releasePin(token string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, other := range e.pinWindows {
		if other == token {
			return
		}
	}
	delete(e.pins, token)
}

// pinOf 给出调用方窗口对应的贴图（它得先 AttachPin 过）；不是贴图窗报 ErrNotPin。
func (e *Engine) pinOf(ctx context.Context) (string, *pinImage, error) {
	name := e.deps.CallerName(ctx)
	if name == "" {
		return "", nil, errors.New("无法识别调用方窗口")
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	token := e.pinWindows[name]
	img := e.pins[token]
	if token == "" || img == nil {
		return "", nil, ErrNotPin
	}
	return token, img, nil
}

// PinReady 贴图页已把图取到并画好：宿主据此显示窗口并停掉看护计时。
func (e *Engine) PinReady(ctx context.Context) error {
	token, _, err := e.pinOf(ctx)
	if err != nil {
		return err
	}
	if e.deps.PinShown == nil {
		return ErrPinUnsupported
	}
	name := e.deps.CallerName(ctx)
	e.logf("debug", "贴图窗就绪：%s（%s）", name, token)
	e.deps.PinShown(name)
	return nil
}

// ZoomPin 贴图页收到滚轮：宿主以光标为锚缩放窗口。factor 是这一下的倍率。
func (e *Engine) ZoomPin(ctx context.Context, factor float64) error {
	if _, _, err := e.pinOf(ctx); err != nil {
		return err
	}
	if e.deps.PinZoom == nil {
		return ErrPinUnsupported
	}
	if math.IsNaN(factor) || math.IsInf(factor, 0) || factor < PinZoomMin || factor > PinZoomMax {
		return errors.New("缩放倍率无效")
	}
	e.deps.PinZoom(e.deps.CallerName(ctx), factor)
	return nil
}

// CopyPin 把调用方贴图窗里的图写进剪贴板。
func (e *Engine) CopyPin(ctx context.Context) error {
	_, img, err := e.pinOf(ctx)
	if err != nil {
		return err
	}
	if err := e.deps.ClipboardWriteImage(img.data); err != nil {
		return err
	}
	return nil
}

// SavePin 另存调用方贴图窗里的图（弹保存对话框）。
func (e *Engine) SavePin(ctx context.Context) (*CaptureFinishResult, error) {
	_, img, err := e.pinOf(ctx)
	if err != nil {
		return nil, err
	}
	dialog, err := e.deps.SaveDialog(ctx, ScreenshotName(time.Now())+".png")
	if err != nil {
		return nil, err
	}
	if dialog == "" {
		return &CaptureFinishResult{Canceled: true}, nil
	}
	if err := writeFile(dialog, img.data); err != nil {
		return nil, errors.New("保存贴图失败")
	}
	return &CaptureFinishResult{OK: true, Path: dialog, Message: "已保存到 " + dialog}, nil
}

// PinZoomed 给出贴图窗以 (cursorX, cursorY) 为锚缩放 factor 倍之后的矩形（物理像素）：宽高同乘一个
// 倍率（比例不漂），缩放后锚点仍在光标下；最小边长 PinMinSize、面积不超过单帧上限。
func PinZoomed(b Rect, cursorX, cursorY int, factor float64) Rect {
	k := factor
	if float64(b.Width)*k < PinMinSize {
		k = PinMinSize / float64(b.Width)
	}
	if float64(b.Height)*k < PinMinSize {
		k = PinMinSize / float64(b.Height)
	}
	if area := float64(b.Width) * float64(b.Height); area > 0 && area*k*k > maxPixels {
		k = math.Sqrt(maxPixels / area)
	}
	return Rect{
		X:      cursorX - int(math.Round(float64(cursorX-b.X)*k)),
		Y:      cursorY - int(math.Round(float64(cursorY-b.Y)*k)),
		Width:  int(math.Round(float64(b.Width) * k)),
		Height: int(math.Round(float64(b.Height) * k)),
	}
}

// Cursor 给出鼠标在虚拟桌面里的位置（物理像素）；平台不支持或取不到时 ok 为假。
func (e *Engine) Cursor() (x, y int, ok bool) {
	if e.platform == nil {
		return 0, 0, false
	}
	x, y, err := e.platform.CursorPosition()
	return x, y, err == nil
}

// pinData 给路由用：token 是不是一张贴图或一张共享图（发给 AI / 应用内打开），是就给出它的字节。
func (e *Engine) pinData(token string) ([]byte, bool) {
	if !strings.HasPrefix(token, PinTokenPrefix) && !strings.HasPrefix(token, AITokenPrefix) && !strings.HasPrefix(token, ImageTokenPrefix) {
		return nil, false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	img := e.pins[token]
	if img == nil {
		return nil, false
	}
	return img.data, true
}
