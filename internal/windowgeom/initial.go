package windowgeom

// 初始位置只依赖已采集的逻辑坐标和窗口参数。宿主决定是否参与记忆、何时采集屏幕。
// 不接受 windowreg.Mode：windowreg.Spec 已依赖本包，不能引入反向依赖。

import (
	"fmt"
	"strings"
)

const cascadeStep = 28

// InitialInput 只传值；恢复策略不直接读取屏幕、保存文件或窗口注册表。
type InitialInput struct {
	Saved              Rect
	HasSaved           bool
	Cascade            int
	DefaultW, DefaultH int
	MinW, MinH         int
	Areas              []Rect
	Primary            Rect
}

// ComputeInitial 按首次打开、恢复与额外窗口级联三种情形决定矩形。
// 返回 false 表示保持原生窗口默认位置，不生成虚构的屏幕坐标。
func ComputeInitial(in InitialInput) (Rect, bool) {
	base := in.Saved
	if !in.HasSaved {
		if in.Cascade == 0 || !in.Primary.Valid() {
			return Rect{}, false
		}
		base = Center(in.DefaultW, in.DefaultH, in.Primary)
	}
	if in.Cascade > 0 {
		base.Maximised = false
	}
	delta := in.Cascade * cascadeStep
	return Normalize(Offset(base, delta, delta), in.MinW, in.MinH, in.Areas, in.Primary), true
}

// ScreenAreasSignature 用于屏幕监听去重。保留原生枚举次序与原有序列化格式。
func ScreenAreasSignature(areas []Rect) string {
	parts := make([]string, 0, len(areas))
	for _, a := range areas {
		parts = append(parts, fmt.Sprintf("%d,%d,%d,%d", a.X, a.Y, a.Width, a.Height))
	}
	return strings.Join(parts, "|")
}
