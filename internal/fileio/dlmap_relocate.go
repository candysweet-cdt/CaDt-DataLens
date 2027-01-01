// Member roots use host-verified directory and read callbacks. Relocation
// returns possible matches only, never a chosen binding or modified document.
package fileio

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path"
	"strings"
	"unicode/utf8"
)

type MapDirectory struct {
	Files, Dirs []string
	Truncated   bool
}

func MapSearchMember(ctx context.Context, r MapRequest, list func(string) (MapDirectory, error), read func(string) (string, error)) (any, error) {
	if r.Alias == "" || r.Alias == "main" || r.Name != "" && CheckMapSource(r.Name+"/file.ts") != nil {
		return nil, errors.New("成员目录无效")
	}
	return searchMap(ctx, r, func(add func(string)) (bool, error) {
		dirs := []string{r.Name}
		count, limited := 0, false
		for i := 0; i < len(dirs); i++ {
			if ctx.Err() != nil {
				return false, ctx.Err()
			}
			if i >= 256 {
				return true, nil
			}
			dir := dirs[i]
			page, err := list(dir)
			if err != nil {
				if i == 0 {
					return false, err
				}
				limited = true
				continue
			}
			limited = limited || page.Truncated
			count += len(page.Dirs) + len(page.Files)
			if count > 20000 {
				return true, nil
			}
			for _, name := range page.Dirs {
				if path.Dir(name) != path.Clean(dir) || CheckMapSource(name+"/file.ts") != nil {
					continue
				}
				if strings.Count(name, "/") >= 16 {
					limited = true
					continue
				}
				dirs = append(dirs, name)
			}
			for _, name := range page.Files {
				if path.Dir(name) == path.Clean(dir) && CheckMapSource(name) == nil {
					add(name)
				}
			}
		}
		return limited, nil
	}, read)
}

// Bound both the input and cumulative bytes hashed. A partial scan can
// suggest a match but cannot establish uniqueness, even within one file.
func locateMapSource(ctx context.Context, r MapRequest, paths []mapHit, read func(string) (string, error), limited bool) (any, error) {
	target, _ := hex.DecodeString(strings.TrimPrefix(r.Digest, "sha256:"))
	width := r.End - r.Start + 1
	hits := []mapHit{}
	scanned, budget := 0, 96<<20
	for _, f := range paths {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if scanned >= 96 || len(hits) >= 24 || budget <= 0 {
			limited = true
			break
		}
		scanned++
		text, err := read(f.Path)
		if err != nil || len(text) > 1<<20 || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
			limited = true
			continue
		}
		text = strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(strings.TrimPrefix(text, "\ufeff"))
		if strings.Count(text, "\n") >= 50000 {
			limited = true
			continue
		}
		offsets := []int{0}
		for i := 0; i < len(text); i++ {
			if text[i] == '\n' {
				offsets = append(offsets, i+1)
			}
		}
		offsets = append(offsets, len(text)+1)
		for i := 0; i+width < len(offsets); i++ {
			if i%256 == 0 && ctx.Err() != nil {
				return nil, ctx.Err()
			}
			part := text[offsets[i] : offsets[i+width]-1]
			budget -= len(part) + 32
			if budget < 0 || len(hits) >= 24 {
				limited = true
				break
			}
			sum := sha256.Sum256([]byte(part))
			if bytes.Equal(sum[:], target) {
				hits = append(hits, mapHit{Path: f.Path, Start: i + 1, End: i + width})
			}
		}
	}
	return map[string]any{"ranges": hits, "scanned": scanned, "limited": limited}, nil
}
