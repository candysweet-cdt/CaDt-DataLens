package windowreg

import (
	"context"
	"reflect"
	"testing"

	"datalens/internal/launchargs"
	"datalens/internal/windowgeom"
)

func TestLoginTrayNeverUsesProcessCwd(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := New[int]()
	reg.Add(Spec{Name: "main", Mode: ModeMain, StartHidden: true})
	b := NewStartupBindings(reg, func(r *Registry[int], _ context.Context) *State[int] { return r.Get("main") })
	if out := b.GetStartupTargets(nil); out == nil || len(out) != 0 {
		t.Fatalf("tray returned cwd %v", out)
	}
}

func TestStartupEmptyAndCwd(t *testing.T) {
	reg := New[int]()
	b := NewStartupBindings(reg, func(reg *Registry[int], _ context.Context) *State[int] { return reg.Get("main") })
	if got := b.GetStartupTargets(nil); got == nil || len(got) != 0 {
		t.Fatalf("no window: targets=%#v", got)
	}
	if got := b.GetStartupFiles(nil); got == nil || len(got) != 0 {
		t.Fatalf("no window: files=%#v", got)
	}
	if b.GetWindowHarness(nil) || b.ConsumeStartupSettings(nil) != "" || b.GetStartupMemoLocator(nil) != "" || b.GetStartupAISession(nil) != "" {
		t.Fatal("missing window inherited startup values")
	}
	reg.Add(Spec{Name: "main", Mode: ModeMain})
	wd := t.TempDir()
	t.Chdir(wd)
	if got := b.GetStartupTargets(nil); len(got) != 1 || got[0].Path != wd {
		t.Fatalf("cwd target=%#v want %q", got, wd)
	}
	if got := b.GetStartupFiles(nil); got == nil || len(got) != 0 {
		t.Fatalf("cwd leaked into files: %#v", got)
	}
}

func TestStartupSessionAndOnce(t *testing.T) {
	reg := New[int]()
	b := NewStartupBindings(reg, func(reg *Registry[int], _ context.Context) *State[int] { return reg.Get("main") })
	targets := []launchargs.OpenTarget{{Path: "file-a", Line: 9, Column: 2}, {Path: "file-b"}}
	reg.Add(Spec{Name: "main", Mode: ModeMain, Harness: true, SessionID: "s1", MemoLocator: "m1", SettingsPane: "models", Targets: targets})
	if !b.GetWindowHarness(nil) || b.GetStartupAISession(nil) != "s1" || b.GetStartupMemoLocator(nil) != "m1" {
		t.Fatal("missing session fields")
	}
	if got := b.GetStartupTargets(nil); !reflect.DeepEqual(got, targets) {
		t.Fatalf("targets=%#v", got)
	}
	if got := b.GetStartupFiles(nil); !reflect.DeepEqual(got, []string{"file-a", "file-b"}) {
		t.Fatalf("files=%#v", got)
	}
	out := make(chan string, 16)
	for range cap(out) {
		go func() { out <- b.ConsumeStartupSettings(nil) }()
	}
	consumed := 0
	for range cap(out) {
		switch got := <-out; got {
		case "models":
			consumed++
		case "":
		default:
			t.Fatalf("settings=%q", got)
		}
	}
	if consumed != 1 {
		t.Fatalf("settings consumed %d times", consumed)
	}
	reg.Remove("main")
	if b.GetStartupAISession(nil) != "" {
		t.Fatal("removed window still returned its session")
	}
}

