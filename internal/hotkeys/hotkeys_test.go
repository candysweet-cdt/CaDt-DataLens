package hotkeys

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

type fakeSystem struct {
	mu         sync.Mutex
	registered map[string]func()
	fail       map[string]error
	saveErr    error
	load       Settings
	saves      int
	changed    int
}

func newFakeSystem() *fakeSystem {
	return &fakeSystem{registered: map[string]func(){}, fail: map[string]error{}, load: Settings{Enabled: true}}
}

func (f *fakeSystem) register(accel string, fn func()) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.fail[accel]; err != nil {
		return err
	}
	if _, exists := f.registered[accel]; exists {
		return errors.New("already registered")
	}
	f.registered[accel] = fn
	return nil
}

func (f *fakeSystem) unregister(accel string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.registered, accel)
	return nil
}

func (f *fakeSystem) isRegistered(accel string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.registered[accel]
	return ok
}

func (f *fakeSystem) deps(handlers map[string]func()) Deps {
	if handlers == nil {
		handlers = map[string]func(){}
		for _, a := range AllActions() {
			handlers[a.ID] = func() {}
		}
	}
	return Deps{
		Logf:      func(string, string, ...any) {},
		Supported: func() bool { return true },
		Load:      func() Settings { return cloneSettings(f.load) },
		Save: func(s Settings) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.saveErr != nil {
				return f.saveErr
			}
			f.load = cloneSettings(s)
			f.saves++
			return nil
		},
		Register:     f.register,
		Unregister:   f.unregister,
		IsRegistered: f.isRegistered,
		Handlers:     handlers,
		OnChange: func(*HotkeyView) {
			f.mu.Lock()
			f.changed++
			f.mu.Unlock()
		},
	}
}

func TestActionTableAndResolution(t *testing.T) {
	seen := map[string]bool{}
	for _, a := range AllActions() {
		if a.ID == "" || a.Label == "" || a.DefaultAccel == "" {
			t.Fatalf("动作定义不完整：%+v", a)
		}
		if seen[a.ID] {
			t.Fatalf("动作 id 重复：%s", a.ID)
		}
		seen[a.ID] = true
		if NormalizeAccel(a.DefaultAccel) != a.DefaultAccel {
			t.Fatalf("默认键 %q 不是归一形态", a.DefaultAccel)
		}
	}
	settings := Settings{Enabled: true, Bindings: map[string]string{
		ActionAIFloat:    " alt + ctrl + q ",
		ActionTerminal:   "",             // 用户清除
		ActionDebug:      "nonsense",     // 坏值回落默认
		ActionMainWindow: "ctrl+alt+del", // Del 不在键位词表里
	}}
	if got := Binding(settings, ActionAIFloat); got != "Ctrl+Alt+Q" {
		t.Fatalf("覆盖键归一失败：%q", got)
	}
	if got := Binding(settings, ActionTerminal); got != "" {
		t.Fatalf("显式空串应表示清除，得到 %q", got)
	}
	if got := Binding(settings, ActionDebug); got != DefaultAccel(ActionDebug) {
		t.Fatalf("非法值应回落默认键，得到 %q", got)
	}
	if got := Binding(settings, ActionMainWindow); got != DefaultAccel(ActionMainWindow) {
		t.Fatalf("非法值应回落默认键，得到 %q", got)
	}
	if got := Binding(settings, ActionCapture); got != DefaultAccel(ActionCapture) {
		t.Fatalf("缺省动作应使用默认键，得到 %q", got)
	}
	if got := Binding(settings, "no-such"); got != "" {
		t.Fatalf("未知动作应返回空串，得到 %q", got)
	}
}

