// statuscache.go：git 状态的在飞合并与「上一份好结果」。由 Service 持有，不是包级单例。
//
// 为什么需要它（一进程多窗口之后）：
//
//	· 同一仓库的状态被多个窗口各自查询（主窗口 / AI 浮窗 / 多工作区窗口）。文件一变，
//	  workspace-changed 是广播，几个窗口会在几毫秒内各发一次 GitStatusFor——不合并就是
//	  同一份 git status 并发跑 N 遍。
//	· status 超时不能显示成「工作区干净」。失败时换入上一份好结果并打上 Stale。
package gitinfo

import (
	"strings"
	"sync"

	"datalens/internal/pathkey"
)

// statusCacheMaxRepos 最多记住多少个目录：多工作区来回切换后，最久没用的那个被淘汰。
const statusCacheMaxRepos = 32

type statusFlight struct {
	done   chan struct{}
	result *GitTreeStatus
	// epoch 是发起时的失效纪元。之后只要有过变更动作（纪元变了），新到的调用就不再并入它：
	// 它算的是动作之前的状态。按键摘除做不到这一点——变更动作传的目录与状态查询传的可以
	// 不是同一个（回滚传仓库根、状态查询传工作区目录，工作区是仓库子目录时两者不同键）。
	epoch uint64
}

type statusRepo struct {
	seq      uint64        // 最近一次使用序号（淘汰用）
	inflight *statusFlight // 正在计算的那一次；被 invalidate 摘掉后为 nil
	last     *GitTreeStatus
	hasLast  bool
}

type statusCache struct {
	mu    sync.Mutex
	seq   uint64
	epoch uint64 // 每次失效 +1：在它之前发起的计算不被并入、不落账
	repos map[string]*statusRepo
}

func newStatusCache() *statusCache {
	return &statusCache{repos: map[string]*statusRepo{}}
}

func statusKey(dir string) string {
	return pathkey.Fold(strings.TrimRight(strings.TrimSpace(dir), "/\\"))
}

// get 返回 dir 的状态：有在飞的那次就并入它，否则现算一次。
// 并入只认「当前挂着、且发起于最近一次失效之后」的那次——invalidate 之后到达的调用各自重算。
func (c *statusCache) get(dir string, compute func() *GitTreeStatus) *GitTreeStatus {
	key := statusKey(dir)
	c.mu.Lock()
	c.seq++
	repo := c.repos[key]
	if repo == nil {
		c.evictLocked()
		repo = &statusRepo{}
		c.repos[key] = repo
	}
	repo.seq = c.seq
	if fl := repo.inflight; fl != nil && fl.epoch == c.epoch {
		c.mu.Unlock()
		<-fl.done
		return fl.result
	}
	fl := &statusFlight{done: make(chan struct{}), epoch: c.epoch}
	repo.inflight = fl
	c.mu.Unlock()

	res := compute()

	c.mu.Lock()
	// 计算期间被 invalidate 摘掉了（或纪元变了、被新的一次顶替）：这次结果反映的是变更之前
	//（或中途）的状态，既不回填，也不当「上一份好结果」。发起与并入它的调用方拿到的仍是
	// 这次的结果。
	if repo.inflight == fl {
		repo.inflight = nil // 无论纪元是否变过都要摘：挂着的槽会让这个条目淘汰不掉
		if fl.epoch == c.epoch {
			res = c.settleLocked(repo, res)
		}
	}
	fl.result = res
	close(fl.done)
	c.mu.Unlock()
	return res
}

// invalidate 在会改动仓库状态的操作前后调用：
//
//   - 纪元 +1：此后到达的调用（任何目录）不再并入动作前就在飞的那次。回滚 / 提交后的显式
//     刷新必须读到动作之后的状态，并入「动作前就在飞」的那次会让面板闪回旧状态；
//   - 丢掉这个目录的上一份好结果——它已经过期，不该再顶替失败的结果。
func (c *statusCache) invalidate(dir string) {
	key := statusKey(dir)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.epoch++
	repo := c.repos[key]
	if repo == nil {
		return
	}
	repo.inflight = nil
	repo.last, repo.hasLast = nil, false
}

// repoOf 返回 dir 上一次完整成功的状态结果里的仓库根与 HEAD（给行级色条复用）。
func (c *statusCache) repoOf(dir string) (root, head string, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	repo := c.repos[statusKey(dir)]
	if repo == nil || !repo.hasLast || repo.last == nil || !repo.last.Available {
		return "", "", false
	}
	return repo.last.Root, repo.last.Head, true
}

// settleLocked 把一次计算结果落账：失败时用上一份好结果补位，成功时更新上一份好结果。
func (c *statusCache) settleLocked(repo *statusRepo, res *GitTreeStatus) *GitTreeStatus {
	if res.Stale {
		// 只在同一个仓库里补位：探针这次给出的仓库根与上一份不同（同一个目录换了仓库 /
		// 被删了又建），上一份描述的就是别的仓库，不能顶上去。
		if !repo.hasLast || statusKey(repo.last.Root) != statusKey(res.Root) {
			return res
		}
		out := *repo.last
		out.Stale = true // 整份沿用上一份（分支 / HEAD / 条目 / 指纹是配套的，不逐字段混搭）
		return &out
	}
	if !res.Available {
		repo.last, repo.hasLast = nil, false // 这个目录不再是仓库，上一份不能再用
		return res
	}
	if res.IgnoredMissing && repo.hasLast {
		// 忽略清单这次没取到：条目表里换回上一份的 ignored 项，其余（变更 / 未跟踪）是新鲜的
		out := *res
		out.Entries = swapIgnored(res.Entries, repo.last.Entries)
		out.IgnoredMissing = false
		out.Rev = statusRev(&out)
		res = &out
	}
	repo.last, repo.hasLast = res, true
	return res
}

// swapIgnored 保留 fresh 里的非 ignored 条目，追加 last 里的 ignored 条目。
func swapIgnored(fresh, last []GitFileState) []GitFileState {
	out := make([]GitFileState, 0, len(fresh)+len(last))
	for _, e := range fresh {
		if e.State != "ignored" {
			out = append(out, e)
		}
	}
	for _, e := range last {
		if e.State == "ignored" {
			out = append(out, e)
		}
	}
	return out
}

// evictLocked 超出上限时淘汰最久没用的目录；正在计算的那个先留着，免得把在飞的调用丢了。
func (c *statusCache) evictLocked() {
	for len(c.repos) >= statusCacheMaxRepos {
		var oldestKey string
		var oldest *statusRepo
		for k, r := range c.repos {
			if r.inflight != nil {
				continue
			}
			if oldest == nil || r.seq < oldest.seq {
				oldestKey, oldest = k, r
			}
		}
		if oldest == nil {
			return
		}
		delete(c.repos, oldestKey)
	}
}
