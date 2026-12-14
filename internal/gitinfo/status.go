// status.go：git 状态查询（文件树角标 / 提交面板 / AI 的 Git 入口共用）。从 gitinfo.go 拆出。
//
// StatusFor 原来每轮 5 次 git 调用；每次调用的固定开销约 80 ms（launcher → 真 git → conhost
// 三个进程），这条链上的成本几乎全是它。现在 3 次：
//
//	rev-parse --is-inside-work-tree --show-toplevel --abbrev-ref HEAD   探针：在不在仓库里 / 仓库根 / 分支
//	status --porcelain=v2 -z --branch --untracked-files=all             已跟踪变更 + 未跟踪文件逐文件 + HEAD 提交
//	ls-files --others --ignored --exclude-standard --directory          忽略项（只给文件树灰显）
//
// 两条取舍都是量出来的（Gitee issue IL0NFQ 的后续治理）：
//
//	· --ignored 不能留在 status 里。status --ignored 会把被忽略目录逐个走一遍：本仓库实测
//	  258 ms，去掉它 86 ms，差值几乎全在 .cadt/（约 158 ms，且随目录体积增长）。ls-files 配
//	  --directory 对被忽略目录只折叠不进入，同一个集合的目录遍历只要 15 ms。
//	· 未跟踪文件由 -uall 逐文件给出，不再单独跑 ls-files --others——两者是同一份清单。
package gitinfo

