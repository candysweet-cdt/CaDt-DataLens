package search

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// 用户自定义搜索排除表：<工作区根>/.cadt/config/search-ignore。
//
// 语法（gitignore 简化版）：
//   - 一行一条；空行与 # 开头的行为注释。
//   - ! 前缀取反：后匹配的规则覆盖先匹配的规则（! 即「重新包含」）。
//   - 不含 / 的模式按路径每一段的名字匹配（如 .aoci 排除任意层级的 .aoci 目录/文件）。
//   - 含 / 的模式按相对扫描根的路径 glob 匹配（如 .cadt/tmp、docs/**/*.bak）。
//
// LoadIgnoreRules 先注入 defaultIgnoreNames（node_modules / .git / .venv 等）作为默认
// 软忽略，再追加用户规则；用户写 !node_modules 即可覆盖默认、重新包含该目录。
// 该表作用于 UI 全局搜索 / AI search_text / glob / 目录树 list_dir / 目录结构导出；
// 硬编码表 SkipDir / SkipPath 保持独立（wipeguard 结构指纹、worktree 跳过不接用户配置）。
// 根自身永不命中——从子目录发起的检索不受影响。
// 纯解析入口 LoadIgnoreRulesAt 供认知索引的 <root>/.cogignore 复用（它不注入默认规则，
// internal/cognition：可搜索 ≠ 可索引，两份排除文件刻意解耦）。

const ignoreRelPath = ".cadt/config/search-ignore"

type ignoreRule struct {
	negate  bool
	byName  bool
	pattern string
	// order 规则在文件里的原始序号（1 起）。解析时赋值，用于「按首段分桶后仍按原顺序
	// 判定」——取反覆盖语义依赖顺序。手工构造的规则（测试）order 全 0，索引会自动禁用。
	order int
}

// IgnoreRules 解析后的用户排除表。nil 表示无自定义规则。
type IgnoreRules struct {
	rules []ignoreRule

	// index 按「路径规则的首段」分桶：逐文件列举式 .gitignore（如 6106 行
	// /node_modules/xxx）里绝大多数规则只可能命中某个特定首段，普通文件不该为它们
	// 逐条跑正则。首次使用时惰性构建，规则集不可信（order 缺失）时退化为全量扫描。
	indexOnce sync.Once
	index     *ignoreIndex
}

// ignoreIndex 路径规则的首段索引；general 是按名字匹配的规则与首段带通配的规则
// （它们对任何路径都可能命中），bySeg 是首段可确定的路径规则。
type ignoreIndex struct {
	disabled bool
	general  []ignoreRule
	bySeg    map[string][]ignoreRule
}

type cachedIgnore struct {
	size    int64
	modTime time.Time
	rules   *IgnoreRules
}

var ignoreCache = struct {
	mu    sync.Mutex
	items map[string]*cachedIgnore
}{items: map[string]*cachedIgnore{}}

// LoadIgnoreRules 读取并解析 <root>/.cadt/config/search-ignore，并注入默认软忽略规则。
// 返回的规则顺序：先 defaultIgnoreNames（有序），再用户配置——后者可写 ! 前缀覆盖前者
// （如 !node_modules 重新包含）。用户配置不存在时仍返回含默认规则的实例，故返回永不为 nil。
// 按配置路径 + mtime 缓存用户部分，避免每次搜索都读盘；配置改动后下次搜索自动重载。
// 供本包搜索三路径、fsops 目录树与 structuredir 目录导出共用（四处同一口径）。
// 注意：LoadIgnoreRulesAt 保持纯解析、不注入默认——cognition 的 .cogignore 复用它，
// 两份排除文件刻意解耦（可搜索 ≠ 可索引）。
func LoadIgnoreRules(root string) *IgnoreRules {
	return loadIgnoreRulesContainer(root, "")
}

// LoadIgnoreRulesWithContainer 从宿主的 workspace 数据容器读取用户排除表。
func LoadIgnoreRulesWithContainer(root, container string) *IgnoreRules {
	return loadIgnoreRulesContainer(root, container)
}

func loadIgnoreRulesContainer(root, container string) *IgnoreRules {
	merged := &IgnoreRules{}
	for _, name := range defaultIgnoreNames {
		merged.rules = append(merged.rules, ignoreRule{pattern: name, byName: true})
	}
	for _, path := range defaultIgnorePaths {
		merged.rules = append(merged.rules, ignoreRule{pattern: path})
	}
	root = strings.TrimSpace(root)
	if root == "" {
		renumberRules(merged.rules)
		return merged
	}
	base := root
	if container = strings.TrimSpace(container); container != "" {
		base = container
	}
	// 用户部分来自缓存实例：拼接到新 slice，绝不 append 到缓存实例本身（避免污染缓存、
	// 让默认规则在下次调用重复叠加）。
	if user := LoadIgnoreRulesAt(filepath.Join(base, filepath.FromSlash(ignoreRelPath))); user != nil {
		merged.rules = append(merged.rules, user.rules...)
	}
	renumberRules(merged.rules)
	return merged
}

