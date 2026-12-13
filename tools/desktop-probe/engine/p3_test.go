//go:build windows

package engine

// p3_test.go：纯逻辑回归，覆盖受约束的批处理、观察差异和程序匹配。
// 不需要用户桌面或系统已安装应用。

import (
	"strings"
	"testing"
	"time"
)

func TestProbeBatchValidation(t *testing.T) {
	good := map[string]any{"action": "invoke", "query": "保存"}
	bad := []any{
		nil, "text", map[string]any{"action": "invoke", "query": ""},
		map[string]any{"action": "type", "query": "x"},
		map[string]any{"action": "set_value", "query": "box"},
		map[string]any{"action": "invoke", "query": "x", "nth": 0},
		map[string]any{"action": "invoke", "query": "x", "verify": map[string]any{"condition": "text_exists", "text": "x", "timeout": 6.0}},
		map[string]any{"action": "invoke", "query": "x", "verify": map[string]any{"condition": "text_exists", "text": "x", "window": "other"}},
	}
	for i, v := range bad {
		if _, err := parseBatch(map[string]any{"window": "test", "actions": []any{good, v}}); err == nil {
			t.Fatalf("接受了无效步骤 %d", i)
		}
	}
	for _, n := range []int{0, 1, 8, 9} {
		items := make([]any, n)
		for i := range items {
			items[i] = good
		}
		_, err := parseBatch(map[string]any{"window": "test", "actions": items})
		if (err == nil) != (n >= 1 && n <= 8) {
			t.Fatal(n, err)
		}
	}
}

func TestProbeBatchStop(t *testing.T) {
	for _, state := range []string{"not_sent", "unconfirmed", "sent_unverified"} {
		called := 0
		result := runBatch(make([]batchStep, 3), func(batchStep) batchResult {
			called++
			if called == 1 {
				return batchResult{State: "verified"}
			}
			return batchResult{State: state}
		})
		if called != 2 || !result.IsError || !strings.Contains(result.Content[0].Text, state) {
			t.Fatal(state, called, result)
		}
	}
}

func TestProbeDeltaRows(t *testing.T) {
	for _, tc := range []struct {
		old, new []string
		want     string
	}{
		{nil, nil, "unchanged"},
		{[]string{"x", "x", "y"}, []string{"x", "y"}, "row=2 (1-based) removed=1 added=0"},
		{[]string{"x", "y"}, []string{"x", "a", "y"}, "row=2 (1-based) removed=0 added=1"},
		{[]string{"x", "b", "y"}, []string{"x", "a", "y"}, "- b\n+ a"},
		{[]string{"x", "y"}, []string{"y", "x"}, "removed=2 added=2"},
	} {
		if got := rowDelta(tc.old, tc.new, 2); !strings.Contains(got, tc.want) {
			t.Errorf("%s want %s", got, tc.want)
		}
	}
	var b deltaBase
	now := time.Now()
	w := windowInfo{HWND: 1, PID: 42}
	full := "<window>\n" + strings.Repeat("same\n", 100) + "</window>"
	if b.update(w, 1, 0, full, now) != full || b.update(w, 2, 1, full, now) != "since=1 unchanged" {
		t.Fatal("有效基线未复用")
	}
	if b.update(w, 3, 2, full, now.Add(time.Minute)) != full {
		t.Fatal("未拒绝过期基线")
	}
	w.PID++
	if b.update(w, 4, 3, full, now.Add(time.Minute)) != full {
		t.Fatal("跨进程错误复用")
	}
}

func TestProbePackages(t *testing.T) {
	apps := []packagedApp{{"计算器", "Calc_123!App"}, {"商店", "Store_abc!App"}, {"商店", "Store_def!App"}}
	for _, tc := range []struct {
		q, id     string
		ambiguous bool
	}{
		{"计算器", apps[0].ID, false}, {"calc_123!app", apps[0].ID, false}, {"计算", "", false}, {"商店", "", true},
	} {
		got, err := matchPackage(apps, tc.q)
		if (err != nil) != tc.ambiguous || got.ID != tc.id {
			t.Fatal(tc, got, err)
		}
	}
	for _, id := range []string{"_a!a/a", "bad!", "bad", "A_bc!App!Other", "shell:AppsFolder\\A_bc!a"} {
		if validAppID(id) {
			t.Fatal(id)
		}
	}
	if !validAppID(apps[0].ID) {
		t.Fatal("合法 ID 被拒")
	}
}

func TestProbeNativeButtons(t *testing.T) {
	for _, tc := range []struct {
		class string
		style uint32
		want  bool
	}{
		{"button", 1, true}, {"button", 3, false}, {"edit", 0, false}, {"windowsforms10.button.app.0", 0x5601000b, true}, {"windowsforms10.static.app.0", 0, false},
	} {
		if pushButton(tc.class, tc.style) != tc.want {
			t.Fatal(tc)
		}
	}
}

func TestProbeScrapeRejectsURL(t *testing.T) {
	s := probeServer{}
	for _, args := range []map[string]any{{}, {"use_dom": true, "url": "https://example.com"}, {"use_dom": true, "max_chars": 0}, {"use_dom": true, "max_chars": 64001}} {
		if !s.toolScrape(args).IsError || s.uia != nil {
			t.Fatal("应在读取窗口前拒绝", args)
		}
	}
}
