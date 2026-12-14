//go:build windows

package engine

// Invoke 在同一 UIA 线程内决定执行路径。只有明确缺少 Pattern 才能转为点击。
// 发生 COM 异常或可能已发送时禁止重放。
import (
	"fmt"
	"sync/atomic"
	"time"
)

func invokeOnce(supported bool, probeErr error, invoke, click func() error) error {
	if probeErr != nil {
		return probeErr
	}
	if supported {
		return invoke()
	}
	return click()
}

func invokeButton(c *uiaClient, e obj, r targetRef, deadline time.Time, sent *atomic.Bool) error {
	raw, err := e.currentPattern(patInvoke)
	if raw != 0 {
		defer raw.release()
	}
	return invokeOnce(raw != 0, err, func() error {
		p, err := queryInterface(raw, &iidInvokePattern, "InvokePattern")
		if err != nil {
			return err
		}
		if p == 0 {
			return fmt.Errorf("Invoke 接口无效")
		}
		defer p.release()
		if err := r.checkWindow(); err != nil {
			return err
		}
		if err := checkLease(); err != nil {
			return err
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("动作已超时")
		}
		sent.Store(true)
		markSent()
		return wrapOp("InvokePattern.Invoke", call(p, sPatternFirst))
	}, func() error {
		return clickVerified(c, e, r, deadline, sent)
	})
}

func clickVerified(c *uiaClient, e obj, r targetRef, deadline time.Time, sent *atomic.Bool) error {
	if workerInput.Load() == nil || r.node.Name == "" {
		return fmt.Errorf("按钮不支持 Invoke，缺少安全点击条件")
	}
	id := elementRuntimeID(e)
	if id == "" {
		return fmt.Errorf("无法确认按钮身份")
	}
	x, y := r.node.Rect.Center()
	if err := mouseMoveTo(x, y); err != nil {
		return err
	}
	// 悬停可以弹出浮层或改变布局，再次核对落点对应的 UIA 元素（亲缘关系同样算对上，见 kinship.go）。
	hit, err := c.auto.elementAt(x, y)
	if err != nil {
		return err
	}
	defer hit.release()
	fresh, err := hit.updatedCache(c.cacheElem)
	if err != nil {
		return err
	}
	defer fresh.release()
	target, _, err := c.resolveAt(fresh, r.node)
	if err != nil {
		return err
	}
	if target != fresh {
		defer target.release()
	}
	if target == 0 || elementRuntimeID(target) != id {
		return fmt.Errorf("滑行后目标已变化，请重新观察")
	}
	if err := r.checkWindow(); err != nil {
		return err
	}
	if err := confirmPointer(x, y); err != nil {
		return err
	}
	if time.Now().After(deadline) {
		return fmt.Errorf("动作已超时")
	}
	sent.Store(true)
	return clickAtRest(x, y, mouseLeftDown, mouseLeftUp, 1)
}
