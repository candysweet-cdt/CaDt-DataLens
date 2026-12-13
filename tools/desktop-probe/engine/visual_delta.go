//go:build windows

package engine

// visual_delta.go：窗口级截图差分只保存上次分块摘要。移动、尺寸或身份变化后重发全图。
// 不缓存原图，不把不同窗口的像素或坐标混用。
import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"image"
	"time"
)

func pngContent(data []byte) contentItem {
	return contentItem{Type: "image", MimeType: "image/png", Data: base64.StdEncoding.EncodeToString(data)}
}

type visualBase struct {
	win    windowInfo
	origin rect
	bounds image.Rectangle
	at     time.Time
	hashes [][32]byte
}

func (b visualBase) compare(img *image.RGBA, w windowInfo, origin rect, now time.Time) (visualBase, image.Rectangle) {
	const side = 32
	next := visualBase{win: w, origin: origin, bounds: img.Bounds(), at: now}
	reuse := b.win == w && b.origin == origin && b.bounds == next.bounds && now.Sub(b.at) < 30*time.Second
	var diff image.Rectangle
	for y := next.bounds.Min.Y; y < next.bounds.Max.Y; y += side {
		for x := next.bounds.Min.X; x < next.bounds.Max.X; x += side {
			tile := image.Rect(x, y, x+side, y+side).Intersect(next.bounds)
			hash := sha256.New()
			for row := y; row < tile.Max.Y; row++ {
				off := img.PixOffset(x, row)
				hash.Write(img.Pix[off : off+tile.Dx()*4])
			}
			var sum [32]byte
			hash.Sum(sum[:0])
			i := len(next.hashes)
			if !reuse || i >= len(b.hashes) || b.hashes[i] != sum {
				diff = diff.Union(tile)
			}
			next.hashes = append(next.hashes, sum)
		}
	}
	return next, diff
}

func (b *visualBase) changedWindow(pattern string) callResult {
	w, err := toolWindow(pattern)
	if err != nil {
		return errResult(err.Error())
	}
	img, origin, err := (captureScope{}).capture(w.HWND)
	if err != nil {
		return errResult(err.Error())
	}
	if current, e := inspectWindow(w.HWND); e != nil || current != w {
		return errResult("截图期间窗口已变化")
	}
	next, area := b.compare(img, w, origin, time.Now())
	if area.Empty() {
		*b = next
		return textResult("unchanged")
	}
	data, err := pngBytes(img.SubImage(area).(*image.RGBA))
	if err != nil {
		return errResult(err.Error())
	}
	*b = next
	out := textResult(fmt.Sprintf("changed %dx%d origin=(%d,%d)", area.Dx(), area.Dy(), int(origin.Left)+area.Min.X, int(origin.Top)+area.Min.Y))
	out.Content = append(out.Content, pngContent(data))
	return out
}