func (s *Searcher) ignoreRules(root string) *IgnoreRules {
	container := ""
	if s != nil && s.DataContainer != nil {
		if resolved, err := s.DataContainer(root); err == nil {
			container = resolved
		}
	}
	return loadIgnoreRulesContainer(root, container)
}

// renumberRules 按合并后的最终顺序重编 order（默认规则在前、用户规则在后），
// 保证索引分桶后仍能还原「后匹配覆盖先匹配」的判定顺序。
func renumberRules(rules []ignoreRule) {
	for i := range rules {
		rules[i].order = i + 1
	}
}

// LoadIgnoreRulesAt 读取并解析任意路径的 gitignore 简化版排除文件；不存在、是目录或读失败返回
// nil。缓存键 = 文件绝对路径 + mtime + 大小，多份排除文件（search-ignore / cognition 的 .cogignore）
// 互不串扰；文件改动后下次加载自动重载。
func LoadIgnoreRulesAt(path string) *IgnoreRules {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return nil
	}
	mt := info.ModTime()
	ignoreCache.mu.Lock()
	defer ignoreCache.mu.Unlock()
	if c := ignoreCache.items[path]; c != nil && c.modTime.Equal(mt) && c.size == info.Size() {
		return c.rules
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	rules := &IgnoreRules{}
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		r := ignoreRule{}
		if strings.HasPrefix(line, "!") {
			r.negate = true
			line = strings.TrimSpace(line[1:])
		}
		line = strings.TrimPrefix(line, "/") // 开头的 / 视为相对根
		line = strings.TrimSuffix(line, "/") // 尾部 / 是目录标记，去掉
		if line == "" || line == "#" {
			continue
		}
		r.byName = !strings.Contains(line, "/")
		r.pattern = line
		r.order = len(rules.rules) + 1
		rules.rules = append(rules.rules, r)
	}
	ignoreCache.items[path] = &cachedIgnore{size: info.Size(), modTime: mt, rules: rules}
	return rules
}

// match 判断单条规则是否命中当前条目（name 为条目名，rel 为相对扫描根的路径）。
func (r ignoreRule) match(name, rel string) bool {
	rel = strings.ReplaceAll(rel, "\\", "/")
	if r.byName {
		// 按名字匹配路径的每一段——遍历到任意层级的同名目录都会命中；
		// rg 路径只有文件全路径，也靠这里逐段判断。
		for _, seg := range strings.Split(rel, "/") {
			if globMatchPath(r.pattern, seg, seg) {
				return true
			}
		}
		return globMatchPath(r.pattern, name, name)
	}
	// 路径规则：匹配完整路径，也匹配任意一级父目录前缀（排除整个子树）。
	// globMatchPath 是整串精确匹配，不逐前缀就会漏掉目录下的文件。
	parts := strings.Split(rel, "/")
	for i := 1; i <= len(parts); i++ {
		if globMatchPath(r.pattern, strings.Join(parts[:i], "/"), parts[i-1]) {
			return true
		}
	}
	return false
}

// shouldSkip 按规则顺序判断，后匹配覆盖先匹配（! 取反 = 重新包含）。
func (rs *IgnoreRules) shouldSkip(name, rel string) bool {
	if rs == nil || len(rs.rules) == 0 {
		return false
	}
	rel = strings.ReplaceAll(rel, "\\", "/")
	if rel == "" || rel == "." || rel == "/" {
		return false // 根自身永不跳过
	}
	excluded := false
	for _, r := range rs.candidates(rel) {
		if r.match(name, rel) {
			excluded = !r.negate
		}
	}
	return excluded
}

// candidates 返回对本次路径可能命中的规则（保持原顺序）。按名字匹配与首段带通配的
// 规则对所有路径都可能命中，进 general；路径规则的首段是字面量时只可能命中首段相同的
// 路径，按首段分桶——逐文件列举式 .gitignore（6106 行 /node_modules/...）因此对普通
// 文件几乎零成本。
func (rs *IgnoreRules) candidates(rel string) []ignoreRule {
	rs.ensureIndex()
	if rs.index.disabled {
		return rs.rules
	}
	seg := rel
	if i := strings.IndexByte(rel, '/'); i >= 0 {
		seg = rel[:i]
	}
	seg = strings.ToLower(seg)
	extra := rs.index.bySeg[seg]
	if len(extra) == 0 {
		return rs.index.general
	}
	return mergeIgnoreRules(rs.index.general, extra)
}

// ensureIndex 惰性构建首段索引。只有「解析出来的规则」才建：order 必须严格递增，
// 手工构造的规则（测试）没有 order，直接禁用索引、退回全量扫描，语义不变。
func (rs *IgnoreRules) ensureIndex() {
	rs.indexOnce.Do(func() {
		idx := &ignoreIndex{disabled: true}
		ok := len(rs.rules) == 0
		last := 0
		if len(rs.rules) > 0 {
			ok = true
			for _, r := range rs.rules {
				if r.order <= last {
					ok = false
					break
				}
				last = r.order
			}
		}
		if !ok {
			rs.index = idx
			return
		}
		idx.disabled = false
		idx.general = make([]ignoreRule, 0, len(rs.rules))
		idx.bySeg = make(map[string][]ignoreRule, 8)
		for _, r := range rs.rules {
			if seg, literal := ruleFirstSegment(r); literal {
				idx.bySeg[seg] = append(idx.bySeg[seg], r)
				continue
			}
			idx.general = append(idx.general, r)
		}
		rs.index = idx
	})
}

