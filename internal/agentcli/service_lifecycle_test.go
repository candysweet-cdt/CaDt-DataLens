// Synthetic lifecycle tests: no WebView, model credentials, user sessions or production AppData.
package agentcli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAgentResumeRejectsModelOverrideAndHasOptionTerminator(t *testing.T) {
	for _, flag := range []string{"--model", "--profile"} {
		for _, fork := range []bool{false, true} {
			args := []string{"agent", "x", "--resume", "latest", flag, "other"}
			if fork {
				args = append(args, "--fork-session")
			}
			if _, mode, err := ParseArgs(args, testDeps(okTree)); !mode || !InvalidArgs(err) {
				t.Fatalf("silently accepted %s, fork %v: %v", flag, fork, err)
			}
		}
	}
	for _, prompt := range []string{"--json", "--help", "-prompt"} {
		args := []string{"agent", "--", prompt}
		o, _, err := ParseArgs(args, testDeps(okTree))
		if err != nil || o.Prompt != prompt || WantsJSON(args) {
			t.Fatalf("literal prompt %q: %+v %v", prompt, o, err)
		}
	}
}

func TestAgentBoundedUTF8Input(t *testing.T) {
	cases := []struct {
		in, want string
		succeeds bool
	}{
		{"\uFEFF你好\r\nworld", "你好\r\nworld", true},
		{"\uFEFF \r\n", "", false},
		{"\xff\xfex\x00", "", false},
		{"x\x00y", "", false},
		{strings.Repeat("x", maxPromptBytes), strings.Repeat("x", maxPromptBytes), true},
	}
	for i, tc := range cases {
		got, err := readAgentInput(strings.NewReader(tc.in))
		if got != tc.want || (err == nil) != tc.succeeds {
			t.Fatalf("input case %d: bytes=%d err=%v", i, len(got), err)
		}
	}
	large := strings.NewReader(strings.Repeat("x", maxPromptBytes+50))
	if _, err := readAgentInput(large); !InvalidArgs(err) || large.Len() != 49 {
		t.Fatalf("oversized input not bounded: remaining=%d err=%v", large.Len(), err)
	}
}

func TestAgentFailedReplyDiagnosticStaysOffStdout(t *testing.T) {
	r, err := NewResult(NewRunID(), StatusSessionBusy, 0)
	if err != nil {
		t.Fatal(err)
	}
	r = r.WithMessage("测试会话繁忙")
	for _, jsonOut := range []bool{false, true} {
		var out, stderr bytes.Buffer
		code := writeAgentResult(&out, &stderr, r, jsonOut)
		if code != 6 || !strings.Contains(stderr.String(), "测试会话繁忙") {
			t.Fatalf("code=%d stderr=%q", code, stderr.String())
		}
		var result Result
		if jsonOut {
			if err := json.Unmarshal(out.Bytes(), &result); err != nil || result.Status != r.Status || result.ExitCode != code {
				t.Fatalf("bad JSON %q: %v", out.String(), err)
			}
		} else if out.Len() != 0 {
			t.Fatalf("error text on stdout: %q", out.String())
		}
	}
	if code := writeAgentResult(deadWriter{}, io.Discard, r, true); code != 3 {
		t.Fatalf("broken stdout: code=%d", code)
	}
}

type deadWriter struct{}

func (deadWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestAgentCompetingPublishersEmitExactlyOnce(t *testing.T) {
	id := NewRunID()
	a, err := NewArbiter(id)
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{
		runID: id, arb: a, terminalWritten: make(chan struct{}),
		opts: &Options{Permission: PermissionRead}, started: time.Now(),
		deps: ServiceDeps{Now: time.Now, HardExit: func(time.Duration, int) {}, Quit: func() {}},
	}
	var writes atomic.Int32
	s.writeFinal = func(r Result) int {
		writes.Add(1)
		return r.ExitCode
	}
	success, _ := json.Marshal(agentReport{RunID: id, Status: "ok", Answer: "done", ModelRef: "example"})
	foreign, _ := json.Marshal(agentReport{RunID: NewRunID(), Status: "ok", Answer: "unrelated", ModelRef: "wrong"})
	var group sync.WaitGroup
	for i := range 120 {
		group.Add(1)
		go func() {
			defer group.Done()
			switch i % 4 {
			case 0:
				s.settleLocal(StatusTimeout, "synthetic timeout")
			case 1:
				s.settleLocal(StatusInterrupted, "synthetic cancellation")
			case 2:
				_ = s.FinishAgentRun(string(success))
			case 3:
				_ = s.FinishAgentRun(string(foreign))
			}
		}()
	}
	group.Wait()
	r, ok := a.Settled()
	if !ok || writes.Load() != 1 || ExitCode(s) != r.ExitCode || r.ModelRef == "wrong" {
		t.Fatalf("winner=%+v writes=%d exit=%d", r, writes.Load(), ExitCode(s))
	}
}

func TestAgentOwnDirectoryDoesNotDeleteOlderSibling(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CADT_WEBVIEW_DATA_DIR", "")
	name, err := TempDirName(NewRunID())
	if err != nil {
		t.Fatal(err)
	}
	older := filepath.Join(root, "cli-runs", name)
	if err := os.MkdirAll(older, 0o700); err != nil {
		t.Fatal(err)
	}
	stale := time.Now().Add(-25 * time.Hour)
	if err := os.Chtimes(older, stale, stale); err != nil {
		t.Fatal(err)
	}
	s := &Service{runID: NewRunID(), deps: ServiceDeps{AppDataRoot: func() string { return root }}}
	if err := s.setupRunDir(); err != nil {
		t.Fatal(err)
	}
	temp := s.tempRoot
	s.cleanup()
	if _, err := os.Stat(temp); !os.IsNotExist(err) {
		t.Fatalf("own directory still exists: %v", err)
	}
	if _, err := os.Stat(older); err != nil {
		t.Fatalf("sibling was removed without owner evidence: %v", err)
	}
}

func TestAgentStdinDeadlineHelper(t *testing.T) {
	if os.Getenv("CADT_AGENT_TEST_BLOCKED_STDIN") != "1" {
		return
	}
	s := &Service{deps: ServiceDeps{
		Now: time.Now, AttachConsole: func() {}, StdoutUsable: func() bool { return true },
		HardExit:    func(_ time.Duration, code int) { os.Exit(code) },
		AppDataRoot: func() string { panic("blocked stdin must not allocate private WebView directory") },
	}}
	s.writeFinal = s.writeResult
	Begin(s, []string{"agent", "--stdin", "--json", "--timeout", "1"})
	os.Exit(99)
}

func TestAgentStdinDeadlineExitsEvenWithoutEOF(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestAgentStdinDeadlineHelper$")
	cmd.Env = append(os.Environ(), "CADT_AGENT_TEST_BLOCKED_STDIN=1")
	var out, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &stderr
	pipe, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer pipe.Close()
	err = cmd.Run() // Keep the local pipe open without writing; helper must not depend on EOF.
	exit, ok := err.(*exec.ExitError)
	var result Result
	if ctx.Err() != nil || !ok || exit.ExitCode() != 5 || json.Unmarshal(out.Bytes(), &result) != nil || result.Status != StatusTimeout {
		t.Fatalf("exit=%v ctx=%v stdout=%q stderr=%q", err, ctx.Err(), out.String(), stderr.String())
	}
}
