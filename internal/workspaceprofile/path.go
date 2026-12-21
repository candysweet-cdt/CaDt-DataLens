// Package workspaceprofile models local workspace metadata. It does not grant
// access to files; resolving a name here is only a lexical lookup.
package workspaceprofile

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Profile augments a legacy workspace without changing its project identity.
type Profile struct {
	ID                    string       `json:"id"`
	Revision              int          `json:"revision"`
	Name                  string       `json:"name"`
	Icon                  string       `json:"icon"`
	Color                 string       `json:"color"`
	Major                 string       `json:"major"`
	Roots                 []Member     `json:"roots"`
	RetiredAliases        []string     `json:"retiredAliases"`
	WorkspaceDataLocation DataLocation `json:"workspaceDataLocation,omitempty"`
}

type Member struct {
	ID    string `json:"id"`
	Alias string `json:"alias"`
	Path  string `json:"path"`
}

type Reference struct {
	WorkspaceID  string `json:"workspaceId"`
	RootID       string `json:"rootId"`
	RelativePath string `json:"relativePath"`
}

// Candidate is not a permission check or an OS-verified file identity.
type Candidate struct {
	Reference
	Revision    int    `json:"revision"`
	ProjectRoot string `json:"projectRoot"`
	ActualRoot  string `json:"actualRoot"`
	DisplayPath string `json:"displayPath"`
	IsMajor     bool   `json:"isMajor"`
}

type Purpose string

const (
	Directory Purpose = "directory"
	File      Purpose = "file"
)

type PathCode string

const (
	Legacy         PathCode = "LEGACY"
	OK             PathCode = "OK"
	InvalidPath    PathCode = "INVALID_MEMBER_PATH"
	Escape         PathCode = "PATH_ESCAPE"
	RootProtected  PathCode = "ROOT_PROTECTED"
	Unavailable    PathCode = "SOURCE_UNAVAILABLE"
	StaleReference PathCode = "STALE_REFERENCE"
	Unsupported    PathCode = "UNSUPPORTED_MEMBER_PATH"
	UnknownAlias   PathCode = "UNKNOWN_ALIAS"
	RetiredAlias   PathCode = "RETIRED_ALIAS"
)

var uriPrefix = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*://`)

func aliasText(s string) string { return norm.NFC.String(strings.TrimSpace(s)) }
func aliasKey(s string) string  { return strings.ToLower(aliasText(s)) }

func aliasRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsNumber(r) || strings.ContainsRune("._-", r)
}

func ValidAlias(alias string) bool {
	text := aliasText(alias)
	return text != "" && text != "." && text != ".." && strings.IndexFunc(text, func(r rune) bool { return !aliasRune(r) }) < 0
}

// SuggestAlias accepts a directory's last component, not a full path.
func SuggestAlias(name string, occupied []string) string {
	var s strings.Builder
	replaced := false
	hasAllowed := false
	for _, r := range aliasText(name) {
		if aliasRune(r) {
			s.WriteRune(r)
			replaced = false
			hasAllowed = true
		} else if !replaced {
			s.WriteByte('-')
			replaced = true
		}
	}
	base := s.String()
	if !hasAllowed || !ValidAlias(base) {
		base = "root"
	}
	keys := make(map[string]bool, len(occupied))
	for _, value := range occupied {
		keys[aliasKey(value)] = true
	}
	key := aliasKey(base)
	if !keys[key] {
		return base
	}
	for suffix := 2; ; suffix++ {
		if !keys[fmt.Sprintf("%s-%d", key, suffix)] {
			return fmt.Sprintf("%s-%d", base, suffix)
		}
	}
}

// FoldRelative applies only to the right side of a qualified local path.
// It cannot be used to say that a file is inside a directory on disk.
func FoldRelative(raw string, purpose Purpose) (string, PathCode) {
	raw = strings.ReplaceAll(raw, "\\", "/")
	if (purpose != Directory && purpose != File) || strings.HasPrefix(raw, "/") ||
		strings.ContainsAny(raw, `:<>"|?*`) || strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return "", InvalidPath
	}
	parts := make([]string, 0, 8)
	for _, piece := range strings.Split(raw, "/") {
		switch piece {
		case "", ".":
		case "..":
			if len(parts) == 0 {
				return "", Escape
			}
			parts = parts[:len(parts)-1]
		default:
			if strings.HasSuffix(piece, ".") || strings.HasSuffix(piece, " ") || windowsDevice(piece) {
				return "", InvalidPath
			}
			parts = append(parts, piece)
		}
	}
	if len(parts) == 0 && purpose != Directory {
		return "", RootProtected
	}
	return strings.Join(parts, "/"), OK
}

