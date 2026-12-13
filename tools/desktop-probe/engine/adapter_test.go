//go:build windows

package engine

// 适配器路由、区域解析与真实 OLE 二维数组契约。
// 不启动 Office，不访问用户工作簿。
import (
	"testing"
	"unsafe"
)

func TestProbeReader(t *testing.T) {
	for _, tc := range []struct{ exe, class, want string }{
		{"explorer.exe", "cabinetwclass", "explorer"}, {"excel.exe", "xlmain", "excel"},
		{"chrome.exe", "chrome_widgetwin_1", "browser"}, {"msedge.exe", "chrome_widgetwin_1", "browser"},
		{"other.exe", "xlmain", "generic"}, {"explorer.exe", "progman", "generic"}, {"excel.exe", "#32770", "generic"},
	} {
		if got := readerFor(tc.exe, tc.class); got.Name != tc.want {
			t.Fatal(tc, got)
		}
	}
}

func TestProbeRecoveryDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		state, code string
		sent        bool
	}{
		{"not_sent", "ambiguous", false}, {"not_sent", "input_changed", false}, {"unconfirmed", "result_unknown", true}, {"sent_unverified", "result_unknown", true},
	} {
		r := batchResult{State: tc.state}
		if !tc.sent {
			r.Code = tc.code
		}
		diagnose(&r)
		if r.Code != tc.code || r.Sent == nil || *r.Sent != tc.sent || r.Suggestion == "" {
			t.Fatal(r)
		}
	}
}

func TestProbeExcelArea(t *testing.T) {
	for _, tc := range []struct {
		value string
		count int
	}{
		{"a1:d100", 400}, {"XFD1048576", 1}, {"AA1:AB500", 1000}, {"XFE1", 0}, {"A1048577", 0}, {"A1:B501", 0}, {"A1:B0", 0}, {"Sheet!A1", 0}, {"A1:B3:C4", 0}, {"[book]A1", 0}, {"=NOW()", 0}, {"B3:A1", 0},
	} {
		a, err := parseArea(tc.value)
		if (err != nil) != (tc.count == 0) || a.rows*a.cols != tc.count {
			t.Fatal(tc, a, err)
		}
	}
}

func TestProbeExcelArray(t *testing.T) {
	bounds := [2]struct {
		count uint32
		lower int32
	}{{2, 1}, {3, 1}}
	ptr, _, _ := modoleaut32.NewProc("SafeArrayCreate").Call(12, 2, uintptr(unsafe.Pointer(&bounds)))
	if ptr == 0 {
		t.Fatal("SafeArrayCreate")
	}
	defer arrayFree.Call(ptr)
	put := modoleaut32.NewProc("SafeArrayPutElement")
	for i := int32(1); i <= 2; i++ {
		for j := int32(1); j <= 3; j++ {
			index := [2]int32{i, j}
			cell := appVariant{tag: 3, data: [2]uintptr{uintptr(i*10 + j)}}
			if hr, _, _ := put.Call(ptr, uintptr(unsafe.Pointer(&index)), uintptr(unsafe.Pointer(&cell))); uint32(hr) != 0 {
				t.Fatal(hr)
			}
		}
	}
	v := appVariant{tag: 0x200c, data: [2]uintptr{ptr}}
	rows, err := excelMatrix(&v, cellArea{"A1:C2", 2, 3})
	if err != nil || rows[1][2] != int32(23) || rows[0][1] != int32(12) {
		t.Fatal(rows, err)
	}
	if _, err = excelMatrix(&v, cellArea{"A1:B3", 3, 2}); err == nil {
		t.Fatal("接受转置形状")
	}
}
