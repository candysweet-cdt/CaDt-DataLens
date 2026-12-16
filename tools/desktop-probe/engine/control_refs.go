//go:build windows

package engine

// control_refs.go：引用只在本次 MCP 会话和最近观察的窗口有效。
// 保存值而非 COM 对象。执行时重新定位并复查身份，绝不靠旧坐标猜测目标。
import (
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unsafe"
)

var (
	arrayDims  = modoleaut32.NewProc("SafeArrayGetDim")
	arrayWidth = modoleaut32.NewProc("SafeArrayGetElemsize")
	arrayLow   = modoleaut32.NewProc("SafeArrayGetLBound")
	arrayHigh  = modoleaut32.NewProc("SafeArrayGetUBound")
	arrayRead  = modoleaut32.NewProc("SafeArrayGetElement")
	arrayFree  = modoleaut32.NewProc("SafeArrayDestroy")
)

// Windows SDK IUIAutomationElement.GetRuntimeId (4) 返回一维 SAFEARRAY<int>。
func elementRuntimeID(e obj) string {
	var a uintptr
	if call(e, 4, uintptr(unsafe.Pointer(&a))) != nil || a == 0 {
		return ""
	}
	defer arrayFree.Call(a)
	dims, _, _ := arrayDims.Call(a)
	width, _, _ := arrayWidth.Call(a)
	if uint32(dims) != 1 || uint32(width) != 4 {
		return ""
	}
	var lo, hi int32
	l, _, _ := arrayLow.Call(a, 1, uintptr(unsafe.Pointer(&lo)))
	h, _, _ := arrayHigh.Call(a, 1, uintptr(unsafe.Pointer(&hi)))
	if uint32(l) != 0 || uint32(h) != 0 || hi < lo || int64(hi)-int64(lo) >= 128 {
		return ""
	}
	var b strings.Builder
	for i := lo; ; i++ {
		var v int32
		hr, _, _ := arrayRead.Call(a, uintptr(unsafe.Pointer(&i)), uintptr(unsafe.Pointer(&v)))
		if uint32(hr) != 0 {
			return ""
		}
		b.WriteString(strconv.FormatInt(int64(v), 10))
		b.WriteByte('/')
		if i == hi {
			break
		}
	}
	return b.String()
}

const refLifetime = 2 * time.Minute

type refBook struct {
	win     windowInfo
	at      time.Time
	refs    map[string]Node
	parents map[string]uintptr
	prefix  string
	serial  uint64
	frame   targetFrame
	owner   func() string
}

// 固定会话前缀 + 单调编号。十进制串通常比随机十六进制串占用更少的模型 token。
func (b *refBook) issue() string {
	if b.prefix == "" {
		var buf [4]byte
		rand.Read(buf[:])
		b.prefix = fmt.Sprintf("e%09d", binary.BigEndian.Uint32(buf[:])%1000000000)
	}
	b.serial++
	return b.prefix + strconv.FormatUint(b.serial, 10)
}

func sameWindow(a, b windowInfo) bool {
	return a.HWND != 0 && a.HWND == b.HWND && a.PID == b.PID && a.Title == b.Title
}

func sameControl(a, b Node) bool {
	return a.runtimeID != "" && a.runtimeID == b.runtimeID && a.HWND == b.HWND && a.Role == b.Role && a.Name == b.Name
}

