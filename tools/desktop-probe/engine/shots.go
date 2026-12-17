//go:build windows

package engine

// shots.go：记住最近几张截图的尺寸和屏幕原点，让模型可以直接在它看到的图上指点位。
// 图在送到模型之前会被缩放，模型自己换算屏幕坐标很容易差几十个像素；
// image_loc + image_size 把这一步交给执行器。

import (
	"crypto/rand"
	"errors"
	"strconv"
	"time"
)

const shotMemory = 4

type shotGeometry struct {
	id        int
	ref       string // bounded window capture only; not the legacy numerical shot selector
	w, h      int32
	left, top int32
	window    uintptr
	at        time.Time
	frame     targetFrame
}

type shotBook struct {
	next  int
	items []shotGeometry
}

func (b *shotBook) add(w, h, left, top int32, window uintptr, stamps ...targetFrame) shotGeometry {
	b.next++
	g := shotGeometry{id: b.next, w: w, h: h, left: left, top: top, window: window, at: time.Now()}
	if len(stamps) != 0 {
		g.frame = stamps[0]
		if w > 0 && h > 0 && window != 0 && g.frame.window.HWND == window && g.frame.owner != "" &&
			g.frame.events != nil && g.frame.activity.known && g.frame.dpi != 0 {
			g.ref = "s" + rand.Text()
		}
	}
	b.items = append(b.items, g)
	if len(b.items) > shotMemory {
		b.items = b.items[len(b.items)-shotMemory:]
	}
	return g
}

// get 取指定编号的截图；id 为 0 取最新一张。
func (b *shotBook) get(id int) (shotGeometry, bool) {
	if len(b.items) == 0 {
		return shotGeometry{}, false
	}
	if id == 0 {
		return b.items[len(b.items)-1], true
	}
	for _, g := range b.items {
		if g.id == id {
			return g, true
		}
	}
	return shotGeometry{}, false
}

var (
	errShotMissing  = errors.New("没有可对应的截图")
	errShotViewSize = errors.New("image_size 必须是 [宽,高]，宽高在 1..16384 之间")
	errShotScale    = errors.New("image_size 与原图尺寸相差过大，无法可靠换算；image_size 填你看到的图片宽高")
	errShotPointOut = errors.New("image_loc 超出了图片范围")
)

// imagePointToScreen：把图上的点换算成屏幕坐标。
// shot 是执行器截取的原图（尺寸 + 屏幕原点），view 是模型实际看到的图片尺寸。
func imagePointToScreen(shot shotGeometry, p screenPoint, view [2]int32) (screenPoint, error) {
	if view[0] < 1 || view[1] < 1 || view[0] > 16384 || view[1] > 16384 {
		return screenPoint{}, errShotViewSize
	}
	if p.x < 0 || p.y < 0 || p.x >= view[0] || p.y >= view[1] {
		return screenPoint{}, errShotPointOut
	}
	// 宽高两个方向的缩放比例应当接近，且不超过 5 倍或低于 1/5。
	sx := float64(shot.w) / float64(view[0])
	sy := float64(shot.h) / float64(view[1])
	if sx > 5 || sy > 5 || sx < 0.2 || sy < 0.2 {
		return screenPoint{}, errShotScale
	}
	if hi, lo := sx, sy; hi < lo {
		hi, lo = lo, hi
		if lo > 0 && hi/lo > 1.25 {
			return screenPoint{}, errShotScale
		}
	}
	x := shot.left + int32((float64(p.x)+0.5)*sx)
	y := shot.top + int32((float64(p.y)+0.5)*sy)
	if x >= shot.left+shot.w {
		x = shot.left + shot.w - 1
	}
	if y >= shot.top+shot.h {
		y = shot.top + shot.h - 1
	}
	return screenPoint{x: x, y: y}, nil
}

// note 是给模型看的换算说明，拼在截图说明后面。
func (g shotGeometry) note() string {
	note := " shot=" + strconv.Itoa(g.id)
	if g.ref != "" {
		note += " shot_ref=" + g.ref
	}
	return note
}
