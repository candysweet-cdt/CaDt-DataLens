package main

// app_wiring_test.go：宿主注入完整性守卫（清单在 app_wiring.go）。
//
// 两段式断言，对应两段注入时机：
//   1. TestAppWiringInitPhase —— 测试进程启动时 init 已跑过，直接查 initProbes；
//   2. TestAppWiringStartupPhase —— 显式调一次 wireEventHooks()（纯赋值、无副作用），
//      再查 startupProbes。
//
// 失败信息带钩子名与「漏了会怎样」，不用去翻 host.go 就能定位。

import (
	"strings"
	"testing"
)

func missingProbes(t *testing.T, probes []wiringProbe) []string {
	t.Helper()
	var missing []string
	for _, p := range probes {
		if p.ok == nil {
			t.Fatalf("探针 %s 没有判定函数（清单写坏了）", p.name)
		}
		if !p.ok() {
			missing = append(missing, p.name)
		}
	}
	return missing
}

func TestAppWiringInitPhase(t *testing.T) {
	if missing := missingProbes(t, initProbes); len(missing) > 0 {
		t.Fatalf("init 阶段漏注入 %d 个宿主钩子（这些钩子为 nil 时对应功能静默失效）：\n  %s\n在 host.go 的 init 里接上，或从 app_wiring.go 的 initProbes 删行（若已迁到构造函数 Deps）",
			len(missing), strings.Join(missing, "\n  "))
	}
}

func TestAppWiringStartupPhase(t *testing.T) {
	(&App{}).wireEventHooks()
	if missing := missingProbes(t, startupProbes); len(missing) > 0 {
		t.Fatalf("wireEventHooks 漏接线 %d 个事件出口（Emit 为 nil 时引擎静默丢事件）：\n  %s",
			len(missing), strings.Join(missing, "\n  "))
	}
}

// TestAppWiringCompositionPhase 断言 NewApp 的装配段（wireServiceHooks）真的接上了
// 需要 App 实例的钩子。NewApp 只构造对象、不启服，可以在测试里直接调。
func TestAppWiringCompositionPhase(t *testing.T) {
	NewApp()
	if missing := missingProbes(t, compositionProbes); len(missing) > 0 {
		t.Fatalf("NewApp 装配段漏接 %d 个钩子（闭包抓不到服务实例）：\n  %s",
			len(missing), strings.Join(missing, "\n  "))
	}
}

// TestAppWiringProbesUnique 防止清单里出现重复条目（复制粘贴时最容易犯），
// 也防止同一个钩子同时出现在 init 与 startup 两段里（说明接线时机没想清楚）。
func TestAppWiringProbesUnique(t *testing.T) {
	seen := map[string]string{}
	for phase, probes := range map[string][]wiringProbe{"init": initProbes, "composition": compositionProbes, "startup": startupProbes} {
		for _, p := range probes {
			if prev, ok := seen[p.name]; ok {
				t.Fatalf("%s 在 %s 与 %s 两段里重复登记", p.name, prev, phase)
			}
			seen[p.name] = phase
		}
	}
}