import (
	"hash/fnv"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

// gitReadArgs 给后台的只读调用加上 --no-optional-locks（GIT_OPTIONAL_LOCKS=0 的命令行形式）。
//
// git status 默认会「顺手」把刷新过的索引写回 .git/index，写回期间持有 index.lock：与用户
// 或 AI 代理同时跑的 add / commit 相撞就是「index.lock exists」，写回本身还会触发别的工具的
// 文件监听。关掉它稳态零成本；代价只在「mtime 变了但内容没变」的文件上——每次 status 都要
// 重新哈希它们，直到下一次真正的 git 命令刷新索引（临时仓库实测：6000 个文件约 +150 ms）。
func gitReadArgs(sub string, args ...string) []string {
	return append([]string{"--no-optional-locks", sub}, args...)
}

type GitFileState struct {
	Path  string `json:"path"`
	State string `json:"state"` // new / modified / deleted / renamed / conflict
}

// 列表上限（对齐 JetBrains 的 vcs.unversioned.files.max.intree=1000 思路）：
// 几十万个变更 / 未跟踪文件时，条目会以 MB 级 JSON 跨进程送到前端，并在 UI 上变成
// 十万级 DOM 节点把主线程卡死。这里在数据源头截断：多出来的只计数、不返回；
// 前端按总数与 truncated 标记显示「已截断」提示，列表本身用虚拟滚动承载。
const (
	maxStatusChanges   = 2000
	maxStatusUntracked = 1000
	maxStatusIgnored   = 1000
)

type GitTreeStatus struct {
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
	Root      string `json:"root,omitempty"`
	Branch    string `json:"branch,omitempty"`
	// Head 是 HEAD 指向的提交 oid（一次提交都没有的新仓库为 "(initial)"）。HEAD 变了 =
	// 行级色条的对比基线变了，前端据此决定要不要重算已打开文件的色条。
	Head string `json:"head,omitempty"`
	// Rev 是本结果的内容指纹（根 / 分支 / HEAD / 全部条目 / 总数）。两份结果 Rev 相同 ⇔
	// 仓库状态完全没变，前端据此跳过重贴角标、重渲面包屑等一整轮后续工作。
	Rev string `json:"rev,omitempty"`
	// Stale 为真表示这次没取到状态（超时 / 失败）：条目表不是现状，是 Service 缓存层换入的
	// 上一份好结果（没有上一份时为空表）。以前这种情况返回「可用 + 空列表」，前端把超时
	// 显示成「工作区干净」、活动栏圆点消失。
	Stale bool `json:"stale,omitempty"`
	// ChangesTotal / UntrackedTotal 是工作区里完整的已跟踪变更 / 未跟踪文件计数；
	// Entries 受上限约束，可能只是前一部分（此时 Truncated 为真）。
	ChangesTotal   int  `json:"changesTotal,omitempty"`
	UntrackedTotal int  `json:"untrackedTotal,omitempty"`
	Truncated      bool `json:"truncated,omitempty"`
	// IgnoredMissing 为真表示忽略清单这次没取到（条目表里没有 ignored 项）。只给 Service 的
	// 缓存层用：它会把上一份好结果里的 ignored 项换回去，所以不出 JSON。
	IgnoredMissing bool           `json:"-"`
	Entries        []GitFileState `json:"entries"`
}

// StatusFor 返回 dir 所在仓库的文件状态（供文件树角标）。
func StatusFor(dir string) (*GitTreeStatus, error) {
	status := &GitTreeStatus{Entries: []GitFileState{}}
	dir = strings.TrimSpace(dir)
	if dir == "" {
		status.Reason = "没有打开的目录"
		return status, nil
	}
	// Plain workspaces also receive background explorer/status refreshes.
	// Do not start a process to discover that there is no executable or
	// no repository. GitRepoRoot includes ancestor and linked-tree markers.
	if _, err := exec.LookPath("git"); err != nil {
		status.Reason = gitProbeReason(dir, err)
		return status, nil
	}
	if GitRepoRoot(dir) == "" {
		status.Reason = "不在 git 仓库内"
		if _, err := os.Stat(dir); err != nil {
			status.Reason = gitProbeReason(dir, err)
		}
		return status, nil
	}
	root, branch, reason, err := repoProbe(dir)
	if err != nil {
		status.Reason = gitProbeReason(dir, err)
		return status, nil
	}
	if reason != "" {
		status.Reason = reason
		return status, nil
	}
	status.Available = true
	status.Root = root
	status.Branch = branch

	raw, code, err := gitRun(dir, gitReadArgs("status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"), 10000)
	if err != nil || code != 0 {
		// 没拿到 ≠ 工作区干净。标记过期并保留「可用 + 仓库信息」，由 Service 的缓存层换入
		// 上一份好结果；没有上一份时前端看到的是空表 + stale，而不是假装干净。
		status.Stale = true
		return status, nil
	}
	status.Head, status.Entries, status.ChangesTotal, status.UntrackedTotal, status.Truncated =
		parsePorcelainV2WithLimits(raw, root, maxStatusChanges, maxStatusUntracked)

	// 忽略清单只给文件树灰显：取不到不影响上面的结果，记一个标记让缓存层换回上一份。
	// 从仓库根跑，路径口径才与 status 一致（dir 可能是仓库子目录）。
	ignored, icode, ierr := gitRun(root, gitReadArgs("ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"), 5000)
	if ierr != nil || icode != 0 {
		status.IgnoredMissing = true
	} else {
		ignoredEntries, _ := parseIgnoredListLimited(ignored, root, maxStatusIgnored)
		status.Entries = append(status.Entries, ignoredEntries...)
	}
	status.Rev = statusRev(status)
	return status, nil
}

// repoProbe 一次 rev-parse 问出三件事：在不在工作树里、仓库根、当前分支。
// 原来是三次独立调用，每次都付一遍进程启动的固定开销。
func repoProbe(dir string) (root, branch, reason string, err error) {
	// 用 gitRunOut：退出码非 0 时 gitRun 会把 stderr 并进文本，行号就对不上了
	out, _, code, err := gitRunOut(dir, gitReadArgs("rev-parse", "--is-inside-work-tree", "--show-toplevel", "--abbrev-ref", "HEAD"), 5000)
	if err != nil {
		return "", "", "", err
	}
	root, branch, reason = parseRepoProbe(out, code)
	return root, branch, reason, nil
}

// parseRepoProbe 按行解析合并 rev-parse 的输出：第 1 行在不在工作树里，第 2 行仓库根，
// 第 3 行当前分支。
//
// 不按退出码一刀切：一次提交都没有的新仓库里 --abbrev-ref HEAD 会先打印 HEAD 再以 128
// 退出（fatal: ambiguous argument 'HEAD'），前两行仍然有效。旧口径是「分支查询失败则分支
// 留空、仓库根照常取」，这里保持一致——所以分支只在退出码为 0 时取。
func parseRepoProbe(out string, code int) (root, branch, reason string) {
	lines := strings.Split(strings.TrimRight(out, "\r\n"), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) != "true" {
		return "", "", "不在 git 仓库内"
	}
	if len(lines) > 1 {
		root = strings.TrimSpace(lines[1])
	}
	if code == 0 && len(lines) > 2 {
		branch = strings.TrimSpace(lines[2])
	}
	return root, branch, ""
}

// gitBadgeState 返回细分状态：untracked/added/modified/deleted/renamed/conflict/ignored。
func gitBadgeState(x, y byte) string {
	if x == '!' || y == '!' {
		return "ignored"
	}
	if x == '?' || y == '?' {
		return "untracked"
	}
	if x == 'U' || y == 'U' {
		return "conflict"
	}
	if x == 'D' || y == 'D' {
		return "deleted"
	}
	if x == 'R' || y == 'R' {
		return "renamed"
	}
	if x == 'A' || x == 'C' {
		return "added"
	}
	if y == 'M' || y == 'T' || x == 'M' || x == 'T' {
		return "modified"
	}
	return "modified"
}

// badgeStateV2 把 porcelain v2 的 <XY> 折成角标状态：v2 用 '.' 表示「这一级没变化」，
// 对应 v1 里的空格，其余字母两版一致。
func badgeStateV2(xy string) string {
	x, y := xy[0], xy[1]
	if x == '.' {
		x = ' '
	}
	if y == '.' {
		y = ' '
	}
	return gitBadgeState(x, y)
}

// unbornHead 是 porcelain v2 在 HEAD 不指向任何提交时给出的 oid 文本。
const unbornHead = "(initial)"

// parsePorcelainV2 解析 `git status --porcelain=v2 -z --branch --untracked-files=all` 的输出，
// 返回 HEAD 提交 oid 与条目（已跟踪变更 + 未跟踪文件；路径拼成绝对路径、正斜杠）。
//
// 记录形态（-z：记录之间、记录内部的两个路径之间都是 NUL；路径原样输出、不做引号转义，
// 所以**路径可以含空格**，不能按「最后一个空格字段」取路径）：
//
//	# branch.oid <oid>
//	# branch.head <name>
//	1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
//	2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path> NUL <origPath>   改名 / 复制
//	u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>                    未合并
//	? <path>                                                             未跟踪
//
// 改名记录里的 <X><score>（如 R100）是后来加的独立字段，旧版 git 没有它；两种形态都认。
// 已知极限：旧版 git 上一个改名后的新路径恰好以「R100 」这类前缀开头时，首段会被当成
// 相似度字段剥掉——要同时满足旧版 git 与这种路径名，不作处理。
func parsePorcelainV2(raw, root string) (head string, entries []GitFileState) {
	head, entries, _, _, _ = parsePorcelainV2WithLimits(raw, root, 0, 0)
	return head, entries
}

// parsePorcelainV2WithLimits 是 parsePorcelainV2 的限流形态：maxChanges / maxUntracked
// <= 0 表示不限；超过上限的条目只计数不落进 entries（truncated 标记为真）。
// 遍历仍然走完整份输出，所以总数是精确的。
func parsePorcelainV2WithLimits(raw, root string, maxChanges, maxUntracked int) (
	head string, entries []GitFileState, changesTotal, untrackedTotal int, truncated bool) {
	entries = []GitFileState{}
	keptChanges, keptUntracked := 0, 0
	emit := func(path, state string) {
		if state == "untracked" {
			untrackedTotal++
			if maxUntracked > 0 && keptUntracked >= maxUntracked {
				truncated = true
				return
			}
			keptUntracked++
			entries = append(entries, absFileState(root, path, state))
			return
		}
		changesTotal++
		if maxChanges > 0 && keptChanges >= maxChanges {
			truncated = true
			return
		}
		keptChanges++
		entries = append(entries, absFileState(root, path, state))
	}
	parts := strings.Split(raw, "\x00")
	for i := 0; i < len(parts); i++ {
		rec := parts[i]
		if rec == "" {
			continue
		}
		switch rec[0] {
		case '#':
			if oid, ok := strings.CutPrefix(rec, "# branch.oid "); ok {
				head = strings.TrimSpace(oid)
			}
		case '1':
			if path, ok := v2Path(rec, 8); ok {
				emit(path, badgeStateV2(rec[2:4]))
			}
		case '2':
			i++ // 改名记录后面还跟着一个 NUL 字段（原路径），跳过
			// 旧版 git 没有相似度字段；新版在路径前多一个**独立**字段（R100 / C75）
			fields := strings.SplitN(rec, " ", 10)
			path, ok := "", false
			if len(fields) == 10 && isRenameScore(fields[8]) {
				path, ok = fields[9], true
			} else if path, ok = v2Path(rec, 8); !ok {
				continue
			}
			emit(path, badgeStateV2(rec[2:4]))
		case 'u':
			if path, ok := v2Path(rec, 10); ok {
				emit(path, badgeStateV2(rec[2:4]))
			}
		case '?':
			emit(rec[2:], "untracked")
		}
	}
	return head, entries, changesTotal, untrackedTotal, truncated
}

// v2Path 返回记录里第 n 个空格之后的部分（n 从 1 计）。表头字段都不含空格，所以从第 n 个
// 空格起到记录结尾正好是路径——路径自己带空格也不会被截断。
func v2Path(rec string, n int) (string, bool) {
	parts := strings.SplitN(rec, " ", n+1)
	if len(parts) != n+1 || parts[n] == "" {
		return "", false
	}
	return parts[n], true
}

// isRenameScore 认改名记录里的相似度字段：字母 R 或 C 加 1–3 位数字（R100 / C75）。
func isRenameScore(field string) bool {
	if len(field) < 2 || len(field) > 4 || (field[0] != 'R' && field[0] != 'C') {
		return false
	}
	for i := 1; i < len(field); i++ {
		if field[i] < '0' || field[i] > '9' {
			return false
		}
	}
	return true
}

// parseIgnoredList 解析 `git ls-files --others --ignored --exclude-standard --directory -z`：
// 只列被忽略的未跟踪项，--directory 让整个被忽略的目录折叠成一条（带尾斜杠、不进入）。
//
// 与原来的 status --ignored 相比，这里会多列出「自身没被规则命中、里面只有被忽略文件」的
// 目录里的文件，以及空的被忽略目录——都是灰显范围的严格超集，不会丢掉任何原来灰显的行。
func parseIgnoredList(raw, root string) []GitFileState {
	entries, _ := parseIgnoredListLimited(raw, root, 0)
	return entries
}

// parseIgnoredListLimited 与 parseIgnoredList 同口径，但最多保留 limit 条（<= 0 不限），
// 并返回忽略项总数。忽略清单只用于文件树灰显，截断后顶多少灰显一部分，不影响主列表。
func parseIgnoredListLimited(raw, root string, limit int) (entries []GitFileState, total int) {
	entries = []GitFileState{}
	for _, p := range strings.Split(raw, "\x00") {
		if p == "" {
			continue
		}
		total++
		if limit > 0 && len(entries) >= limit {
			continue
		}
		entries = append(entries, absFileState(root, strings.TrimSuffix(p, "/"), "ignored"))
	}
	return entries, total
}

// absFileState 把仓库相对路径拼成绝对路径（正斜杠）。root 为空时得到相对路径，
// 与拆分前的行为一致（rev-parse 没给出仓库根时前端按工作区目录兜底）。
func absFileState(root, relPath, state string) GitFileState {
	return GitFileState{
		Path:  filepath.ToSlash(filepath.Join(root, filepath.FromSlash(relPath))),
		State: state,
	}
}

// statusRev 是结果的内容指纹（FNV-1a，16 进制）。条目顺序 = git 的输出顺序（按路径有序），
// 后面追加忽略清单，所以同一仓库状态下两次计算的指纹稳定。
func statusRev(st *GitTreeStatus) string {
	var b strings.Builder
	writeField := func(s string) {
		b.WriteString(s)
		b.WriteByte(0)
	}
	writeField(st.Root)
	writeField(st.Branch)
	writeField(st.Head)
	writeField(strconv.Itoa(st.ChangesTotal))
	writeField(strconv.Itoa(st.UntrackedTotal))
	if st.Truncated {
		writeField("truncated")
	} else {
		writeField("complete")
	}
	for _, e := range st.Entries {
		writeField(e.Path)
		writeField(e.State)
	}
	h := fnv.New64a()
	_, _ = h.Write([]byte(b.String()))
	return strconv.FormatUint(h.Sum64(), 16)
}
