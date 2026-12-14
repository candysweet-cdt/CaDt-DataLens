package isolation

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"testing"
)

// Reference only. Nothing in production or normal testing executes Git.
// https://github.com/git/git/blob/v2.49.0/xdiff/xmerge.c
// https://github.com/git/git/blob/v2.49.0/xdiff/xpatience.c
// https://github.com/git/git/blob/v2.49.0/t/t6403-merge-file.sh
// These are original fixtures, not borrowed code or golden worktree data.
func TestOptionalMergeFileOracle(t *testing.T) {
	if os.Getenv("CADT_ISOLATION_GIT_ORACLE") != "1" {
		t.Skip("dev-only reference comparison")
	}
	for _, c := range []struct{ name, base, head, draft string }{
		{"separated", "a\nb\nc", "A\nb\nc", "a\nb\nC"},
		{"same-insertion", "a\nb\n", "a\nx\nb\n", "a\nx\nb\n"},
		{"different-insertion", "a\nb\n", "a\nx\nb\n", "a\ny\nb\n"},
		{"adjacent", "a\nb\n", "A\nb\n", "a\nB\n"},
		{"delete-edit", "x\ny\nz\n", "x\nz\n", "x\nY\nz\n"},
		{"overlap-plus", "a\nb\nc\nd\ne", "A\nb\nC\nd\ne", "A\nb\nc\nd\nE"},
		{"line-end", "a\nb\nc", "A\nb\nc", "a\nb\nc\n"},
		{"crlf", "a\r\nb\r\nc\r\n", "A\r\nb\r\nc\r\n", "a\r\nb\r\nC\r\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := t.TempDir()
			write(t, d, "head", c.head)
			write(t, d, "base", c.base)
			write(t, d, "draft", c.draft)
			cmd := exec.Command("git", "merge-file", "-p", "head", "base", "draft")
			cmd.Dir = d
			ref, err := cmd.Output()
			var status *exec.ExitError
			if err != nil && (!errors.As(err, &status) || status.ExitCode() < 1 || status.ExitCode() > 127) {
				t.Fatal(err)
			}
			got, e := mergeText([]byte(c.base), []byte(c.head), []byte(c.draft))
			if (err != nil) != (e != nil) || (e == nil && !bytes.Equal(ref, got)) || (e != nil && len(got) != 0) {
				t.Fatalf("git %q %v vs snapshot %q %v", ref, err, got, e)
			}
		})
	}
}
