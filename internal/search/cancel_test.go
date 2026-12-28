package search

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// writeCancelFixture 在 dir 下生成 n 个各含 needle 的文本文件：用于制造足够长的扫描窗口，
// 让「扫描中途取消」测试有稳定的时机（不依赖固定 sleep 的偶然成功）。
func writeCancelFixture(t *testing.T, dir string, n, size int, needle string) {
	t.Helper()
	body := strings.Repeat("pad ", size/4) + "\n" + needle + "\n"
	for i := 0; i < n; i++ {
		p := filepath.Join(dir, fmt.Sprintf("f%04d.txt", i))
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// waitActive 轮询注册表活跃任务数达到 want（避免固定 sleep）。
func waitActive(t *testing.T, s *Searcher, want int, timeout time.Duration) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if s.activeTaskCount() == want {
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return false
}

func TestCancelBeforeStartTombsone(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "needle\n")
	s := &Searcher{}
	// 取消先于搜索到达：记 tombstone，不报错、不 panic。
	if s.CancelSearch("req-early") {
		t.Fatal("未知任务的取消应返回 false")
	}
	if s.pendingCancelCount() != 1 {
		t.Fatalf("应登记 1 条 tombstone，got %d", s.pendingCancelCount())
	}
	res, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{RequestID: "req-early"})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Cancelled || len(res.Hits) != 0 {
		t.Fatalf("提前取消应返回 Cancelled 状态：%+v", res)
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("搜索结束应清空活跃任务，got %d", s.activeTaskCount())
	}
	if s.pendingCancelCount() != 0 {
		t.Fatalf("tombstone 应被消费，got %d", s.pendingCancelCount())
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("取消的搜索不得写入分页缓存")
	}
	// 取消已消费后同一 ID 不再阻塞下一次搜索（不会误伤后续请求）。
	res2, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{RequestID: "req-early"})
	if err != nil || res2.Cancelled || res2.Total != 1 {
		t.Fatalf("tombstone 消费后应正常搜索：%+v err=%v", res2, err)
	}
}

func TestCancelIdempotentAndBounded(t *testing.T) {
	s := &Searcher{}
	for i := 0; i < 3; i++ {
		if s.CancelSearch("same") {
			t.Fatal("没有活跃任务时取消应返回 false")
		}
	}
	if s.pendingCancelCount() != 1 {
		t.Fatalf("同一 ID 重复取消只留一条 tombstone，got %d", s.pendingCancelCount())
	}
	for i := 0; i < 200; i++ {
		s.CancelSearch(fmt.Sprintf("id-%d", i))
	}
	if got := s.pendingCancelCount(); got > searchPendingCancelCap {
		t.Fatalf("tombstone 表未受限：%d > %d", got, searchPendingCancelCap)
	}
}

func TestCancelUnknownAndEmptyIDNoPanic(t *testing.T) {
	s := &Searcher{}
	if s.CancelSearch("") || s.CancelSearch("   ") {
		t.Fatal("空 ID 不应返回 true")
	}
	if s.activeTaskCount() != 0 || s.pendingCancelCount() != 0 {
		t.Fatal("空 ID 不应登记任何状态")
	}
}

