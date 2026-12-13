//go:build windows

// 使用虚拟时钟和输入记录验证轨迹，不移动用户的鼠标。
package engine

import (
	"errors"
	"testing"
	"time"
)

func TestPointerGlide(t *testing.T) {
	for _, tc := range []struct {
		from, to screenPoint
		cancel   bool
	}{
		{screenPoint{-500, 100}, screenPoint{500, -200}, false},
		{screenPoint{50, 50}, screenPoint{50, 50}, false},
		{screenPoint{800, 900}, screenPoint{1, 1}, true},
		{screenPoint{1, 0}, screenPoint{0, 0}, false},
	} {
		var clock, arrival time.Time
		path := []screenPoint{tc.from}
		move := func(x, y int32) error {
			if tc.cancel && len(path) == 4 {
				return errTakenOver
			}
			path = append(path, screenPoint{x, y})
			arrival = clock
			return nil
		}
		err := glidePointer(tc.from, tc.to, move, func() time.Time { return clock }, func(d time.Duration) { clock = clock.Add(d) })
		last := path[len(path)-1]
		switch {
		case tc.cancel:
			if !errors.Is(err, errTakenOver) || last == tc.to {
				t.Fatal(path, err)
			}
		case tc.from == tc.to:
			if err != nil || len(path) != 1 || !clock.IsZero() {
				t.Fatal(path, err)
			}
		default:
			if err != nil || last != tc.to || clock.Sub(arrival) < time.Second/30 {
				t.Fatal(path, err)
			}
			if tc.from.x < 0 {
				if len(path) < 10 || path[1].x-path[0].x >= path[len(path)/2].x-path[len(path)/2-1].x {
					t.Fatal(path)
				}
				for i, p := range path[1:] {
					if p.x < path[i].x || p.y > path[i].y {
						t.Fatal(path)
					}
				}
			}
		}
	}
}

func TestAbsolutePixelCenter(t *testing.T) {
	for _, size := range []int32{1080, 1920, 3840, 7680} {
		for i := int32(0); i < size; i++ {
			n := absolutePixel(i-1920, -1920, size)
			if n*size/65536 != i {
				t.Fatal(size, i, n)
			}
		}
	}
}
