package onboarding

// onboarding 的磁盘行为测试：判定只有一条——Done 为真才不弹，其余一切（文件缺失、
// 损坏、目录不可用）都算「没走完」。这里把四种情形都钉住，防止将来「宽容读」被改成抛错。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// withTempConfig 把系统配置目录指到临时目录，避免碰真实 AppData。
func withTempConfig(t *testing.T) string {
	t.Helper()
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)         // Windows
	t.Setenv("XDG_CONFIG_HOME", tmp) // Linux / macOS 走同一变量
	return filepath.Join(tmp, "CandySweet", "CaDt-DataLens")
}

func TestReadMissingIsNotDone(t *testing.T) {
	withTempConfig(t)
	if got := Read(); got.Done {
		t.Fatalf("文件不存在时 Done 必须为 false，实际 %+v", got)
	}
}

func TestMarkDoneRoundTrip(t *testing.T) {
	root := withTempConfig(t)
	if err := MarkDone(ModeOffice); err != nil {
		t.Fatalf("MarkDone 失败：%v", err)
	}
	path := filepath.Join(root, "onboarding.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("onboarding.json 未写到统一目录：%v", err)
	}
	var disk State
	if json.Unmarshal(raw, &disk) != nil {
		t.Fatal("写出的不是合法 JSON")
	}
	if !disk.Done || disk.Mode != ModeOffice {
		t.Fatalf("磁盘内容不对：%+v", disk)
	}
	if disk.Version != CurrentVersion {
		t.Fatalf("磁盘必须写当前版本，实际 %d", disk.Version)
	}
	if disk.At == "" {
		t.Fatal("At 应该有完成时间")
	}
	if got := Read(); !got.Done || got.Mode != ModeOffice {
		t.Fatalf("读回来的内容不对：%+v", got)
	}
}

func TestCorruptFileIsNotDone(t *testing.T) {
	root := withTempConfig(t)
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "onboarding.json"), []byte("{ 这不是 JSON"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Read(); got.Done {
		t.Fatalf("损坏的 JSON 必须回落成未完成，实际 %+v", got)
	}
}

func TestUnknownModeFallsBackToEmpty(t *testing.T) {
	root := withTempConfig(t)
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"version": CurrentVersion, "done": true, "mode": "vscode"})
	if err := os.WriteFile(filepath.Join(root, "onboarding.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got := Read()
	if !got.Done {
		t.Fatal("done=true 应保留")
	}
	if got.Mode != "" {
		t.Fatalf("非法模式必须归一为空串，实际 %q", got.Mode)
	}
}

// 版本比当前小（含没有 version 字段的旧文件）→ 重新弹，但把上次的模式带出来当前置选项。
func TestOldVersionReopensAndKeepsMode(t *testing.T) {
	root := withTempConfig(t)
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"version": CurrentVersion - 1, "done": true, "mode": ModeCode})
	if err := os.WriteFile(filepath.Join(root, "onboarding.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	got := Read()
	if got.Done {
		t.Fatal("版本过期必须重新弹向导")
	}
	if got.Mode != ModeCode {
		t.Fatalf("应保留上次的模式用于预选，实际 %q", got.Mode)
	}
	if got.Version != CurrentVersion {
		t.Fatalf("返回的应已是当前版本，实际 %d", got.Version)
	}
}

// 没有任何 version 字段的历史文件（本次改动前写的）同样要重走。
func TestLegacyFileWithoutVersionReopens(t *testing.T) {
	root := withTempConfig(t)
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "onboarding.json"), []byte(`{"done":true,"mode":"lite"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	got := Read()
	if got.Done {
		t.Fatal("没有 version 字段的旧文件必须重走")
	}
	if got.Mode != ModeLite {
		t.Fatalf("应保留上次模式，实际 %q", got.Mode)
	}
}

// 版本比当前大（用户从新版降回来）也重走：内容和当前版本对不上。
func TestNewerVersionAlsoReopens(t *testing.T) {
	root := withTempConfig(t)
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"version": CurrentVersion + 1, "done": true})
	if err := os.WriteFile(filepath.Join(root, "onboarding.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Read(); got.Done {
		t.Fatal("版本不等于当前版本时必须重走")
	}
}

func TestResetClearsDone(t *testing.T) {
	withTempConfig(t)
	if err := MarkDone(ModeCode); err != nil {
		t.Fatal(err)
	}
	if err := Reset(); err != nil {
		t.Fatal(err)
	}
	if got := Read(); got.Done || got.Mode != "" {
		t.Fatalf("Reset 后应回到「没走过」，实际 %+v", got)
	}
}