func TestCancelDuringScan(t *testing.T) {
	dir := t.TempDir()
	writeCancelFixture(t, dir, 2500, 8192, "needle-cancel")
	s := &Searcher{}
	done := make(chan *SearchResult, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := s.SearchWorkspaceAdvanced(dir, "needle-cancel", SearchOptions{RequestID: "req-mid"})
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()
	if !waitActive(t, s, 1, 5*time.Second) {
		t.Fatal("搜索任务未在注册表中出现")
	}
	beforeGoroutines := runtime.NumGoroutine()
	cancelAt := time.Now()
	if !s.CancelSearch("req-mid") {
		t.Fatal("取消活跃任务应返回 true")
	}
	select {
	case res := <-done:
		if !res.Cancelled {
			t.Fatalf("应返回取消状态：%+v", res)
		}
		t.Logf("取消响应耗时 %v", time.Since(cancelAt))
	case err := <-errCh:
		t.Fatalf("取消不应报错：%v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("取消后搜索未及时返回")
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("取消后任务注册表应清空，got %d", s.activeTaskCount())
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("被取消的搜索不得进入分页缓存")
	}
	// 取消后不得遗留 worker goroutine（给调度器一点回收时间，轮询而非固定长睡）。
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && runtime.NumGoroutine() > beforeGoroutines+2 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := runtime.NumGoroutine(); got > beforeGoroutines+2 {
		t.Fatalf("取消后疑似遗留 goroutine：%d → %d", beforeGoroutines, got)
	}
}

func TestCancelOnlyOneOfTwoConcurrentSearches(t *testing.T) {
	dirA, dirB := t.TempDir(), t.TempDir()
	writeCancelFixture(t, dirA, 1200, 8192, "needle-iso")
	writeCancelFixture(t, dirB, 1200, 8192, "needle-iso")
	s := &Searcher{}
	type outcome struct {
		res *SearchResult
		err error
	}
	resA := make(chan outcome, 1)
	resB := make(chan outcome, 1)
	go func() {
		r, e := s.SearchWorkspaceAdvanced(dirA, "needle-iso", SearchOptions{RequestID: "req-A"})
		resA <- outcome{r, e}
	}()
	go func() {
		r, e := s.SearchWorkspaceAdvanced(dirB, "needle-iso", SearchOptions{RequestID: "req-B"})
		resB <- outcome{r, e}
	}()
	if !waitActive(t, s, 2, 5*time.Second) {
		t.Fatal("两个并发搜索应同时在注册表中")
	}
	if !s.CancelSearch("req-A") {
		t.Fatal("取消 A 应成功")
	}
	// 另一搜索不受影响：可能仍在跑，等待结果。
	select {
	case oa := <-resA:
		if oa.err != nil || !oa.res.Cancelled {
			t.Fatalf("A 应被取消：%+v err=%v", oa.res, oa.err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("A 未返回")
	}
	select {
	case ob := <-resB:
		if ob.err != nil {
			t.Fatalf("B 不应报错：%v", ob.err)
		}
		if ob.res.Cancelled || ob.res.Total == 0 {
			t.Fatalf("B 不应被 A 的取消波及：cancelled=%v total=%d", ob.res.Cancelled, ob.res.Total)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("B 未返回")
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("结束后任务注册表应清空，got %d", s.activeTaskCount())
	}
}

func TestCancelPropagatesIntoStreamAndPage(t *testing.T) {
	dir := t.TempDir()
	big := filepath.Join(dir, "big.txt")
	// >4 MiB 的流式文件：已取消的 ctx 应立刻返回 cancelled（不把取消当成功）。
	content := strings.Repeat("x", searchMaxFileSize+1024) + "\nfound\n"
	if err := os.WriteFile(big, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	s := &Searcher{}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	spec, err := newSearchSpec("found", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	r := streamSearchFile(ctx, searchFileJob{path: big, name: "big.txt", relDir: "."}, spec, streamRequest{checkpoints: true, startLine: 1}, time.Now().Add(time.Minute))
	if !r.cancelled {
		t.Fatalf("已取消的 ctx 进入流式扫描应返回 cancelled：%+v", r)
	}
	// pageFromSummary 同样尊重取消。
	sum := &searchSummary{Ranked: []rankedFile{{Path: big, Name: "big.txt", Count: 1, Large: true}}}
	res, err := s.pageFromSummary(ctx, sum, spec, time.Now().Add(time.Minute))
	if err != nil || res == nil || !res.Cancelled {
		t.Fatalf("页生成阶段应返回取消状态：%+v err=%v", res, err)
	}
}

// 大文件流式读取中途取消：ctx 每 64 KiB 分块检查一次，取消后迅速返回 cancelled。
func TestStreamCancelMidFile(t *testing.T) {
	dir := t.TempDir()
	big := filepath.Join(dir, "huge.log")
	line := strings.Repeat("f", 99) + "\n"
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	block := strings.Repeat(line, 1024) // 100 KiB
	for i := 0; i < 400; i++ {          // ≈ 40 MB
		if _, err := f.WriteString(block); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	spec, err := newSearchSpec("never-match-needle", SearchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	time.AfterFunc(5*time.Millisecond, cancel) // 40MB 扫描远长于 5ms，必在读取中途触发
	start := time.Now()
	r := streamSearchFile(ctx, searchFileJob{path: big, name: "huge.log", relDir: "."}, spec, streamRequest{checkpoints: true, startLine: 1}, time.Now().Add(time.Minute))
	if !r.cancelled {
		t.Fatalf("流式读取中途取消应返回 cancelled：%+v", r)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("取消响应过慢：%v", elapsed)
	}
	t.Logf("大文件流式读取中途取消响应 %v", time.Since(start))
}

func TestRegistryClearedAfterErrorAndSuccess(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "needle\n")
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "(", SearchOptions{Regex: true, RequestID: "req-bad"}); err == nil {
		t.Fatal("非法正则应报错")
	}
	if s.activeTaskCount() != 0 {
		t.Fatal("错误路径后注册表应清空")
	}
	missing := filepath.Join(dir, "not-exist-dir")
	if _, err := s.SearchWorkspaceAdvanced(missing, "x", SearchOptions{RequestID: "req-missing"}); err == nil {
		t.Fatal("不存在的根应报错")
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Logf("错误信息：%v", err)
	}
	if s.activeTaskCount() != 0 {
		t.Fatal("失败路径后注册表应清空")
	}
	res, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{RequestID: "req-ok"})
	if err != nil || res.Cancelled || res.Total != 1 {
		t.Fatalf("正常搜索失败：%+v err=%v", res, err)
	}
	if s.activeTaskCount() != 0 {
		t.Fatal("成功路径后注册表应清空")
	}
}

func TestCancelAfterDoneIsHarmless(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "needle\n")
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{RequestID: "req-late"}); err != nil {
		t.Fatal(err)
	}
	// 任务已结束：取消不会命中活跃表，只留 tombstone（且过期清理），不 panic。
	if s.CancelSearch("req-late") {
		t.Fatal("已完成任务不应返回 true")
	}
	if s.activeTaskCount() != 0 {
		t.Fatal("活跃表应保持为空")
	}
	// 旧请求的延迟取消不误伤之后的新请求（新请求用新 ID）。
	res, err := s.SearchWorkspaceAdvanced(dir, "needle", SearchOptions{RequestID: "req-fresh"})
	if err != nil || res.Cancelled || res.Total != 1 {
		t.Fatalf("延迟取消不应影响新请求：%+v err=%v", res, err)
	}
}

// 提前取消 + 缓存命中：content / files / count 三种模式都必须返回统一取消结果。
func TestCancelCacheHitAllModes(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	for i, mode := range []string{"content", "files", "count"} {
		id := fmt.Sprintf("req-cache-mode-%d", i)
		s.CancelSearch(id)
		res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1, Limit: 5, OutputMode: mode, RequestID: id})
		if err != nil {
			t.Fatalf("%s: %v", mode, err)
		}
		if !res.Cancelled || len(res.Hits) != 0 || len(res.FileList) != 0 || len(res.Counts) != 0 {
			t.Fatalf("%s 取消结果不统一：%+v", mode, res)
		}
	}
	if got := s.statsSnapshot()["cacheHits"]; got != 0 {
		t.Fatalf("被取消的请求不应计为缓存命中：%d", got)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatalf("取消分页不应破坏已有摘要：%d", s.pageCacheStore().entryCount())
	}
	// 取消后新请求正常（仍可用原摘要）
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5})
	if err != nil || res.Cancelled || !res.CacheHit || len(res.Hits) != 5 {
		t.Fatalf("取消后新请求异常：%+v err=%v", res, err)
	}
}

