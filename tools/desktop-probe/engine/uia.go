//go:build windows

package engine

// uia.go：IUIAutomation 的手写绑定与单线程 COM 客户端。
// IID/槽位/属性号取自 UIAutomationClient.h（与 remote-win-mcp 的表一致，见 NOTICE.md）。
// 所有 COM 对象只在 worker 线程创建与释放。

import (
	"runtime"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func guid(d1 uint32, d2, d3 uint16, b0, b1, b2, b3, b4, b5, b6, b7 byte) windows.GUID {
	return windows.GUID{Data1: d1, Data2: d2, Data3: d3, Data4: [8]byte{b0, b1, b2, b3, b4, b5, b6, b7}}
}

var (
	clsidCUIAutomation = guid(0xff48dba4, 0x60ef, 0x4201, 0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e)

	iidAutomation     = guid(0x30cbe57d, 0xd9d0, 0x452a, 0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee)
	iidInvokePattern  = guid(0xfb377fbe, 0x8ea6, 0x46d5, 0x9c, 0x73, 0x64, 0x99, 0x64, 0x2d, 0x30, 0x59)
	iidValuePattern   = guid(0xa94cd8b1, 0x0844, 0x4cd6, 0x9d, 0x2d, 0x64, 0x05, 0x37, 0xab, 0x39, 0xe9)
	iidTogglePattern  = guid(0x94cf8058, 0x9b8d, 0x4ab9, 0x8b, 0xfd, 0x4c, 0xd0, 0xa3, 0x3c, 0x8c, 0x70)
	iidExpandPattern  = guid(0x619be086, 0x1f4e, 0x4ee4, 0xba, 0xfa, 0x21, 0x01, 0x28, 0x73, 0x87, 0x30)
	iidSelItemPattern = guid(0xa8efa66a, 0x0fda, 0x421a, 0x91, 0x94, 0x38, 0x02, 0x1f, 0x35, 0x78, 0xea)
	iidScrollItemPatt = guid(0xb488300f, 0xd015, 0x4f19, 0x9c, 0x29, 0xbb, 0x59, 0x5e, 0x36, 0x45, 0xef)
)

const (
	sAutoGetRootElement     = 5
	sAutoElementFromHandle  = 6
	sAutoElementFromPoint   = 7
	sAutoGetFocusedElement  = 8 // Windows SDK UIAutomationClient.h，9 是 GetRootElementBuildCache
	sAutoCreateTreeWalker   = 13
	sAutoControlViewWalker  = 14
	sAutoCreateCacheRequest = 20
	sAutoCreatePropCond     = 23
)

const (
	sElemSetFocus                 = 3
	sElemFindAll                  = 6
	sElemFindAllBuildCache        = 8
	sElemBuildUpdatedCache        = 9
	sElemGetCurrentPattern        = 16
	sElemGetCachedPattern         = 17
	sElemGetCachedChildren        = 19
	sElemCachedProcessId          = 52
	sElemCachedControlType        = 53
	sElemCachedLocalizedCtrlType  = 54
	sElemCachedName               = 55
	sElemCachedHasKeyboardFocus   = 58
	sElemCachedIsKeyboardFocus    = 59
	sElemCachedIsEnabled          = 60
	sElemCachedAutomationId       = 61
	sElemCachedClassName          = 62
	sElemCachedHelpText           = 63
	sElemCachedIsPassword         = 67
	sElemCachedNativeWindowHandle = 68
	sElemCachedIsOffscreen        = 70
	sElemCachedFrameworkId        = 72
	sElemCachedItemStatus         = 74
	sElemCachedBoundingRect       = 75
	sElemCurrentName              = 23
	sElemCurrentControlType       = 21
	sElemCurrentBoundingRect      = 43
	sElemCurrentIsEnabled         = 28
	sElemCurrentIsOffscreen       = 38
	sElemCurrentNativeWindow      = 36
	sElemCurrentHasKeyboardFocus  = 26
	sElemCurrentIsKeyboardFocus   = 27
	sElemCurrentIsPassword        = 35
	sElemCurrentFrameworkId       = 40
	sElemCurrentItemStatus        = 42
	sElemCurrentHelpText          = 31
	sElemCurrentClassName         = 30
	sElemCurrentAutomationId      = 29
	sElemCurrentProcessId         = 20
)

// IUIAutomationTreeWalker 的槽位：GetParentElementBuildCache(9) 之后依次是首子、末子、
// 下一兄弟、上一兄弟的 BuildCache 版本。
const (
	sWalkParentBuildCache      = 9
	sWalkFirstChildBuildCache  = 10
	sWalkNextSiblingBuildCache = 12
)

const (
	sCacheAddProp    = 3
	sCacheAddPattern = 4
	sCachePutScope   = 7 // comtypes 生成模块的声明顺序：AddProperty/AddPattern/Clone/get-TreeScope/put-TreeScope
	sCachePutMode    = 11
)

const (
	sArrayLength  = 3
	sArrayGetItem = 4
)

const (
	treeScopeElement     = 1
	treeScopeChildren    = 2
	treeScopeDescendants = 4
	treeScopeSubtree     = 7
)

// variant 是 x64 的 24 字节 VARIANT；CreatePropertyCondition 按引用接收它（MS x64 ABI）。
type variant struct {
	VT         uint16
	r1, r2, r3 uint16
	Val        uintptr
	_          [8]byte
}

const vtBSTR = 8

const (
	sPatternFirst = 3
)

const (
	propBoundingRectangle = 30001
	propControlType       = 30003
	propLocalizedCtrlType = 30004
	propName              = 30005
	propHasKeyboardFocus  = 30008
	propIsKeyboardFocus   = 30009
	propIsEnabled         = 30010
	propAutomationId      = 30011
	propClassName         = 30012
	propHelpText          = 30013
	propIsPassword        = 30019
	propNativeWindow      = 30020
	propIsOffscreen       = 30022
	propFrameworkId       = 30024
	propItemStatus        = 30026

	patInvoke         = 10000
	patValue          = 10002
	patExpandCollapse = 10005
	patSelectionItem  = 10010
	patToggle         = 10015
	patScrollItem     = 10017
)

const elemModeFull = 1

type automation struct{ obj }

func newAutomation() (automation, error) {
	o, err := createInstance(&clsidCUIAutomation, &iidAutomation)
	if err != nil {
		return automation{}, err
	}
	// CoCreateInstance 已经返回所请求的接口，再次 QueryInterface 会多持有一次引用。
	return automation{o}, nil
}

func (a automation) elementFromWindow(hwnd uintptr) (obj, error) {
	var p uintptr
	if err := call(a.obj, sAutoElementFromHandle, uintptr(hwnd), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("ElementFromHandle", err)
	}
	if p == 0 {
		return 0, &comError{Op: "ElementFromHandle", Text: "该句柄没有对应的 UIA 元素"}
	}
	return obj(p), nil
}

func (a automation) desktopRoot() (obj, error) {
	var p uintptr
	if err := call(a.obj, sAutoGetRootElement, uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("GetRootElement", err)
	}
	if p == 0 {
		return 0, &comError{Op: "GetRootElement", Text: "桌面根元素为空"}
	}
	return obj(p), nil
}

func (a automation) elementAt(x, y int32) (obj, error) {
	var p uintptr
	// POINT 按值传递，Win64 上两个 int32 共用一个参数槽。
	args := pointArgs(x, y)
	args = append(args, uintptr(unsafe.Pointer(&p)))
	if err := call(a.obj, sAutoElementFromPoint, args...); err != nil {
		return 0, wrapOp("ElementFromPoint", err)
	}
	if p == 0 {
		return 0, &comError{Op: "ElementFromPoint", Text: "该坐标没有 UIA 元素"}
	}
	return obj(p), nil
}

func (a automation) focusedElement() (obj, error) {
	var p uintptr
	if err := call(a.obj, sAutoGetFocusedElement, uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("GetFocusedElement", err)
	}
	if p == 0 {
		return 0, &comError{Op: "GetFocusedElement", Text: "当前没有焦点元素"}
	}
	return obj(p), nil
}

func (a automation) controlViewWalker() (obj, error) {
	var p uintptr
	if err := call(a.obj, sAutoControlViewWalker, uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("get_ControlViewWalker", err)
	}
	return obj(p), nil
}

func (a automation) newCacheRequest() (obj, error) {
	var p uintptr
	if err := call(a.obj, sAutoCreateCacheRequest, uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("CreateCacheRequest", err)
	}
	return obj(p), nil
}

// nameCondition 构造 Name == name 的 PropertyCondition（exact 查找快路径用）。
func (a automation) nameCondition(name string) (obj, error) {
	bstr, err := allocBstr(name)
	if err != nil {
		return 0, err
	}
	defer procSysFreeString.Call(bstr)
	v := variant{VT: vtBSTR, Val: bstr}
	var out uintptr
	if err := call(a.obj, sAutoCreatePropCond, uintptr(propName), uintptr(unsafe.Pointer(&v)), uintptr(unsafe.Pointer(&out))); err != nil {
		return 0, wrapOp("CreatePropertyCondition", err)
	}
	if out == 0 {
		return 0, &comError{Op: "CreatePropertyCondition", Text: "条件为空"}
	}
	return obj(out), nil
}

// newCache 构造缓存请求：lean 只带快照真正读的 5 个属性；full 另加诊断属性与 Pattern（--actions）。
// 子树缓存是密集窗口的全部成本，属性越少 provider 建缓存越快。
func (a automation) newCache(scope int32, full bool, patterns ...int32) (obj, error) {
	props := []int32{propControlType, propName, propBoundingRectangle, propIsEnabled, propIsOffscreen}
	if full {
		props = append(props,
			propAutomationId, propClassName, propIsKeyboardFocus, propHasKeyboardFocus,
			propIsPassword, propNativeWindow, propFrameworkId, propItemStatus, propHelpText)
	}
	req, err := a.newCacheRequest()
	if err != nil {
		return 0, err
	}
	for _, p := range props {
		if err := cacheAddProperty(req, p); err != nil {
			req.release()
			return 0, err
		}
	}
	for _, p := range patterns {
		if err := cacheAddPattern(req, p); err != nil {
			req.release()
			return 0, err
		}
	}
	if err := call(req, sCachePutScope, uintptr(uint32(scope))); err != nil {
		req.release()
		return 0, wrapOp("CacheRequest.put_TreeScope", err)
	}
	if err := call(req, sCachePutMode, uintptr(uint32(elemModeFull))); err != nil {
		req.release()
		return 0, wrapOp("CacheRequest.put_AutomationElementMode", err)
	}
	return req, nil
}

func cacheAddProperty(req obj, id int32) error {
	return wrapOp("CacheRequest.AddProperty", call(req, sCacheAddProp, uintptr(uint32(id))))
}

func cacheAddPattern(req obj, id int32) error {
	return wrapOp("CacheRequest.AddPattern", call(req, sCacheAddPattern, uintptr(uint32(id))))
}

func firstChild(walker, element, cache obj) (obj, error) {
	var p uintptr
	if err := call(walker, sWalkFirstChildBuildCache, uintptr(element), uintptr(cache), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("GetFirstChildElementBuildCache", err)
	}
	return obj(p), nil
}

func nextSibling(walker, element, cache obj) (obj, error) {
	var p uintptr
	if err := call(walker, sWalkNextSiblingBuildCache, uintptr(element), uintptr(cache), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("GetNextSiblingElementBuildCache", err)
	}
	return obj(p), nil
}

// parentElement 取控制视图里的父元素并带出属性；到根时返回 0。
func parentElement(walker, element, cache obj) (obj, error) {
	var p uintptr
	if err := call(walker, sWalkParentBuildCache, uintptr(element), uintptr(cache), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("GetParentElementBuildCache", err)
	}
	return obj(p), nil
}

func (e obj) updatedCache(cache obj) (obj, error) {
	var p uintptr
	if err := call(e, sElemBuildUpdatedCache, uintptr(cache), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("BuildUpdatedCache", err)
	}
	return obj(p), nil
}

func (e obj) currentPattern(patternID int32) (obj, error) {
	var p uintptr
	if err := call(e, sElemGetCurrentPattern, uintptr(uint32(patternID)), uintptr(unsafe.Pointer(&p))); err != nil {
		if ce, ok := err.(*comError); ok && (ce.Code == eNoInterface || ce.Code == eNotSupported || ce.Code == eNotImpl) {
			return 0, nil
		}
		return 0, err
	}
	return obj(p), nil
}

func (e obj) cachedPattern(patternID int32) (obj, error) {
	var p uintptr
	if err := call(e, sElemGetCachedPattern, uintptr(uint32(patternID)), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, nil
	}
	return obj(p), nil
}

func (e obj) cachedChildren() (obj, error) {
	var p uintptr
	if err := call(e, sElemGetCachedChildren, uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("GetCachedChildren", err)
	}
	return obj(p), nil
}

func (e obj) findAllBuildCache(scope int32, cond obj, cache obj) (obj, error) {
	var p uintptr
	if err := call(e, sElemFindAllBuildCache, uintptr(uint32(scope)), uintptr(cond), uintptr(cache), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("FindAllBuildCache", err)
	}
	return obj(p), nil
}

func (a obj) arrayLength() (int32, error) {
	return a.intProp(sArrayLength)
}

func (a obj) arrayItem(index int32) (obj, error) {
	var p uintptr
	if err := call(a, sArrayGetItem, uintptr(uint32(index)), uintptr(unsafe.Pointer(&p))); err != nil {
		return 0, wrapOp("ElementArray.GetElement", err)
	}
	return obj(p), nil
}

// pattern 取 Pattern 接口：先试缓存，再退回当前；两者都没有表示不支持。
func (e obj) pattern(patternID int32, iid *windows.GUID) (obj, bool) {
	for _, get := range []func(int32) (obj, error){e.cachedPattern, e.currentPattern} {
		raw, err := get(patternID)
		if err != nil || raw == 0 {
			continue
		}
		out, err := queryInterface(raw, iid, "QueryInterface(pattern)")
		raw.release()
		if err == nil && out != 0 {
			return out, true
		}
	}
	return 0, false
}

func (e obj) stringProp(slot int) (string, error) {
	var p uintptr
	if err := call(e, slot, uintptr(unsafe.Pointer(&p))); err != nil {
		return "", err
	}
	return takeBstr(p), nil
}

func (e obj) intProp(slot int) (int32, error) {
	var v int32
	if err := call(e, slot, uintptr(unsafe.Pointer(&v))); err != nil {
		return 0, err
	}
	return v, nil
}

func (e obj) boolProp(slot int) (bool, error) {
	var v int32
	if err := call(e, slot, uintptr(unsafe.Pointer(&v))); err != nil {
		return false, err
	}
	return v != 0, nil
}

func (e obj) rectProp(slot int) (rect, error) {
	var r rect
	if err := call(e, slot, uintptr(unsafe.Pointer(&r))); err != nil {
		return r, err
	}
	return r, nil
}

func (e obj) hwndProp(slot int) (uintptr, error) {
	var v uintptr
	if err := call(e, slot, uintptr(unsafe.Pointer(&v))); err != nil {
		return 0, err
	}
	return v, nil
}

// ===== 客户端：单线程 COM worker =====

type uiaJob struct {
	fn   func() error
	done chan error
}

type uiaClient struct {
	closed            chan struct{}
	jobs              chan uiaJob
	auto              automation
	cacheElem         obj // lean，FindAll 命中元素的属性
	cacheChildren     obj // lean，兜底按 Children 取子
	cacheTracked      obj // 仅显式允许复用的快照额外请求原生句柄
	cacheChildrenFull obj // full，--actions 的兜底

	walker      obj
	once        sync.Once
	cacheHits   atomic.Int64
	cacheMisses atomic.Int64
}

func (c *uiaClient) resetCacheStats() {
	c.cacheHits.Store(0)
	c.cacheMisses.Store(0)
}

func (c *uiaClient) cacheStats() (int64, int64) {
	return c.cacheHits.Load(), c.cacheMisses.Load()
}

func newUIAClient() (*uiaClient, error) {
	c := &uiaClient{jobs: make(chan uiaJob, 8), closed: make(chan struct{})}
	ready := make(chan error, 1)
	go func() {
		defer close(c.closed)
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		owned, err := coInit()
		if err != nil {
			ready <- err
			return
		}
		defer func() {
			if owned {
				coUninit()
			}
		}()
		auto, err := newAutomation()
		if err != nil {
			ready <- err
			return
		}
		walker, err := auto.controlViewWalker()
		if err != nil {
			auto.release()
			ready <- err
			return
		}
		patterns := []int32{patInvoke, patValue, patToggle, patExpandCollapse, patSelectionItem, patScrollItem}
		cacheElem, err := auto.newCache(treeScopeElement, false)
		if err != nil {
			walker.release()
			auto.release()
			ready <- err
			return
		}
		cacheChildren, err := auto.newCache(treeScopeChildren, false)
		if err != nil {
			cacheElem.release()
			walker.release()
			auto.release()
			ready <- err
			return
		}
		cacheChildrenFull, err := auto.newCache(treeScopeChildren, true, patterns...)
		if err != nil {
			cacheChildren.release()
			cacheElem.release()
			walker.release()
			auto.release()
			ready <- err
			return
		}
		c.auto = auto
		c.walker = walker
		c.cacheElem = cacheElem
		c.cacheChildren = cacheChildren
		if tracked, err := auto.newCache(treeScopeChildren, false); err == nil {
			if cacheAddProperty(tracked, propNativeWindow) == nil && cacheAddProperty(tracked, propAutomationId) == nil && cacheAddProperty(tracked, propClassName) == nil && cacheAddProperty(tracked, propHelpText) == nil && cacheAddProperty(tracked, propLocalizedCtrlType) == nil {
				c.cacheTracked = tracked
			} else {
				tracked.release()
			}
		}
		c.cacheChildrenFull = cacheChildrenFull

		ready <- nil
		for job := range c.jobs {
			job.done <- job.fn()
		}
		c.cacheChildrenFull.release()
		c.cacheTracked.release()
		c.cacheChildren.release()
		c.cacheElem.release()
		c.walker.release()
		c.auto.obj.release()
	}()
	if err := <-ready; err != nil {
		return nil, err
	}
	return c, nil
}

func (c *uiaClient) do(fn func() error) error {
	done := make(chan error, 1)
	select {
	case c.jobs <- uiaJob{fn: fn, done: done}:
	case <-time.After(5 * time.Second):
		return &comError{Op: "uia", Text: "worker 忙（请求排队超 5s）"}
	}
	select {
	case err := <-done:
		return err
	case <-time.After(30 * time.Second):
		if workerActive.Load() {
			stopWorker("UIA timeout")
		}
		return &comError{Op: "uia", Text: "单次请求超 30s"}
	}
}
