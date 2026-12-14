package isolation

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"datalens/internal/aipermissions"
)

// This check can only withhold a file. No matching "allow" or "ask" rule
// replaces an approval. The project file belongs to the real workspace,
// not the viewed window and never the writable agent copy.
type scopeRules map[string][]*regexp.Regexp

func projectRules(main *os.Root) (scopeRules, error) {
	dir, e := openSub(main, aipermissions.DirName, false)
	if errors.Is(e, fs.ErrNotExist) {
		return scopeRules{}, nil
	}
	if e != nil {
		return nil, e
	}
	defer dir.Close()
	b, v, e := read(dir, aipermissions.FileName)
	if e != nil {
		return nil, e
	}
	rules := scopeRules{}
	if v.Hash == "" {
		return rules, nil
	}
	invalid := errors.New("项目权限规则无法确认，未授权快照操作")
	var raw map[string]json.RawMessage
	if len(b) > 256<<10 || !utf8.Valid(b) || json.Unmarshal(b, &raw) != nil || raw == nil {
		return nil, invalid
	}
	if val, ok := raw["version"]; ok && strings.TrimSpace(string(val)) != "1" {
		return nil, invalid
	}
	for _, kind := range []string{"read", "write", "delete"} {
		val, ok := raw[kind]
		if !ok {
			continue
		}
		var group map[string]json.RawMessage
		if json.Unmarshal(val, &group) != nil || group == nil {
			return nil, invalid
		}
		a, ok := group["deny"]
		if !ok {
			continue
		}
		var deny []string
		if json.Unmarshal(a, &deny) != nil || deny == nil || len(deny) > 300 {
			return nil, invalid
		}
		for _, rule := range deny {
			rule = strings.Join(strings.Fields(rule), " ")
			if rule == "" || utf8.RuneCountInString(rule) > 400 {
				return nil, invalid
			}
			r, err := compilePathRule(rule)
			if err != nil {
				return nil, invalid
			}
			rules[kind] = append(rules[kind], r)
		}
	}
	return rules, nil
}
func canonicalRule(s string) string {
	return strings.TrimSpace(strings.TrimLeft(strings.TrimPrefix(strings.ReplaceAll(s, "\\", "/"), "./"), "/"))
}

// Same wildcard language as ai-permissions.ts (not filepath.Match).
func compilePathRule(pattern string) (*regexp.Regexp, error) {
	value := canonicalRule(pattern)
	if value == "" {
		return nil, errors.New("空路径规则")
	}
	var b strings.Builder
	b.WriteString("(?i)^(?:")
	for len(value) > 0 {
		switch {
		case strings.HasPrefix(value, "**"):
			b.WriteString(".*")
			value = strings.TrimPrefix(value[2:], "/")
		case value[0] == '*':
			b.WriteString("[^/]*")
			value = value[1:]
		default:
			end := strings.IndexByte(value, '*')
			if end < 0 {
				end = len(value)
			}
			b.WriteString(regexp.QuoteMeta(value[:end]))
			value = value[end:]
		}
	}
	if base, ok := strings.CutSuffix(canonicalRule(pattern), "/**"); ok {
		b.WriteString("|" + regexp.QuoteMeta(base))
	}
	b.WriteString(")$")
	return regexp.Compile(b.String())
}
func (rules scopeRules) denied(root, rel, kind string) bool {
	abs := canonicalRule(filepath.Join(root, filepath.FromSlash(rel)))
	for _, r := range rules[kind] {
		if r.MatchString(canonicalRule(rel)) || r.MatchString(abs) {
			return true
		}
	}
	return false
}
func (rules scopeRules) blocked(root, rel, kind string) bool {
	return rules.denied(root, rel, "read") || rules.denied(root, rel, "write") || kind == "delete" && rules.denied(root, rel, "delete")
}
