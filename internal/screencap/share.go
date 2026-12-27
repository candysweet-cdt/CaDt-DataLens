// share.go：把一张截好的图交给应用的别的部分——发给 AI 输入区、在应用内以图片标签页打开。
//
// 图只存内存仓（与贴图共用一张表，靠 token 前缀分流），页面经 /__capture/<token>.png 取；
// 用完由页面显式释放，到点也自动释放——不落盘、不留孤儿。开哪扇窗、怎么把图摆进去是宿主的事
// （New(Deps) 注入；没注入的平台与测试环境报 ErrShareUnsupported）。
package screencap

import (
	"errors"
	"strings"
	"time"
)

const (
	// AITokenPrefix 是「发给 AI」的图的 token 前缀。
	AITokenPrefix = "ai"
	// ImageTokenPrefix 是「在应用内以标签页打开」的图的 token 前缀。
	ImageTokenPrefix = "img"
	// shareKeep 是这类图在内存里最多留多久：页面正常会在用完后释放，这里只是兜底。
	shareKeep = 15 * time.Minute
)

// ErrShareUnsupported 当前宿主不支持把截图发给 AI / 在应用内打开。
var ErrShareUnsupported = errors.New("当前不支持把截图发给 AI 或在应用内打开")

// ErrNoWindow 没有能接收图片的主窗口（只剩轻量窗 / 对比窗 / 浮窗时）。
var ErrNoWindow = errors.New("没有可用的主窗口来接收图片")

// SharedImage 是宿主收到一张图后拿到的全部信息：token 用来事后释放，URL 是取图的路由——
// 图本身走路由不进事件（v3 的窗口事件要序列化，几 MB 的图不适合塞在里面）。
type SharedImage struct {
	Token  string `json:"token"`
	Name   string `json:"name"`
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// ToAI 把 dataURL（PNG）交给宿主送进 AI 输入区。
func (e *Engine) ToAI(dataURL string) error {
	return e.share(dataURL, AITokenPrefix, e.deps.SendToAI)
}

// OpenInApp 把 dataURL（PNG）交给宿主在应用内以图片标签页打开。
func (e *Engine) OpenInApp(dataURL string) error {
	return e.share(dataURL, ImageTokenPrefix, e.deps.OpenImage)
}

// share 校验图像 → 入仓 → 交给宿主；宿主拒收时把图还回去，不留孤儿。
func (e *Engine) share(dataURL, prefix string, deliver func(SharedImage, []byte) error) error {
	if deliver == nil {
		return ErrShareUnsupported
	}
	pngData, width, height, err := decodePNG(dataURL)
	if err != nil {
		return err
	}
	token := prefix + newToken(12)
	image := SharedImage{
		Token: token, Name: ScreenshotName(time.Now()) + ".png", URL: FramePrefix + token + ".png", Width: width, Height: height,
	}
	e.mu.Lock()
	e.pins[token] = &pinImage{data: pngData, width: width, height: height}
	e.mu.Unlock()
	if err := deliver(image, pngData); err != nil {
		e.releaseShared(token)
		return err
	}
	e.logf("info", "截图已交给宿主：%s（%dx%d）", prefix, width, height)
	time.AfterFunc(e.shareKeep, func() { e.releaseShared(token) })
	return nil
}

// ReleaseImage 释放一张发给 AI / 应用内打开的图（页面用完后调）；不是这类 token 时无操作。
func (e *Engine) ReleaseImage(token string) error {
	e.releaseShared(token)
	return nil
}

// releaseShared 删除一张共享图；贴图（pin 前缀）不归它管，别的 token 也不动。
func (e *Engine) releaseShared(token string) {
	if !strings.HasPrefix(token, AITokenPrefix) && !strings.HasPrefix(token, ImageTokenPrefix) {
		return
	}
	e.mu.Lock()
	delete(e.pins, token)
	e.mu.Unlock()
}
