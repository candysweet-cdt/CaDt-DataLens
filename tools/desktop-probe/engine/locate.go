//go:build windows

package engine

// locate.go：Click / Type / Scroll / Move 共用的落点定位。四种写法只能选一种：
//
//	loc=[x,y]         屏幕物理像素
//	label=n           最新一张带编号截图上的编号
//	ref=e…            Observe 行引用，取中心，执行前复查身份
//	image_loc=[x,y]   在模型看到的那张截图上指的点，由执行器换算缩放与原点
//	relative_loc     仅内置 Worker；[0..999,0..999] 对应 shot_ref 指定的窗图
//
// 模型把引用截成一串数字当作 label 传进来时，只要能唯一对回一个引用，就按引用处理。

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

type located struct {
	x, y   int32
	kind   string // loc | label | ref | image
	target *targetRef
	via    string // 额外说明，例如按引用解析了 label
	shot   int    // image 来源的截图编号
	frame  *targetFrame
}

var pointKeys = []string{"loc", "label", "ref", "image_loc", "relative_loc"}

func (s *probeServer) locate(args map[string]any) (located, bool, error) {
	if wantsRelativePoint(args) {
		if !workerActive.Load() {
			return located{}, false, fmt.Errorf("relative_loc 仅支持内置桌面控制")
		}
		token, p, err := relativePointArgs(args)
		if err != nil {
			return located{}, false, err
		}
		shot, point, err := s.shots.relativePoint(token, s.ownerKey(), p, time.Now())
		if err != nil {
			return located{}, false, err
		}
		return s.atImagePoint(shot, point)
	}
	given := 0
	for _, key := range pointKeys {
		if args[key] != nil {
			given++
		}
	}
	if given == 0 {
		return located{}, false, nil
	}
	if given > 1 {
		return located{}, false, fmt.Errorf("loc、label、ref、image_loc 只能提供一个")
	}
	switch {
	case args["label"] != nil:
		return s.byLabel(args)
	case args["ref"] != nil:
		return s.byRef(strArg(args, "ref"), "")
	case args["image_loc"] != nil:
		return s.byImage(args)
	}
	x, y, _, err := pointArg(args, "loc")
	return located{x: x, y: y, kind: "loc"}, true, err
}

const (
	minimumRefTail = 4 // 太短的数字太容易撞上别的引用，不做对回
	labelHelp      = "；编号只在最新一张带标注截图上有效，Observe 的 e… 引用请传 ref="
)

func (s *probeServer) byLabel(args map[string]any) (located, bool, error) {
	raw := args["label"]
	number, isNumber := intArgOK(args, "label")
	if key, ok := raw.(string); !isNumber && ok {
		// 字符串形式的引用或数字。
		if n, err := strconv.ParseInt(strings.TrimSpace(key), 10, 32); err == nil {
			number, isNumber = int(n), true
		} else if !workerActive.Load() && strings.HasPrefix(strings.TrimSpace(key), "e") {
			return s.byRef(strings.TrimSpace(key), fmt.Sprintf("label 传的是 Observe 引用，已按 ref=%s 处理；", strings.TrimSpace(key)))
		}
	}
	if !isNumber {
		return located{}, false, fmt.Errorf("label 必须是整数")
	}
	if args["loc"] != nil {
		return located{}, false, fmt.Errorf("label 不能同时给 loc")
	}
	ref, err := s.checkedLabel(number)
	if err == nil {
		if err := s.labels.frame.checkActivity(workerInput.Load()); err != nil {
			return located{}, false, err
		}
		x, y := ref.node.Rect.Center()
		return located{x: x, y: y, kind: "label", target: &ref, frame: &s.labels.frame}, true, nil
	}
	if !workerActive.Load() {
		if key, unique := s.refs.byTail(strconv.Itoa(number)); unique {
			return s.byRef(key, fmt.Sprintf("label %d 不是截图编号，按 Observe 引用 %s 解析；", number, key))
		}
	}
	return located{}, false, fmt.Errorf("%v%s", err, labelHelp)
}

func (s *probeServer) byRef(key, via string) (located, bool, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return located{}, false, fmt.Errorf("ref 不能为空")
	}
	c, err := s.client()
	if err != nil {
		return located{}, false, err
	}
	ref, err := s.refs.resolve(c, s.refs.win, key)
	if err != nil {
		return located{}, false, fmt.Errorf("%v；请重新 Observe 获取有效引用", err)
	}
	if err := ref.check(c); err != nil {
		return located{}, false, err
	}
	if err := s.refs.frame.checkActivity(workerInput.Load()); err != nil {
		return located{}, false, err
	}
	x, y := ref.node.Rect.Center()
	return located{x: x, y: y, kind: "ref", target: &ref, via: via, frame: &s.refs.frame}, true, nil
}