// ruleFirstSegment 取路径规则首段的字面量小写值；byName 规则与首段含通配的规则返回
// false（它们对任意路径都可能命中，不能按首段短路）。
func ruleFirstSegment(r ignoreRule) (string, bool) {
	if r.byName {
		return "", false
	}
	pat := strings.TrimPrefix(r.pattern, "/")
	if pat == "" {
		return "", false
	}
	seg := pat
	if i := strings.IndexByte(pat, '/'); i >= 0 {
		seg = pat[:i]
	}
	if seg == "" || strings.ContainsAny(seg, "*?[") {
		return "", false
	}
	return strings.ToLower(seg), true
}

// mergeIgnoreRules 归并两段按 order 升序的规则（general 与某个首段桶）。
func mergeIgnoreRules(a, b []ignoreRule) []ignoreRule {
	out := make([]ignoreRule, 0, len(a)+len(b))
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		if a[i].order <= b[j].order {
			out = append(out, a[i])
			i++
			continue
		}
		out = append(out, b[j])
		j++
	}
	out = append(out, a[i:]...)
	out = append(out, b[j:]...)
	return out
}

// ShouldSkipDir / ShouldSkipFile 供搜索三路径与目录树调用，语义一致。
func (rs *IgnoreRules) ShouldSkipDir(name, rel string) bool  { return rs.shouldSkip(name, rel) }
func (rs *IgnoreRules) ShouldSkipFile(name, rel string) bool { return rs.shouldSkip(name, rel) }

// globArgs 把排除规则转成 rg 的 --glob 参数（尽力剪枝；真正口径由 skipRgHit 按规则二次过滤保底，
// 因为 Windows 上 rg 的路径型 glob 分隔符语义不可靠）。取反规则不在这里转成正向 glob：
// rg 的正向 glob 会切换成白名单模式，误把未被取反的普通文件也排除掉。
func (rs *IgnoreRules) globArgs() []string {
	if rs == nil || len(rs.rules) == 0 {
		return nil
	}
	var args []string
	for _, r := range rs.rules {
		if r.negate {
			continue
		}
		if r.byName {
			args = append(args, "--glob", "!"+r.pattern, "--glob", "!**/"+r.pattern)
		} else {
			args = append(args, "--glob", "!"+r.pattern)
		}
	}
	return args
}

// includeGlobArgs 把「非取反」规则转成正向包含 glob（归档档专用）：只搜被这些规则
// 覆盖的路径。取反规则跳过——重新包含的路径本来就属于主档，不该在归档趟重复出现。
// 与 globArgs 用同一份解析结果，保证两条扫描路径（rg / 内置）口径一致，不依赖
// rg 自己对 .gitignore / 嵌套 ignore 的解析差异。
func (rs *IgnoreRules) includeGlobArgs() []string {
	if rs == nil || len(rs.rules) == 0 {
		return nil
	}
	var args []string
	for _, r := range rs.rules {
		if r.negate {
			continue
		}
		patterns := []string{r.pattern}
		if r.byName {
			patterns = append([]string{"**/" + r.pattern}, patterns...)
		}
		for _, pattern := range patterns {
			args = append(args, "--glob", pattern)
			if !strings.HasSuffix(pattern, "/**") {
				args = append(args, "--glob", pattern+"/**")
			}
		}
	}
	return args
}

// hasIncludes 是否存在「非取反」规则；没有就说明归档档没有可圈定的范围，
// rg 的 --no-ignore 会退化成全量重扫，这时不跑归档趟。
func (rs *IgnoreRules) hasIncludes() bool {
	if rs == nil {
		return false
	}
	for _, r := range rs.rules {
		if !r.negate {
			return true
		}
	}
	return false
}

// hasNegated 是否存在重新包含规则；有则 rg 需额外跑一趟只扫描被重新包含的路径。
func (rs *IgnoreRules) hasNegated() bool {
	if rs == nil {
		return false
	}
	for _, r := range rs.rules {
		if r.negate {
			return true
		}
	}
	return false
}

// negatedGlobArgs 把取反规则转成 rg 正向 glob，供独立补扫使用。目录必须同时给出
// 子树 glob：rg 的 foo 只匹配目录本身，foo/bar 不会命中，必须显式写 foo/**。
func (rs *IgnoreRules) negatedGlobArgs() []string {
	if rs == nil || len(rs.rules) == 0 {
		return nil
	}
	var args []string
	for _, r := range rs.rules {
		if !r.negate {
			continue
		}
		patterns := []string{r.pattern}
		if r.byName {
			patterns = append(patterns, "**/"+r.pattern)
		}
		for _, pattern := range patterns {
			args = append(args, "--glob", pattern)
			if !strings.HasSuffix(pattern, "/**") {
				args = append(args, "--glob", pattern+"/**")
			}
		}
	}
	return args
}