func TestCancelDuringCacheValidation(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	const id = "req-validate"
	var fired bool
	s.testHook = func(stage string) {
		if stage == "validate" && !fired {
			fired = true
			s.CancelSearch(id) // 缓存摘要元数据校验期间取消
		}
	}
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5, RequestID: id})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Cancelled || len(res.Hits) != 0 || len(res.FileList) != 0 || len(res.Counts) != 0 {
		t.Fatalf("校验期间取消应返回取消：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatalf("取消分页不应误删仍然有效的摘要：%d", s.pageCacheStore().entryCount())
	}
}

func TestCancelDuringPageGeneration(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := hitFixture(t)
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	const id = "req-page-gen"
	var fired bool
	s.testHook = func(stage string) {
		if stage == "page-start" && !fired {
			fired = true
			s.CancelSearch(id) // 生成当前页期间取消
		}
	}
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 5, Limit: 5, RequestID: id})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Cancelled || len(res.Hits) != 0 || len(res.FileList) != 0 || len(res.Counts) != 0 {
		t.Fatalf("页生成期间取消应返回取消：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatalf("取消分页不应误删仍然有效的摘要：%d", s.pageCacheStore().entryCount())
	}
}

// 大文件生成当前页期间取消：检查点恢复的深分页同样响应取消（取消不放缓存/不破坏摘要）。
func TestCancelLargeFilePageGeneration(t *testing.T) {
	t.Setenv("DATALENS_NO_RG", "1")
	dir := t.TempDir()
	var b strings.Builder
	const n = 1100
	for i := 0; i < n; i++ {
		b.WriteString("hit " + strings.Repeat("x", 4200) + "\n")
	}
	writeBig(t, filepath.Join(dir, "a.txt"), b.String())
	s := &Searcher{}
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	const id = "req-large-page"
	var fired bool
	s.testHook = func(stage string) {
		if stage == "page-start" && !fired {
			fired = true
			s.CancelSearch(id)
		}
	}
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Offset: 1024, Limit: 1, Context: 3, RequestID: id})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Cancelled || len(res.Hits) != 0 {
		t.Fatalf("大文件深分页取消失败：%+v", res)
	}
	if s.pageCacheStore().entryCount() != 1 {
		t.Fatal("取消深分页不应破坏已有摘要")
	}
}

