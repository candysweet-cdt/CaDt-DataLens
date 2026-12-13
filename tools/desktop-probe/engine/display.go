//go:build windows

package engine

// display.go：DisplayInventory —— 活动显示器、工作区、DPI 与横竖屏元数据。

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procEnumDisplayMonitors  = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW      = user32.NewProc("GetMonitorInfoW")
	procEnumDisplaySettingsW = user32.NewProc("EnumDisplaySettingsW")
	procEnumDisplayDevicesW  = user32.NewProc("EnumDisplayDevicesW")
	procGetDpiForSystem      = user32.NewProc("GetDpiForSystem")
	procGetDpiForMonitor     = shcore.NewProc("GetDpiForMonitor")
	procGetDeviceCaps        = gdi32.NewProc("GetDeviceCaps")
)

type monitorRect struct{ Left, Top, Right, Bottom int32 }

func (r monitorRect) width() int32  { return r.Right - r.Left }
func (r monitorRect) height() int32 { return r.Bottom - r.Top }

type monitorInfoEx struct {
	Size       uint32
	Monitor    monitorRect
	Work       monitorRect
	Flags      uint32
	DeviceName [32]uint16
}

type monitorEntry struct {
	hmon uintptr
	info monitorInfoEx
}

// displayDevice 对应 DISPLAY_DEVICEW，用于取活动显示器的零基序号。
type displayDevice struct {
	Cb           uint32
	DeviceName   [32]uint16
	DeviceString [128]uint16
	StateFlags   uint32
	DeviceID     [128]uint16
	DeviceKey    [128]uint16
}

// devModeW 是 DEVMODEW 的完整布局（220 字节）；只用 PelsWidth/PelsHeight 判横竖屏。
type devModeW struct {
	DeviceName         [32]uint16
	SpecVersion        uint16
	DriverVersion      uint16
	Size               uint16
	DriverExtra        uint16
	Fields             uint32
	PositionX          int32
	PositionY          int32
	DisplayOrientation uint32
	DisplayFixedOutput uint32
	Color              uint16
	Duplex             uint16
	YResolution        uint16
	TTOption           uint16
	Collate            uint16
	FormName           [32]uint16
	LogPixels          uint16
	BitsPerPel         uint32
	PelsWidth          uint32
	PelsHeight         uint32
	DisplayFlags       uint32
	DisplayFrequency   uint32
	ICMMethod          uint32
	ICMIntent          uint32
	MediaType          uint32
	DitherType         uint32
	PanningWidth       uint32
	PanningHeight      uint32
}

var (
	enumMonitors    []monitorEntry
	monitorCallback = windows.NewCallback(func(hmon, _ /*hdc*/, _ /*lprc*/, _ /*data*/ uintptr) uintptr {
		mi := monitorInfoEx{Size: uint32(unsafe.Sizeof(monitorInfoEx{}))}
		if r, _, _ := procGetMonitorInfoW.Call(hmon, uintptr(unsafe.Pointer(&mi))); r != 0 {
			enumMonitors = append(enumMonitors, monitorEntry{hmon: hmon, info: mi})
		}
		return 1
	})
)

func activeDisplayIndices() map[string]int {
	indices := map[string]int{}
	for i := uint32(0); ; i++ {
		dd := displayDevice{Cb: uint32(unsafe.Sizeof(displayDevice{}))}
		r, _, _ := procEnumDisplayDevicesW.Call(0, uintptr(i), uintptr(unsafe.Pointer(&dd)), 0)
		if r == 0 {
			break
		}
		const attachedToDesktop = 0x00000001
		if dd.StateFlags&attachedToDesktop != 0 {
			name := strings.ToUpper(windows.UTF16ToString(dd.DeviceName[:]))
			if _, seen := indices[name]; !seen {
				indices[name] = len(indices)
			}
		}
	}
	return indices
}

func round6(v float64) float64 { return math.Round(v*1e6) / 1e6 }

func systemDPI() int {
	if r, _, _ := procGetDpiForSystem.Call(); r > 0 {
		return int(r)
	}
	hdc, _, _ := procGetDC.Call(0)
	if hdc == 0 {
		return 0
	}
	defer procReleaseDC.Call(0, hdc)
	const logPixelsX = 88
	if r, _, _ := procGetDeviceCaps.Call(hdc, logPixelsX); r > 0 {
		return int(r)
	}
	return 0
}

