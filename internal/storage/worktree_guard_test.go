package storage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"datalens/internal/sessionstore"
)

// 只列临时目录中的候选；不调用 Clear，也不触碰应用数据目录。
func TestOrphanWorktreeCandidatesRequireCompleteMetadata(t *testing.T) {
	for _, tc := range []struct {
		name string
		want string
	}{
		{"no-store", ""},
		{"missing-root", ""},
		{"unreadable-root", ""},
		{"empty", "active,orphan"},
		{"no-registration", "active,orphan"},
		{"registered", "orphan"},
		{"flat", "orphan"},
		{"invalid-bucket", ""},
		{"bucket-is-file", ""},
		{"invalid-session-dir", ""},
		{"missing-meta", ""},
		{"header-only", ""},
		{"corrupt-meta", ""},
		{"oversize-meta", ""},
		{"null-meta", ""},
		{"wrong-id", ""},
		{"bad-worktree", ""},
		{"missing-path", ""},
		{"relative-path", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			wt := filepath.Join(root, ".cadt", "worktree")
			mkdir := func(path string) {
				t.Helper()
				if err := os.MkdirAll(path, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			write := func(path, raw string) {
				t.Helper()
				mkdir(filepath.Dir(path))
				if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			mkdir(filepath.Join(wt, "active"))
			mkdir(filepath.Join(wt, "orphan"))
			base := filepath.Join(root, "sessions")
			store := sessionstore.NewBucketed(base)
			bucket := filepath.Join(base, "0123cdef")
			path, err := json.Marshal(filepath.Join(wt, "ACTIVE"))
			if err != nil {
				t.Fatal(err)
			}
			active := "{\"id\":\"s1\",\"_stub\":true,\"worktree\":{\"path\":" + string(path) + "}}"
			switch tc.name {
			case "no-store":
				store = nil
			case "missing-root":
				// 快照不能通过创建空目录把读取失败变成零登记。
			case "unreadable-root":
				write(base, "not a directory")
			case "empty":
				mkdir(filepath.Join(base, ".locks"))
				write(filepath.Join(bucket, "ws.json"), "{}")
			case "no-registration":
				write(filepath.Join(bucket, "s1", "meta.json"), "{\"id\":\"s1\",\"worktree\":null}")
				write(filepath.Join(bucket, "s2", "meta.json"), "{\"id\":\"s2\"}")
			case "flat":
				store = sessionstore.New(base)
				write(filepath.Join(base, "s1", "meta.json"), active)
			default:
				// 故意先有一份有效登记。再遇到坏桶或坏会话，整份快照也必须失效。
				write(filepath.Join(bucket, "s1", "meta.json"), active)
				other := filepath.Join(base, sessionstore.UnboundBucketName)
				dir := filepath.Join(other, "s2")
				meta := filepath.Join(dir, "meta.json")
				switch tc.name {
				case "registered":
					write(meta, "{\"id\":\"s2\"}")
				case "invalid-bucket":
					mkdir(filepath.Join(base, "not-a-bucket"))
				case "bucket-is-file":
					write(other, "not a directory")
				case "invalid-session-dir":
					mkdir(filepath.Join(other, "invalid id"))
				case "missing-meta":
					mkdir(dir)
				case "header-only":
					write(filepath.Join(dir, "session.v1.jsonl"), "{\"t\":\"header\",\"title\":\"test\"}\n")
					svc := sessionstore.NewService(sessionstore.Deps{Store: store})
					if list, err := svc.AISessionList(); err != nil || len(list) != 2 {
						t.Fatalf("普通列表仍应允许正文兜底：%v, %v", list, err)
					}
				case "corrupt-meta":
					write(meta, "{")
				case "oversize-meta":
					write(meta, "{\"id\":\"s2\"}"+strings.Repeat(" ", 1<<20))
				case "null-meta":
					write(meta, "null")
				case "wrong-id":
					write(meta, "{\"id\":\"different\"}")
				case "bad-worktree":
					write(meta, "{\"id\":\"s2\",\"worktree\":42}")
				case "missing-path":
					write(meta, "{\"id\":\"s2\",\"worktree\":{}}")
				case "relative-path":
					write(meta, "{\"id\":\"s2\",\"worktree\":{\"path\":\"partial\"}}")
				default:
					t.Fatal("缺少测试夹具")
				}
			}
			deps := testDeps()
			deps.RemoveToRecycleBin = nil
			deps.KeepWorktreeNames = func() []string {
				return sessionstore.RegisteredWorktreePaths(store)
			}
			svc := New(deps)
			tgt, _ := targetOf(t, svc, "ws-worktrees")
			got := namesOf(svc.targetFiles(tgt, root))
			sort.Strings(got)
			if strings.Join(got, ",") != tc.want {
				t.Fatalf("候选 = %v，期望 %q", got, tc.want)
			}
			if tc.name == "missing-root" {
				if _, err := os.Stat(base); !os.IsNotExist(err) {
					t.Fatalf("只读快照不应创建根目录：%v", err)
				}
			}
		})
	}
}