func TestStartupAuxModes(t *testing.T) {
	reg := New[int]()
	b := NewStartupBindings(reg, func(reg *Registry[int], _ context.Context) *State[int] { return reg.Get("sample") })
	accessors := map[Mode]func(context.Context) map[string]string{
		ModeLight: b.GetStartupLight, ModePreview: b.GetStartupPreview,
		ModeMemo: b.GetStartupMemo, ModeMonitor: b.GetStartupMonitorSession, ModeDiff: b.GetStartupDiff,
	}
	expected := map[Mode]map[string]string{
		ModeLight:   {"path": "book"},
		ModePreview: {"path": "page", "origin": "source"},
		ModeMemo:    {"scope": "workspace", "workspace": "current"},
		ModeMonitor: {"sessionId": "session", "kind": "group", "workspace": "current", "origin": "source"},
		ModeDiff:    {"left": "a", "right": "b"},
	}
	for _, mode := range []Mode{ModeMain, ModeFloat, ModeDebug, ModeTerminal, ModeMemo, ModeMonitor, ModeDiff, ModeLight, ModePreview, "future"} {
		t.Run(string(mode), func(t *testing.T) {
			st := reg.Add(Spec{Name: "sample", Mode: mode, TermID: "term", Origin: "source", Workspace: "initial", MemoScope: "workspace", SessionID: "session", SessionKind: "group", LightPath: "book", PreviewPath: "page", DiffLeft: "a", DiffRight: "b"})
			defer reg.Remove("sample")
			st.SetWorkspace("current")
			kind := ""
			if expected[mode] != nil {
				kind = string(mode)
			}
			if got := b.GetAuxWindowKind(nil); got != kind {
				t.Errorf("kind=%q want %q", got, kind)
			}
			if b.IsTerminalWindow(nil) != (mode == ModeTerminal) || b.IsAIFloatWindow(nil) != (mode == ModeFloat) || b.IsDebugConsoleWindow(nil) != (mode == ModeDebug) {
				t.Error("wrong window classification")
			}
			term := ""
			if mode == ModeTerminal {
				term = "term"
			}
			if got := b.GetStartupTermID(nil); got != term {
				t.Errorf("term=%q", got)
			}
			for target, fn := range accessors {
				var want map[string]string
				if target == mode {
					want = expected[mode]
				}
				if got := fn(nil); !reflect.DeepEqual(got, want) {
					t.Errorf("accessor %s=%#v want %#v", target, got, want)
				}
			}
		})
	}
}

func TestTrayMaximiseOnlyOnFirstReveal(t *testing.T) {
	r := New[int]()
	s := r.Add(Spec{Name: "main", Mode: ModeMain, StartHidden: true})
	s.SetInitialGeometry(windowgeom.Rect{Maximised: true}, true)
	s.TakeInitialGeometry()
	s.MarkShownOnce()
	if !s.TakeTrayMaximise() || s.TakeTrayMaximise() {
		t.Fatal("saved maximisation must survive background navigation and apply only once")
	}
}

func TestMemoPluginExportStartupIntentRequiresExactEditorAndIsSingleUse(t *testing.T) {
	reg := New[uintptr]()
	main := reg.Add(Spec{Name: "main", Mode: ModeMain, MemoLocator: "cadt-memo://global/item/ordinary"})
	other := reg.Add(Spec{Name: "other", Mode: ModeMain})
	caller := ""
	binding := NewStartupBindings(reg, func(_ *Registry[uintptr], _ context.Context) *State[uintptr] { return main },
		func(_ *Registry[uintptr], _ context.Context) *State[uintptr] { return reg.Get(caller) })
	queued := "@memo-plugin-export:{\"scope\":\"global\"}"
	main.QueueMemoPluginExportLocator(queued)
	if got := binding.GetStartupMemoLocator(context.Background()); got == queued {
		t.Fatal("unknown caller consumed a queued request via ordinary fallback")
	}
	caller = other.Name()
	if got := binding.GetStartupMemoLocator(context.Background()); got == queued {
		t.Fatal("another editor consumed the intended editor's request")
	}
	caller = main.Name()
	if got := binding.GetStartupMemoLocator(context.Background()); got != queued {
		t.Fatalf("editor boot did not consume queued request: %q", got)
	}
	if got := binding.GetStartupMemoLocator(context.Background()); got != "cadt-memo://global/item/ordinary" {
		t.Fatalf("queued request replayed or ordinary locator overwritten: %q", got)
	}
}
