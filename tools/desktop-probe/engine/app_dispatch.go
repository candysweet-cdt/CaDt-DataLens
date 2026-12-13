//go:build windows

package engine

// app_dispatch.go：Excel 与 Shell 只读适配器共用的 OLE 值与成员读取。
// 只允许 Go 调用方给出的固定成员名。VARIANT 由读取方负责清理。
import (
	"fmt"
	"golang.org/x/sys/windows"
	"math"
	"unsafe"
)

var clearAppVariant = modoleaut32.NewProc("VariantClear")

// VARIANT 在 64 位占 24 字节，32 位占 16 字节。只接受标量或二维 VT_VARIANT 数组。
type appVariant struct {
	tag      uint16
	reserved [3]uint16
	data     [2]uintptr
}

func (v *appVariant) clear() { clearAppVariant.Call(uintptr(unsafe.Pointer(v))) }

func appProperty(o obj, name string, arg *appVariant) (appVariant, error) {
	return dispatchRead(o, name, arg, 2)
}

func dispatchRead(o obj, name string, arg *appVariant, flags uintptr) (appVariant, error) {
	var zero windows.GUID
	var id int32
	var v appVariant
	field, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return v, err
	}
	iid := uintptr(unsafe.Pointer(&zero))
	if err = call(o, 5, iid, uintptr(unsafe.Pointer(&field)), 1, 0x409, uintptr(unsafe.Pointer(&id))); err != nil {
		return v, err
	}
	var params struct {
		args         *appVariant
		names        uintptr
		count, named uint32
	}
	if arg != nil {
		params.args = arg
		params.count = 1
	}
	err = call(o, 6, uintptr(id), iid, 0x409, flags, uintptr(unsafe.Pointer(&params)), uintptr(unsafe.Pointer(&v)), 0, 0)
	return v, err
}

func appScalar(v *appVariant) (any, error) {
	switch v.tag {
	case 0, 1:
		return nil, nil
	case 2:
		return int16(v.data[0]), nil
	case 3:
		return int32(v.data[0]), nil
	case 5:
		return math.Float64frombits(*(*uint64)(unsafe.Pointer(&v.data[0]))), nil
	case 8:
		p := v.data[0]
		if p == 0 {
			return "", nil
		}
		n, _, _ := procSysStringLen.Call(p)
		if n > 32767 {
			return nil, fmt.Errorf("单元格过长")
		}
		return windows.UTF16ToString(unsafe.Slice((*uint16)(unsafe.Pointer(p)), int(n))), nil
	case 10:
		return map[string]int32{"excel_error": int32(v.data[0])}, nil
	case 11:
		return int16(v.data[0]) != 0, nil
	}
	return nil, fmt.Errorf("不支持的 Excel 数据类型 %d", v.tag)
}
