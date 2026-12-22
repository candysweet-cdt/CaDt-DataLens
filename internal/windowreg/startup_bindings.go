package windowreg

import (
	"context"
	"strconv"

	"datalens/internal/launchargs"
)

// StartupBindings 仅暴露前端的启动查询，不提升 Registry 或 State 的其他方法。
// 每次调用都重新定位窗口；不能在建窗时缓存 Spec（工作区会变，设置页只能消费一次）。
type StartupBindings struct {
	snapshot          func(context.Context) (Spec, bool)
	consumeSettings   func(context.Context) string
	consumeMemoExport func(context.Context) string
}

// NewStartupBindings 的调用者识别及主窗回退由宿主统一决定。
// 读快照与原子消费分开，避免两个并发调用都取得同一设置页。
func NewStartupBindings[W any](reg *Registry[W], resolve func(*Registry[W], context.Context) *State[W], exact ...func(*Registry[W], context.Context) *State[W]) *StartupBindings {
	if reg == nil || resolve == nil {
		panic("windowreg: missing startup registry or caller resolver")
	}
	return &StartupBindings{
		snapshot: func(ctx context.Context) (Spec, bool) {
			if st := resolve(reg, ctx); st != nil {
				return st.Startup(), true
			}
			return Spec{}, false
		},
		consumeMemoExport: func(ctx context.Context) string {
			// The ordinary startup resolver can fall back to the main window.
			// A delayed cross-window navigation may be consumed only by its exact WebView.
			if len(exact) == 1 {
				if st := exact[0](reg, ctx); st != nil {
					return st.takeMemoPluginExportLocator()
				}
			}
			return ""
		},
		consumeSettings: func(ctx context.Context) string {
			if st := resolve(reg, ctx); st != nil {
				return st.TakeSettingsPane()
			}
			return ""
		},
	}
}

func (b *StartupBindings) ConsumeStartupSettings(ctx context.Context) string {
	return b.consumeSettings(ctx)
}

func (b *StartupBindings) GetStartupAISession(ctx context.Context) string {
	spec, _ := b.snapshot(ctx)
	return spec.SessionID
}

func (b *StartupBindings) GetStartupMemoLocator(ctx context.Context) string {
	if b.consumeMemoExport != nil {
		if locator := b.consumeMemoExport(ctx); locator != "" {
			return locator
		}
	}
	spec, _ := b.snapshot(ctx)
	return spec.MemoLocator
}

func (b *StartupBindings) GetWindowHarness(ctx context.Context) bool {
	spec, _ := b.snapshot(ctx)
	return spec.Harness
}

// GetStartupTargets 只有已定位的窗口没有显式目标时才尝试当前目录。
func (b *StartupBindings) GetStartupTargets(ctx context.Context) []launchargs.OpenTarget {
	spec, ok := b.snapshot(ctx)
	if !ok || spec.StartHidden {
		return []launchargs.OpenTarget{}
	}
	if len(spec.Targets) == 0 {
		return launchargs.StartupCwdTarget()
	}
	return spec.Targets
}

// GetStartupFiles 是旧入口，只返回显式文件，空数组不能替换成 null。
func (b *StartupBindings) GetStartupFiles(ctx context.Context) []string {
	spec, _ := b.snapshot(ctx)
	paths := make([]string, 0, len(spec.Targets))
	for _, target := range spec.Targets {
		paths = append(paths, target.Path)
	}
	return paths
}

func (b *StartupBindings) IsTerminalWindow(ctx context.Context) bool {
	spec, _ := b.snapshot(ctx)
	return spec.Mode == ModeTerminal
}

func (b *StartupBindings) GetStartupTermID(ctx context.Context) string {
	spec, _ := b.snapshot(ctx)
	if spec.Mode != ModeTerminal {
		return ""
	}
	return spec.TermID
}

func (b *StartupBindings) IsAIFloatWindow(ctx context.Context) bool {
	spec, _ := b.snapshot(ctx)
	return spec.Mode == ModeFloat
}

func (b *StartupBindings) IsDebugConsoleWindow(ctx context.Context) bool {
	spec, _ := b.snapshot(ctx)
	return spec.Mode == ModeDebug
}

// GetAuxWindowKind 不包括终端、调试台和浮窗；它们各自有独立的启动分支。
func (b *StartupBindings) GetAuxWindowKind(ctx context.Context) string {
	spec, _ := b.snapshot(ctx)
	switch spec.Mode {
	case ModeMemo, ModeMonitor, ModeDiff, ModeLight, ModePreview, ModeSettings:
		return string(spec.Mode)
	}
	return ""
}

// GetSettingsWindowRoute never exposes another window's workspace to its caller.
func (b *StartupBindings) GetSettingsWindowRoute(ctx context.Context) map[string]string {
	spec, ok := b.snapshot(ctx)
	if !ok || spec.Mode != ModeSettings {
		return nil
	}
	return map[string]string{"workspace": spec.Workspace, "pane": spec.SettingsPane, "row": spec.SettingsRow, "generation": strconv.FormatUint(spec.SettingsGeneration, 10)}
}

func (b *StartupBindings) GetStartupLight(ctx context.Context) map[string]string {
	spec, _ := b.snapshot(ctx)
	if spec.Mode != ModeLight {
		return nil
	}
	return map[string]string{"path": spec.LightPath}
}

func (b *StartupBindings) GetStartupPreview(ctx context.Context) map[string]string {
	spec, _ := b.snapshot(ctx)
	if spec.Mode != ModePreview {
		return nil
	}
	return map[string]string{"path": spec.PreviewPath, "origin": spec.Origin}
}

func (b *StartupBindings) GetStartupMemo(ctx context.Context) map[string]string {
	spec, _ := b.snapshot(ctx)
	if spec.Mode != ModeMemo {
		return nil
	}
	return map[string]string{"scope": spec.MemoScope, "workspace": spec.Workspace}
}

func (b *StartupBindings) GetStartupMonitorSession(ctx context.Context) map[string]string {
	spec, _ := b.snapshot(ctx)
	if spec.Mode != ModeMonitor {
		return nil
	}
	return map[string]string{
		"sessionId": spec.SessionID,
		"kind":      spec.SessionKind,
		"workspace": spec.Workspace,
		"origin":    spec.Origin,
	}
}

func (b *StartupBindings) GetStartupDiff(ctx context.Context) map[string]string {
	spec, _ := b.snapshot(ctx)
	if spec.Mode != ModeDiff {
		return nil
	}
	return map[string]string{"left": spec.DiffLeft, "right": spec.DiffRight}
}
