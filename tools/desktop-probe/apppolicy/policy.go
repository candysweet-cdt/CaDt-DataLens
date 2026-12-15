// Package apppolicy is the private protocol shared by the host and its desktop
// worker. It is deliberately separate from model-supplied MCP tool arguments.
package apppolicy

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

type Rules struct {
	Allow    []string `json:"allow"`
	Block    []string `json:"block"`
	Revision uint64   `json:"revision"`
}

type Request struct {
	Rules  Rules  `json:"rules"`
	Owner  string `json:"owner"`
	Action string `json:"action"`
	Full   bool   `json:"full"`
	Token  string `json:"token,omitempty"`
}

type Review struct {
	Token  string `json:"token"`
	Name   string `json:"name"`
	ID     string `json:"id"`
	Icon   string `json:"icon,omitempty"`
	CanAdd bool   `json:"canAdd"`
}

const (
	Reject  = "block"
	Accept  = "allow"
	Confirm = "ask"
)

var packageID = regexp.MustCompile(`^[A-Za-z0-9.-]+_[A-Za-z0-9]+![A-Za-z0-9._-]+$`)
var localEXE = regexp.MustCompile(`(?i)^[a-z]:\\[^\\/:*?"<>|\x00-\x1f]+(?:\\[^\\/:*?"<>|\x00-\x1f]+)*\.exe$`)

func ValidID(id string) bool {
	if len(id) > 1024 || strings.ContainsAny(id, "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069") {
		return false
	}
	if packageID.MatchString(id) {
		return true
	}
	if !localEXE.MatchString(id) {
		return false
	}
	for _, part := range strings.Split(id[3:], `\`) {
		if strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return false
		}
	}
	return true
}

func (r Rules) Check() error {
	if r.Allow == nil || r.Block == nil || len(r.Allow)+len(r.Block) > 256 {
		return errors.New("桌面应用名单无效或超过 256 项")
	}
	for _, ids := range [][]string{r.Block, r.Allow} {
		for i, id := range ids {
			if !ValidID(id) {
				return fmt.Errorf("第 %d 项必须是本地应用完整 .exe 路径或商店应用 ID，不接受简称和通配符", i+1)
			}
		}
	}
	return nil
}

// A block always wins, including Full and an application also present in Allow.
func (r Rules) Verdict(id string, full bool, aliases ...string) string {
	if !ValidID(id) || r.Check() != nil {
		return Reject
	}
	for _, rule := range r.Block {
		if strings.EqualFold(rule, id) {
			return Reject
		}
		for _, alias := range aliases {
			if strings.EqualFold(rule, alias) {
				return Reject
			}
		}
	}
	if full {
		return Accept
	}
	for _, rule := range r.Allow {
		if strings.EqualFold(rule, id) {
			return Accept
		}
	}
	return Confirm
}
