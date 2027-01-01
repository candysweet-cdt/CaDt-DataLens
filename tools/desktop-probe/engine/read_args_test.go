//go:build windows

// 桌面只读调用的全字段回归。按真实调用保留参数组合，不启动 Worker、读取实际窗口或发送输入。
package engine

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestDesktopReadCalls(t *testing.T) {
	const title = `(?i)KEY RUO.*夸克|夸克.*KEY RUO`
	const observe = `{"budget":%d,"cursor":"","intent":"auto","max_age_ms":%d,"query":%q,"relocate":"","vision_if_empty":false,"window":%q}`
	const find = `{"action":"list","after":"none","any_match":false,"exact":%t,"limit":3,"max_age_ms":%d,"native_buttons":false,"nth":0,"query":"Codex CLI (WebSocket)","regex":false,"role":"","snapshot_id":0,"text":"","verify":%s,"window":%q}`
	const enabled = `{"condition":"element_enabled","text":"Codex CLI (WebSocket)","timeout":2}`
	const empty = `{"condition":"","text":"","timeout":0}`
	const exists = `{"condition":"text_exists","text":"Codex CLI","timeout":1}`
	for _, tc := range []struct {
		id, tool, raw string
	}{
		{"285", "Observe", fmt.Sprintf(observe, 650, 300, "Codex CLI (WebSocket)", "Foreground")},
		{"287", "Find", fmt.Sprintf(find, true, 300, enabled, "Foreground")},
		{"289", "Find", fmt.Sprintf(find, false, 250, enabled, title)},
		{"291", "Find", fmt.Sprintf(find, false, 300, empty, title)},
		{"293", "Observe", fmt.Sprintf(observe, 1300, 300, "Codex CLI", title)},
		{"295", "Observe", fmt.Sprintf(observe, 1400, 200, "WebSocket", "KEY RUO")},
		{"297", "AppRead", fmt.Sprintf(`{"max_chars":600,"operation":"capabilities","range":"A1","window":%q}`, title)},
		{"299", "Find", fmt.Sprintf(find, false, 300, exists, "KEY RUO")},
		{"301", "Observe", fmt.Sprintf(observe, 1300, 100, "Codex CLI", "KEY RUO.*夸克")},
	} {
		t.Run(tc.id, func(t *testing.T) {
			var args, want map[string]any
			if json.Unmarshal([]byte(tc.raw), &args) != nil || json.Unmarshal([]byte(tc.raw), &want) != nil {
				t.Fatal(tc.raw)
			}
			for _, k := range []string{"cursor", "relocate", "vision_if_empty", "verify", "snapshot_id", "nth", "max_chars", "range"} {
				delete(want, k)
			}
			if want["window"] == "Foreground" {
				delete(want, "window")
			}
			normalizeArgs(tc.tool, args)
			if workerMutation(tc.tool, args) || !reflect.DeepEqual(args, want) {
				t.Fatalf("got %v; want %v", args, want)
			}
		})
	}
}

func TestDesktopReadBoundaries(t *testing.T) {
	for _, tc := range []struct{ tool, raw string }{
		{"Observe", `{"cursor":"next","budget":800}`},
		{"Observe", `{"window":"win@123","relocate":"e1"}`},
		{"Observe", `{"window":"Foreground","intent":"adaptive","vision_if_empty":true}`},
		{"Observe", `{"window":"^Foreground$"}`},
		{"Find", `{"action":"list","window":"Foreground","after":"vision","snapshot_id":8}`},
		{"Find", `{"action":"list","snapshot_id":8,"max_age_ms":300,"nth":1}`},
		{"AppRead", `{"operation":"range","window":"Excel","range":"A1"}`},
		{"AppRead", `{"operation":"page","window":"Chrome","max_chars":200}`},
		{"AppRead", `{"operation":"unknown","window":"Foreground","range":"A1","max_chars":3}`},
		{"Screenshot", `{"window":"Foreground"}`},
		{"Click", `{"window":"Foreground","loc":[1,1]}`},
	} {
		assertDesktopArgsUnchanged(t, tc.tool, tc.raw)
	}
	for _, action := range []string{"click", "invoke", "type", "set_value"} {
		assertDesktopArgsUnchanged(t, "Find", fmt.Sprintf(`{"action":%q,"query":"x","window":"Foreground","nth":0,"snapshot_id":0,"max_age_ms":0,"verify":{"condition":"","text":"","timeout":0}}`, action))
	}
}

func assertDesktopArgsUnchanged(t *testing.T, name, raw string) {
	t.Helper()
	var args, want map[string]any
	if json.Unmarshal([]byte(raw), &args) != nil || json.Unmarshal([]byte(raw), &want) != nil {
		t.Fatal(raw)
	}
	normalizeArgs(name, args)
	if !reflect.DeepEqual(args, want) {
		t.Errorf("%s %s changed to %v", name, raw, args)
	}
}

func TestDesktopReadReceipts(t *testing.T) {
	for _, tc := range []struct{ tool, args, code string }{
		{"Observe", `{"cursor":"old","query":"x"}`, "invalid_param"},
		{"Observe", `{"cursor":"old"}`, "stale_ref"},
		{"Observe", `{"intent":"auto","vision_if_empty":true}`, "invalid_param"},
		{"AppRead", `{"window":"win@missing","operation":"capabilities","unknown":1}`, "invalid_param"},
		{"AppRead", `{"operation":"capabilities"}`, "invalid_param"},
		{"Find", `{"action":"click","query":"x","window":"win@missing","verify":{"condition":"","text":"","timeout":0}}`, "invalid_param"},
		{"Find", `{"action":"list","query":"x","window":"win@missing","snapshot_id":1,"max_age_ms":300}`, "invalid_param"},
	} {
		s := probeServer{}
		r := s.call(tc.tool, json.RawMessage(tc.args))
		if !r.IsError || len(r.Content) == 0 || !strings.HasSuffix(r.Content[0].Text, receiptLine(stateNotSent, tc.code, false)) || s.uia != nil {
			t.Errorf("%s %s: %+v", tc.tool, tc.args, r)
		} else if tc.code == "invalid_param" && !strings.Contains(r.Content[0].Text, "示例：") {
			t.Errorf("缺示例: %v", r)
		}
	}
}

func TestDesktopReadWorkerSchema(t *testing.T) {
	want := map[string]string{"Observe": "", "Find": "query", "AppRead": "window"}
	for _, tool := range workerTools() {
		required, ok := want[tool.Name]
		if !ok {
			continue
		}
		keys, _ := tool.InputSchema["required"].([]string)
		props := tool.InputSchema["properties"].(map[string]any)
		window := props["window"].(map[string]any)["description"].(string)
		if strings.Join(keys, ",") != required || (tool.Name != "AppRead" && !strings.Contains(window, "Omit")) {
			t.Errorf("%s: required=%v window=%s", tool.Name, keys, window)
		}
		delete(want, tool.Name)
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
}
