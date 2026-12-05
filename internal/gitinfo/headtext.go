// headtext.go：行级色条的对比基线——HEAD 里的文件文本，按（仓库, 路径, 提交）缓存。
//
// 色条 = 「HEAD 里的这个文件」对「编辑器当前内容」的行级差异。后者每次按键都可能变，前者
// 只在 HEAD 变化时才变：原来每次都跑两条 git（rev-parse --show-toplevel + show HEAD:path），
// 打字每停顿 300ms 就拉起两个 git 进程，每轮状态轮询又给每个已修改的打开文档各来一遍。
// 提交内容是不可变的，「提交 oid + 路径」唯一确定文本，所以可以放心缓存。
package gitinfo

import (
	"fmt"
	"strings"
	"sync"
)

const (
	// headTextMaxEntries / headTextMaxBytes 是 HEAD 文本缓存的容量上限：
	// 同时打开几十个大文件的窗口就该顶到，超了淘汰最久没用的。
	headTextMaxEntries = 64
	headTextMaxBytes   = 16 << 20
)

type headTextKey struct{ repo, rel, head string }

type headTextEntry struct {
	text string
	seq  uint64 // 最近一次使用序号（淘汰用）
}

type headTextCache struct {
	mu    sync.Mutex
	seq   uint64
	bytes int
	items map[headTextKey]headTextEntry
}

func newHeadTextCache() *headTextCache {
	return &headTextCache{items: map[headTextKey]headTextEntry{}}
}

func (c *headTextCache) get(key headTextKey) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.items[key]
	if !ok {
		return "", false
	}
	c.seq++
	e.seq = c.seq
	c.items[key] = e
	return e.text, true
}

func (c *headTextCache) put(key headTextKey, text string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if old, ok := c.items[key]; ok {
		c.bytes -= len(old.text)
	}
	c.seq++
	c.items[key] = headTextEntry{text: text, seq: c.seq}
	c.bytes += len(text)
	for len(c.items) > headTextMaxEntries || c.bytes > headTextMaxBytes {
		var oldestKey headTextKey
		var oldestSeq uint64
		found := false
		for k, e := range c.items {
			if !found || e.seq < oldestSeq {
				oldestKey, oldestSeq, found = k, e.seq, true
			}
		}
		if !found {
			return
		}
		c.bytes -= len(c.items[oldestKey].text)
		delete(c.items, oldestKey)
	}
}

// GitLineMarksFor 对比 HEAD 中的版本与传入的编辑器内容，产出行级标记。
// path 为仓库内文件的绝对路径；文件不在 HEAD 中时视为空基线（全部算新增）。
//
// 仓库根与 HEAD 取自上一次状态刷新（前端总是先有状态刷新才会有色条），HEAD 文本命中缓存时
// 整次调用不拉起任何 git 进程。还没刷过状态时退回现问一次。
func (s *Service) GitLineMarksFor(dir string, path string, content string) (*GitLineMarks, error) {
	dir = strings.TrimSpace(dir)
	path = strings.TrimSpace(path)
	if dir == "" || path == "" {
		return nil, fmt.Errorf("缺少目录或文件路径")
	}
	root, head, known := s.status.repoOf(dir)
	if !known {
		// 一条命令拿齐仓库根与 HEAD；没有任何提交的新仓库只打印第一行并以 128 退出
		out, _, _, err := s.run(dir, gitReadArgs("rev-parse", "--show-toplevel", "HEAD"), 5000)
		if err != nil {
			return nil, err
		}
		lines := strings.Split(strings.TrimRight(out, "\r\n"), "\n")
		if len(lines) > 0 {
			root = strings.TrimSpace(lines[0])
		}
		if len(lines) > 1 {
			head = strings.TrimSpace(lines[1])
		}
	}
	rel := repoRelPath(root, path)
	if rel == "" {
		return computeLineMarks("", content), nil // 不在仓库里（或仓库根没拿到）：空基线
	}
	if head == "" {
		// 不知道 HEAD 指向哪个提交就不能缓存（提交之后会一直读到旧文本）：每次现取
		return computeLineMarks(s.fetchHeadText(root, rel, ""), content), nil
	}
	key := headTextKey{repo: root, rel: rel, head: head}
	text, ok := s.headText.get(key)
	if !ok {
		text = s.fetchHeadText(root, rel, head)
		s.headText.put(key, text)
	}
	return computeLineMarks(text, content), nil
}

// fetchHeadText 取 head 提交里 rel 的文本。按提交 oid 取而不是按会动的 HEAD：键与值一一
// 对应，缓存才成立。那个提交里没有这个文件（或取不到）时按空文本处理，与旧行为一致。
func (s *Service) fetchHeadText(root, rel, head string) string {
	spec := "HEAD:" + rel
	if head != "" && head != unbornHead {
		spec = head + ":" + rel
	}
	out, _, code, err := s.run(root, gitReadArgs("show", spec), 10000)
	if err != nil || code != 0 {
		return ""
	}
	return out
}