func windowsDevice(segment string) bool {
	name, _, _ := strings.Cut(segment, ".")
	name = strings.TrimRight(strings.ToUpper(name), " ")
	switch name {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	if strings.HasPrefix(name, "COM") || strings.HasPrefix(name, "LPT") {
		rest := name[3:]
		return rest != "" && strings.Contains("|1|2|3|4|5|6|7|8|9|¹|²|³|", "|"+rest+"|")
	}
	return false
}

// Parse resolves only a leading 'alias::' in a declared local path field.
// LEGACY means the caller must forward the original input unchanged.
func Parse(profile Profile, raw string, purpose Purpose, supported bool) (Candidate, PathCode) {
	if uriPrefix.MatchString(raw) {
		return Candidate{}, Legacy
	}
	alias, relative, found := strings.Cut(raw, "::")
	if !found || strings.ContainsAny(alias, "/\\") {
		return Candidate{}, Legacy
	}
	if !supported {
		return Candidate{}, Unsupported
	}
	if alias != strings.TrimSpace(alias) || !ValidAlias(alias) {
		return Candidate{}, InvalidPath
	}
	rel, code := FoldRelative(relative, purpose)
	if code != OK {
		return Candidate{}, code
	}
	for _, m := range profile.Roots {
		if aliasKey(m.Alias) == aliasKey(alias) {
			return ResolveReference(profile, Reference{profile.ID, m.ID, rel}, purpose)
		}
	}
	return Candidate{}, Unavailable
}

// ResolveReference resolves an identity, never a remembered alias or ordinal.
func ResolveReference(profile Profile, ref Reference, purpose Purpose) (Candidate, PathCode) {
	if ref.WorkspaceID == "" || ref.WorkspaceID != profile.ID || ref.RootID == "" {
		return Candidate{}, StaleReference
	}
	rel, code := FoldRelative(ref.RelativePath, purpose)
	if code != OK {
		return Candidate{}, code
	}
	root, found := member(profile, ref.RootID)
	major, hasMajor := member(profile, profile.Major)
	if !found || !hasMajor {
		return Candidate{}, StaleReference
	}
	ref.RelativePath = rel
	return Candidate{ref, profile.Revision, major.Path, root.Path, root.Alias + "::" + rel, root.ID == major.ID}, OK
}

func member(profile Profile, id string) (Member, bool) {
	for _, root := range profile.Roots {
		if root.ID == id {
			return root, true
		}
	}
	return Member{}, false
}

// MissingAliasCode is only for callers who may inspect the complete profile.
// Parse cannot tell whether a name was hidden by authorization.
func MissingAliasCode(profile Profile, alias string) PathCode {
	for _, name := range profile.RetiredAliases {
		if aliasKey(name) == aliasKey(alias) {
			return RetiredAlias
		}
	}
	return UnknownAlias
}

// CandidateFromCanonicalPath maps an already-verified absolute path back to a
// label. Members and path must come from the same disk snapshot. Ambiguous
// results are rejected; matching a lexical prefix does not authorize access.
func CandidateFromCanonicalPath(profile Profile, absolute string, purpose Purpose) (Candidate, PathCode) {
	path := strings.ReplaceAll(absolute, "\\", "/")
	found := ""
	rel := ""
	for _, root := range profile.Roots {
		base := strings.TrimRight(strings.ReplaceAll(root.Path, "\\", "/"), "/")
		win := len(base) >= 2 && base[1] == ':' && ((base[0] >= 'A' && base[0] <= 'Z') || (base[0] >= 'a' && base[0] <= 'z'))
		if base == "" || (!win && (!strings.HasPrefix(base, "/") || strings.HasPrefix(base, "//"))) {
			continue
		}
		pieces, roots := strings.Split(path, "/"), strings.Split(base, "/")
		if len(pieces) < len(roots) {
			continue
		}
		match := true
		for i, segment := range roots {
			if (win && strings.ToLower(segment) != strings.ToLower(pieces[i])) || (!win && segment != pieces[i]) {
				match = false
				break
			}
		}
		if !match {
			continue
		}
		if found != "" {
			return Candidate{}, Unavailable
		}
		found = root.ID
		rel = strings.Join(pieces[len(roots):], "/")
	}
	if found == "" {
		return Candidate{}, Unavailable
	}
	return ResolveReference(profile, Reference{profile.ID, found, rel}, purpose)
}
