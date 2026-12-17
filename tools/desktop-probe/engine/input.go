//go:build windows

package engine

// input.go：SendInput 的鼠标/键盘注入（纯 syscall）。

import (
	"fmt"
	"math"
	"strings"
	"time"
	"unsafe"
)

const (
	inputMouse    = 0
	inputKeyboard = 1

	mouseMove        = 0x0001
	mouseLeftDown    = 0x0002
	mouseLeftUp      = 0x0004
	mouseRightDown   = 0x0008
	mouseRightUp     = 0x0010
	mouseMiddleDown  = 0x0020
	mouseMiddleUp    = 0x0040
	mouseWheel       = 0x0800
	mouseHWheel      = 0x01000
	mouseAbsolute    = 0x8000
	mouseVirtualDesk = 0x4000

	keyUp      = 0x0002
	keyUnicode = 0x0004
)

type mouseInput struct {
	dx, dy      int32
	mouseData   uint32
	flags       uint32
	time        uint32
	dwExtraInfo uintptr
}

type keybdInput struct {
	vk          uint16
	scan        uint16
	flags       uint32
	time        uint32
	dwExtraInfo uintptr
}

type input struct {
	typ  uint32
	_    uint32
	data [32]byte
}

func sendInputs(inputs []input) error {
	if len(inputs) == 0 {
		return nil
	}
	const chunk = 256
	for start := 0; start < len(inputs); start += chunk {
		end := start + chunk
		if end > len(inputs) {
			end = len(inputs)
		}
		part := inputs[start:end]
		if err := sendPart(part); err != nil {
			return err
		}
	}
	return nil
}

func sendPart(part []input) error {
	workerSend.Lock()
	defer workerSend.Unlock()
	if err := sealed(); err != nil {
		return err
	}
	if err := checkLease(); err != nil {
		releaseHeld()
		return err
	}
	if workerInput.Load() != nil {
		for _, in := range part {
			if in.typ != inputMouse {
				continue
			}
			flags := (*mouseInput)(unsafe.Pointer(&in.data[0])).flags
			if flags&(mouseLeftDown|mouseRightDown|mouseMiddleDown|mouseWheel|mouseHWheel) != 0 {
				if err := checkPointerTarget(cursorPos()); err != nil {
					releaseHeld()
					return err
				}
			}
		}
	}

	if lease := workerInput.Load(); lease != nil && lease.visual != nil && carriesAction(part) {
		if err := lease.visual.current(lease.visual.owner); err != nil {
			return err
		}
		// Later packets finish this same gesture and still go through the
		// ordinary human-input and foreground lease checks. Our own action
		// may legitimately focus a field and bump the observation epoch.
		lease.visual = nil
	}
	n, _, e := procSendInput.Call(uintptr(len(part)), uintptr(unsafe.Pointer(&part[0])), unsafe.Sizeof(input{}))
	if carriesAction(part[:n]) {
		markSent()
	}
	if workerActive.Load() {
		for _, in := range part[:n] {
			trackHeld(in)
		}
		if lease := workerInput.Load(); lease != nil {
			stamp, err := inputStamp()
			if err != nil {
				releaseHeld()
				return err
			}
			lease.stamp.Store(stamp)
		}
	}
	if int(n) != len(part) {
		releaseHeld()
		return fmt.Errorf("SendInput 部分或全部失败 %d/%d: %v", n, len(part), e)
	}
	return nil
}

func releaseHeld() {
	for key, up := range heldInputs {
		procSendInput.Call(1, uintptr(unsafe.Pointer(&up)), unsafe.Sizeof(up))
		delete(heldInputs, key)
	}
}

func trackHeld(in input) {
	if in.typ == inputKeyboard {
		k := *(*keybdInput)(unsafe.Pointer(&in.data[0]))
		key := uint32(k.vk) + uint32(k.scan)<<16
		if k.flags&keyUp != 0 {
			delete(heldInputs, key)
			return
		}
		k.flags |= keyUp
		heldInputs[key] = newKeyInput(k)
		return
	}
	flags := (*mouseInput)(unsafe.Pointer(&in.data[0])).flags
	for _, down := range []uint32{mouseLeftDown, mouseMiddleDown, mouseRightDown} {
		key := 0xff000000 | down
		if flags&down != 0 {
			heldInputs[key] = newMouseInput(mouseInput{flags: down << 1})
		}
		if flags&(down<<1) != 0 {
			delete(heldInputs, key)
		}
	}
}

