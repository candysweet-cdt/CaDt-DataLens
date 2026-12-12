//go:build windows

package main

// input.go：SendInput 的鼠标/键盘注入（纯 syscall）。

import (
	"fmt"
	"time"
	"unsafe"
)

const (
	inputMouse    = 0
	inputKeyboard = 1

	mouseMove       = 0x0001
	mouseLeftDown   = 0x0002
	mouseLeftUp     = 0x0004
	mouseRightDown  = 0x0008
	mouseRightUp    = 0x0010
	mouseWheel      = 0x0800
	mouseAbsolute   = 0x8000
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
	vk         uint16
	scan       uint16
	flags      uint32
	time       uint32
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
		r, _, e := procSendInput.Call(uintptr(len(part)), uintptr(unsafe.Pointer(&part[0])), unsafe.Sizeof(input{}))
		if r == 0 {
			return fmt.Errorf("SendInput 失败：%v", e)
		}
	}
	return nil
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
	nx := int32((int64(x-vs.Left) * 65535) / int64(w-1))
	ny := int32((int64(y-vs.Top) * 65535) / int64(h-1))
	return clampInt32(nx, 0, 65535), clampInt32(ny, 0, 65535)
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

func mouseMoveTo(x, y int32) error {
	nx, ny := normalize(x, y)
	return sendInputs([]input{newMouseInput(mouseInput{dx: nx, dy: ny, flags: mouseMove | mouseAbsolute | mouseVirtualDesk})})
}

func mouseClick(x, y int32, button string) error {
	if err := mouseMoveTo(x, y); err != nil {
		return err
	}
	down, up := uint32(mouseLeftDown), uint32(mouseLeftUp)
	if button == "right" {
		down, up = mouseRightDown, mouseRightUp
	}
	if err := sendInputs([]input{newMouseInput(mouseInput{flags: down})}); err != nil {
		return err
	}
	time.Sleep(30 * time.Millisecond)
	return sendInputs([]input{newMouseInput(mouseInput{flags: up})})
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
