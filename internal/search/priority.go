package search

import (
	"path/filepath"
	"strings"
)

// priority.go：搜索结果的通用降权分与档位切分。
//
// 分数只依赖相对路径（不读文件内容、不认任何工作区专属目录名），两条扫描路径
// （rg / 内置）能算出同一个值；分数本身不进结果，只用来决定「进哪一趟扫描」，
// 档内仍按文件名命中 / 路径序排——与 VS Code / Zed / IntelliJ 的文本搜索一致：
// 不做内容相关性重排，噪音靠忽略信号分档处理。
const (
	// 降权信号。加总后按下面的阈值切档。
	penaltyGitIgnored  = 40 // 被根 .gitignore 忽略：参考实现默认直接不搜（VS Code 靠 --no-ignore 关闭）
	penaltyArchived    = 25 // 归档/备份命名：backup、snapshot、日期段、*.orig
	penaltyArtifact    = 20 // 构建产物：复用 searchArtifactDirs / searchArtifactSuffixes
	penaltyLowValueExt = 15 // 过程性文件：patch / diff / log / lock
	penaltyDocExt      = 10 // 文档：md / txt / rst——是材料，不是实现
	penaltyOtherExt    = 5  // 其它非源码文本：html / json / yaml / xml
	penaltyDeepSegment = 2  // 每多一层路径加 2 分
	penaltyDeepMax     = 10 // 深度惩罚封顶
	deepSegments       = 6  // 超过这个层数才算「深路径」

	// 档位：0 源码档（第一趟）、1 产物档、2 归档档（最后补扫）。
	tierSource   = 0
	tierArtifact = 1
	tierArchive  = 2

	// 切档阈值：penaltyGitIgnored 单独就足以进归档档。
	tierArchiveCut  = penaltyGitIgnored
	tierArtifactCut = penaltyArtifact
)

// searchArchivedNames 整段命中（大小写不敏感）即视为归档命名。
// 只收「作为路径段几乎只出现在归档/备份里」的词，避免把 old.ts 这类普通文件降档。
var searchArchivedNames = []string{"backup", "bak", "snapshot", "archive"}

// searchArchivedSuffixes 文件名后缀命中即视为归档命名（编辑器/补丁工具的残留）。
var searchArchivedSuffixes = []string{".orig", ".rej", "~"}

// searchLowValueSuffixes 过程性文件：内容是过程记录而不是实现。
// .map / .min.js 已由 searchArtifactSuffixes 覆盖，这里不重复。
var searchLowValueSuffixes = []string{".patch", ".diff", ".log", ".lock"}

// searchDocSuffixes 文档类（含根目录 CHANGELOG / README 这类大文件）：
// 命中的是这个功能的说明或历史，排在实现代码之后。
var searchDocSuffixes = []string{".md", ".markdown", ".txt", ".rst", ".adoc"}

// searchOtherSuffixes 其它非源码文本：页面、配置与结构化数据。
// 它们常是答案的一部分（设置项文案就在 index.html），所以权重低于文档。
var searchOtherSuffixes = []string{".html", ".htm", ".json", ".yaml", ".yml", ".toml", ".ini", ".csv", ".xml"}

// searchArchivedSegment 路径段是否为归档命名：整段等于表内词、含 6 位以上连续数字
// （20261119-025342、backup-20261207），或带归档后缀（.orig / .rej / ~）。
func searchArchivedSegment(seg string) bool {
	if seg == "" {
		return false
	}
	for _, name := range searchArchivedNames {
		if seg == name {
			return true
		}
	}
	for _, suffix := range searchArchivedSuffixes {
		if strings.HasSuffix(seg, suffix) {
			return true
		}
	}
	return hasLongDigitRun(seg)
}

// hasLongDigitRun 段内是否有 6 位以上连续数字。手写扫描避免每次调用都走正则。
func hasLongDigitRun(s string) bool {
	run := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			run++
			if run >= 6 {
				return true
			}
			continue
		}
		run = 0
	}
	return false
}

