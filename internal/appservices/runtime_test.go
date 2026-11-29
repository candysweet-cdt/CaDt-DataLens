package appservices

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// runtime/requires/ports 三原语的单测（2026-11-29）。全部走 indirection，不真起进程、
// 不依赖本机装没装 node。

func TestResolveServiceExecutablePrefersBundledRuntime(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, runtimeDirName), 0o755); err != nil {
		t.Fatal(err)
	}
	bundled := filepath.Join(dir, runtimeDirName, "node.exe")
	if err := os.WriteFile(bundled, []byte("fake"), 0o644); err != nil {
		t.Fatal(err)
	}

	got, err := resolveServiceExecutable(Spec{ID: "svc", Exe: "node", PluginDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if got != bundled {
		t.Fatalf("应优先用插件自带的 runtime：got %q want %q", got, bundled)
	}
}

func TestResolveServiceExecutableExplicitPathUntouched(t *testing.T) {
	explicit := filepath.Join(t.TempDir(), "custom", "server.js")
	got, err := resolveServiceExecutable(Spec{ID: "svc", Exe: explicit, PluginDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if got != explicit {
		t.Fatalf("显式路径应原样使用：got %q", got)
	}
}

func TestResolveServiceExecutableFallsBackToPath(t *testing.T) {
	old := lookPath
	defer func() { lookPath = old }()
	lookPath = func(name string) (string, error) { return "/usr/bin/" + name, nil }

	got, err := resolveServiceExecutable(Spec{ID: "svc", Exe: "python", PluginDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if got != "/usr/bin/python" {
		t.Fatalf("没有自带 runtime 时应走 PATH：got %q", got)
	}
}

func TestCheckRequirementsMissing(t *testing.T) {
	old := lookPath
	defer func() { lookPath = old }()
	lookPath = func(name string) (string, error) { return "", errors.New("not found") }

	err := checkRequirements([]Requirement{{Name: "node", MinVersion: "24.9"}}, t.TempDir())
	if err == nil {
		t.Fatal("依赖缺失应报错")
	}
	if errors.Is(err, errVersionTooLow) {
		t.Fatal("缺失不应被判成版本不足")
	}
}

func TestCheckRequirementsVersionTooLow(t *testing.T) {
	oldLook, oldProbe := lookPath, runVersionProbe
	defer func() { lookPath, runVersionProbe = oldLook, oldProbe }()
	lookPath = func(name string) (string, error) { return "/usr/bin/" + name, nil }
	runVersionProbe = func(path string) (string, error) { return "20.11.0", nil }
	resetVersionProbeCache()
	defer resetVersionProbeCache()

	err := checkRequirements([]Requirement{{Name: "node", MinVersion: "24.9"}}, t.TempDir())
	if !errors.Is(err, errVersionTooLow) {
		t.Fatalf("应判版本不足，实际：%v", err)
	}
	if !strings.Contains(err.Error(), "20.11.0") || !strings.Contains(err.Error(), "24.9") {
		t.Fatalf("错误文案应同时给出要求与实际版本：%v", err)
	}
}

func TestCheckRequirementsVersionOK(t *testing.T) {
	oldLook, oldProbe := lookPath, runVersionProbe
	defer func() { lookPath, runVersionProbe = oldLook, oldProbe }()
	lookPath = func(name string) (string, error) { return "/usr/bin/" + name, nil }
	runVersionProbe = func(path string) (string, error) { return "24.10.1", nil }
	resetVersionProbeCache()
	defer resetVersionProbeCache()

	if err := checkRequirements([]Requirement{{Name: "node", MinVersion: "24.9"}}, t.TempDir()); err != nil {
		t.Fatalf("24.10.1 应满足 >= 24.9：%v", err)
	}
}

func TestNormalizeRequirementsValidation(t *testing.T) {
	tests := []struct {
		name    string
		reqs    []Requirement
		wantErr bool
	}{
		{name: "合法", reqs: []Requirement{{Name: "node", MinVersion: "24.9"}}},
		{name: "空名字", reqs: []Requirement{{Name: "  "}}, wantErr: true},
		{name: "名字带路径分隔符", reqs: []Requirement{{Name: "../evil"}}, wantErr: true},
		{name: "版本号形状非法", reqs: []Requirement{{Name: "node", MinVersion: "--help"}}, wantErr: true},
		{name: "数量超上限", reqs: make([]Requirement, maxRequirements+1), wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			spec := Spec{ID: "svc", Exe: "x", Requires: tt.reqs}
			err := normalizeRequirements(spec.ID, &spec)
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestNormalizePortsValidation(t *testing.T) {
	tests := []struct {
		name    string
		spec    Spec
		wantErr bool
	}{
		{name: "合法", spec: Spec{ID: "svc", HealthURL: "http://127.0.0.1:{PORT}/health",
			Ports: []PortBinding{{Env: "PORT", Health: true}}}},
		{name: "环境变量名非法", spec: Spec{ID: "svc", Ports: []PortBinding{{Env: "1BAD"}}}, wantErr: true},
		{name: "health 无占位符", spec: Spec{ID: "svc", HealthURL: "http://127.0.0.1:3000/health",
			Ports: []PortBinding{{Env: "PORT", Health: true}}}, wantErr: true},
		{name: "两个 health", spec: Spec{ID: "svc", HealthURL: "http://x:{PORT}",
			Ports: []PortBinding{{Env: "A", Health: true}, {Env: "B", Health: true}}}, wantErr: true},
		{name: "数量超上限", spec: Spec{ID: "svc", Ports: make([]PortBinding, maxPortBindings+1)}, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := normalizePorts(tt.spec.ID, &tt.spec)
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}

func TestAllocatePortsInjectsEnvAndHealthPlaceholder(t *testing.T) {
	old := allocatePort
	defer func() { allocatePort = old }()
	next := 41000
	allocatePort = func() (int, error) {
		next++
		return next, nil
	}

	spec := Spec{
		ID:        "svc",
		HealthURL: "http://127.0.0.1:{PORT}/v1/models",
		Ports:     []PortBinding{{Env: "APP_PORT", Health: true}},
	}
	env, healthURL, err := allocatePorts(spec)
	if err != nil {
		t.Fatal(err)
	}
	if len(env) != 1 || !strings.HasPrefix(env[0], "APP_PORT=") {
		t.Fatalf("env = %v", env)
	}
	port := strings.TrimPrefix(env[0], "APP_PORT=")
	if port == "" || strings.Contains(healthURL, "{PORT}") {
		t.Fatalf("healthURL 占位未替换：%q", healthURL)
	}
	if !strings.Contains(healthURL, port) {
		t.Fatalf("healthURL 应含分配端口 %s：%q", port, healthURL)
	}
}

func TestAllocatePortsWithoutBindings(t *testing.T) {
	env, healthURL, err := allocatePorts(Spec{ID: "svc", HealthURL: "http://127.0.0.1:3000/health"})
	if err != nil {
		t.Fatal(err)
	}
	if len(env) != 0 || healthURL != "http://127.0.0.1:3000/health" {
		t.Fatalf("无端口声明应完全不改动：env=%v url=%q", env, healthURL)
	}
}
