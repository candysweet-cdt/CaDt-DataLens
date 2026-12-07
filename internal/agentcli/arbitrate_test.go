package agentcli

// arbitrate_test.go：单一终态仲裁——首次落定胜出、越界来源丢弃、并发竞争只认一次。

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func mustArbiter(t *testing.T, runID string) *Arbiter {
	t.Helper()
	a, err := NewArbiter(runID)
	if err != nil {
		t.Fatalf("建立仲裁失败：%v", err)
	}
	return a
}

func resultFor(t *testing.T, runID string, status Status) Result {
	t.Helper()
	r, err := NewResult(runID, status, time.Second)
	if err != nil {
		t.Fatalf("构造终态失败：%v", err)
	}
	return r
}

func TestNewArbiterRejectsBadRunID(t *testing.T) {
	_, err := NewArbiter("../evil")
	if err == nil {
		t.Fatal("不合法的运行标识应拒绝建立仲裁")
	}
	if InvalidArgs(err) {
		t.Errorf("取号失败不该被当成参数错误：%v", err)
	}
	if !errors.Is(err, ErrBadRunID) {
		t.Errorf("应命中 ErrBadRunID 哨兵：%v", err)
	}
}

func TestSubmitFirstWins(t *testing.T) {
	a := mustArbiter(t, goodRunID)
	if got, ok := a.Settled(); ok || got.Status != "" {
		t.Fatalf("初始不应已落定：%+v %v", got, ok)
	}
	if !a.Submit(resultFor(t, goodRunID, StatusOK)) {
		t.Fatal("首次上报应落定")
	}
	if a.Submit(resultFor(t, goodRunID, StatusTimeout)) {
		t.Fatal("第二次上报应被丢弃")
	}
	got, ok := a.Settled()
	if !ok || got.Status != StatusOK || got.ExitCode != 0 {
		t.Errorf("终态应停在第一条：%+v", got)
	}
}

func TestSubmitRejectsForeignAndUnknown(t *testing.T) {
	a := mustArbiter(t, goodRunID)
	foreign := resultFor(t, "000000000000", StatusOK)
	if a.Submit(foreign) {
		t.Error("别的运行的回报不应被接受")
	}
	unknown := Result{RunID: goodRunID, Status: Status("乱来的终态")}
	if a.Submit(unknown) {
		t.Error("协议外终态不应被接受")
	}
	if _, ok := a.Settled(); ok {
		t.Error("两条越界上报都不该让仲裁落定")
	}
}

func TestSettleLocal(t *testing.T) {
	a := mustArbiter(t, goodRunID)
	if !a.SettleLocal(StatusTimeout, "达到 120 秒期限", 120*time.Second) {
		t.Fatal("本地终态应落定")
	}
	got, _ := a.Settled()
	if got.Status != StatusTimeout || got.ExitCode != 5 || got.ElapsedMS != 120000 {
		t.Errorf("本地终态字段不符：%+v", got)
	}
	if got.RunID != goodRunID {
		t.Errorf("本地终态应带本次 run_id：%+v", got)
	}
	if a.SettleLocal(StatusOK, "", time.Second) {
		t.Error("已落定后本地终态也应被拒")
	}
}

func TestSettleLocalSanitizesMessage(t *testing.T) {
	a := mustArbiter(t, goodRunID)
	long := "窗口断开\n\x1b[31m" + strings.Repeat("异", 400)
	if !a.SettleLocal(StatusInternalError, long, time.Second) {
		t.Fatal("本地终态应落定")
	}
	got, _ := a.Settled()
	if strings.ContainsAny(got.Message, "\n\x1b") {
		t.Errorf("诊断应折行并剥控制码：%q", got.Message)
	}
	if !strings.HasSuffix(got.Message, "…（已截断）") {
		t.Errorf("超长诊断应截断标注：%q", got.Message)
	}
}

func TestWaitClosesOnce(t *testing.T) {
	a := mustArbiter(t, goodRunID)
	select {
	case <-a.Wait():
		t.Fatal("未落定时不应关闭")
	case <-time.After(20 * time.Millisecond):
	}
	a.Submit(resultFor(t, goodRunID, StatusRunError))
	select {
	case <-a.Wait():
	case <-time.After(time.Second):
		t.Fatal("落定后应立刻可等待到")
	}
	// 二次 Submit 被丢弃，不应重复关闭通道（重复 close 会 panic）。
	if a.Submit(resultFor(t, goodRunID, StatusOK)) {
		t.Fatal("重复上报应被丢弃")
	}
}

func TestConcurrentSubmitOnlyOneWins(t *testing.T) {
	a := mustArbiter(t, goodRunID)
	var wg sync.WaitGroup
	var mu sync.Mutex
	wins := 0
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			status := StatusRunError
			if n%2 == 0 {
				status = StatusOK
			}
			if a.Submit(resultFor(t, goodRunID, status)) {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if wins != 1 {
		t.Errorf("32 路竞争应只有 1 次胜出，实际 %d", wins)
	}
	if _, ok := a.Settled(); !ok {
		t.Error("竞争后必有终态")
	}
}

func TestRunIDAndTempDirName(t *testing.T) {
	id := NewRunID()
	if !ValidRunID(id) {
		t.Fatalf("NewRunID 产出非法标识：%q", id)
	}
	if id == NewRunID() {
		t.Error("两次取号不应相同（并发 CLI 调用要靠它隔离）")
	}
	name, err := TempDirName(id)
	if err != nil {
		t.Fatal(err)
	}
	if name != "cadt-agent-"+id {
		t.Errorf("临时目录名不符：%q", name)
	}
	if _, err := TempDirName(".."); err == nil {
		t.Error("不合法标识不应产出目录名")
	}
}