func newMouseInput(mi mouseInput) input {
	var in input
	in.typ = inputMouse
	*(*mouseInput)(unsafe.Pointer(&in.data[0])) = mi
	return in
}

func newKeyInput(ki keybdInput) input {
	var in input
	in.typ = inputKeyboard
	*(*keybdInput)(unsafe.Pointer(&in.data[0])) = ki
	return in
}

// normalize 把虚拟桌面坐标换算成 SendInput 的 0..65535 绝对坐标。
func normalize(x, y int32) (int32, int32) {
	vs := virtualScreen()
	w, h := vs.width(), vs.height()
	if w <= 1 || h <= 1 {
		return 0, 0
	}
	// 对准像素中心，避免绝对坐标向下取整后偏到相邻像素。
	nx := absolutePixel(x, vs.Left, w)
	ny := absolutePixel(y, vs.Top, h)
	return clampInt32(nx, 0, 65535), clampInt32(ny, 0, 65535)
}

func absolutePixel(p, origin, size int32) int32 {
	return int32(((int64(p)-int64(origin))*65536 + 32768) / int64(size))
}

func clampInt32(v, lo, hi int32) int32 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func checkPointerTarget(x, y int32) error {
	if l := workerInput.Load(); l != nil {
		h, _, _ := procWindowFromPoint.Call(pointArgs(x, y)...)
		root, _, _ := procGetAncestor.Call(h, 2)
		if root == 0 {
			return fmt.Errorf("坐标不在授权的前台窗口内，请重新观察")
		}
		if l.app != nil {
			if err := l.app.checkPointerWindow(root, h); err != nil {
				return err
			}
			// Identity verification can take time; do not let the mouse land
			// on a window that replaced or covered the target in the meantime.
			again, _, _ := procWindowFromPoint.Call(pointArgs(x, y)...)
			if again != h {
				return errPointerChanged
			}
		}
		if root == l.foreground || (l.pid != 0 && windowPID(root) == l.pid) {
			return nil
		}
		return fmt.Errorf("坐标不在授权的前台窗口内，请重新观察")
	}
	return nil
}

func mouseMoveTo(x, y int32) error {
	if err := checkPointerTarget(x, y); err != nil {
		return err
	}
	var p point
	if ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&p))); ok == 0 {
		return fmt.Errorf("无法读取鼠标起点，已取消移动")
	}
	if err := glidePointer(screenPoint{p.X, p.Y}, screenPoint{x, y}, sendPointerStep, time.Now, time.Sleep); err != nil {
		return err
	}
	return confirmPointer(x, y)
}

// 与 overlay demo 使用相同的平滑起停曲线。按时钟推进，避免系统调度延迟逐帧累积。
func glidePointer(from, to screenPoint, move func(int32, int32) error, now func() time.Time, sleep func(time.Duration)) error {
	if from == to {
		return nil
	}
	dx, dy := float64(to.x)-float64(from.x), float64(to.y)-float64(from.y)
	duration := time.Duration(min(420.0, 110+math.Hypot(dx, dy)*0.22) * float64(time.Millisecond))
	start := now()
	last := from
	for {
		sleep(10 * time.Millisecond)
		t := min(1.0, float64(now().Sub(start))/float64(duration))
		ease := t * t * (3 - 2*t)
		next := screenPoint{from.x + int32(math.Round(dx*ease)), from.y + int32(math.Round(dy*ease))}
		if next != last {
			if err := move(next.x, next.y); err != nil {
				return err
			}
			last = next
		}
		if last == to {
			// 给 30 FPS 的反馈层一帧时间显示落点，再允许按下鼠标。
			sleep(40 * time.Millisecond)
			return nil
		}
	}
}

func confirmPointer(x, y int32) error {
	if err := checkLease(); err != nil {
		return err
	}
	var p point
	if ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&p))); ok == 0 || p.X != x || p.Y != y {
		return fmt.Errorf("鼠标未停在目标位置，已取消操作，请重新观察")
	}
	return checkPointerTarget(x, y)
}

// 无按键滑行允许从窗口外起步，每步仍由 sendPart 检查接管和前台窗口。
func sendPointerStep(x, y int32) error {
	nx, ny := normalize(x, y)
	return sendInputs([]input{newMouseInput(mouseInput{dx: nx, dy: ny, flags: mouseMove | mouseAbsolute | mouseVirtualDesk})})
}