func (s *probeServer) byImage(args map[string]any) (located, bool, error) {
	px, py, ok, err := pointArg(args, "image_loc")
	if err != nil || !ok {
		return located{}, false, fmt.Errorf("image_loc 必须是 [x,y]")
	}
	shot, found := s.shots.get(intArg(args, "shot"))
	if !found {
		return located{}, false, fmt.Errorf("没有可对应的截图：请先 Screenshot 或 Snapshot(use_vision=true)，再按图给 image_loc")
	}
	view := [2]int32{shot.w, shot.h}
	if args["image_size"] != nil {
		w, h, ok, err := pointArg(args, "image_size")
		if err != nil || !ok {
			return located{}, false, fmt.Errorf("image_size 必须是 [宽,高]")
		}
		view = [2]int32{w, h}
	}
	p, err := imagePointToScreen(shot, screenPoint{px, py}, view)
	if err != nil {
		return located{}, false, err
	}
	return s.atImagePoint(shot, p)
}

func (s *probeServer) atImagePoint(shot shotGeometry, p screenPoint) (located, bool, error) {
	at := located{x: p.x, y: p.y, kind: "image", shot: shot.id}
	if workerActive.Load() {
		ref, err := s.imageTarget(shot.frame, p)
		if err != nil {
			return located{}, false, err
		}
		at.target = &ref
		at.frame = &shot.frame
	}
	return at, true, nil
}

// prepareWindowClick：Click(window=…) 的窗口内相对坐标与前置。
// loc 以目标窗口左上角为原点；窗口不在前台时先切到前台（同一进程的弹窗/菜单算在内），
// 返回的进程号写进输入租约：这次点击允许落在该进程的窗口与弹窗上。
func prepareWindowClick(name string, args map[string]any, selectors ...func(string) (windowInfo, error)) (uint32, error) {
	lookup := toolWindow
	if len(selectors) != 0 {
		lookup = selectors[0]
	}
	pattern := strings.TrimSpace(strArg(args, "window"))
	if name != "Click" || pattern == "" {
		return 0, nil
	}
	scoped := strings.HasPrefix(pattern, windowIDPrefix)
	for _, key := range pointKeys[1:] {
		if args[key] != nil {
			if scoped {
				w, err := lookup(pattern)
				if err != nil {
					return 0, err
				}
				if fg := foregroundWindow(); fg != w.HWND {
					return 0, fmt.Errorf("目标不在前台；用 App(mode=focus, window=win@...) 并重新观察")
				}
				return 0, nil // view/ref still verify foreground and identity before input
			}
			return 0, fmt.Errorf("标题形式的 window 只能与 loc=[x,y] 一起用；label/ref/image_loc/relative_loc 可与 win@... 一起核对窗口，或省略 window")
		}
	}
	x, y, ok, err := pointArg(args, "loc")
	if err != nil || !ok {
		return 0, fmt.Errorf("window 需要配 loc=[x,y]（相对目标窗口左上角的坐标）；纯屏幕坐标只用 loc")
	}
	win, err := lookup(pattern)
	if err != nil {
		return 0, err
	}
	args["loc"] = []any{float64(win.Rect.Left + x), float64(win.Rect.Top + y)}
	delete(args, "window")
	if scoped {
		if foregroundWindow() != win.HWND {
			return 0, fmt.Errorf("目标不在前台；先聚焦并重新观察")
		}
		return 0, nil // do not widen the input lease to arbitrary same-PID windows
	}
	if foregroundWindow() != win.HWND && windowPID(foregroundWindow()) != win.PID {
		if err := ensureForeground(win.HWND); err != nil && windowPID(foregroundWindow()) != win.PID {
			return 0, fmt.Errorf("无法把窗口「%s」切到前台：%v。可先 Shortcut(alt+tab) 或 App(mode=switch) 切过去后重试",
				truncate(win.Title, 40), err)
		}
	}
	return win.PID, nil
}

// byTail 把模型截取的数字对回引用：e443685305140 被写成 5140 时仍能唯一对上。
// 位数太少或对上多个都不算，不能靠猜。
func (b *refBook) byTail(digits string) (string, bool) {
	digits = strings.TrimLeft(digits, "0")
	if len(digits) < minimumRefTail {
		return "", false
	}
	var hit string
	for key := range b.refs {
		if !strings.HasSuffix(strings.TrimLeft(key[1:], "0"), digits) {
			continue
		}
		if hit != "" {
			return "", false
		}
		hit = key
	}
	return hit, hit != ""
}

func (at located) armVisual() {
	if lease := workerInput.Load(); lease != nil && at.frame != nil && at.frame.events != nil {
		frame := *at.frame
		lease.visual = &frame
	}
}