func TestStartupRegistersDefaultsAndHandlesTrigger(t *testing.T) {
	sys := newFakeSystem()
	triggered := 0
	handlers := map[string]func(){}
	for _, a := range AllActions() {
		handlers[a.ID] = func() {}
	}
	handlers[ActionAIFloat] = func() { triggered++ }
	svc, _ := New(sys.deps(handlers))
	svc.engine.Startup()

	view := svc.GetGlobalHotkeys()
	if !view.Enabled || !view.Supported {
		t.Fatalf("默认应为启用且支持：%+v", view)
	}
	if len(view.Items) != len(AllActions()) {
		t.Fatalf("条目数不对：%d", len(view.Items))
	}
	for _, item := range view.Items {
		if !item.Registered || item.Error != "" {
			t.Fatalf("默认项应已注册：%+v", item)
		}
		if item.Accel != item.DefaultAccel {
			t.Fatalf("默认键不对：%+v", item)
		}
	}
	fn := sys.registered[DefaultAccel(ActionAIFloat)]
	if fn == nil {
		t.Fatal("AI 浮窗默认键没有注册")
	}
	fn()
	if triggered != 1 {
		t.Fatalf("回调未触发：%d", triggered)
	}
}

func TestSetBindingApplyAndClearAndSwap(t *testing.T) {
	sys := newFakeSystem()
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()

	view, err := svc.SetGlobalHotkey(ActionCapture, "ctrl+shift+x")
	if err != nil {
		t.Fatal(err)
	}
	if sys.isRegistered(DefaultAccel(ActionCapture)) {
		t.Fatal("旧键应被注销")
	}
	if !sys.isRegistered("Ctrl+Shift+X") {
		t.Fatal("新键应被注册")
	}
	if itemByID(view, ActionCapture).Accel != "Ctrl+Shift+X" {
		t.Fatalf("视图未更新：%+v", itemByID(view, ActionCapture))
	}

	// 清除：保存空串、注销、视图 Accel 为空
	view, err = svc.SetGlobalHotkey(ActionCapture, "  ")
	if err != nil {
		t.Fatal(err)
	}
	if itemByID(view, ActionCapture).Accel != "" || sys.isRegistered("Ctrl+Shift+X") {
		t.Fatal("清除后不应再绑定")
	}
	if sys.load.Bindings[ActionCapture] != "" {
		t.Fatalf("清除应存显式空串：%+v", sys.load.Bindings)
	}

	// 设回默认值：不保留覆盖项（回到缺省）
	view, err = svc.SetGlobalHotkey(ActionCapture, DefaultAccel(ActionCapture))
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := sys.load.Bindings[ActionCapture]; exists {
		t.Fatalf("设回默认键不应保留覆盖项：%+v", sys.load.Bindings)
	}
	if !itemByID(view, ActionCapture).Registered {
		t.Fatal("设回默认键后应重新注册")
	}
}

func TestSetBindingRejectsInvalidAndDuplicate(t *testing.T) {
	sys := newFakeSystem()
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()

	for _, bad := range []string{"X", "Ctrl", "Ctrl+Alt+Del", "Ctrl+N+M"} {
		if _, err := svc.SetGlobalHotkey(ActionAIFloat, bad); err == nil {
			t.Errorf("%q 应被拒绝", bad)
		}
	}
	if _, err := svc.SetGlobalHotkey("nope", "Ctrl+Alt+Q"); err == nil {
		t.Fatal("未知动作应报错")
	}
	before := sys.saves
	if _, err := svc.SetGlobalHotkey(ActionAIFloat, DefaultAccel(ActionTerminal)); err == nil {
		t.Fatal("与其它动作重复应报错")
	}
	if sys.saves != before {
		t.Fatal("被拒绝的修改不应落盘")
	}
	view := svc.GetGlobalHotkeys()
	if itemByID(view, ActionAIFloat).Accel != DefaultAccel(ActionAIFloat) {
		t.Fatalf("被拒绝后应保持原键：%+v", itemByID(view, ActionAIFloat))
	}
}

func TestRegisterFailureAndRecovery(t *testing.T) {
	sys := newFakeSystem()
	sys.fail[DefaultAccel(ActionAIFloat)] = errors.New("the shortcut is already registered")
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()

	view := svc.GetGlobalHotkeys()
	ai := itemByID(view, ActionAIFloat)
	if ai.Registered || ai.Error == "" || !strings.Contains(ai.Error, "占用") {
		t.Fatalf("占用项应标出错误：%+v", ai)
	}
	if !itemByID(view, ActionCapture).Registered {
		t.Fatal("其它键应正常注册")
	}
	// 换一个未被占用的键：错误清除并注册成功
	view, err := svc.SetGlobalHotkey(ActionAIFloat, "Ctrl+Alt+Q")
	if err != nil {
		t.Fatal(err)
	}
	ai = itemByID(view, ActionAIFloat)
	if !ai.Registered || ai.Error != "" || ai.Accel != "Ctrl+Alt+Q" {
		t.Fatalf("换键后应恢复：%+v", ai)
	}
}

