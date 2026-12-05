package gitinfo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// installFakeRun 把 Service 的 git 入口换成假的：记录每次调用的命令行，按表返回 stdout。
func installFakeRun(s *Service, replies map[string]string) *[]string {
	calls := []string{}
	s.run = func(dir string, args []string, timeoutMs int) (string, string, int, error) {
		key := strings.Join(args, " ")
		calls = append(calls, key)
		if out, ok := replies[key]; ok {
			return out, "", 0, nil
		}
		return "", "fatal: 假 git 没有这条命令的应答", 128, nil
	}
	return &calls
}

// primeStatus 给状态缓存放一份成功结果（模拟「刚刷过状态」），色条据此拿到仓库根与 HEAD。
func primeStatus(s *Service, dir, head string) {
	s.status.get(dir, func() *GitTreeStatus {
		return &GitTreeStatus{Available: true, Root: dir, Head: head, Entries: []GitFileState{}}
	})
}

func marksOf(marks *GitLineMarks) string {
	return fmt.Sprintf("add=%v mod=%v del=%v", marks.Added, marks.Modified, marks.DelBefore)
}

// 同一 HEAD 下反复取 HEAD 文本是纯浪费：第二次起不该再拉起任何 git 进程；
// HEAD 变了才重新取，而且按提交 oid 取（键与值一一对应，缓存才成立）。
func TestLineMarksHeadTextCacheAvoidsGit(t *testing.T) {
	s := New(Deps{})
	dir := `D:\Repo`
	file := filepath.Join(dir, "a.txt")
	calls := installFakeRun(s, map[string]string{
		"--no-optional-locks show 111111:a.txt": "same\nold\n",
		"--no-optional-locks show 222222:a.txt": "same\nnewer\n",
	})
	primeStatus(s, dir, "111111")
	marks, err := s.GitLineMarksFor(dir, file, "same\nchanged\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[] mod=[1] del=[]" {
		t.Fatalf("首次：按 HEAD 文本算行级标记，得到 %s", got)
	}
	// 内容又变了（打字停顿）：同一 HEAD 下不该再调 git
	if marks, err = s.GitLineMarksFor(dir, file, "same\nchanged\nmore\n"); err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[2] mod=[1] del=[]" {
		t.Fatalf("第二次：%s", got)
	}
	if len(*calls) != 1 {
		t.Fatalf("命中缓存时仍调了 git：%v", *calls)
	}
	// HEAD 变了（提交 / 切分支）：换一份状态后重新取
	primeStatus(s, dir, "222222")
	if _, err = s.GitLineMarksFor(dir, file, "same\nnewer\nx\n"); err != nil {
		t.Fatal(err)
	}
	want := []string{"--no-optional-locks show 111111:a.txt", "--no-optional-locks show 222222:a.txt"}
	if !reflect.DeepEqual(*calls, want) {
		t.Fatalf("调用序列 = %v，期望 %v", *calls, want)
	}
}

