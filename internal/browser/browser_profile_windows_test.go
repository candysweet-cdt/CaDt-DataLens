//go:build windows

package browser

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// TestVisibleProfileDirUsesInjectedRoot 可见实例 profile 目录：注入了
// VisibleProfileRoot 时必须落在注入根下（测试不碰真实 AppData 的回归防护——
// 此前可见实例无条件拼真实 AppData，探针把 t-*_test 写进了真实目录）。
func TestVisibleProfileDirUsesInjectedRoot(t *testing.T) {
	root := t.TempDir()
	inst := &browserInstance{
		deps:       Deps{VisibleProfileRoot: root},
		id:         "t-browser",
		profileKey: "test",
	}
	got := inst.profileDir()
	want := filepath.Join(root, sanitizeBrowserProfileKey("t-browser_test"))
	if got != want {
		t.Fatalf("profileDir() = %q, want %q", got, want)
	}
	if strings.HasPrefix(got, filepath.Join("C:", "Users")) {
		t.Fatalf("注入根时不应落到真实用户目录：%q", got)
	}
}

// TestVisibleProfileDirDefaultRoot 未注入时回落 <应用数据根>/ProfileRoot（生产口径不变）。
func TestVisibleProfileDirDefaultRoot(t *testing.T) {
	inst := &browserInstance{id: "tab1", profileKey: "default"}
	got := inst.profileDir()
	if !strings.HasSuffix(got, filepath.Join(ProfileRoot, sanitizeBrowserProfileKey("tab1_default"))) {
		t.Fatalf("默认 profileDir 应以 %s 结尾，实际 %q", ProfileRoot, got)
	}
}

func TestRetiredProfileRejectedBeforeClaim(t *testing.T) {
	h := NewHost(Deps{ParentForCall: func(context.Context) uintptr {
		t.Fatal("retired profile reached host")
		return 0
	}})
	for _, key := range []string{"steward-old", "  STEWARD-old  "} {
		if _, err := h.BrowserOpen(context.Background(), "retired-profile-probe", "about:blank", key, false); err == nil || !strings.Contains(err.Error(), "已停用") {
			t.Fatalf("unexpected result for retired profile: %q: %v", key, err)
		}
	}
}