func TestSetEnabledUnregistersAndRestores(t *testing.T) {
	sys := newFakeSystem()
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()

	view, err := svc.SetGlobalHotkeysEnabled(false)
	if err != nil {
		t.Fatal(err)
	}
	if view.Enabled {
		t.Fatal("总开关应关闭")
	}
	if len(sys.registered) != 0 {
		t.Fatalf("关闭后不应保留注册：%+v", sys.registered)
	}
	for _, item := range view.Items {
		if item.Registered || item.Error != "" {
			t.Fatalf("关闭后不应显示注册 / 错误：%+v", item)
		}
	}
	view, err = svc.SetGlobalHotkeysEnabled(true)
	if err != nil {
		t.Fatal(err)
	}
	if !view.Enabled || len(sys.registered) != len(AllActions()) {
		t.Fatalf("重新启用应恢复全部注册：%+v / %d", view, len(sys.registered))
	}
}

func TestResetRestoresDefaultsAndEnabled(t *testing.T) {
	sys := newFakeSystem()
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()
	if _, err := svc.SetGlobalHotkey(ActionAIFloat, "Ctrl+Alt+Q"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetGlobalHotkey(ActionCapture, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetGlobalHotkeysEnabled(false); err != nil {
		t.Fatal(err)
	}
	view, err := svc.ResetGlobalHotkeys()
	if err != nil {
		t.Fatal(err)
	}
	if !view.Enabled {
		t.Fatal("恢复默认应重新启用")
	}
	for _, item := range view.Items {
		if item.Accel != item.DefaultAccel || !item.Registered {
			t.Fatalf("恢复默认后条目不对：%+v", item)
		}
	}
}

func TestVerifyFindsPendingFailures(t *testing.T) {
	sys := newFakeSystem()
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()
	// 模拟 Wails 启动早期：Register 只排队，flush 时被别的程序占用而从登记表移除。
	sys.mu.Lock()
	delete(sys.registered, DefaultAccel(ActionTerminal))
	sys.mu.Unlock()

	failed := svc.engine.Verify()
	if len(failed) != 1 || failed[0].ID != ActionTerminal {
		t.Fatalf("应发现终端热键未注册：%+v", failed)
	}
	item := itemByID(svc.GetGlobalHotkeys(), ActionTerminal)
	if item.Registered || item.Error == "" {
		t.Fatalf("Verify 后视图应标出错误：%+v", item)
	}
}

func TestSaveFailureKeepsPreviousState(t *testing.T) {
	sys := newFakeSystem()
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()
	sys.saveErr = errors.New("disk full")
	if _, err := svc.SetGlobalHotkey(ActionAIFloat, "Ctrl+Alt+Q"); err == nil {
		t.Fatal("保存失败应返回错误")
	}
	if !sys.isRegistered(DefaultAccel(ActionAIFloat)) {
		t.Fatal("保存失败不应改变已注册状态")
	}
	if itemByID(svc.GetGlobalHotkeys(), ActionAIFloat).Accel != DefaultAccel(ActionAIFloat) {
		t.Fatal("保存失败不应改变视图")
	}
}

func TestUnsupportedPlatformSkipsRegistration(t *testing.T) {
	sys := newFakeSystem()
	deps := sys.deps(nil)
	deps.Supported = func() bool { return false }
	svc, _ := New(deps)
	svc.engine.Startup()
	view := svc.GetGlobalHotkeys()
	if view.Supported || len(sys.registered) != 0 {
		t.Fatalf("不支持平台不应注册：%+v / %d", view, len(sys.registered))
	}
	for _, item := range view.Items {
		if item.Registered || item.Error != "" {
			t.Fatalf("不支持平台不应报错：%+v", item)
		}
	}
	if failed := svc.engine.Verify(); len(failed) != 0 {
		t.Fatalf("不支持平台 Verify 应无失败：%+v", failed)
	}
}

// ActionAvailable：平台不支持的动作不注册、视图标出不可用、不占键、设键被拒。
func TestActionAvailableGatesRegistrationAndView(t *testing.T) {
	sys := newFakeSystem()
	deps := sys.deps(nil)
	deps.ActionAvailable = func(id string) bool { return id != ActionCapture }
	svc, _ := New(deps)
	svc.engine.Startup()

	if sys.isRegistered(DefaultAccel(ActionCapture)) {
		t.Fatal("平台不支持的动作不应注册")
	}
	if len(sys.registered) != len(AllActions())-1 {
		t.Fatalf("只应注册可用动作：%d", len(sys.registered))
	}
	view := svc.GetGlobalHotkeys()
	capture := itemByID(view, ActionCapture)
	if capture.Accel != "" || capture.Registered || !strings.Contains(capture.Error, "不支持") {
		t.Fatalf("不支持的动作视图不对：%+v", capture)
	}
	if failed := svc.engine.Verify(); len(failed) != 0 {
		t.Fatalf("不支持的动作不应算 Verify 失败：%+v", failed)
	}
	// 不支持的动作不占键：其它动作可以设成它的默认键。
	view, err := svc.SetGlobalHotkey(ActionAIFloat, DefaultAccel(ActionCapture))
	if err != nil {
		t.Fatalf("不支持的动作的默认键不应占用：%v", err)
	}
	if itemByID(view, ActionAIFloat).Accel != DefaultAccel(ActionCapture) {
		t.Fatalf("换键未生效：%+v", itemByID(view, ActionAIFloat))
	}
	// 给不支持的动作设键应被拒绝（不落盘）。
	saves := sys.saves
	if _, err := svc.SetGlobalHotkey(ActionCapture, "Ctrl+Shift+X"); err == nil {
		t.Fatal("不支持的动作设键应报错")
	}
	if sys.saves != saves {
		t.Fatal("被拒绝的设键不应落盘")
	}
}

func TestNewPanicsOnMissingDeps(t *testing.T) {
	sys := newFakeSystem()
	deps := sys.deps(nil)
	deps.Handlers = map[string]func(){}
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("缺少动作回调应 panic")
			}
		}()
		_, _ = New(deps)
	}()
}

