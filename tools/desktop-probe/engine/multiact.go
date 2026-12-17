//go:build windows

package engine

// multiact.go：MultiSelect / MultiEdit —— 按坐标批量点选与批量输入。

import (
	"fmt"
	"time"
)

type screenPoint struct{ x, y int32 }

type editPoint struct {
	x, y int32
	text string
}

func validatePoints(points []screenPoint) error {
	vs := virtualScreen()
	for i, p := range points {
		if p.x < vs.Left || p.y < vs.Top || p.x >= vs.Right || p.y >= vs.Bottom {
			return fmt.Errorf("坐标 #%d (%d,%d) 不在虚拟桌面 (%d,%d)-(%d,%d) 内",
				i, p.x, p.y, vs.Left, vs.Top, vs.Right, vs.Bottom)
		}
	}
	return nil
}

type batchGuard func(int, bool) error

// Check once before any batch input so the worker's own actions cannot make
// following entries fail the observation-activity check.
func (s *probeServer) guardLabelBatch() error {
	if lease := workerInput.Load(); lease != nil {
		frame := s.labels.frame
		if err := frame.current(s.ownerKey()); err != nil {
			return err
		}
		return frame.checkActivity(lease)
	}
	return nil
}

func (s *probeServer) batchCheck(refs []targetRef) batchGuard {
	return func(i int, focus bool) error {
		c, err := s.client()
		if err != nil {
			return err
		}
		if focus {
			return checkInputFocus(c, refs[i])
		}
		return refs[i].check(c)
	}
}
func multiSelect(points []screenPoint, pressCtrl bool) error {
	return selectChecked(points, pressCtrl, nil)
}
func selectChecked(points []screenPoint, pressCtrl bool, guard batchGuard) error {
	if err := validatePoints(points); err != nil {
		return err
	}
	if pressCtrl {
		if err := keyDownVK(vkControl); err != nil {
			return err
		}
		defer keyUpVK(vkControl)
	}
	for i, p := range points {
		if guard != nil {
			if err := guard(i, false); err != nil {
				return err
			}
		}
		if err := mouseClick(p.x, p.y, "left"); err != nil {
			return err
		}
		time.Sleep(300 * time.Millisecond)
	}
	return nil
}

// clearFocusedField 与 wheel 的 clear=True 同法：Home、Shift+End、Backspace。
func clearFocusedField() error {
	if err := sendKeyChord("home"); err != nil {
		return err
	}
	time.Sleep(20 * time.Millisecond)
	if err := sendKeyChord("shift+end"); err != nil {
		return err
	}
	time.Sleep(20 * time.Millisecond)
	return sendKeyChord("backspace")
}

func multiEdit(entries []editPoint) error { return editChecked(entries, nil) }
func editChecked(entries []editPoint, guard batchGuard) error {
	points := make([]screenPoint, len(entries))
	for i, e := range entries {
		points[i] = screenPoint{x: e.x, y: e.y}
	}
	if err := validatePoints(points); err != nil {
		return err
	}
	for i, e := range entries {
		if guard != nil {
			if err := guard(i, false); err != nil {
				return err
			}
		}
		if err := mouseClick(e.x, e.y, "left"); err != nil {
			return err
		}
		time.Sleep(100 * time.Millisecond)
		if guard != nil {
			if err := guard(i, true); err != nil {
				return err
			}
		}
		if err := clearFocusedField(); err != nil {
			return err
		}
		if e.text != "" {
			if err := typeText(e.text); err != nil {
				return err
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil
}
