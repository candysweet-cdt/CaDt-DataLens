// Project map discovery ranks paths first, then reads at most twelve files.
// Results are line locators only. The caller must preview and re-read the evidence.
package fileio

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

type mapHit struct {
	Path   string `json:"path"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
	score  int
	length int
}

func mapTerms(q string) map[string]int {
	terms := map[string]int{}
	for _, part := range regexp.MustCompile("[a-z][a-z0-9_]{2,63}|[\\p{Han}]{2,}").FindAllString(strings.ToLower(q), -1) {
		if strings.Contains(" dlmap map main src ", " "+part+" ") {
			continue
		}
		if part[0] < 128 {
			terms[part] = 6
			continue
		}
		runes := []rune(part)
		for i := 1; i < len(runes); i++ {
			terms[string(runes[i-1:i+1])] = 3
		}
	}
	// Small bilingual query expansion for common engineering topics. Exact
	// Chinese comments and identifiers always outrank translated synonyms.
	for k, v := range map[string]string{
		"压缩": "compact compress", "上下文": "context", "会话": "session", "对话": "chat",
		"回执": "receipt reconcile disk store", "回读": "读回 reconcile disk store", "丢失": "lost", "归档": "archive",
		"提交": "commit publish", "失败": "catch", "确认": "verify",
		"滚动": "scroll", "跟随": "follow", "保存": "save persist", "登录": "login auth", "权限": "permission",
		"工作区": "workspace", "窗口": "window", "搜索": "search", "导入": "import", "配置": "config",
		"流程": "flow", "缓存": "cache", "请求": "request", "网络": "network",
	} {
		if strings.Contains(q, k) {
			for _, s := range strings.Fields(v) {
				if terms[s] == 0 {
					terms[s] = 2
				}
			}
		}
	}
	return terms
}

func mapRank(text string, terms map[string]int) int {
	text = strings.ToLower(text)
	score := 0
	for term, w := range terms {
		if strings.Contains(text, term) {
			score += w
		}
	}
	return score
}

func mapPaths(ctx context.Context, h *os.Root, dir string, add func(string)) (bool, error) {
	if dir == "" {
		dir = "."
	}
	if dir != "." && CheckMapSource(dir+"/source.go") != nil {
		return false, errors.New("请指定主根内的源码子目录")
	}
	for p := filepath.FromSlash(dir); p != "."; p = filepath.Dir(p) {
		info, err := h.Lstat(p)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return false, errors.New("子目录不可用")
		}
	}
	entries := 0
	err := fs.WalkDir(h.FS(), dir, func(name string, d fs.DirEntry, err error) error {
		entries++
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if entries > 20000 {
			return fs.SkipAll
		}
		if err != nil {
			if name == dir {
				return err
			}
			return nil
		}
		if d.IsDir() {
			if name != "." && (strings.Count(name, "/") >= 16 || CheckMapSource(name+"/file.ts") != nil) {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || CheckMapSource(name) != nil {
			return nil
		}
		add(name)
		return nil
	})
	return entries > 20000, err
}

func mapSnippets(file mapHit, raw string, terms map[string]int) []mapHit {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return nil
	}
	lines := strings.Split(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(strings.TrimPrefix(raw, "\ufeff")), "\n")
	var hits []mapHit
	for i, line := range lines {
		if len(line) > 1800 {
			continue
		}
		score := mapRank(line, terms)
		if score == 0 || (file.score == 0 && score < 5) {
			continue
		}
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			score = (score + 1) / 2
		}
		if strings.Contains(line, "test(") || strings.Contains(line, "function ") || strings.Contains(line, "func ") || strings.Contains(line, "if (") || strings.Contains(line, "if(") {
			score += 2
		}
		// A line naming an exception or commit is more useful with its
		// surrounding decision and recovery than in isolation.
		for _, word := range []string{"回执", "读回", "reconcile", "publish", "commit"} {
			if terms[word] > 0 && strings.Contains(strings.ToLower(line), word) {
				score += 4
			}
		}
		if strings.Contains(line, "await ") {
			score += 2
		}
		hits = append(hits, mapHit{Path: file.Path, Start: i + 1, score: score*4 + file.score})
	}
	// Prefer clusters of distinct query terms to repeated incidental keywords.
	for i := range hits {
		center := hits[i].Start
		if hits[i].score <= file.score+8 {
			continue
		}
		start, end := max(0, center-12), min(len(lines), center+12)
		window := strings.Join(lines[start:end], "\n")
		if len(window) <= 4500 {
			hits[i].score += mapRank(window, terms) * 2
		}
	}
	sort.SliceStable(hits, func(i, j int) bool { return hits[i].score > hits[j].score })
	var out []mapHit
	for _, hit := range hits {
		if len(out) > 0 && hit.Start >= out[0].Start+3 && hit.Start <= out[0].End-3 {
			continue
		}
		first := max(1, hit.Start-23)
		last := min(len(lines), hit.Start+33)
		context := strings.Join(lines[max(0, hit.Start-6):hit.Start], "\n")
		if strings.Contains(context, "catch") || strings.Contains(lines[hit.Start-1], "Error") {
			first, last = max(1, hit.Start-43), min(len(lines), hit.Start+13)
		}
		if strings.Contains(lines[hit.Start-1], "test(") {
			first = hit.Start
		}
		for first <= last {
			size := utf8.RuneCountInString(strings.Join(lines[first-1:last], "\n"))
			if size <= 2900 {
				hit.Start, hit.End, hit.length = first, last, size
				out = append(out, hit)
				break
			}
			if last-hit.Start > 6 && hit.Start-first > 30 && strings.Contains(context, "catch") {
				last--
			} else if last-hit.Start > hit.Start-first {
				last--
			} else {
				first++
			}
		}
		if len(out) == 2 {
			break
		}
	}
	return out
}

// MapDiscover uses a confined handle for the main root. Members must go through
// MapSearchMember with revision-checked callbacks instead.
func MapDiscover(ctx context.Context, root string, r MapRequest) (any, error) {
	if r.Alias != "main" {
		return nil, errors.New("主根无效")
	}
	handle, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	defer handle.Close()
	return searchMap(ctx, r, func(add func(string)) (bool, error) {
		return mapPaths(ctx, handle, r.Name, add)
	}, func(path string) (string, error) { return mapSourceText(handle, path) })
}

func searchMap(ctx context.Context, r MapRequest, walk func(func(string)) (bool, error), read func(string) (string, error)) (any, error) {
	locate := r.Action == "locate"
	if locate {
		if len(r.Text) > 4096 || CheckMapSource(r.Text) != nil || !regexp.MustCompile("^sha256:[0-9a-f]{64}$").MatchString(r.Digest) ||
			r.Start < 1 || r.End < r.Start || r.End-r.Start >= 128 {
			return nil, errors.New("需先建立有效片段摘要，改名检索支持最多 128 行")
		}
	} else if len(r.Text) > 1024 || utf8.RuneCountInString(r.Text) > 240 {
		return nil, errors.New("请输入 240 字以内的问题")
	}
	terms := mapTerms(r.Text)
	if !locate && len(terms) == 0 {
		return nil, errors.New("请提供功能名或源码标识符")
	}
	var paths []mapHit
	limited, err := walk(func(name string) {
		base := strings.ToLower(filepath.Base(name))
		if !locate && (strings.HasSuffix(base, ".min.js") || strings.HasSuffix(base, ".md") || strings.HasSuffix(base, ".d.ts")) {
			return
		}
		score := mapRank(base, terms)*4 + mapRank(name, terms)
		if locate {
			if strings.EqualFold(filepath.Ext(name), filepath.Ext(r.Text)) {
				score += 40
			}
			if filepath.Dir(name) == filepath.Dir(r.Text) {
				score += 20
			}
		} else if score > 0 {
			for _, word := range []string{"flow", "run.", "service.", "store.", "disk.", "follow."} {
				if strings.Contains(base, word) {
					score += 3
				}
			}
		}
		paths = append(paths, mapHit{Path: name, score: score})
	})
	if err != nil {
		return nil, err
	}
	sort.SliceStable(paths, func(i, j int) bool {
		if paths[i].score == paths[j].score {
			return len(paths[i].Path) < len(paths[j].Path)
		}
		return paths[i].score > paths[j].score
	})
	if locate {
		return locateMapSource(ctx, r, paths, read, limited)
	}
	files := []string{}
	var first, extra []mapHit
	for _, f := range paths[:min(12, len(paths))] {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		files = append(files, f.Path)
		raw, e := read(f.Path)
		if e != nil {
			limited = true
			continue
		}
		list := mapSnippets(f, raw, terms)
		if len(list) > 0 {
			first = append(first, list[0])
			extra = append(extra, list[1:]...)
		}
	}
	all := append(first, extra...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].score > all[j].score })
	result := []mapHit{}
	budget := 24000
	for _, hit := range all {
		if hit.length > budget {
			continue
		}
		budget -= hit.length
		result = append(result, hit)
		if len(result) == 12 {
			break
		}
	}
	return map[string]any{"files": files, "ranges": result, "limited": limited || len(paths) > 12}, nil
}