func TestStartupMarksLegacyDuplicateAsConflict(t *testing.T) {
	sys := newFakeSystem()
	sys.load = Settings{Enabled: true, Bindings: map[string]string{
		ActionAIFloat: DefaultAccel(ActionTerminal),
	}}
	svc, _ := New(sys.deps(nil))
	svc.engine.Startup()
	view := svc.GetGlobalHotkeys()
	if ai := itemByID(view, ActionAIFloat); !ai.Registered || ai.Error != "" {
		t.Fatalf("先出现的动作应占用该键：%+v", ai)
	}
	term := itemByID(view, ActionTerminal)
	if term.Registered || !strings.Contains(term.Error, "重复") {
		t.Fatalf("后出现的重复项应标冲突：%+v", term)
	}
	if len(sys.registered) != len(AllActions())-1 {
		t.Fatalf("冲突项不应注册：%d", len(sys.registered))
	}
}

func TestGlobalHotkeysConfigParity(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "appconfig", "appconfig.go"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte(`GlobalHotkeys *GlobalHotkeys `+"`"+`json:"globalHotkeys,omitempty"`+"`")) {
		t.Error("appconfig.Config 缺 GlobalHotkeys 字段或 json tag 不是 globalHotkeys")
	}
	start := bytes.Index(raw, []byte("type GlobalHotkeys struct"))
	if start < 0 {
		t.Fatal("appconfig.go 里找不到 type GlobalHotkeys struct")
	}
	body := raw[start:]
	if end := bytes.Index(body, []byte("\n}")); end >= 0 {
		body = body[:end]
	}
	for _, tag := range []string{`json:"enabled,omitempty"`, `json:"bindings,omitempty"`} {
		if !bytes.Contains(body, []byte(tag)) {
			t.Errorf("appconfig.GlobalHotkeys 缺 json tag %s", tag)
		}
	}
}

func itemByID(view *HotkeyView, id string) HotkeyItem {
	for _, item := range view.Items {
		if item.ID == id {
			return item
		}
	}
	return HotkeyItem{}
}