// 还没刷过状态（或上次没刷成）：现问一次，一条命令拿齐仓库根与 HEAD。
func TestLineMarksFallsBackWithoutStatus(t *testing.T) {
	s := New(Deps{})
	calls := installFakeRun(s, map[string]string{
		"--no-optional-locks rev-parse --show-toplevel HEAD": "D:/Repo\nabcdef\n",
		"--no-optional-locks show abcdef:sub/b.txt":          "a\nb\n",
	})
	marks, err := s.GitLineMarksFor(`D:\Repo`, `D:\Repo\sub\b.txt`, "a\nchanged\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[] mod=[1] del=[]" {
		t.Fatalf("标记 = %s", got)
	}
	want := []string{"--no-optional-locks rev-parse --show-toplevel HEAD", "--no-optional-locks show abcdef:sub/b.txt"}
	if !reflect.DeepEqual(*calls, want) {
		t.Fatalf("调用序列 = %v，期望 %v", *calls, want)
	}
}

// 一次提交都没有的新仓库：HEAD 取不到任何提交，文本按空处理（全部算新增），且同样缓存。
func TestLineMarksUnbornHead(t *testing.T) {
	s := New(Deps{})
	calls := installFakeRun(s, nil)
	primeStatus(s, "D:/Repo", unbornHead)
	marks, err := s.GitLineMarksFor("D:/Repo", "D:/Repo/a.txt", "a\nb\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[0 1] mod=[] del=[]" {
		t.Fatalf("标记 = %s", got)
	}
	if _, err = s.GitLineMarksFor("D:/Repo", "D:/Repo/a.txt", "a\n"); err != nil {
		t.Fatal(err)
	}
	want := []string{"--no-optional-locks show HEAD:a.txt"}
	if !reflect.DeepEqual(*calls, want) {
		t.Fatalf("调用序列 = %v，期望 %v", *calls, want)
	}
}

// HEAD 未知（没刷过状态，现问也只拿到仓库根）：不能缓存——「HEAD:路径」取到的文本会随提交
// 变，按空提交号缓存的话提交之后会一直读到旧文本。
func TestLineMarksDoesNotCacheWhenHeadUnknown(t *testing.T) {
	s := New(Deps{})
	calls := []string{}
	headText := "v1\n"
	s.run = func(dir string, args []string, timeoutMs int) (string, string, int, error) {
		calls = append(calls, strings.Join(args, " "))
		switch strings.Join(args, " ") {
		case "--no-optional-locks rev-parse --show-toplevel HEAD":
			return "D:/Repo\n", "", 128, nil // 只有仓库根这一行
		case "--no-optional-locks show HEAD:a.txt":
			return headText, "", 0, nil
		}
		return "", "", 128, nil
	}
	marks, err := s.GitLineMarksFor(`D:\Repo`, `D:\Repo\a.txt`, "v1\nv2\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[1] mod=[] del=[]" {
		t.Fatalf("标记 = %s", got)
	}
	headText = "v1\nv2\n" // 提交之后 HEAD 里有了这一行
	if marks, err = s.GitLineMarksFor(`D:\Repo`, `D:\Repo\a.txt`, "v1\nv2\n"); err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[] mod=[] del=[]" {
		t.Fatalf("提交之后应重新取 HEAD 文本，得到 %s", got)
	}
	want := []string{
		"--no-optional-locks rev-parse --show-toplevel HEAD", "--no-optional-locks show HEAD:a.txt",
		"--no-optional-locks rev-parse --show-toplevel HEAD", "--no-optional-locks show HEAD:a.txt",
	}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("调用序列 = %v\n期望每次都是「探针 + 取文本」两条：%v", calls, want)
	}
}

// 文件不在仓库里：空基线，不调 git。
func TestLineMarksOutsideRepo(t *testing.T) {
	s := New(Deps{})
	calls := installFakeRun(s, nil)
	primeStatus(s, "D:/Repo", "abc")
	marks, err := s.GitLineMarksFor("D:/Repo", `E:\elsewhere\x.txt`, "x\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[0] mod=[] del=[]" || len(*calls) != 0 {
		t.Fatalf("标记 = %s，调用 = %v", got, *calls)
	}
	if _, err = s.GitLineMarksFor("", "x", ""); err == nil {
		t.Fatal("缺目录 / 路径应报错")
	}
}

func TestHeadTextCacheBounds(t *testing.T) {
	c := newHeadTextCache()
	for i := 0; i < headTextMaxEntries+5; i++ {
		c.put(headTextKey{rel: fmt.Sprint(i)}, "x")
	}
	if len(c.items) != headTextMaxEntries {
		t.Fatalf("缓存条目 %d，上限 %d", len(c.items), headTextMaxEntries)
	}
	if _, ok := c.get(headTextKey{rel: "0"}); ok {
		t.Fatal("最久没用的应被淘汰")
	}
	if _, ok := c.get(headTextKey{rel: fmt.Sprint(headTextMaxEntries + 4)}); !ok {
		t.Fatal("最近放入的不应被淘汰")
	}
	// 单条超大文本：不会把淘汰循环卡死，也不会把容量撑破
	c.put(headTextKey{rel: "huge"}, strings.Repeat("x", headTextMaxBytes+1))
	if c.bytes > headTextMaxBytes {
		t.Fatalf("缓存占用 %d 字节，超过上限 %d", c.bytes, headTextMaxBytes)
	}
}

// 真实 git：HEAD 文本按提交 oid 取，提交之后 HEAD 变了、内容没变也该清空标记。
func TestLineMarksRealRepo(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过行级标记集成测试")
	}
	dir := t.TempDir()
	gitTestCmd(t, dir, "init")
	gitTestCmd(t, dir, "config", "user.email", "test@example.com")
	gitTestCmd(t, dir, "config", "user.name", "Test")
	gitTestCmd(t, dir, "config", "core.autocrlf", "false")
	gitTestCmd(t, dir, "config", "commit.gpgsign", "false")
	file := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(file, []byte("a\nb\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitTestCmd(t, dir, "add", "a.txt")
	gitTestCmd(t, dir, "commit", "-m", "init")
	s := New(Deps{})
	if st, err := s.GitStatusFor(dir); err != nil || !st.Available || st.Head == "" {
		t.Fatalf("状态不可用：st=%#v err=%v", st, err)
	}
	marks, err := s.GitLineMarksFor(dir, file, "a\nB\nc\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[2] mod=[1] del=[]" {
		t.Fatalf("改动后的标记 = %s", got)
	}
	if err := os.WriteFile(file, []byte("a\nB\nc\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitTestCmd(t, dir, "commit", "-am", "change")
	s.touch(dir) // 变更类绑定会做；这里直接调 git，手动失效一次
	if st, err := s.GitStatusFor(dir); err != nil || len(st.Entries) != 0 {
		t.Fatalf("提交后应是干净工作区：st=%#v err=%v", st, err)
	}
	if marks, err = s.GitLineMarksFor(dir, file, "a\nB\nc\n"); err != nil {
		t.Fatal(err)
	}
	if got := marksOf(marks); got != "add=[] mod=[] del=[]" {
		t.Fatalf("提交后内容与 HEAD 一致，标记应清空，得到 %s", got)
	}
}