// pathPenalty 相对路径的降权分（0 表示没有任何降权信号）。
// gitIgnored 由调用方按根 .gitignore 判定后传入——打分与判定分开，便于两条路径共用同一张表。
func pathPenalty(rel string, gitIgnored bool) int {
	rel = strings.ToLower(strings.Trim(strings.ReplaceAll(rel, "\\", "/"), "/"))
	penalty := 0
	if gitIgnored {
		penalty += penaltyGitIgnored
	}
	if rel == "" || rel == "." {
		return penalty
	}
	segs := strings.Split(rel, "/")
	for _, seg := range segs {
		if searchArchivedSegment(seg) {
			penalty += penaltyArchived
			break // 一次归档命中足够，不按层数叠加
		}
	}
	if searchIsArtifactPath(rel) {
		penalty += penaltyArtifact
	}
	switch {
	case hasAnySuffix(rel, searchLowValueSuffixes):
		penalty += penaltyLowValueExt
	case hasAnySuffix(rel, searchDocSuffixes):
		penalty += penaltyDocExt
	case hasAnySuffix(rel, searchOtherSuffixes):
		penalty += penaltyOtherExt
	}
	if deep := len(segs) - deepSegments; deep > 0 {
		penalty += min(deep*penaltyDeepSegment, penaltyDeepMax)
	}
	return penalty
}

// hasAnySuffix 路径是否以表内任一后缀结尾（rel 已小写）。
func hasAnySuffix(rel string, suffixes []string) bool {
	for _, suffix := range suffixes {
		if strings.HasSuffix(rel, suffix) {
			return true
		}
	}
	return false
}

// penaltyTier 把降权分映射到档位。阈值是唯一的口径：分数怎么调都不影响
// 调用方，档位只有三档，排序与拼接都按它来。
func penaltyTier(penalty int) int {
	switch {
	case penalty >= tierArchiveCut:
		return tierArchive
	case penalty >= tierArtifactCut:
		return tierArtifact
	default:
		return tierSource
	}
}

// searchPathTier 把降权分映射到档位（两条扫描路径共用的便捷入口）。
func searchPathTier(rel string, gitIgnored bool) int {
	return penaltyTier(pathPenalty(rel, gitIgnored))
}

// loadGitIgnore 读取扫描根下的 .gitignore（与 search-ignore 同一套解析器与 mtime 缓存）。
// 返回 nil 表示没有该文件——打分时按「未被忽略」处理。
// 只读根一级：嵌套 .gitignore 的路径会退化成「未忽略」，宁可少降权也不误降。
// 语法按简化版处理（尾部 / 去掉后也匹配同名文件、/ 前缀按根相对），打分用途足够。
func loadGitIgnore(root string) *IgnoreRules {
	return LoadIgnoreRulesAt(filepath.Join(root, ".gitignore"))
}

// gitIgnored 根 .gitignore 是否覆盖该相对路径。只用于打分，不参与排除——
// search-ignore 才是否决权，.gitignore 只决定「排在多后面」。
func (s *searchSpec) gitIgnored(name, rel string) bool {
	return s.git != nil && s.git.shouldSkip(name, filepath.ToSlash(rel))
}

// tierRank 单文件的档位与降权分（searchSpec.tierCache 的一项）。
type tierRank struct {
	tier    int
	penalty int
}

// pathTier 组合判定：给一个文件路径算出档位与降权分。两条扫描路径共用这一处口径。
// 档位决定「进哪一趟扫描」，分数决定「同一档内的先后」。
// 结果按相对路径缓存在 spec 上：同一次检索里收集阶段与文件名兜底扫描会重复问同一个
// 文件，而 .gitignore 规则数可能上千（逐文件列举式），不缓存等于把整表匹配跑两遍。
func (s *searchSpec) pathTier(name, rel string) (tier, penalty int) {
	if cached, ok := s.tierCache[rel]; ok {
		return cached.tier, cached.penalty
	}
	penalty = pathPenalty(rel, s.gitIgnored(name, rel))
	tier = penaltyTier(penalty)
	if s.tierCache == nil {
		s.tierCache = make(map[string]tierRank, 64)
	}
	s.tierCache[rel] = tierRank{tier: tier, penalty: penalty}
	return tier, penalty
}