// 密集命中期间取消：超长单行内百万级匹配 + 普通多行密集命中都要在可控边界响应取消。
func TestCancelDenseMatches(t *testing.T) {
	t.Run("huge-long-line", func(t *testing.T) {
		dir := t.TempDir()
		// >4 MiB 的单行全 x：longLineCounter 内密集命中
		writeBig(t, filepath.Join(dir, "huge.txt"), strings.Repeat("x", (6<<20)+17))
		s := &Searcher{}
		done := make(chan *SearchResult, 1)
		go func() {
			r, _ := s.SearchWorkspaceAdvanced(dir, "x", SearchOptions{RequestID: "req-dense-long"})
			done <- r
		}()
		if !waitActive(t, s, 1, 5*time.Second) {
			t.Fatal("任务未注册")
		}
		start := time.Now()
		s.CancelSearch("req-dense-long")
		select {
		case r := <-done:
			if !r.Cancelled {
				t.Fatalf("超长行密集命中期间取消失败：%+v", r)
			}
			if d := time.Since(start); d > 3*time.Second {
				t.Fatalf("密集命中取消响应过慢：%v", d)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("取消失败：搜索未在期限内返回")
		}
		if s.activeTaskCount() != 0 {
			t.Fatal("取消后注册表未清空")
		}
	})
	t.Run("many-hits-lines", func(t *testing.T) {
		dir := t.TempDir()
		line := strings.Repeat("hit ", 40) + "\n" // 每行 40 命中
		content := strings.Repeat(line, 1200)     // ~4.5 MB，小行密集命中（matchWindowCtx）
		writeBig(t, filepath.Join(dir, "dense.txt"), content)
		s := &Searcher{}
		done := make(chan *SearchResult, 1)
		go func() {
			r, _ := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{RequestID: "req-dense-lines"})
			done <- r
		}()
		if !waitActive(t, s, 1, 5*time.Second) {
			t.Fatal("任务未注册")
		}
		s.CancelSearch("req-dense-lines")
		select {
		case r := <-done:
			if !r.Cancelled {
				t.Fatalf("多行密集命中期间取消失败：%+v", r)
			}
		case <-time.After(8 * time.Second):
			t.Fatal("取消失败：搜索未在期限内返回")
		}
	})
}

// 应用退出：统一取消所有在飞搜索任务。
func TestCancelAllSearchesOnAppExit(t *testing.T) {
	dir := t.TempDir()
	writeCancelFixture(t, dir, 1200, 8192, "needle-exit")
	s := &Searcher{}
	done := make(chan *SearchResult, 1)
	go func() {
		r, _ := s.SearchWorkspaceAdvanced(dir, "needle-exit", SearchOptions{RequestID: "req-exit"})
		done <- r
	}()
	if !waitActive(t, s, 1, 5*time.Second) {
		t.Fatal("任务未注册")
	}
	CancelAllSearches(s)
	select {
	case r := <-done:
		if !r.Cancelled {
			t.Fatalf("应用退出应取消在飞搜索：%+v", r)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("CancelAllSearches 后未返回")
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("退出清理后注册表应清空：%d", s.activeTaskCount())
	}
}

// 重复 requestID：第二个同 ID 请求被明确拒绝（ErrDuplicateRequestID），不顶掉原任务登记。
// 旧预期（第二个请求无登记地成功运行）按新需求调整；原任务仍可被正常取消。
func TestDuplicateRequestIDDoesNotSteal(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "hit\n")
	s := &Searcher{}
	run := startBlockedAdvanced(t, s, dir, "hit", "dup")
	resB, errB := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "dup"})
	if !errors.Is(errB, ErrDuplicateRequestID) || resB != nil {
		t.Fatalf("重复 ID 的第二个请求应报 ErrDuplicateRequestID：res=%+v err=%v", resB, errB)
	}
	if !s.CancelSearch("dup") {
		t.Fatal("取消应命中仍占用该 ID 的第一个任务")
	}
	close(run.release)
	out := <-run.done
	if out.err != nil || out.res == nil || !out.res.Cancelled {
		t.Fatalf("第一个任务应被取消：%+v err=%v", out.res, out.err)
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("注册表应清空：%d", s.activeTaskCount())
	}
}