func opaqueID() string {
	var b [6]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// 重复的 RuntimeId 不签发引用。再次观察只延续身份一致的行。
func (b *refBook) bind(win windowInfo, nodes []Node, at time.Time) []string {
	old := map[string]string{}
	if sameWindow(b.win, win) && at.Sub(b.at) < refLifetime {
		for key, n := range b.refs {
			old[n.runtimeID] = key
		}
	}
	count := map[string]int{}
	for _, n := range nodes {
		count[n.runtimeID]++
	}
	keys := make([]string, len(nodes))
	next := map[string]Node{}
	parents := map[string]uintptr{}
	for i, n := range nodes {
		if !interactiveNode(n) || n.ItemStatus == "protected" || n.runtimeID == "" || count[n.runtimeID] != 1 {
			continue
		}
		key := old[n.runtimeID]
		if key == "" || !sameControl(b.refs[key], n) {
			key = b.issue()
		}
		keys[i] = key
		next[key] = n
		if n.HWND != 0 && formRole(n.Role) {
			parents[key], _, _ = procGetAncestor.Call(n.HWND, 1)
		}
	}
	b.win, b.at, b.refs = win, at, next
	b.parents = parents
	return keys
}

func (b *refBook) lookup(win windowInfo, key string, now time.Time) (Node, error) {
	if b.owner != nil {
		if err := b.frame.current(b.owner()); err != nil {
			return Node{}, err
		}
	}
	n, ok := b.refs[key]
	if !ok || !sameWindow(b.win, win) || now.Sub(b.at) >= refLifetime {
		return Node{}, fmt.Errorf("引用无效、过期或窗口已变化，请重新 Observe")
	}
	return n, nil
}

func (b *refBook) resolve(c *uiaClient, win windowInfo, key string) (targetRef, error) {
	prev, err := b.lookup(win, key, time.Now())
	if err != nil {
		return targetRef{}, err
	}
	var n Node
	if prev.HWND != 0 && formRole(prev.Role) {
		err = c.do(func() error {
			current, err := c.formChild(win, prev.HWND)
			if err == nil {
				n = current
			}
			return err
		})
	} else {
		var exact, fallback []Node
		var scan snapResult
		scan, err = c.walkTree(win.HWND, walkOpts{Lean: true, TrackControls: true}, func(e obj, row Node) (bool, error) {
			if row.Role == prev.Role && row.Name == prev.Name {
				row.runtimeID = elementRuntimeID(e)
				if row.Role == "edit" {
					row, _ = formRow(e, row)
				}
				if row.runtimeID == prev.runtimeID {
					exact = append(exact, row)
				} else if refCandidate(prev, row) {
					fallback = append(fallback, row)
				}
			}
			return false, nil
		})
		if err != nil || scan.Stop != "" {
			return targetRef{}, fmt.Errorf("未能唯一确认引用")
		}
		if len(exact) == 0 && b.frame.events != nil {
			return targetRef{}, fmt.Errorf("目标身份已变化，请重新 Observe")
		}
		if len(exact) == 0 && len(fallback) > 0 {
			for otherKey, other := range b.refs {
				if key != otherKey && refCandidate(prev, other) {
					return targetRef{}, errAmbiguous
				}
			}
		}

		n, err = chooseRef(prev, exact, fallback)
		if err != nil {
			return targetRef{}, err
		}
		if b.frame.events != nil && n.Rect != prev.Rect {
			return targetRef{}, fmt.Errorf("目标引用已过期或控件位置已变化，请重新 Observe")
		}
		return targetRef{win, n}, nil
	}
	if err != nil || !sameControl(prev, n) || !interactiveNode(n) || (b.frame.events != nil && n.Rect != prev.Rect) {
		return targetRef{}, fmt.Errorf("控件已变化或不可用，请重新 Observe")
	}
	return targetRef{win, n}, nil
}

// 仅在原窗口、引用有效期内、完整遍历后重定位。坐标本身不构成身份。
func refCandidate(old, n Node) bool {
	if old.HWND != 0 || n.HWND != 0 || old.Name == "" || old.Name != n.Name || old.Role != n.Role || old.Class != n.Class || n.runtimeID == "" || old.AutomationID != n.AutomationID || old.parentPath != n.parentPath {
		return false
	}
	if old.AutomationID != "" {
		return true
	}
	return old.parentPath != "" && old.Rect == n.Rect && old.Role == "button"
}

func chooseRef(old Node, exact, fallback []Node) (Node, error) {
	if len(exact) > 1 || (len(exact) == 0 && len(fallback) > 1) {
		return Node{}, errAmbiguous
	}
	var n Node
	switch {
	case len(exact) == 1 && sameControl(old, exact[0]) && old.AutomationID == exact[0].AutomationID:
		n = exact[0]
	case len(exact) == 0 && len(fallback) == 1 && refCandidate(old, fallback[0]):
		n = fallback[0]
	default:
		return Node{}, fmt.Errorf("未能唯一确认引用，请重新 Observe")
	}
	if !interactiveNode(n) || n.Password || n.ItemStatus == "protected" {
		return Node{}, fmt.Errorf("控件不可用或受保护")
	}
	return n, nil
}
