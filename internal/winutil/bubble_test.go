package winutil

// bubble_test.go：倒计时气泡里不依赖平台的摆位换算（落点矩形、贴边距离）——各平台都跑。

import (
	"math"
	"testing"
)

func TestBubbleRect(t *testing.T) {
	tests := []struct {
		name               string
		cx, cy             int
		scale              float64
		wantX, wantY, size int
	}{
		{"100%：直径就是基准", 960, 540, 1, 902, 482, 116},
		{"150%：按缩放比放大，仍以给定点为中心", 2000, 1000, 1.5, 1913, 913, 174},
		{"125% 取整", 100, 100, 1.25, 28, 28, 145},
		{"副屏在左上方：中心为负也照算", -640, -300, 2, -756, -416, 232},
		{"没给缩放比按 1", 960, 540, 0, 902, 482, 116},
		{"NaN 按 1", 960, 540, math.NaN(), 902, 482, 116},
		{"离谱的缩放比按 1", 960, 540, 1000, 902, 482, 116},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			x, y, size := bubbleRect(tt.cx, tt.cy, tt.scale)
			if x != tt.wantX || y != tt.wantY || size != tt.size {
				t.Fatalf("bubbleRect = (%d, %d, %d), want (%d, %d, %d)", x, y, size, tt.wantX, tt.wantY, tt.size)
			}
			// 气泡的中心落在给定点上（边长为奇数时差半个像素，四舍五入到同一格）。
			if dx, dy := x+size/2-tt.cx, y+size/2-tt.cy; dx < -1 || dx > 1 || dy < -1 || dy > 1 {
				t.Fatalf("气泡中心偏离了给定点 (%d, %d)：差 (%d, %d)", tt.cx, tt.cy, dx, dy)
			}
		})
	}
}

// 气泡贴着屏边摆：中心离屏边 = 半个气泡 + 一圈留白（16 逻辑像素 × 缩放比）。
func TestBubbleEdgeInset(t *testing.T) {
	for _, tt := range []struct {
		scale float64
		want  int
	}{{1, 74}, {1.5, 111}, {2, 148}, {0, 74}, {math.NaN(), 74}} {
		inset := BubbleEdgeInset(tt.scale)
		if inset != tt.want {
			t.Errorf("BubbleEdgeInset(%v) = %d, want %d", tt.scale, inset, tt.want)
		}
		_, _, size := bubbleRect(0, 0, tt.scale)
		// 取整会差半个像素：留白与「16 × 缩放比」对得上（±1）就说明整枚气泡都留在屏内。
		if gap, want := inset-size/2, int(math.Round(bubbleEdgeDIP*bubbleScale(tt.scale))); gap < want-1 || gap > want+1 {
			t.Errorf("缩放比 %v：气泡离屏边 %d px，应为 %d 左右", tt.scale, gap, want)
		}
	}
}