type advancedBlockedRun struct {
	release chan struct{}
	done    chan struct {
		res *SearchResult
		err error
	}
}

// startBlockedAdvanced 用同步屏障（after-scan testHook）把第一个高级搜索阻塞在扫描之后，
// 确保它已登记为活跃任务且不依赖大文件 / 调度时机；调用方负责 close(release)。
func startBlockedAdvanced(t *testing.T, s *Searcher, dir, query, id string) *advancedBlockedRun {
	t.Helper()
	entered := make(chan struct{})
	run := &advancedBlockedRun{release: make(chan struct{}), done: make(chan struct {
		res *SearchResult
		err error
	}, 1)}
	fired := false
	s.testHook = func(stage string) {
		if stage == "after-scan" && !fired {
			fired = true
			close(entered)
			<-run.release
		}
	}
	go func() {
		r, e := s.SearchWorkspaceAdvanced(dir, query, SearchOptions{Limit: 1, RequestID: id})
		run.done <- struct {
			res *SearchResult
			err error
		}{r, e}
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("第一个任务未到达同步屏障")
	}
	return run
}

func TestDuplicateRequestIDRejected(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "hit\n")
	s := &Searcher{}
	run := startBlockedAdvanced(t, s, dir, "hit", "dup-reject")
	defer func() { s.testHook = nil }()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "dup-reject"})
	if !errors.Is(err, ErrDuplicateRequestID) {
		t.Fatalf("应返回 ErrDuplicateRequestID：err=%v", err)
	}
	if res != nil {
		t.Fatalf("重复请求不得返回搜索结果：%+v", res)
	}
	// 不同 ID 仍可正常搜索（不被重复检查误伤）。
	other, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "other-id"})
	if err != nil || other.Cancelled || other.Total != 1 {
		t.Fatalf("不同 ID 应正常完成：%+v err=%v", other, err)
	}
	close(run.release)
	// 原任务正常结束清理（不取消）。
	out := <-run.done
	if out.err != nil || out.res == nil || out.res.Cancelled {
		t.Fatalf("原任务应正常完成：%+v err=%v", out.res, out.err)
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("结束后注册表应清空：%d", s.activeTaskCount())
	}
}

func TestDuplicateRequestIDKeepsOriginalActive(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "hit\n")
	s := &Searcher{}
	run := startBlockedAdvanced(t, s, dir, "hit", "dup-keep")
	defer func() { s.testHook = nil }()
	if _, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "dup-keep"}); !errors.Is(err, ErrDuplicateRequestID) {
		t.Fatalf("第二个请求应被拒绝：%v", err)
	}
	if s.activeTaskCount() != 1 {
		t.Fatalf("原任务登记应保持唯一活跃：%d", s.activeTaskCount())
	}
	if !s.CancelSearch("dup-keep") {
		t.Fatal("原任务仍应可被取消")
	}
	close(run.release)
	out := <-run.done
	if out.err != nil || out.res == nil || !out.res.Cancelled {
		t.Fatalf("原任务应返回取消：%+v err=%v", out.res, out.err)
	}
	if s.activeTaskCount() != 0 {
		t.Fatalf("取消后注册表应清空：%d", s.activeTaskCount())
	}
}

func TestDuplicateRequestIDStartsNoWorkers(t *testing.T) {
	dir := t.TempDir()
	writeSearchFile(t, filepath.Join(dir, "a.txt"), "hit\n")
	s := &Searcher{}
	run := startBlockedAdvanced(t, s, dir, "hit", "dup-nowork")
	defer func() { s.testHook = nil }()
	before := s.statsSnapshot()
	res, err := s.SearchWorkspaceAdvanced(dir, "hit", SearchOptions{Limit: 1, RequestID: "dup-nowork"})
	if !errors.Is(err, ErrDuplicateRequestID) || res != nil {
		t.Fatalf("重复请求应被拒绝：res=%+v err=%v", res, err)
	}
	after := s.statsSnapshot()
	if after["walks"] != before["walks"] || after["filesScanned"] != before["filesScanned"] ||
		after["metaChecks"] != before["metaChecks"] || after["cacheHits"] != before["cacheHits"] ||
		after["cacheMisses"] != before["cacheMisses"] {
		t.Fatalf("重复请求不得启动任何遍历/扫描/缓存工作：before=%+v after=%+v", before, after)
	}
	if s.pageCacheStore().entryCount() != 0 {
		t.Fatal("重复请求不得写入缓存")
	}
	s.CancelSearch("dup-nowork")
	close(run.release)
	<-run.done
}