func monitorDPI(hmon uintptr) (int, float64) {
	var dx, dy uint32
	if r, _, _ := procGetDpiForMonitor.Call(hmon, 0, /* MDT_EFFECTIVE_DPI */
		uintptr(unsafe.Pointer(&dx)), uintptr(unsafe.Pointer(&dy))); r == 0 && dx > 0 {
		return int(dx), round6(float64(dx) / 96)
	}
	if dpi := systemDPI(); dpi > 0 {
		return dpi, round6(float64(dpi) / 96)
	}
	return 0, 0
}

func displayOrientation(device string, r monitorRect) string {
	dm := devModeW{Size: uint16(unsafe.Sizeof(devModeW{}))}
	name, err := windows.UTF16PtrFromString(device)
	if err == nil {
		const enumCurrentSettings = 0xFFFFFFFF
		if ok, _, _ := procEnumDisplaySettingsW.Call(uintptr(unsafe.Pointer(name)), enumCurrentSettings,
			uintptr(unsafe.Pointer(&dm))); ok != 0 && dm.PelsWidth > 0 && dm.PelsHeight > 0 {
			if dm.PelsWidth >= dm.PelsHeight {
				return "landscape"
			}
			return "portrait"
		}
	}
	if r.width() >= r.height() {
		return "landscape"
	}
	return "portrait"
}

// enumerateMonitors 枚举活动显示器；只在主线程调用（回调复用包级切片）。
func enumerateMonitors() []monitorEntry {
	enumMonitors = enumMonitors[:0]
	procEnumDisplayMonitors.Call(0, 0, monitorCallback, 0)
	return enumMonitors
}

func rectOfMonitor(e monitorEntry) rect {
	m := e.info.Monitor
	return rect{Left: m.Left, Top: m.Top, Right: m.Right, Bottom: m.Bottom}
}

func monitorRects() []rect {
	entries := enumerateMonitors()
	out := make([]rect, 0, len(entries))
	for _, e := range entries {
		out = append(out, rectOfMonitor(e))
	}
	return out
}

func primaryMonitorRect() (rect, bool) {
	entries := enumerateMonitors()
	for _, e := range entries {
		if e.info.Flags&1 != 0 {
			return rectOfMonitor(e), true
		}
	}
	if len(entries) > 0 {
		return rectOfMonitor(entries[0]), true
	}
	return rect{}, false
}

type rectJSON struct {
	Left   int32 `json:"left"`
	Top    int32 `json:"top"`
	Right  int32 `json:"right"`
	Bottom int32 `json:"bottom"`
	Width  int32 `json:"width"`
	Height int32 `json:"height"`
}

func toRectJSON(r monitorRect) *rectJSON {
	return &rectJSON{Left: r.Left, Top: r.Top, Right: r.Right, Bottom: r.Bottom, Width: r.width(), Height: r.height()}
}

type displayJSON struct {
	Index        int       `json:"index"`
	Device       string    `json:"device"`
	Primary      bool      `json:"primary"`
	Bounds       *rectJSON `json:"bounds"`
	WorkArea     *rectJSON `json:"work_area"`
	Resolution   string    `json:"resolution"`
	Orientation  string    `json:"orientation"`
	EffectiveDPI *int      `json:"effective_dpi"`
	Scale        *float64  `json:"scale"`
}

// displays 返回按零基序号排序的活动显示器清单。
func displays() []displayJSON {
	indices := activeDisplayIndices()
	entries := enumerateMonitors()

	out := make([]displayJSON, 0, len(entries))
	used := map[int]bool{}
	for _, m := range entries {
		device := windows.UTF16ToString(m.info.DeviceName[:])
		index, ok := indices[strings.ToUpper(device)]
		if !ok {
			for index = 0; used[index] || containsIndex(indices, index); index++ {
			}
		}
		used[index] = true
		dpi, scale := monitorDPI(m.hmon)
		item := displayJSON{
			Index:       index,
			Device:      device,
			Primary:     m.info.Flags&1 != 0,
			Bounds:      toRectJSON(m.info.Monitor),
			WorkArea:    toRectJSON(m.info.Work),
			Resolution:  fmt.Sprintf("%dx%d", m.info.Monitor.width(), m.info.Monitor.height()),
			Orientation: displayOrientation(device, m.info.Monitor),
		}
		if dpi > 0 {
			item.EffectiveDPI = &dpi
			item.Scale = &scale
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Index < out[j].Index })
	return out
}

func containsIndex(m map[string]int, index int) bool {
	for _, v := range m {
		if v == index {
			return true
		}
	}
	return false
}

func displaysJSON() (string, error) {
	raw, err := json.MarshalIndent(displays(), "", "  ")
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
