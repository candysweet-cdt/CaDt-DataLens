//go:build windows

package engine

// excel_read.go：从前台 EXCEL7 取得原生 Window，仅访问 ActiveSheet.Range.Value2。
// 固定的 IDispatch 属性链，没有任意成员调用入口，不创建、切换或保存工作簿。
import (
	"fmt"
	"golang.org/x/sys/windows"

	"regexp"
	"strconv"
	"strings"
	"unsafe"
)

var (
	excelFindChild = user32.NewProc("FindWindowExW")
	excelNative    = windows.NewLazySystemDLL("oleacc.dll").NewProc("AccessibleObjectFromWindow")

	excelCell = regexp.MustCompile(`^([A-Z]{1,3})([1-9][0-9]{0,6})$`)
)

type cellArea struct {
	address    string
	rows, cols int
}

func parseArea(raw string) (cellArea, error) {
	bad := fmt.Errorf("仅接受当前表的 A1 或 A1:D100 形式，最多 1000 格")
	if len(raw) > 21 {
		return cellArea{}, bad
	}
	address := strings.ToUpper(raw)
	parts := strings.Split(address, ":")
	if len(parts) > 2 {
		return cellArea{}, bad
	}
	var top, left, rows, cols int
	for i, p := range parts {
		m := excelCell.FindStringSubmatch(p)
		if m == nil {
			return cellArea{}, bad
		}
		row, _ := strconv.Atoi(m[2])
		col := 0
		for _, ch := range m[1] {
			col = col*26 + int(ch-'A') + 1
		}
		if row > 1048576 || col > 16384 {
			return cellArea{}, bad
		}
		if i == 0 {
			top, left = row, col
		}
		rows, cols = row-top+1, col-left+1
	}
	if rows <= 0 || cols <= 0 || int64(rows)*int64(cols) > 1000 {
		return cellArea{}, bad
	}
	return cellArea{address, rows, cols}, nil
}

func excelMatrix(v *appVariant, a cellArea) ([][]any, error) {
	if a.rows == 1 && a.cols == 1 {
		val, err := appScalar(v)
		return [][]any{{val}}, err
	}
	ptr := v.data[0]
	if v.tag != 0x200c || ptr == 0 {
		return nil, fmt.Errorf("需要二维单元格数组")
	}
	dims, _, _ := arrayDims.Call(ptr)
	width, _, _ := arrayWidth.Call(ptr)
	if dims != 2 || width != unsafe.Sizeof(*v) {
		return nil, fmt.Errorf("数组类型不符")
	}
	var first [2]int32
	for i, size := range []int{a.rows, a.cols} {
		var hi int32
		l, _, _ := arrayLow.Call(ptr, uintptr(i+1), uintptr(unsafe.Pointer(&first[i])))
		h, _, _ := arrayHigh.Call(ptr, uintptr(i+1), uintptr(unsafe.Pointer(&hi)))
		if uint32(l) != 0 || uint32(h) != 0 || int64(hi)-int64(first[i])+1 != int64(size) {
			return nil, fmt.Errorf("数组形状不符")
		}
	}
	rows := make([][]any, a.rows)
	for i := range rows {
		rows[i] = make([]any, a.cols)
		for j := range rows[i] {
			indices := [2]int32{first[0] + int32(i), first[1] + int32(j)}
			var cell appVariant
			hr, _, _ := arrayRead.Call(ptr, uintptr(unsafe.Pointer(&indices[0])), uintptr(unsafe.Pointer(&cell)))
			if uint32(hr) != 0 {
				return nil, fmt.Errorf("读取数组失败")
			}
			value, err := appScalar(&cell)
			cell.clear()
			if err != nil {
				return nil, err
			}
			rows[i][j] = value
		}
	}
	return rows, nil
}

func excelGrid(root uintptr) uintptr {
	for _, name := range []string{"XLDESK", "EXCEL7"} {
		class, _ := windows.UTF16PtrFromString(name)
		root, _, _ = excelFindChild.Call(root, 0, uintptr(unsafe.Pointer(class)), 0)
		if root == 0 {
			return 0
		}
	}
	return root
}

func sheetValues(grid uintptr, a cellArea) ([][]any, error) {
	iid := guid(0x20400, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46)
	var win obj
	hr, _, _ := excelNative.Call(grid, 0xfffffff0, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&win)))
	if uint32(hr) != 0 || win == 0 {
		return nil, fmt.Errorf("Excel 原生窗口不可用")
	}
	defer win.release()
	sheet, err := appProperty(win, "ActiveSheet", nil)
	defer sheet.clear()
	if err != nil || sheet.tag != 9 || sheet.data[0] == 0 {
		return nil, fmt.Errorf("活动工作表不可用")
	}
	p, err := allocBstr(a.address)
	if err != nil {
		return nil, err
	}
	defer procSysFreeString.Call(p)
	arg := appVariant{tag: 8, data: [2]uintptr{p}}
	cells, err := appProperty(obj(sheet.data[0]), "Range", &arg)
	defer cells.clear()
	if err != nil || cells.tag != 9 || cells.data[0] == 0 {
		return nil, fmt.Errorf("Excel 区域不可用")
	}
	values, err := appProperty(obj(cells.data[0]), "Value2", nil)
	defer values.clear()
	if err != nil {
		return nil, err
	}
	return excelMatrix(&values, a)
}

func readExcel(c *uiaClient, w windowInfo, raw string) callResult {
	a, err := parseArea(raw)
	if err != nil {
		return errResult(err.Error())
	}
	grid := excelGrid(w.HWND)
	if grid == 0 {
		return errResult("Excel 网格不可用，请改用 controls")
	}
	var rows [][]any
	err = c.do(func() error {
		data, e := sheetValues(grid, a)
		rows = data
		return e
	})
	if err != nil {
		return errResult(err.Error())
	}
	if grid != excelGrid(w.HWND) {
		return errResult("工作簿窗口已变")
	}
	return appJSON(map[string]any{"source": "Excel.Value2", "range": a.address, "rows": rows})
}
