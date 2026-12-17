//go:build windows

package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"
)

const relativeShotLifetime = 30 * time.Second

var errRelativeShot = errors.New("目标变化：画面的 shot_ref 无效或已失效；请重新获取目标窗口截图，不要沿用旧点位")

func wantsRelativePoint(args map[string]any) bool {
	_, point := args["relative_loc"]
	_, shot := args["shot_ref"]
	return point || shot
}

func relativePointArgs(args map[string]any) (string, screenPoint, error) {
	var zero screenPoint
	for _, key := range []string{"loc", "label", "ref", "image_loc", "image_size", "shot", "x", "y", "query", "protected", "secret"} {
		if _, exists := args[key]; exists {
			return "", zero, fmt.Errorf("relative_loc 不能与 %s 并用", key)
		}
	}
	token, ok := args["shot_ref"].(string)
	if !ok || !validShotRef(token) {
		return "", zero, fmt.Errorf("relative_loc 必须带当前窗图签发的 shot_ref")
	}
	raw, ok := args["relative_loc"].([]any)
	if !ok || len(raw) != 2 {
		return "", zero, fmt.Errorf("relative_loc 必须是两个 0..999 整数的数组")
	}
	x, okX := relativeAxis(raw[0])
	y, okY := relativeAxis(raw[1])
	if !okX || !okY {
		return "", zero, fmt.Errorf("relative_loc 必须是两个 0..999 整数的数组")
	}
	return token, screenPoint{x: x, y: y}, nil
}

func validShotRef(s string) bool {
	if len(s) < 27 || len(s) > 65 || s[0] != 's' {
		return false
	}
	for _, c := range s[1:] {
		if (c < 'A' || c > 'Z') && (c < '2' || c > '7') {
			return false
		}
	}
	return true
}

func relativeAxis(v any) (int32, bool) {
	switch v.(type) {
	case int, float64, json.Number:
		n, ok := toInt(v)
		return int32(n), ok && n >= 0 && n <= 999
	default:
		return 0, false
	}
}

func (b *shotBook) relativePoint(token, owner string, p screenPoint, now time.Time) (shotGeometry, screenPoint, error) {
	for _, g := range b.items {
		if g.ref == "" || token != g.ref {
			continue
		}
		if owner == "" || owner != g.frame.owner || g.window == 0 || g.frame.window.HWND != g.window ||
			g.frame.events == nil || !g.frame.activity.known || g.frame.dpi == 0 || now.Before(g.at) || now.Sub(g.at) >= relativeShotLifetime {
			break
		}
		point, err := relativeToScreen(g, p)
		return g, point, err
	}
	return shotGeometry{}, screenPoint{}, errRelativeShot
}

// Map both endpoints to valid pixels in the captured crop. The provider's
// resize preserves aspect ratio; its resized dimensions need not be supplied.
func relativeToScreen(g shotGeometry, p screenPoint) (screenPoint, error) {
	if g.w < 1 || g.h < 1 || (int64(g.left)+int64(g.w)-1) > math.MaxInt32 ||
		(int64(g.top)+int64(g.h)-1) > math.MaxInt32 || p.x < 0 || p.x > 999 || p.y < 0 || p.y > 999 {
		return screenPoint{}, errRelativeShot
	}
	scaled := func(v, size int32) int32 {
		return int32((int64(v)*int64(size-1) + 499) / 999)
	}
	return screenPoint{g.left + scaled(p.x, g.w), g.top + scaled(p.y, g.h)}, nil
}
