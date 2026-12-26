package windowreg

// windowreg_test.go：辅助窗查找与入参归一化（原根目录 aux_windows_test.go 迁入）。
// 窗口句柄用 struct{} 占位——这些逻辑只读 Spec，不碰宿主窗口对象。

import "testing"

func TestNormalizeAuxWindowInputs(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"workspace", "workspace", "workspace"},
		{"workspace 带空格", " workspace ", "workspace"},
		{"global", "global", "global"},
		{"未知回落 global", "float", "global"},
		{"空回落 global", "", "global"},
	}
	for _, c := range cases {
		if got := NormalizeMemoScope(c.in); got != c.want {
			t.Errorf("%s: NormalizeMemoScope(%q) = %q, want %q", c.name, c.in, got, c.want)
		}
	}
	kinds := []struct {
		in, want string
	}{
		{"session", "session"},
		{"group", "group"},
		{" Group ", "group"},
		{"其他", "session"},
		{"", "session"},
	}
	for _, c := range kinds {
		if got := NormalizeSessionKind(c.in); got != c.want {
			t.Errorf("NormalizeSessionKind(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestFindAuxWindows(t *testing.T) {
	reg := New[struct{}]()
	cleanup := func() {
		for _, st := range reg.List() {
			reg.Remove(st.Name())
		}
	}
	defer cleanup()

	// 注册表为空：三类查找都落空
	if reg.FindMemo("workspace", "D:/ws") != nil {
		t.Fatal("空注册表不该找到便签窗")
	}
	if reg.FindMonitor("s1") != nil {
		t.Fatal("空注册表不该找到监控窗")
	}
	if reg.FindDiff("a", "b") != nil {
		t.Fatal("空注册表不该找到对比窗")
	}

	reg.Add(Spec{Name: "memo", Mode: ModeMemo, MemoScope: "workspace", Workspace: "D:/ws"})
	reg.Add(Spec{Name: "monitor", Mode: ModeMonitor, SessionID: "s1", SessionKind: "session"})
	reg.Add(Spec{Name: "diff", Mode: ModeDiff, DiffLeft: "a", DiffRight: "b"})
	// 干扰项：主窗口 + 其他形态，不该被误命中
	reg.Add(Spec{Name: "main", Mode: ModeMain, Workspace: "D:/ws"})

	if st := reg.FindMemo("workspace", "D:/ws"); st == nil || st.Name() != "memo" {
		t.Fatalf("FindMemo 命中错误：%v", st)
	}
	if st := reg.FindMemo("workspace", "D:/other"); st != nil {
		t.Fatalf("不同工作区不该命中便签窗：%v", st)
	}
	if st := reg.FindMemo("global", ""); st != nil {
		t.Fatalf("不同作用域不该命中便签窗：%v", st)
	}
	if st := reg.FindMonitor(" s1 "); st == nil || st.Name() != "monitor" {
		t.Fatalf("FindMonitor 应容忍空白（实际裁剪）：%v", st)
	}
	if st := reg.FindMonitor("s2"); st != nil {
		t.Fatalf("不同会话不该命中监控窗：%v", st)
	}
	if st := reg.FindDiff("a", "b"); st == nil || st.Name() != "diff" {
		t.Fatalf("FindDiff 命中错误：%v", st)
	}
	if st := reg.FindDiff("b", "a"); st != nil {
		t.Fatalf("路径对调不该命中同一对比窗：%v", st)
	}
}

func TestFindLightAndPreviewWindows(t *testing.T) {
	reg := New[struct{}]()
	cleanup := func() {
		for _, st := range reg.List() {
			reg.Remove(st.Name())
		}
	}
	defer cleanup()

	if reg.FindLight("D:/a.md") != nil {
		t.Fatal("空注册表不该找到轻量查看窗")
	}
	if reg.FindPreview("D:/a.md") != nil {
		t.Fatal("空注册表不该找到预览窗")
	}

	reg.Add(Spec{Name: "light", Mode: ModeLight, LightPath: "D:/a.md"})
	reg.Add(Spec{Name: "preview", Mode: ModePreview, PreviewPath: "D:/a.md", Origin: "main"})
	reg.Add(Spec{Name: "main", Mode: ModeMain, Workspace: "D:/ws"})

	if st := reg.FindLight(" D:/a.md "); st == nil || st.Name() != "light" {
		t.Fatalf("FindLight 应容忍空白（实际裁剪）：%v", st)
	}
	if st := reg.FindLight("D:/b.md"); st != nil {
		t.Fatalf("不同文件不该命中轻量查看窗：%v", st)
	}
	if st := reg.FindPreview("D:/a.md"); st == nil || st.Name() != "preview" {
		t.Fatalf("FindPreview 命中错误：%v", st)
	}
	if st := reg.FindPreview("D:/b.html"); st != nil {
		t.Fatalf("不同源文件不该命中预览窗：%v", st)
	}
}

// TestRegistryBasics 覆盖注册表本身：命名策略、主窗选择、计数与聚合标记。
func TestRegistryBasics(t *testing.T) {
	reg := New[struct{}]()
	if got := reg.NextName(ModeMain); got != "main" {
		t.Fatalf("首个主窗口名 = %q，want main", got)
	}
	first := reg.Add(Spec{Name: "main", Mode: ModeMain})
	if got := reg.NextName(ModeMain); got != "main-2" {
		t.Fatalf("第二个主窗口名 = %q，want main-2", got)
	}
	reg.Add(Spec{Name: "main-2", Mode: ModeMain})
	if got := reg.CountMain(); got != 2 {
		t.Fatalf("CountMain = %d，want 2", got)
	}
	if got := reg.CountMode(ModeFloat); got != 0 {
		t.Fatalf("CountMode(float) = %d，want 0", got)
	}
	if got := reg.Count(); got != 2 {
		t.Fatalf("Count = %d，want 2", got)
	}
	// main 优先于名字序更早的窗口
	if p := reg.Primary(); p != first {
		t.Fatalf("Primary 应返回 main，实际 %v", p)
	}
	if reg.AnyDirty() || reg.AnyAIRunning() {
		t.Fatal("新窗口不该带脏标记或 AI 回合标记")
	}
	first.SetDirty(true)
	if !reg.AnyDirty() {
		t.Fatal("AnyDirty 应汇总到窗口级标记")
	}
	reg.Remove("main")
	if got := reg.CountMain(); got != 1 {
		t.Fatalf("移除后 CountMain = %d，want 1", got)
	}
	if p := reg.Primary(); p == nil || p.Name() != "main-2" {
		t.Fatalf("main 移除后 Primary 应回落到 main-2，实际 %v", p)
	}
}

// TestRegistryCaptureOverlays 覆盖截图遮罩的命名与「排除式计数」：每块显示器一扇，
// 首扇占固定名；关窗判定要把它们排除在外。
func TestRegistryCaptureOverlays(t *testing.T) {
	reg := New[struct{}]()
	if got := reg.NextName(ModeCapture); got != "capture" {
		t.Fatalf("首扇遮罩名 = %q，want capture", got)
	}
	reg.Add(Spec{Name: "capture", Mode: ModeCapture})
	if got := reg.NextName(ModeCapture); got != "capture-2" {
		t.Fatalf("第二扇遮罩名 = %q，want capture-2", got)
	}
	reg.Add(Spec{Name: "capture-2", Mode: ModeCapture})
	reg.Add(Spec{Name: "float", Mode: ModeFloat})
	if got := reg.Count(); got != 3 {
		t.Fatalf("Count = %d，want 3", got)
	}
	if got := reg.CountExcept(ModeCapture); got != 1 {
		t.Fatalf("CountExcept(capture) = %d，want 1（只剩浮窗）", got)
	}
	if got := reg.CountExcept(); got != 3 {
		t.Fatalf("CountExcept() 应与 Count 相同，实际 %d", got)
	}
	if got := reg.CountExcept(ModeCapture, ModeFloat); got != 0 {
		t.Fatalf("CountExcept(capture, float) = %d，want 0", got)
	}
}

// TestRegistryPinWindows 覆盖贴图的命名：数量不定，首扇占固定名。贴图是用户看得见的真窗口，
// 关窗判定不排除它（只剩贴图时关掉最后一扇照样走应用级收尾）。
func TestRegistryPinWindows(t *testing.T) {
	reg := New[struct{}]()
	if got := reg.NextName(ModePin); got != "pin" {
		t.Fatalf("首扇贴图名 = %q，want pin", got)
	}
	reg.Add(Spec{Name: "pin", Mode: ModePin, PinImage: "pinabc"})
	reg.Add(Spec{Name: "capture", Mode: ModeCapture})
	if got := reg.NextName(ModePin); got != "pin-2" {
		t.Fatalf("第二扇贴图名 = %q，want pin-2", got)
	}
	reg.Add(Spec{Name: "pin-2", Mode: ModePin})
	if got := reg.CountExcept(ModeCapture); got != 2 {
		t.Fatalf("CountExcept(capture) = %d，want 2（两扇贴图都算）", got)
	}
	if got := reg.CountMode(ModePin); got != 2 {
		t.Fatalf("CountMode(pin) = %d，want 2", got)
	}
}

// TestRegistryOcrWindows 覆盖截图文字识别结果窗的命名：一次识别一扇，首扇占固定名；它是用户要读、
// 要复制走的普通窗口，关窗判定不排除它。
func TestRegistryOcrWindows(t *testing.T) {
	reg := New[struct{}]()
	if got := reg.NextName(ModeOcr); got != "ocr" {
		t.Fatalf("首扇结果窗名 = %q，want ocr", got)
	}
	reg.Add(Spec{Name: "ocr", Mode: ModeOcr, OcrToken: "ocrabc"})
	reg.Add(Spec{Name: "pin", Mode: ModePin})
	if got := reg.NextName(ModeOcr); got != "ocr-2" {
		t.Fatalf("第二扇结果窗名 = %q，want ocr-2", got)
	}
	reg.Add(Spec{Name: "ocr-2", Mode: ModeOcr})
	if got := reg.CountExcept(ModeCapture); got != 3 {
		t.Fatalf("CountExcept(capture) = %d，want 3（结果窗与贴图都算）", got)
	}
	if got := reg.CountMode(ModeOcr); got != 2 {
		t.Fatalf("CountMode(ocr) = %d，want 2", got)
	}
}

func TestFindByWorkspace(t *testing.T) {
	reg := New[struct{}]()
	ws := `D:\Work\Repo`
	main := reg.Add(Spec{Name: "main", Mode: ModeMain})
	main.SetWorkspace(ws)
	// 辅助窗开着同一工作区，也不能被当成复用目标
	reg.Add(Spec{Name: "memo", Mode: ModeMemo, Workspace: ws})

	if st := reg.FindByWorkspace(`d:/work/repo/`, ""); st != main {
		t.Fatalf("路径归一后应命中主窗口，实际 %v", st)
	}
	if st := reg.FindByWorkspace(ws, "main"); st != nil {
		t.Fatalf("exclude 生效时不该命中调用方窗口自己，实际 %v", st)
	}
	if st := reg.FindByWorkspace("", ""); st != nil {
		t.Fatalf("空工作区不该命中任何窗口，实际 %v", st)
	}
}

// TestSetWorkspaceSeq 换手瞬间的旧登记不能覆盖新值：序号单调递增才生效。
func TestSetWorkspaceSeq(t *testing.T) {
	st := New[struct{}]().Add(Spec{Name: "main", Mode: ModeMain})

	if !st.SetWorkspaceSeq(`D:\a`, 1) {
		t.Fatal("首个序号应被接受")
	}
	if got := st.Workspace(); got != `D:\a` {
		t.Fatalf("Workspace = %q，want D:\\a", got)
	}
	// 旧序号（含相等）丢弃
	if st.SetWorkspaceSeq(`D:\stale`, 1) {
		t.Fatal("相同序号应被丢弃")
	}
	if !st.SetWorkspaceSeq(`D:\stale`, 0) {
		t.Fatal("seq=0 是旧前端语义，应无条件接受")
	}
	if got := st.Workspace(); got != `D:\stale` {
		t.Fatalf("seq=0 应直接写入，实际 %q", got)
	}
	// seq=0 不推进 lastSeq：随后更大的序号仍生效
	if !st.SetWorkspaceSeq(`D:\b`, 2) {
		t.Fatal("更大的序号应被接受")
	}
	if st.SetWorkspaceSeq(`D:\stale2`, 1) {
		t.Fatal("小于已记录值的序号应被丢弃")
	}
	if got := st.Workspace(); got != `D:\b` {
		t.Fatalf("旧序号不该覆盖新值，实际 %q", got)
	}
	// 关闭工作区（空串）也走同一条序号校验
	if !st.SetWorkspaceSeq("", 3) {
		t.Fatal("更大序号的清空请求应被接受")
	}
	if got := st.Workspace(); got != "" {
		t.Fatalf("清空后 Workspace = %q", got)
	}
}

func TestPathKey(t *testing.T) {
	cases := []struct{ in, want string }{
		{`D:\Work\Repo`, "d:/work/repo"},
		{"D:/Work/Repo/", "d:/work/repo"},
		{"d:/work/repo", "d:/work/repo"},
		{"", ""},
		{`C:\`, "c:"},
	}
	for _, c := range cases {
		if got := PathKey(c.in); got != c.want {
			t.Errorf("PathKey(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
