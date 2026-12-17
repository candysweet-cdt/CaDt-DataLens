//go:build windows

package engine

// args.go：工具参数与坐标的解析辅助（自 mcp.go 搬出）。落点定位入口 locate 在 locate.go。

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// resolveLoc 是必须有落点的工具（Click / Move）的入口。
func (s *probeServer) resolveLoc(args map[string]any) (screenPoint, error) {
	p, ok, err := s.locate(args)
	if err != nil {
		return screenPoint{}, err
	}
	if !ok {
		return screenPoint{}, fmt.Errorf("需要 loc=[x,y]、label、ref 或 image_loc")
	}
	return screenPoint{x: p.x, y: p.y}, nil
}

func (s *probeServer) optionalLoc(args map[string]any) (int32, int32, bool, error) {
	p, ok, err := s.locate(args)
	return p.x, p.y, ok, err
}

func (s *probeServer) optionalLocField(args map[string]any, key string) (int32, int32, bool, error) {
	return pointArg(args, key)
}

func (s *probeServer) multiPoints(args map[string]any) ([]screenPoint, batchGuard, error) {
	if args["labels"] != nil && args["locs"] != nil {
		return nil, nil, fmt.Errorf("locs 与 labels 不能同时提供")
	}
	rawLocs, ok, err := listArg(args, "locs")
	if err != nil {
		return nil, nil, fmt.Errorf("locs 必须是数组")
	}
	if ok {
		points := make([]screenPoint, 0, len(rawLocs))
		for i, item := range rawLocs {
			arr, ok := decodeJSONish(item).([]any)
			if !ok || len(arr) != 2 {
				return nil, nil, fmt.Errorf("locs[%d] 必须是 [x,y]", i)
			}
			x, ok1 := toInt(arr[0])
			y, ok2 := toInt(arr[1])
			if !ok1 || !ok2 {
				return nil, nil, fmt.Errorf("locs[%d] 必须包含两个整数", i)
			}
			points = append(points, screenPoint{x: int32(x), y: int32(y)})
		}
		return points, nil, nil
	}
	rawLabels, ok, err := listArg(args, "labels")
	if err != nil {
		return nil, nil, fmt.Errorf("labels 必须是数组")
	}
	if !ok {
		return nil, nil, nil
	}

	if err := s.guardLabelBatch(); err != nil {
		return nil, nil, err
	}
	points := make([]screenPoint, 0, len(rawLabels))
	refs := make([]targetRef, len(rawLabels))
	for i, item := range rawLabels {
		label, ok := toInt(decodeJSONish(item))
		if !ok {
			return nil, nil, fmt.Errorf("labels[%d] 必须是整数", i)
		}
		ref, err := s.labels.lookup(label)
		if err != nil {
			return nil, nil, err
		}
		refs[i] = ref
		x, y := ref.node.Rect.Center()
		point := screenPoint{x, y}
		points = append(points, point)
	}
	return points, s.batchCheck(refs), nil
}

func (s *probeServer) multiEditEntries(args map[string]any) ([]editPoint, batchGuard, error) {
	if args["labels"] != nil && args["locs"] != nil {
		return nil, nil, fmt.Errorf("locs 与 labels 不能同时提供")
	}
	rawLocs, ok, err := listArg(args, "locs")
	if err != nil {
		return nil, nil, fmt.Errorf("locs 必须是数组")
	}
	if ok {
		entries := make([]editPoint, 0, len(rawLocs))
		for i, item := range rawLocs {
			arr, ok := decodeJSONish(item).([]any)
			if !ok || len(arr) != 3 {
				return nil, nil, fmt.Errorf("locs[%d] 必须是 [x,y,text]", i)
			}
			x, ok1 := toInt(arr[0])
			y, ok2 := toInt(arr[1])
			text, ok3 := arr[2].(string)
			if !ok1 || !ok2 || !ok3 {
				return nil, nil, fmt.Errorf("locs[%d] 必须是 [整数,整数,字符串]", i)
			}
			entries = append(entries, editPoint{x: int32(x), y: int32(y), text: text})
		}
		return entries, nil, nil
	}
	rawLabels, ok, err := listArg(args, "labels")
	if err != nil {
		return nil, nil, fmt.Errorf("labels 必须是数组")
	}
	if !ok {
		return nil, nil, nil
	}

	if err := s.guardLabelBatch(); err != nil {
		return nil, nil, err
	}
	entries := make([]editPoint, 0, len(rawLabels))
	refs := make([]targetRef, len(rawLabels))
	for i, item := range rawLabels {
		arr, ok := decodeJSONish(item).([]any)
		if !ok || len(arr) != 2 {
			return nil, nil, fmt.Errorf("labels[%d] 必须是 [label,text]", i)
		}
		label, ok1 := toInt(arr[0])
		text, ok2 := arr[1].(string)
		if !ok1 || !ok2 {
			return nil, nil, fmt.Errorf("labels[%d] 必须是 [整数,字符串]", i)
		}
		ref, err := s.labels.lookup(label)
		if err != nil {
			return nil, nil, err
		}
		refs[i] = ref
		x, y := ref.node.Rect.Center()
		point := screenPoint{x, y}
		entries = append(entries, editPoint{x: point.x, y: point.y, text: text})
	}
	return entries, s.batchCheck(refs), nil
}

func pointArg(args map[string]any, key string) (int32, int32, bool, error) {
	v, exists := args[key]
	if !exists || v == nil {
		return 0, 0, false, nil
	}
	arr, ok := decodeJSONish(v).([]any)
	if !ok || len(arr) != 2 {
		return 0, 0, false, fmt.Errorf("%s 必须是 [x,y]", key)
	}
	x, ok1 := toInt(arr[0])
	y, ok2 := toInt(arr[1])
	if !ok1 || !ok2 {
		return 0, 0, false, fmt.Errorf("%s 必须包含两个整数", key)
	}
	return int32(x), int32(y), true, nil
}

func listArg(args map[string]any, key string) ([]any, bool, error) {
	v, exists := args[key]
	if !exists || v == nil {
		return nil, false, nil
	}
	arr, ok := decodeJSONish(v).([]any)
	if !ok {
		return nil, false, fmt.Errorf("%s 必须是数组", key)
	}
	return arr, true, nil
}

func stringListArg(args map[string]any, key string) ([]string, error) {
	arr, ok, err := listArg(args, key)
	if err != nil || !ok {
		return nil, nil
	}
	out := make([]string, 0, len(arr))
	for i, item := range arr {
		s, ok := item.(string)
		if !ok {
			return nil, fmt.Errorf("%s[%d] 必须是字符串", key, i)
		}
		out = append(out, s)
	}
	return out, nil
}

// decodeJSONish 兼容把数组序列化成字符串的客户端（Claude Desktop 的旧行为）。
func decodeJSONish(v any) any {
	if s, ok := v.(string); ok {
		trimmed := strings.TrimSpace(s)
		if strings.HasPrefix(trimmed, "[") {
			var out any
			if err := json.Unmarshal([]byte(trimmed), &out); err == nil {
				return out
			}
		}
	}
	return v
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), n >= -2147483648 && n <= 2147483647 && float64(int(n)) == n
	case int:
		return n, true
	case json.Number:
		value, err := n.Int64()
		return int(value), err == nil
	case string:
		value, err := strconv.ParseInt(strings.TrimSpace(n), 10, 32)
		return int(value), err == nil
	}
	return 0, false
}