func buttonFlags(button string) (uint32, uint32, error) {
	switch strings.ToLower(button) {
	case "", "left":
		return mouseLeftDown, mouseLeftUp, nil
	case "right":
		return mouseRightDown, mouseRightUp, nil
	case "middle":
		return mouseMiddleDown, mouseMiddleUp, nil
	}
	return 0, 0, fmt.Errorf("不支持的鼠标键 %q（left/right/middle）", button)
}

func mouseClick(x, y int32, button string) error {
	return mouseClickN(x, y, button, 1)
}

// mouseClickN：clicks=0 只悬停；2 为双击；更多次按顺序点击。
func mouseClickN(x, y int32, button string, clicks int) error {
	down, up, err := buttonFlags(button)
	if err != nil {
		return err
	}
	if err := mouseMoveTo(x, y); err != nil {
		return err
	}
	return clickAtRest(x, y, down, up, clicks)
}

func clickAtRest(x, y int32, down, up uint32, clicks int) error {
	for i := 0; i < clicks; i++ {
		if err := confirmPointer(x, y); err != nil {
			return err
		}
		if err := sendInputs([]input{newMouseInput(mouseInput{flags: down})}); err != nil {
			return err
		}
		time.Sleep(25 * time.Millisecond)
		if err := sendInputs([]input{newMouseInput(mouseInput{flags: up})}); err != nil {
			return err
		}
		if i+1 < clicks {
			time.Sleep(60 * time.Millisecond)
		}
	}
	if clicks > 0 {
		fireControlClick(x, y)
	}
	return nil
}

func mouseScroll(x, y int32, notches int) error {
	// notches 正数向上滚，负数向下滚。
	if x != 0 || y != 0 {
		if err := mouseMoveTo(x, y); err != nil {
			return err
		}
	}
	data := uint32(int32(notches*120)) & 0xffffffff
	return sendInputs([]input{newMouseInput(mouseInput{mouseData: data, flags: mouseWheel})})
}

func mouseScrollH(x, y int32, notches int, direction string) error {
	if x != 0 || y != 0 {
		if err := mouseMoveTo(x, y); err != nil {
			return err
		}
	}
	delta := notches * 120
	if direction == "left" {
		delta = -delta
	}
	data := uint32(int32(delta)) & 0xffffffff
	return sendInputs([]input{newMouseInput(mouseInput{mouseData: data, flags: mouseHWheel})})
}

// mouseDrag 按住左键从 from 拖到 to；duration<=0 时按距离自适应步数。
func mouseDrag(fromX, fromY, toX, toY int32, duration float64) error {
	if err := mouseMoveTo(fromX, fromY); err != nil {
		return err
	}
	if err := confirmPointer(fromX, fromY); err != nil {
		return err
	}
	if err := sendInputs([]input{newMouseInput(mouseInput{flags: mouseLeftDown})}); err != nil {
		return err
	}
	defer sendInputs([]input{newMouseInput(mouseInput{flags: mouseLeftUp})})
	dx := int(toX - fromX)
	dy := int(toY - fromY)
	steps := 1
	var interval time.Duration
	if duration <= 0 {
		steps = max(1, min(80, max(abs(dx), abs(dy))/20))
		interval = 10 * time.Millisecond
	} else {
		steps = max(1, min(200, int(duration/0.01)))
		interval = time.Duration(duration / float64(steps) * float64(time.Second))
		if interval < time.Millisecond {
			interval = time.Millisecond
		}
	}
	for i := 1; i <= steps; i++ {
		x := fromX + int32(dx*i/steps)
		y := fromY + int32(dy*i/steps)
		if err := checkPointerTarget(x, y); err != nil {
			return err
		}
		if err := sendPointerStep(x, y); err != nil {
			return err
		}
		time.Sleep(interval)
	}
	fireControlClick(toX, toY)
	return nil
}

func abs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func typeText(text string) error {
	units := utf16Encode(text)
	inputs := make([]input, 0, len(units)*2)
	for _, u := range units {
		inputs = append(inputs, newKeyInput(keybdInput{scan: u, flags: keyUnicode}))
		inputs = append(inputs, newKeyInput(keybdInput{scan: u, flags: keyUnicode | keyUp}))
	}
	return sendInputs(inputs)
}

func utf16Encode(s string) []uint16 {
	var out []uint16
	for _, r := range s {
		if r <= 0xffff {
			out = append(out, uint16(r))
			continue
		}
		r -= 0x10000
		out = append(out, uint16(0xd800+(r>>10)), uint16(0xdc00+(r&0x3ff)))
	}
	return out
}
