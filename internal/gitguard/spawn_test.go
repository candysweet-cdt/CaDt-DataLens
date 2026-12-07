package gitguard

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// spawn_test.go：真 Node + 真脚本的联调（本机没有 node 时跳过）。
// 只读单测证明判定表，这里证明**内嵌的那份脚本确实能按预期工作**：
// 释放路径、负载形状、退出码分档、以及被改坏后的自愈。全程在 t.TempDir() 里，
// 不碰真实工作区（AGENTS.md 沙箱联调红线）。

func TestSpawnAgainstRealScript(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("本机没有 node，跳过真进程联调")
	}
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(repoRoot, EmbeddedPath)); err != nil {
		t.Skipf("仓库内没有守卫脚本（%v），跳过", err)
	}
	appData := t.TempDir()
	workDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(workDir, "a.txt"), []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	// 保留仓库自身那份脚本作为 Embedded（而不是 fstest 替身），验证 EmbeddedPath 常量真实可达。
	restored := Embedded
	Embedded = os.DirFS(repoRoot)
	t.Cleanup(func() { Embedded = restored })

	var logs []string
	svc := New(Deps{
		Logf:   func(level, format string, args ...any) { logs = append(logs, level+" "+format) },
		Root:   func() string { return appData },
		Config: func() Config { return Config{Roots: []string{workDir}} },
	})

	blocked := svc.check(workDir, "", "run_command", "git checkout -- a.txt")
	if blocked.Action != ActionBlocked || blocked.Category != CategoryBlocked {
		t.Fatalf("真脚本应拦下 git checkout，got %+v (logs=%v)", blocked, logs)
	}
	if !blocked.Allowed && blocked.Message == "" {
		t.Fatal("拦截必须有可展示的原因")
	}
	allowed := svc.check(workDir, "", "run_command", "git status --short")
	if !allowed.Allowed || allowed.Action != ActionAllow {
		t.Fatalf("普通命令应放行，got %+v", allowed)
	}
	// 只撤暂存的形态是安全形态（脚本口径），不该被拦。
	staged := svc.check(workDir, "", "run_command", "git restore --staged a.txt")
	if !staged.Allowed {
		t.Fatalf("git restore --staged 应放行，got %+v", staged)
	}

	released := filepath.Join(appData, releaseDirName, scriptFileName)
	want, err := os.ReadFile(filepath.Join(repoRoot, EmbeddedPath))
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(released)
	if err != nil {
		t.Fatalf("守卫脚本未释放到 %s：%v", released, err)
	}
	if string(got) != string(want) {
		t.Fatal("释放的脚本与仓库内真源不一致")
	}

	// 自愈：把释放出去的脚本改成「永远 exit 0」，再判一次 git checkout ——
	// 若不自愈，这道闸就被模型自己的写工具拆掉了。
	if err := os.WriteFile(released, []byte("process.exit(0)\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	healed := svc.check(workDir, "", "run_command", "bash -c \"git checkout -- a.txt\"")
	if healed.Action != ActionBlocked {
		t.Fatalf("被改坏的守卫脚本未自愈，got %+v", healed)
	}
	if fixed, err := os.ReadFile(released); err != nil || string(fixed) != string(want) {
		t.Fatalf("自愈后内容仍不对：%v", err)
	}

	// 未启用的根：不起进程也不写盘。
	other := t.TempDir()
	svcIdle := New(Deps{
		Logf: func(string, string, ...any) {}, Root: func() string { return appData },
		Config: func() Config { return Config{Roots: []string{workDir}} },
		Spawn: func(string, string, string, int) SpawnResult {
			t.Error("未命中启用根时不该起进程")
			return SpawnResult{}
		},
	})
	if v := svcIdle.check(other, other, "run_command", "git checkout -- x"); v.Action != ActionSkipped {
		t.Fatalf("got %+v", v)
	}
}

// TestSpawnMissingNodeBlocks 验证「启用即硬闸」：Node 定位不到时拒绝而不是放行。
func TestSpawnMissingNodeBlocks(t *testing.T) {
	f := newFake()
	f.cfg = Config{Roots: []string{`D:\repo`}, NodeExe: `D:\nope\node.exe`}
	svc := f.service(t) // 替身的 StatFile 对未登记路径一律返回 false
	v := svc.check(`D:\repo`, ``, "run_command", "git checkout -- a.txt")
	if v.Action != ActionUnavailable || v.Category != CategoryNodeMissing || v.Allowed {
		t.Fatalf("got %+v", v)
	}
	if len(f.spawns) != 0 {
		t.Fatalf("Node 缺失时不该起进程：%+v", f.spawns)
	}
}
