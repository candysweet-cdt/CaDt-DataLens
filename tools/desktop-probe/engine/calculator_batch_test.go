//go:build windows

package engine

import (
	"encoding/json"
	"testing"
)

// Deterministic fixture: uses the real batch parser, window guard, ordered
// runner and semantic dispatch helper, without UIA/SendInput/live windows.
func TestKnownCalculatorStepsBatchAndFocusLoss(t *testing.T) {
	for _, stopAfter := range []int{0, 3} {
		keys := []string{"一", "二", "三", "加", "四", "五", "六", "等于"}
		raw := make([]any, 0, len(keys))
		for _, key := range keys {
			raw = append(raw, map[string]any{"action": "invoke", "query": key})
		}
		steps, err := parseBatch(map[string]any{"window": "^计算器$", "actions": raw})
		if err != nil {
			t.Fatal(err)
		}
		win := windowInfo{HWND: 10, PID: 20}
		foreground := win.HWND
		count, current, saved := 0, 0, 0
		digit := map[string]int{"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6}
		res := runBatch(steps, func(step batchStep) batchResult {
			if !batchWindowCurrent(win, win, foreground) {
				return batchResult{State: "not_sent", Code: "target_changed"}
			}
			if step.action != "invoke" || step.query != keys[count] {
				t.Fatalf("unexpected action/sequence at %d: %+v", count, step)
			}
			err := invokeOnce(true, nil, func() error {
				switch step.query {
				case "加":
					saved, current = current, 0
				case "等于":
					current += saved
				default:
					current = 10*current + digit[step.query]
				}
				count++
				if stopAfter != 0 && count == stopAfter {
					foreground = 999 // next step must not reach the action
				}
				return nil
			}, func() error {
				t.Fatal("a supported semantic button must not fall back to physical click")
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			return batchResult{State: "accepted"}
		})
		var results []batchResult
		if len(res.Content) != 1 {
			t.Fatalf("expected one batch result: %+v", res)
		}
		if err := json.Unmarshal([]byte(res.Content[0].Text), &results); err != nil {
			t.Fatal(err)
		}
		if stopAfter == 0 {
			if res.IsError || current != 579 || count != 8 || len(results) != 8 {
				t.Fatalf("expected 579 and eight invocations, got %d/%d: %+v", current, count, results)
			}
		} else if !res.IsError || count != stopAfter || current != 123 || len(results) != stopAfter+1 || results[stopAfter].State != "not_sent" {
			t.Fatalf("partial batch continued after another window took focus: count=%d value=%d %+v", count, current, results)
		}
	}
}
